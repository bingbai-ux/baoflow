// One exercise, one authenticated buyer. The browser server receives no SQL,
// DB connection parameters, Docker access or general query capability.
// A channel is a single private transaction, closed without commit on error.
import {spawn} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {chmodSync,readFileSync,realpathSync} from 'node:fs'
import {createServer} from 'node:net'
import {createInterface} from 'node:readline'
import {join} from 'node:path'
import {checkDocker,testEnv} from '../scripts/local-supabase-stack.mjs'
import {bindPortalReorder} from '../src/lib/commerce/portal-reorder.ts'
import {stableStamp} from '../src/lib/commerce/checkout.ts'
import {beginDelivery} from '../src/lib/commerce/delivered-source.ts'
import {checkoutFixture,issuerPath} from './hq-portal-issuer.mjs'

function requireFact(ok,step){
  if(!ok)throw Error('HQ authenticated reorder: '+step)
}
const same=(a,b)=>stableStamp([a])===stableStamp([b])
function uuid(value){
  requireFact(typeof value==='string'&&/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value),'isolated identity')
  return "'"+value+"'::uuid"
}
// No SQL text is taken from the peer. Each variable value is either a UUID
// checked above, one of three fixed verbs or a data-only JSON expression.
function json(value){
  const bytes=Buffer.from(JSON.stringify(value))
  requireFact(bytes.length<180000,'exercise input')
  return "convert_from(decode('"+bytes.toString('hex')+"','hex'),'utf8')::jsonb"
}
function backend(){
  issuerPath()
  requireFact(testEnv.DOCKER_CONTEXT==='colima-bao-phase1','dedicated VM')
  const child=spawn('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i',
    'supabase_db_'+process.env.BAO_TEST_PROJECT,'psql','-X','-qAt','-v','ON_ERROR_STOP=1',
    '-v','VERBOSITY=sqlstate','-U','postgres','-d','postgres'],{env:testEnv,stdio:['pipe','pipe','pipe']})
  const exit=new Promise(resolve=>{
    child.once('close',resolve)
    child.once('error',()=>resolve(-1))
    child.stdin.on('error',()=>{})
  })
  let state='no state'
  child.stderr.on('data',b=>{
    const code=b.toString().match(/(?:ERROR|FATAL):\s+([A-Z0-9]{5})\b/)?.[1]
    if(code)state=code
  })
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  return {
    async query(statement,step){
      const timeout=setTimeout(()=>child.kill(),16000)
      try{
        child.stdin.write(statement+';\n\\echo END_OF_PRIVATE_COMMAND\n')
        const result=[]
        for(;;){
          const line=await lines.next()
          requireFact(!line.done,step+' / '+state)
          if(line.value==='END_OF_PRIVATE_COMMAND')break
          result.push(line.value)
        }
        requireFact(result.length===1,step+' / cardinality')
        return result[0]==='t'?true:result[0]==='f'?false:JSON.parse(result[0])
      }finally{clearTimeout(timeout)}
    },
    async end(){child.stdin.end();await exit},
  }
}

async function inSession(run){
  const db=backend()
  try{return await run(db)}finally{await db.end()}
}
function pairSql(a,values){
  requireFact(Array.isArray(values)&&values.length===6,'private command')
  const [source,target,action,expected,draft,issued]=values
  requireFact(source===a.sourceId&&target===a.dealId&&['read','save','cancel'].includes(action)&&
    (expected===null||typeof expected==='string'&&/^[a-f0-9]{64}$/.test(expected)),'assigned target')
  const stamp=expected===null?'null':"'"+expected+"'"
  return `select bao_spec.purchase_confirmation(${uuid(source)},${uuid(target)},'${action}',${stamp},
    ${draft===null?'null':json(draft)},${issued===null?'null':json(issued)})`
}
const readPair=a=>pairSql(a,[a.sourceId,a.dealId,'read',null,null,null])
function start(a){
  return `begin isolation level read committed;
    set local statement_timeout='10s'; set local idle_in_transaction_session_timeout='16s';
    set local request.jwt.claim.sub='${a.actorId}';
    select to_jsonb(auth.uid()=${uuid(a.actorId)} and public.my_client_id()=${uuid(a.clientId)})`
}
async function install(){
  checkDocker()
  const file=join(process.cwd(),'scripts/phase1/purchase-confirmation.sql')
  requireFact(file===realpathSync(file),'isolated extension')
  const sql=readFileSync(file,'utf8')
  requireFact(createHash('sha256').update(sql).digest('hex')==='ec7ba0f9211a9ee35c45d18454c3cd842af0cf3e62fa105cf80fc9cf35338472','reviewed #9 procedure')
  requireFact(await inSession(db=>db.query("begin;\n"+sql+"\ncommit; select true",'private candidate'))===true,'installation')
}

