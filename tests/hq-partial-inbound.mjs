// Opt-in, disposable five-party review only. Install the exact reviewed
// private guards after provisioning. No business mutation uses this channel.
import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {realpathSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {isDeepStrictEqual as same} from 'node:util'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {checkDocker,docker,testEnv} from '../scripts/local-supabase-stack.mjs'
import {partialBooking} from './hq-partial-booking.mjs'

function check(ok,detail){
  if(!ok)throw Error('HQ partial booking: '+detail)
}

function install(){
  const env=process.env,project=env.BAO_TEST_PROJECT
  const root=realpathSync(process.cwd()),temp=realpathSync(tmpdir())
  check(env.BAO_TEST_STACK==='isolated' && env.BAO_TEST_BUILT==='1' && env.BAO_TEST_REVIEW==='fixture' &&
    testEnv.DOCKER_CONTEXT==='colima-bao-phase1' && /^bao-check-[a-f0-9]{12}$/.test(project||'') &&
    checkedTarget(env).url==='http://127.0.0.1:56081' && env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200' &&
    env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') && root.startsWith(temp+'/bao-hq-review-'),'isolated fixture')
  checkDocker()
  const container='supabase_db_'+project
  const label=key=>docker('inspect','--format','{{index .Config.Labels "com.supabase.cli.'+key+'"}}',container)
  const owner=realpathSync(label('workdir'))
  check(owner.startsWith(temp+'/bao-sandbox-') && label('project')===project &&
    docker('network','inspect',project,'--format','{{ index .Labels "bao.synthetic" }}')===project &&
    docker('port',container,'5432/tcp')==='127.0.0.1:56082','isolated project and port')
  const file=join(root,'scripts/phase1/partial-inbound.sql')
  check(realpathSync(file)===file,'verified candidate path')
  const input=readFileSync(file)
  check(createHash('sha256').update(input).digest('hex')===
    'a4153f020c4ebe8ad6ca3cc2801a1e704fa847b6dc576aa8384a89f29430717b','reviewed SQL')
  const child=spawnSync('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i',container,
    'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres','-d','postgres'],{
    env:testEnv,encoding:'utf8',timeout:15000,stdio:['pipe','pipe','pipe'],input})
  check(!child.error && child.status===0,'isolated install, line '+(child.stderr?.match(/line (\d+)/i)?.[1]??'unknown'))
}

const command='create_inbound_shipment_atomic'
const held={state:'held',canResend:false}
export function partialExercise(staff,colleague,actorId,afterRecord){
  install()
  return async (selection)=>{
    const {dealId,orderId,company,first,requestKey}=selection
    let writes=0,failure,stored=false
    // Only interrupt the response from this one authenticated sales login.
    // No replay, credential substitution or write fallback on an error.
    const db=new Proxy(staff,{get(source,prop){
      if(prop!=='rpc')return Reflect.get(source,prop,source)
      return async(name,args,...options)=>{
        if(name!==command)return source.rpc(name,args,...options)
        check(++writes===1 && args.p_shipment_no===null && args.p_input.request_key===requestKey,
          'one request, original key')
        const result=await source.rpc(name,args,...options)
        if(result.error){
          const {message,code}=result.error
          failure=/^PARTIAL_INBOUND_[A-Z_]+$/.test(message)?message:/^[0-9A-Z]{5}$/.test(code)?code:'unknown'
          return result
        }
        const {data,error}=await source.from('inbound_shipments').select('updated_at,shipped_on,eta_date')
          .eq('deal_id',dealId).eq('client_id',company).eq('purchase_order_id',orderId)
          .eq('source_request_key',requestKey).single()
        if(error || !data || data.shipped_on!==null || data.eta_date!==null)throw Error('Original plan not confirmed')
        await afterRecord(data.updated_at)
        stored=true
        if(first===null)throw Error('Withheld response after acceptance')
        return result
      }
    }})
    const binding=await partialBooking({...selection,staff:db,actorId})
    const {input}=binding
    // Separate deliberately invalid synthetic attempts. They must leave
    // no reservation and must never reuse the buyer's or operator's key.
    const refuse=async(actor,partial,reason)=>{
      const rejected={...input,request_key:randomUUID(),partial}
      const reply=await actor.rpc(command,{p_input:rejected,p_shipment_no:null})
      check(!reply.data && reply.error?.message===reason,'rejected '+reason)
      const {count,error}=await staff.from('inbound_shipments').select('id',{count:'exact',head:true})
        .eq('source_request_key',rejected.request_key)
      check(!error && count===0,'failed validation left no header')
    }
    if(first===null)await refuse(colleague,input.partial,'PARTIAL_INBOUND_OWNER')
    const quality=input.partial.quality
    await refuse(staff,{...input.partial,quality:(quality[0]==='0'?'1':'0')+quality.slice(1)},'PARTIAL_INBOUND_CHANGED')
    const receipt=await binding.submit()
    check(stored && writes===1 && !failure && receipt.state==='read' && receipt.original==='matched' &&
      receipt.status==='in_transit' && !receipt.canResend && receipt.expectedQuantity===20 &&
      receipt.receivedQuantity===null,'exact committed request '+(failure??(stored?'readback':'submission')))
    check(same(receipt,await binding.lookup()) && writes===1,'read-only recovery')
    const wrong={...input,partial:{...input.partial,price_revision:randomUUID()}}
    const {readSubmittedInboundReceipt}=await import('../src/lib/finance/delivery-balance.ts')
    check(same(held,await readSubmittedInboundReceipt(staff,dealId,orderId,wrong)) &&
      same(held,await readSubmittedInboundReceipt(colleague,dealId,orderId,input)),'price and actor must match')
    console.log('PASS HQ versioned receipt /',first?'W02 posted source confirmed':'W01 response withheld',
      'one write, no retry, no dates, stale QC rejected')
    return {input,...receipt}
  }
}
