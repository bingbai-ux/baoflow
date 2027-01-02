import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { deliverReplyNotice } from '../src/lib/process/reply-notices'

const token='b'.repeat(64)
const letter={claimed:true,attempt:randomUUID(),dealId:randomUUID(),name:'購買',client:'合成商店',
  to:'buyer@example.test',status:'agreed',invoiceNumber:'SYNTHETIC',deal:'紙カップ',totalJpy:2787}
const provider={key:'local-only',from:'test@example.test',origin:'http://127.0.0.1:3200'}
type Client=NonNullable<Parameters<typeof deliverReplyNotice>[0]>
type Body={to:string[];subject:string;text:string}

test('buyer decision is separate from dispatch and a lost local acknowledgement never resends',async()=>{
  const payloads:Body[]=[],records:unknown[]=[]
  const db={async rpc(proc:string,input:unknown){
    if(proc==='phase1_claim_reply_notice'){
      assert.deepEqual(input,{p_kind:'agreement',p_token:token,p_audience:'buyer'})
      return {data:letter}
    }
    assert.equal(proc,'phase1_finish_reply_notice')
    records.push(input)
    if(records.length===1)throw new TypeError('synthetic lost response')
    return {data:true}
  }} as unknown as Client
  assert.equal(await deliverReplyNotice(db,'agreement',token,'buyer',{...provider,send:async(_,init)=>{
    assert.equal(new Headers(init?.headers).get('Idempotency-Key'),'reply/'+letter.attempt)
    payloads.push(JSON.parse(String(init?.body)))
    return Response.json({id:'provider-confirmation'})
  }}),true)
  assert.equal(payloads.length,1)
  assert.deepEqual(payloads[0].to,[letter.to])
  assert.match(payloads[0].text,/2,787/)
  assert.match(payloads[0].text,/ご契約成立となります/)
  assert.doesNotMatch(payloads[0].text,/支払条件/)
  assert.equal(payloads[0].text.includes('/deals/'),false)
  assert.equal(payloads[0].text.includes(letter.dealId),false)
  assert.equal(records.length,2)
  assert.deepEqual(records[0],{p_attempt:letter.attempt,p_status:'accepted',p_provider:'provider-confirmation'})
  assert.deepEqual(records[0],records[1])
})

test('uncertain or rejected notice is recorded once, and a stale claim never sends',async()=>{
  for(const outcome of ['unknown','rejected','not-claimed','unavailable','bad-recipient','invalid-amount']){
    let calls=0
    const stored:unknown[]=[]
    const db={async rpc(proc:string,input:unknown){
      if(proc==='phase1_claim_reply_notice'){
        return {error:outcome==='unavailable',data:{...letter,claimed:outcome!=='not-claimed',
          to:outcome==='bad-recipient'?'first@example.test,extra@example.test':letter.to,
          totalJpy:outcome==='invalid-amount'?null:letter.totalJpy}}
      }
      stored.push(input)
      return {data:true}
    }} as unknown as Client
    const accepted=await deliverReplyNotice(db,'agreement',token,'team',{...provider,send:async(_,init)=>{
      calls++
      const mail=JSON.parse(String(init?.body)) as Body
      assert.equal(mail.subject,'[bao] 契約成立　合成商店（紙カップ）')
      assert.ok(mail.text.startsWith('契約の回答を受け付けました。案件で見積の承認状況と支払条件を確認してください。\n'))
      assert.doesNotMatch(mail.text,/入稿に進めます/)
      assert.match(mail.text,/SYNTHETIC[\s\S]*2,787/)
      assert.ok(mail.text.includes('/deals/'+letter.dealId+'?step=9'))
      return new Response(null,{status:outcome==='unknown'?503:422})
    }})
    const attempted=['unknown','rejected'].includes(outcome)
    assert.equal(accepted,false)
    assert.equal(calls,attempted?1:0)
    assert.deepEqual(stored,attempted?[{p_attempt:letter.attempt,p_status:outcome,p_provider:null}]:[])
  }
})

test('no customer acknowledgement on an offer, missing configuration never claims',async()=>{
  let claims=0
  const db={rpc(){claims++;throw Error('unexpected')}} as unknown as Client
  const send=async()=>{throw Error('unexpected')}
  assert.equal(await deliverReplyNotice(db,'offer',token,'buyer',{...provider,send}),false)
  assert.equal(await deliverReplyNotice(db,'confirmation',token,'team',{...provider,key:'',send}),false)
  assert.equal(await deliverReplyNotice(db,'agreement',token.slice(1),'buyer',{...provider,send}),false)
  assert.equal(claims,0)
})
