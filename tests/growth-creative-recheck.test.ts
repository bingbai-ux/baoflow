import assert from 'node:assert/strict'
import test from 'node:test'
import { bindCreativeReviewAppointment, bindCreativeReviewIssuer,
  type CreativeReviewAppointment, type CreativeReviewIssuer } from '../src/lib/growth/creative-issuer'
import { caseRecheck, createIssuedReviewSource, type ReviewSource } from '../src/lib/growth/creative-recheck'
import type { CreativeSession } from '../src/lib/growth/creative-transaction'
import { accepted, director, event, id, MockSales, pilot, reviewer } from './fixtures/growth'
import { pair } from './fixtures/growth-creative'
import { sales } from './fixtures/standard-cup'

const dealId=id(811),actor=reviewer.actorId,blocked={state:'blocked'}
type Identify=NonNullable<Parameters<typeof caseRecheck>[3]>
function mandate(invalidated:AbortSignal):CreativeReviewAppointment{
  const campaignId=id(821),ownerId=sales.actorId,salesRequestId=id(822)
  const initialExpense={ownerId,jobId:'31',requestId:id(823),attempt:1,evidenceId:id(824),revision:1,
    confirmed:true,model:pilot.model,units:2,amountJpy:63}
  const revisedExpense={...initialExpense,jobId:'32',requestId:event.eventId,evidenceId:id(825),amountJpy:0}
  return {dealId,campaignId,ownerId,directorId:director.actorId,reviewerId:actor,
    salesRequestId,requestId:event.eventId,permitId:id(826),permitRevision:1,initialExpense,revisedExpense,
    invalidated}
}

function session(){
  const state={actor,archived:false,role:'admin',owner:sales.actorId as string,client:id(827)}
  const identify=(async()=>({actor:state.actor,db:{from(table:string){
    return {select(){return this},eq(){return this},single(){
      if(table==='profiles')return {data:{id:state.actor,role:state.role}}
      assert.equal(table,'deals')
      return {data:{id:dealId,sales_user_id:state.owner,client_id:state.client,archived_at:state.archived?'closed':null}}
    }}
  }}})) as unknown as Identify
  return {state,identify}
}

test('案件の改稿再審査は毎回本人と案件を再照会し、応答不明時に再送しない',async()=>{
  const {state,identify}=session()
  let reads=0,writes=0
  const item={state:'review' as const,stamp:'receipt',version:'edition',text:'改稿',previous:'前回の指摘'}
  const resolve:ReviewSource=async(login,selected)=>{
    assert.deepEqual([login.actor,selected],[actor,dealId])
    reads++
    return {async recheck(){return item},async decideRevision(id,stamp,version,review){
      assert.deepEqual([id,stamp,version,review],[dealId,item.stamp,item.version,accepted])
      writes++
      return {state:'unknown'}
    }}
  }
  const page=caseRecheck(dealId,actor,resolve,identify)
  assert.deepEqual(await page.lookup(),item)
  assert.deepEqual(await page.submit(item.stamp,item.version,accepted),{state:'unknown'})
  state.actor=director.actorId
  assert.deepEqual(await page.submit(item.stamp,item.version,accepted),blocked)
  state.actor=actor
  state.archived=true
  assert.deepEqual(await page.lookup(),blocked)
  state.archived=false
  state.role='sales'
  assert.deepEqual(await page.lookup(),blocked)
  assert.deepEqual([reads,writes],[2,1])
})

