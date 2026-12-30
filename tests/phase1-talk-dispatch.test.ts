import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {dispatchTalk,readTalkReceipts,talkStatus} from '../src/lib/process/talk-dispatch'

const deal=randomUUID(),request=randomUUID(),receipt=randomUUID(),message=randomUUID()
const claimed={claimed:true,receipt,state:'attempting'}
const db=(data:unknown,error?:string)=>({rpc:async()=>({data,error:error?{message:error}:null})}) as unknown as Parameters<typeof dispatchTalk>[0]

test('the delivery check projects only current distinct destinations and handles missing or partial replies',async()=>{
  const row={party:'client',at:new Date().toISOString(),revision:1,state:'unknown',factoryId:null}
  assert.deepEqual(readTalkReceipts([{...row,subject:'private',address:'private',id:request}]),[row])
  assert.deepEqual(await talkStatus(db([]),deal),[])
  assert.equal(await talkStatus(db([], 'failed'),deal),null)
  for(const invalid of [null,{},[row,row],[{...row,factoryId:receipt}],[{...row,party:'factory'}],
    [{...row,revision:-2}],[{...row,state:'cancelled'}],[{...row,at:'n/a'}]])assert.equal(readTalkReceipts(invalid),null)
})

function attempt(reply:()=>Promise<Response>,start=db(claimed),finishError=false){
  let sent=0,finished=0
  const end={state:'',provider:'' as string|null}
  const callback={rpc:async(name:string,input:Record<string,string>)=>{
    finished++
    assert.equal(name,'phase1_finish_talk_mail')
    assert.equal(input.p_request,request)
    assert.equal(input.p_receipt,receipt)
    end.state=input.p_state
    end.provider=input.p_provider
    if(finishError)throw Error('lost callback')
    return {data:{state:input.p_state,messageId:input.p_state==='accepted'?message:null},error:null}
  }} as unknown as Parameters<typeof dispatchTalk>[1]
  const run=async()=>{
    const result=await dispatchTalk(start,callback,deal,request,{},async send=>{
      const response=await send('https://api.resend.com/emails',{method:'POST',headers:{'Idempotency-Key':'talk-'+deal+'-'+request}})
      if(response.ok&&typeof (await response.json()).id==='string')return {error:null}
      return {error:'unsuccessful'}
    },async(_,init)=>{
      assert.equal(init?.redirect,'error')
      sent++
      return reply()
    })
    return {result,sent,finished,...end}
  }
  return run()
}
test('provider timeouts, failed JSON, conflict, rate limit and 5xx cannot produce a successful message or a retry',async()=>{
  for(const read of [
    async()=>{throw Error('after provider acceptance')},
    async()=>new Response('bad'),async()=>Response.json({id:'   '}),
    ...[408,409,429,500,503].map(status=>async()=>new Response('',{status})),
  ]){
    const out=await attempt(read)
    assert.equal(out.sent,1)
    assert.equal(out.finished,1)
    assert.equal(out.provider,null)
    assert.equal(out.state,'unknown')
    assert.match(out.result.error!,/再送せず/)
  }
  const rejected=await attempt(async()=>new Response('',{status:422}))
  assert.equal(rejected.state,'rejected')
  assert.match(rejected.result.error!,/受け付けられません/)
})
test('success requires a committed message ID, repeated, stale and blocked claims never send',async()=>{
  const provider=async()=>Response.json({id:'synthetic'})
  const accepted=await attempt(provider)
  assert.deepEqual(accepted,{sent:1,finished:1,provider:'synthetic',state:'accepted',result:{error:null,messageId:message}})
  const lost=await attempt(provider,db(claimed),true)
  assert.equal(lost.sent,1)
  assert.match(lost.result.error!,/再送せず/)
  for(const state of ['attempting','unknown','rejected','accepted']){
    const repeated=await attempt(provider,db({claimed:false,state,messageId:state==='accepted'?message:null}))
    assert.equal(repeated.sent+repeated.finished,0)
    assert.equal(repeated.result.error===null,state==='accepted')
  }
  for(const first of [db(claimed,'TALK_CHANGED'),db(null),db(claimed,'TALK_DENIED'),db({claimed:true,receipt:'a',state:'attempting'})]){
    const failed=await attempt(provider,first)
    assert.equal(failed.sent+failed.finished,0)
    assert.ok(failed.result.error)
  }
})