async function serve(path,assignment,owner,observe){
  const {sourceId,dealId}=assignment
  const errors=[]
  const sockets=new Set()
  let accepted=0,aborted=0
  const listener=createServer(socket=>{
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(15000,()=>socket.destroy())
    sockets.add(socket)
    socket.on('close',()=>sockets.delete(socket))
    const lines=createInterface({input:socket})[Symbol.asyncIterator]()
    const send=value=>socket.write(JSON.stringify({ok:true,value})+'\n')
    const task=inSession(async db=>{
      let opened=false,read=false,wrote=false
      for await(const input of lines){
        requireFact(input.length<220000,'operation size')
        const [method,body]=JSON.parse(input)
        if(!opened){
          requireFact(method==='begin'&&same(body,owner),'current owner')
          requireFact(await db.query(start(assignment),'owner on transaction')===true,'bound client')
          opened=true
          send(assignment)
          continue
        }
        if(method==='commit'){
          requireFact(read&&await db.query('commit;select true','receipt commit')===true,'committed')
          if(wrote)accepted++
          send(true)
          return
        }
        if(method==='facts'&&read){
          send(await observe(db))
          continue
        }
        requireFact(method==='pair','no arbitrary operation')
        const [source,target,action]=body
        requireFact(source===sourceId&&target===dealId&&(read||action==='read'),'inspection before save')
        const pair=await db.query(pairSql(assignment,body),'pair '+action)
        if(action!=='read'){
          requireFact(!wrote,'one transition')
          wrote=true
        }
        read=true
        send(pair)
      }
      if(wrote)aborted++
    }).catch(error=>{
      const reason=error?.message
      const safe=reason?.startsWith('HQ authenticated reorder:')?reason:'private exercise'
      errors.push(safe)
      console.error('HELD '+safe)
    }).finally(()=>socket.end())
    pending.add(task)
    task.then(()=>pending.delete(task))
  })
  const pending=new Set()
  listener.listen(path)
  await once(listener,'listening')
  chmodSync(path,0o600)
  return {
    audit:()=>({accepted,aborted,errors:errors.length}),
    async close(){
      for(const s of sockets)s.destroy()
      await new Promise(resolve=>listener.close(resolve))
      await Promise.all(pending)
    },
  }
}

// Hold the exact approved quote and variant in the same transaction as
// inspections and the command, independently of what the browser displays.
async function lockedFacts(db,a,first){
  const {d,o,q,v,f}=first
  const check=await db.query(`select true from public.deals d
    join public.price_offers o on o.deal_id=d.id
    join public.deal_quotes q on q.deal_id=d.id
    join public.deal_product_variants v on v.id=q.variant_id
    join public.factory_purchase_orders f on f.deal_id=d.id and f.source_quote_id=q.id
    join public.order_agreements c on c.deal_id=d.id
   where d.id=${uuid(a.sourceId)} and to_jsonb(d) @> ${json(d)}
     and to_jsonb(o) @> ${json(o)} and to_jsonb(q) @> ${json(q)}
     and to_jsonb(v) @> ${json(v)} and to_jsonb(f) @> ${json(f)}
     and to_jsonb(c) @> ${json(first.a)}
   for share of d,o,q,v,f,c nowait`,'case and offer versions')
  requireFact(check===true,'source records')
  const proof=await db.query(`select public.phase1_proofs(${uuid(d.id)},${uuid(f.id)})`,'buyer proof')
  requireFact(proof.length===1&&proof[0].role==='client'&&
    same({...proof[0],role:'staff'},first.proof),'latest print approval')
  return db.query(readPair(a),'locked inspection edition')
}

