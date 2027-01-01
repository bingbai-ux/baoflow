import assert from 'node:assert/strict'
import test from 'node:test'
import type { CreativeReviewIssuer } from '../src/lib/growth/creative-issuer'
import { caseRecheck, createIssuedReviewSource, type ReviewSource } from '../src/lib/growth/creative-recheck'
import type { CreativeSession } from '../src/lib/growth/creative-transaction'
import { accepted, director, id, reviewer } from './fixtures/growth'
import { sales } from './fixtures/standard-cup'

const dealId=id(811),actor=reviewer.actorId,blocked={state:'blocked'}
type Identify=NonNullable<Parameters<typeof caseRecheck>[3]>
function session(){
  const state={actor,archived:false,role:'admin'}
  const identify=(async()=>({actor:state.actor,db:{from(table:string){
    return {select(){return this},eq(){return this},single(){
      if(table==='profiles')return {data:{role:state.role}}
      assert.equal(table,'deals')
      return {data:{id:dealId,archived_at:state.archived?'closed':null}}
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

test('原本が失効・移管・欠落したら他担当の原稿、費用や実行機能に進まない',async()=>{
  const {state,identify}=session()
  let reads=0,other=0
  const stop=new AbortController()
  const invalidated=stop.signal
  const unavailable=async():Promise<never>=>{other++;throw Error('対象外')}
  const lease:CreativeSession={query:unavailable,exec:unavailable,discard(){other++}}
  const issued:CreativeReviewIssuer={dealId,invalidated,service:{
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
