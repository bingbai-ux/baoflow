import assert from 'node:assert/strict'
import { test } from 'node:test'
import { adviseGrowth } from '../src/lib/growth/director'
import { projectOutcome } from '../src/lib/growth/outcome'
import { accepted, conditions, director, event, exercise, facts, id, referralRecord, reviewer } from './fixtures/growth'
import { lead, sales } from './fixtures/standard-cup'

test('継続購入を含む新条件で審査した配分だけを集計し、初回限定の審査は転用しない',()=>{
  const first=facts.referralReview
  assert.ok(first?.kind==='allocated')
  assert.throws(()=>projectOutcome(lead,{...facts,first:false}),/対象期間・条件版/)
  const repeat={
    ...facts,first:false,link:{...facts.link,term_revision:2},
    allocations:facts.allocations.map((row,i)=>({...row,termRevision:2,confirmationId:id(1701+i),
      term:{...row.term,revision:2,coverage:'including_repeats' as const}})),
  }
  const stale=adviseGrowth(director,lead,repeat,conditions)
  assert.deepEqual([stale.grossProfitJpy,stale.referralJpy,stale.contributionJpy],[733,null,null])

  const reviewed={...repeat,...referralRecord({...first,first:false,evidenceId:id(1703),
    entries:first.entries.map((row,i)=>({...row,confirmationId:id(1701+i),
      term:{...row.term,revision:2,coverage:'including_repeats'}}))})}
  const result=projectOutcome(lead,reviewed)
  assert.deepEqual(result.shares.map(v=>v.whole),[60,20])
  const report=adviseGrowth(director,lead,reviewed,conditions)
  assert.deepEqual([report.referralJpy,report.contributionJpy,report.proposalJpy],[80,533,null])
})

for(const field of ['annualSpendJpy','potentialJpy'] as const){
  test('営業の最終確認中に '+field+' が変わり、復元後も以前の審査を使わない',async()=>{
    const {source,flow}=exercise()
    const before={...source.record.segment,annualSpendJpy:150000,potentialJpy:262500}
    source.record={...source.record,segment:before}
    const draft=await flow.prepare(event,sales)
    source.complete()
    await flow.review(reviewer,draft.requestId,accepted)
    const release=()=>flow.handoff(sales,draft.requestId)
    assert.deepEqual(await release(),lead)
    const current=source.current.bind(source)
    let reads=0
    source.current=async()=>{
      const snapshot=await current()
      if(++reads===2)source.record={...source.record,segment:{...before,[field]:0}}
      return snapshot
    }
    await assert.rejects(release(),/保留|再審査/)
    assert.equal(source.record.segment[field],0)
    source.record={...source.record,segment:before}
    await assert.rejects(release(),/保留|再審査/)
  })
}