export async function verifyCustomerIssuer(ctx,buyer,session,first,after,originals,projection){
  const {company,dealId,orderId,foreign,loginAgain}=ctx
  const path=issuerPath()
  await install()
  const fresh=await ctx.staff.rpc('create_project_v1',{p_request_id:randomUUID(),
    p_payload:{client_id:company,deal_name:'紙カップ 再確認用の見積案件'}})
  requireFact(!fresh.error&&fresh.data?.dealId&&fresh.data.dealId!==dealId,'distinct assigned quotation')
  const assignment=Object.freeze({actorId:buyer.actorId,clientId:company,sourceId:dealId,dealId:fresh.data.dealId})
  const authority=Object.freeze({dealId,company,variant:first.v.id,revision:first.v.spec_revision,proofId:ctx.proofId,
    quoteId:first.q.id,pack:orderId,product:first.v.product_id,terms:first.o.id})
  const firstIssue=projection(first,buyer,authority)
  const recorded=()=>inSession(async db=>{
    requireFact(await db.query(start(assignment),'read login')===true,'assigned account')
    const row=await db.query(readPair(assignment),'persisted result')
    await db.query('commit;select true','close read')
    return row
  })
  const prior=await recorded()
  requireFact(prior.draft===null&&prior.issued===null&&prior.orderId===orderId,'empty original receipt')
  let client=session
  const supply=async db=>{
    const locked=await lockedFacts(db,assignment,first)
    const seen=await beginDelivery(client,dealId)
    await seen.confirm(()=>client)
    requireFact(same(seen.owner,buyer)&&seen.orderId===orderId&&seen.receivedCount===3&&
      locked.edition===prior.edition,'assigned three inspections')
    const {d,a,o,q,v,f}=first
    const {shop,signed,basis}=projection(first,buyer,authority)
    return {assignment,records:{deal:d,agreement:a,offer:o,quote:q,variant:v,purchase:f},
      basis,shop,signed,stamp:seen.stamp,inspectionEdition:locked.edition}
  }
  const service=await serve(path,assignment,buyer,supply)
  after(()=>service.close())
  const open=db=>bindPortalReorder(db,dealId,buyer.actorId,checkoutFixture)
  const prepared=await open(session).prepare()
  requireFact(prepared.state==='ready'&&prepared.quantity===100&&prepared.totalJpy===2787,'assigned checkout')
  const receipt=await ctx.showPortal(session,'save')
  const confirmed=await recorded()
  requireFact(confirmed.issued?.requestId===receipt&&confirmed.issued.status==='accepted'&&
    confirmed.draft?.requestId===receipt&&same(confirmed.draft.lines,[firstIssue.signed.line])&&
    confirmed.draft.dealId===assignment.dealId&&confirmed.edition===prior.edition,'paired confirmation')
  requireFact(!(await session.auth.signOut({scope:'local'})).error,'initial sign out')
  requireFact((await open(foreign).receipt()).state==='held','different login')
  client=await loginAgain()
  const second=await ctx.showPortal(client,'lookup')
  requireFact(receipt===second&&same(confirmed,await recorded()),'same result from another browser')
  requireFact((await open(client).cancel(receipt)).state==='cancelled','cancel original')
  const cancelled=await recorded()
  requireFact(same(cancelled,{...confirmed,issued:{...confirmed.issued,status:'cancelled'}})&&
    (await open(client).receipt()).state==='held'&&(await open(client).prepare()).state==='held'&&
    same(first,await originals(ctx)),'no reissue or order change')
  requireFact(same(service.audit(),{accepted:2,aborted:0,errors:0}),'one save and one cancellation only')
  requireFact(!(await client.auth.signOut({scope:'local'})).error,'second sign out')
  console.log('PASS HQ assigned purchase / same PostgreSQL as inspections, 100 units 2787 JPY, confirmed once, fresh browser receipt, cancellation preserved original. Synthetic offer and entitlement only.')
}