test('再審査の照会中に担当が変われば非開示。記録後の任命失効では結果を再送しない',async()=>{
  const {state,identify}=session()
  const revoke=new AbortController()
  const {initialExpense,revisedExpense,...role}=mandate(revoke.signal)
  const ref=({requestId,jobId,attempt,evidenceId,revision}:typeof initialExpense)=>({requestId,jobId,attempt,evidenceId,revision})
  const grant={...role,initialExpense:ref(initialExpense),revisedExpense:ref(revisedExpense)}
  const first={expense:initialExpense,invalidated:new AbortController().signal}
  const next={expense:revisedExpense,invalidated:new AbortController().signal}
  const unused=async():Promise<never>=>assert.fail('回答直前の再確認のみ')
  const lease:CreativeSession={query:unused,exec:unused,discard(){assert.fail()}}
  const host={dealId,invalidated:new AbortController().signal,service:{
    writer:unused,current:unused,retain:unused,quota:unused,planning:{plan:unused,permit:unused},
  }}
  let available=true
  const records={appointment:()=>grant,initial:()=>available?first:null,revised:()=>next}
  const old=bindCreativeReviewIssuer(host,records)
  assert.ok(old.appointment?.())
  available=false
  assert.equal(old.appointment?.(),null)
  available=true
  assert.ok(old.invalidated.aborted&&old.appointment?.()===null)
  const issuer=bindCreativeReviewIssuer(host,records)
  const source=createIssuedReviewSource(async()=>({session:lease,read:()=>issuer}),identify)
  let writes=0
  const page=caseRecheck(dealId,actor,async(login,selected,keep)=>{
    if(!await source(login,selected,keep))return null
    // Only the desk response is synthetic. Keep the actual server guard
    // alive while the final CRM lookup observes the withdrawal.
    return {
      async recheck(){
        state.owner=director.actorId
        return {state:'review',stamp:'receipt',version:'edition',text:'改稿',previous:'前回の指摘'}
      },
      async decideRevision(){
        writes++
        return {state:'adopted',stamp:'receipt'}
      },
    }
  },async()=>{
    if(writes)revoke.abort()
    return identify()
  })
  assert.deepEqual(await page.lookup(),blocked)
  assert.deepEqual(await page.submit('receipt','edition',accepted),blocked)
  state.owner=sales.actorId
  assert.deepEqual(await page.submit('receipt','edition',accepted),{state:'unknown'})
  assert.ok(issuer.invalidated.aborted)
  assert.deepEqual(await page.lookup(),blocked)
  assert.equal(writes,1)
})

test('原本が失効・移管・欠落したら他担当の原稿、費用や実行機能に進まない',async()=>{
  const {state,identify}=session()
  let reads=0,other=0
  const stop=new AbortController()
  const invalidated=stop.signal
  const unavailable=async():Promise<never>=>{other++;throw Error('対象外')}
  const lease:CreativeSession={query:unavailable,exec:unavailable,discard(){other++}}
  const role=mandate(invalidated)
  const issued:CreativeReviewIssuer={dealId,invalidated,appointment:()=>role,service:{
    writer:unavailable,retain:unavailable,quota:unavailable,planning:{permit:unavailable,plan:unavailable},
    async current(){
      reads++
      return null
    },
  }}
  const source=createIssuedReviewSource(async()=>({session:lease,read:()=>issued}),identify)
  const page=caseRecheck(dealId,actor,source,identify)
  assert.deepEqual(await page.lookup(),blocked)
  assert.equal(reads,1)
  const original=await source((await identify())!,dealId)
  assert.ok(original)
  assert.deepEqual(Object.keys(original).sort(),['decideRevision','recheck'])
  state.actor=sales.actorId
  assert.deepEqual(await original.recheck(dealId),blocked)
  state.actor=actor
  stop.abort()
  assert.deepEqual(await original.recheck(dealId),blocked)
  assert.deepEqual(await page.submit('old','old',accepted),blocked)
  assert.deepEqual([reads,other],[1,0])
})

