import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {sameReceipt,type TalkReceipt} from '../src/lib/process/talk-receipts'
import type {DealCommunication} from '../src/lib/types'
import {conversationRow,historyText,outgoingText} from '../src/lib/process/talk-content'
import {dispatchTalk,readTalkReceipts,talkStatus} from '../src/lib/process/talk-dispatch'

const deal=randomUUID(),request=randomUUID(),receipt=randomUUID(),message=randomUUID()
const claimed={claimed:true,receipt,state:'attempting'}

test('only matching accepted receipts name the audience, and internal translations stay separate',()=>{
  const body='请确认。\n--- 日本語訳 ---\nご確認ください。'
  const row:DealCommunication={id:message,deal_id:deal,author_user_id:request,author_role:'staff',channel:'email',
    subject:'工場あて',body,is_read:true,needs_followup:false,followup_date:null,occurred_at:'',created_at:'',updated_at:''}
  const proof={status:'accepted',party:'client',factory_id:null,communication_id:message,deal_id:deal,created_by:request}
  const factory={...proof,party:'factory',factory_id:randomUUID()}
  const client=conversationRow({...row,delivery:[proof]})
  const plant=conversationRow({...row,delivery:{...factory,handoff_source:receipt}})
  assert.equal(plant.sentSource,receipt)
  assert.equal('delivery' in plant,false)
  assert.equal(client.sentParty,'client')
  assert.equal(plant.sentParty,'factory')
  assert.deepEqual(historyText(plant),{text:outgoingText('factory',body).text,internal:'ご確認ください。'})
  assert.deepEqual(historyText(client),{text:body,internal:''})
  for(const delivery of [null,[],[proof,factory],{...proof,status:'unknown'},{...proof,created_by:randomUUID()},
    {...proof,communication_id:randomUUID()},{...proof,deal_id:randomUUID()},{...factory,factory_id:null},
    {...proof,party:'carrier'},{...proof,factory_id:randomUUID()}]){
    const entry=conversationRow({...row,delivery,sentParty:'client'})
    assert.equal(entry.sentParty,undefined)
    assert.equal(entry.sentSource,undefined)
    assert.deepEqual(historyText(entry),{text:body,internal:''})
  }
  assert.equal(conversationRow({...row,delivery:proof,author_role:'client'}).sentParty,undefined)
  assert.equal(conversationRow({...row,delivery:proof,channel:'memo'}).sentParty,undefined)
})

const db=(data:unknown,error?:string)=>({rpc:async()=>({data,error:error?{message:error}:null})}) as unknown as Parameters<typeof dispatchTalk>[0]

test('a focused receipt recheck requires the identical destination, version and outcome',()=>{
  const item:TalkReceipt={party:'client',at:new Date().toISOString(),revision:1,state:'unknown',factoryId:null}
  assert.ok(sameReceipt(item,{...item}))
  assert.ok(sameReceipt(undefined,undefined))
  for(const candidate of [undefined,{...item,state:'accepted' as const},{...item,revision:2},
    {...item,party:'factory' as const,factoryId:receipt},{...item,at:new Date(0).toISOString()}]){
    assert.equal(sameReceipt(item,candidate),false)
    assert.equal(sameReceipt(candidate,item),false)
  }
})

test('the delivery check projects only current distinct destinations and handles missing or partial replies',async()=>{
  const row={party:'client',at:new Date().toISOString(),revision:1,state:'unknown',factoryId:null}
  assert.deepEqual(readTalkReceipts([{...row,subject:'private',address:'private',id:request}]),[row])
  assert.deepEqual(await talkStatus(db([]),deal),[])
  assert.equal(await talkStatus(db([], 'failed'),deal),null)
  for(const invalid of [null,{},[row,row],[{...row,factoryId:receipt}],[{...row,party:'factory'}],
    [{...row,revision:-2}],[{...row,state:'cancelled'}],[{...row,at:'n/a'}]])assert.equal(readTalkReceipts(invalid),null)
})

function attempt(reply:()=>Promise<Response>,start=db(claimed),finishError:boolean|'network'|'lost'|'permanent'|'offline'=false){
  let sent=0,finished=0
  const end={state:'',provider:'' as string|null}
  const callback={rpc:async(name:string,input:Record<string,string>)=>{
    finished++
    assert.equal(name,'phase1_finish_talk_mail')
    assert.equal(input.p_request,request)
    assert.equal(input.p_receipt,receipt)
    end.state=input.p_state
    end.provider=input.p_provider
    if(finishError===true)throw Error('lost callback')
    if(finishError==='offline'||finishError==='network'&&finished===1)throw TypeError('transport')
    if(finishError==='permanent')return {status:403,data:null,error:{message:'denied'}}
    if(finishError==='lost'&&finished===1)return {status:503,data:null,error:{message:'response lost'}}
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

test('only a verified acceptance can retry the original database finalization once and never resends mail',async()=>{
  const read=async()=>Response.json({id:'synthetic-ack'})
  for(const fault of ['network','lost'] as const){
    const result=await attempt(read,db(claimed),fault)
    assert.deepEqual(result,{sent:1,finished:2,provider:'synthetic-ack',state:'accepted',result:{error:null,messageId:message}})
  }
  for(const [response,fault,writes] of [
    [read,'offline',2],[read,'permanent',1],
    [async()=>new Response('',{status:422}),'network',1],
    [async()=>new Response('',{status:503}),'lost',1],
  ] as const){
    const result=await attempt(response,db(claimed),fault)
    assert.equal(result.sent,1)
    assert.equal(result.finished,writes)
    assert.match(result.result.error!,/再送せず/)
  }
})

test('the same factory translation separator protects customer drafts and limits the preview and delivery to the outgoing text',()=>{
  const text='请确认。'
  for(const separator of ['\n--- 日本語訳 ---\n','\r\n----日本語訳----\r\n','---　日本語訳　---']){
    const draft=text+separator+'社内の日本語'
    assert.deepEqual(outgoingText('factory',draft),{text,error:null})
    assert.match(outgoingText('factory',separator+'社内の日本語').error!,/工場へ送る本文/)
    assert.match(outgoingText('client',draft).error!,/宛先を確認/)
    assert.equal(outgoingText('client',draft).text,'')
  }
  assert.deepEqual(outgoingText('client',' ご確認をお願いします。 '),{text:'ご確認をお願いします。',error:null})
})