test('改稿の任命には費用版だけを固定。別の初稿費・欠測・各発行元の撤回で旧照会を閉じる',()=>{
  const mandateStop=new AbortController(),firstStop=new AbortController(),nextStop=new AbortController()
  const {initialExpense,revisedExpense,...role}=mandate(mandateStop.signal)
  const ref=({requestId,jobId,attempt,evidenceId,revision}:typeof initialExpense)=>({requestId,jobId,attempt,evidenceId,revision})
  const grant={...role,initialExpense:ref(initialExpense),revisedExpense:ref(revisedExpense)}
  const first={expense:initialExpense,invalidated:firstStop.signal}
  const next={expense:revisedExpense,invalidated:nextStop.signal}
  const owners={appointment:()=>grant,initial:()=>first,revised:()=>next}
  assert.equal(bindCreativeReviewAppointment({...owners,initial:()=>null})(),null)
  assert.equal(bindCreativeReviewAppointment({...owners,revised:()=>first})(),null)
  const other={...first,expense:{...initialExpense,revision:initialExpense.revision+1}}
  assert.equal(bindCreativeReviewAppointment({...owners,initial:()=>other})(),null)
  const read=bindCreativeReviewAppointment(owners),selected=read()
  assert.ok(selected&&read()===selected)
  assert.deepEqual([selected.initialExpense.amountJpy,selected.revisedExpense.amountJpy],[63,0])
  const original=owners.initial
  owners.initial=()=>first
  assert.equal(read(),null)
  owners.initial=original
  assert.ok(selected.invalidated.aborted&&read()===null)
  const reopened=bindCreativeReviewAppointment(owners),live=reopened()
  assert.ok(live)
  nextStop.abort()
  assert.ok(live.invalidated.aborted&&reopened()===null)
})

test('独立任命を必須にした審査で、任命なし・初稿費の流用・担当交代・照会中の撤回は保留',async()=>{
  const {identify}=session(),{left,right,choice}=await pair(),live=new MockSales()
  const stop=new AbortController(),invalidated=new AbortController().signal
  const original=mandate(stop.signal)
  const {initialExpense,revisedExpense,campaignId,ownerId,salesRequestId}=original
  let appointment:CreativeReviewAppointment|null=null
  let reads=0,writers=0,other=0,withdraw=false
  const unavailable=async():Promise<never>=>{other++;throw Error('対象外')}
  const lease:CreativeSession={query:unavailable,exec:unavailable,discard(){other++}}
  const service:CreativeReviewIssuer['service']={
    quota:unavailable,retain:unavailable,planning:{plan:unavailable,permit:unavailable},
    async writer(){writers++;return null}, // Stop before any database work.
    async current(){
      reads++
      if(withdraw)stop.abort()
      return {campaign:{id:campaignId,revision:1,directorId:director.actorId,invalidated,
        baseline:left.receipt,trial:right.receipt,choice,original:left.original},
        assignment:{ownerId,reviewerId:actor,requestId:salesRequestId,
          target:{lead:event.lead,dealId,evidenceVersion:1,requestId:id(827)}},
        event,invalidated,product:live.product,policy:pilot,record:live.record}
    },
  }
  let issuer:CreativeReviewIssuer={dealId,invalidated,service}
  const source=createIssuedReviewSource(async()=>({session:lease,read:()=>issuer}),identify)
  const page=caseRecheck(dealId,actor,source,identify)
  assert.deepEqual(await page.lookup(),blocked)
  issuer={...issuer,appointment:()=>appointment}
  for(const row of [null,{...original,reviewerId:ownerId},{...original,reviewerId:id(828)},
    {...original,revisedExpense:{...revisedExpense,amountJpy:null}},
    {...original,revisedExpense:{...revisedExpense,attempt:2}},
    {...original,revisedExpense:{...revisedExpense,evidenceId:initialExpense.evidenceId}}]){
    appointment=row
    assert.deepEqual(await page.lookup(),blocked)
  }
  assert.deepEqual([reads,writers,other],[0,0,0])
  appointment=original
  const opened=await source((await identify())!,dealId)
  assert.ok(opened)
  appointment={...original,salesRequestId:id(829)}
  assert.deepEqual(await opened.recheck(dealId),blocked)
  assert.equal(reads,0)
  assert.deepEqual(await page.lookup(),blocked)
  assert.deepEqual([reads,writers],[1,0])
  appointment=original
  assert.deepEqual(await page.lookup(),blocked)
  assert.deepEqual([reads,writers],[2,1]) // A confirmed zero is a real receipt.
  withdraw=true
  assert.deepEqual(await page.lookup(),blocked)
  assert.deepEqual(await page.submit('old','old',accepted),blocked)
  assert.deepEqual([reads,writers,other],[3,1,0])
})
