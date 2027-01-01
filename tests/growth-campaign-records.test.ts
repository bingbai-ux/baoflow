import assert from 'node:assert/strict'
import test from 'node:test'
import { id, reviewer } from './fixtures/growth'
import { sales } from './fixtures/standard-cup'
import { scenario, correctExpenses } from './fixtures/growth-campaign-records'

test('G05/G07 採用済の同一案件だけを管理者が照合し、費用の訂正は現行の帰属と会計を待つ',async()=>{
  const s=await scenario()
  for(const user of [sales,reviewer]){
    const view=await s.open(user)
    assert.ok(view.state==='adopted'&&view.observation===null&&!('measurement' in view))
  }
  assert.deepEqual(Object.values(s.reads),[0,0,0,0,0])
  const current=await s.open()
  assert.ok(current.state==='adopted'&&current.measurement==='observed'&&current.observation)
  assert.deepEqual(current.observation.values,{grossProfitJpy:733,acquisitionJpy:120,contributionJpy:613})
  assert.deepEqual([current.observation.visits,current.observation.discussions,current.observation.accounting?.caseMinutes],[2,1,30])
  assert.deepEqual(Object.values(s.reads),[1,1,1,1,1])
  s.price.replace({...s.conditions,paidMediaJpy:150})
  s.additional.jpy=150
  assert.equal((await s.open()).state,'hold')
  s.conversion.costRevision=2
  assert.equal((await s.open()).state,'hold')
  s.signed.conversion.media.costRevision=2
  assert.equal((await s.open()).state,'hold')
  s.accountingEntry.jpy=150
  const corrected=await s.open()
  assert.ok(corrected.state==='adopted'&&corrected.measurement==='observed')
  assert.deepEqual(corrected.observation?.values,{grossProfitJpy:733,acquisitionJpy:170,contributionJpy:563})
  s.unchanged()
})

test('K01/G07 差戻した初稿は原価内、改稿は追加費。実費不明と確認済みの0円を区別する',async()=>{
  const s=await scenario(true)
  const usage=await s.usage()
  assert.ok(usage.state==='confirmed'&&usage.drafts===2&&usage.amountJpy===20&&!usage.canSpend)
  assert.equal((await s.usage(sales)).state,'hold')
  assert.equal((await s.usage(reviewer)).state,'hold')
  assert.deepEqual(Object.values(s.reads),[0,0,0,0,0])
  const current=await s.open()
  assert.ok(current.state==='adopted'&&current.measurement==='observed')
  assert.deepEqual(current.observation?.values,{grossProfitJpy:733,acquisitionJpy:112,contributionJpy:621})
  const [first,last]=s.entries
  s.entries.pop()
  assert.equal((await s.open()).state,'hold')
  s.entries.push(last)
  last.expense.amountJpy=null
  assert.equal((await s.usage()).state,'hold')
  assert.equal((await s.open()).state,'hold')
  s.lines[1].jpy=last.expense.amountJpy=0
  s.price.replace({...s.conditions,modelJpy:8})
  s.conversion.costRevision=s.signed.conversion.media.costRevision=2
  const free=await s.open()
  assert.ok(free.state==='adopted'&&free.observation?.values?.contributionJpy===633)
  s.creative.drafts[1].evidenceId=s.signed.creative.drafts[1].evidenceId=last.expense.evidenceId=first.expense.evidenceId
  assert.equal((await s.open()).state,'hold')
  s.unchanged()
})

test('G05/G07 未観測は未確認。別媒体・旧版・同期間でない記録・取得中の取消で効果を出さない',async()=>{
  const s=await scenario()
  const {media}=s.records
  s.records.media=async()=>null
  const missing=await s.open()
  assert.ok(missing.state==='adopted'&&missing.measurement==='hold'&&missing.observation===null)
  s.records.media=media
  s.conversion.costRevision=null
  const partial=await s.open()
  assert.ok(partial.state==='adopted'&&partial.measurement==='hold'&&partial.observation?.values===null)
  assert.equal(s.reads.charges,0)
  s.conversion.costRevision=1
  const original=s.channel.execution
  for(const change of [{medium:'other'},{adoptedVersion:3},{directorId:id(950)},{observedAt:original.observedAt+1}]){
    s.channel.execution={...original,...change}
    assert.equal((await s.open()).state,'hold')
  }
  assert.equal(s.reads.charges,0)
  s.channel.execution=original
  const withdrawn=new AbortController()
  s.channel.invalidated=withdrawn.signal
  s.records.accounting.signedConversion=async()=>{withdrawn.abort();return s.signed}
  assert.equal((await s.open()).state,'hold')
  s.channel.invalidated=new AbortController().signal
  const prior=s.reads.media
  s.live.decision='stopped'
  assert.equal((await s.open()).state,'hold')
  assert.equal(s.reads.media,prior)
  s.unchanged()
})

test('G05/G07/K08 掲載時の独立許可から同一媒体版の受注と費用訂正までを案件管理者が再読する',async()=>{
  const s=await scenario(true)
  const {read,count,issue,approval,signedStamp,livePermission}=s.placement()
  const held={state:'hold',canApprove:false,canSpend:false,canOrder:false,canPublish:false,canContact:false,
    observation:null,costs:null}
  for(const user of [sales,reviewer])assert.deepEqual(await read(user),held)
  assert.equal(count(),0)
  // Adoption and current approval cannot supply a missing historic link.
  assert.deepEqual(await read(),held)
  issue()
  approval.approvedAt++
  assert.deepEqual(await read(),held)
  approval.approvedAt--
  approval.revision++
  assert.deepEqual(await read(),held)
  approval.revision--
  assert.equal(s.reads.link,0)
  signedStamp.mediaRevision++
  assert.deepEqual(await read(),held)
  signedStamp.mediaRevision--
  const measured=await read()
  assert.ok(measured.state==='matched'&&!measured.canPublish&&!measured.canApprove&&!measured.canSpend)
  const {visits,discussions,accounting,values}=measured.observation
  assert.deepEqual([visits,discussions,accounting?.bookedJpy,values?.contributionJpy],[2,1,2533,621])
  assert.deepEqual(measured.costs,{productionJpy:20,additionalProductionJpy:12,mediaJpy:100,additionalMediaJpy:100})
  assert.doesNotMatch(JSON.stringify(measured),/approvalId|permissionId|evidenceId|requestId|adoptedSeal|text/)
  const {unavailable,pending,corrected}=await correctExpenses(s,read)
  assert.deepEqual(unavailable,held)
  assert.deepEqual(pending,held)
  assert.ok(corrected.state==='matched'&&corrected.observation.values?.contributionJpy===583)
  assert.deepEqual(corrected.costs,{productionJpy:8,additionalProductionJpy:0,mediaJpy:150,additionalMediaJpy:150})
  s.records.accounting.signedConversion=async()=>{livePermission.abort();return s.signed}
  assert.deepEqual(await read(),held)
  s.unchanged()
})

test('掲載承認の任命停止後は掲載許可の突合を保留し、観測済みの広告費を消さない',async()=>{
  const s=await scenario(true)
  const {read,issue,liveAppointment}=s.placement()
  issue()
  const observed=await s.open()
  assert.ok(observed.state==='adopted'&&observed.observation?.values)
  const report=await read()
  assert.ok(report.state==='matched'&&report.costs.mediaJpy===100)
  liveAppointment.abort()
  const held=await read()
  assert.deepEqual([held.state,held.observation,held.costs,held.canSpend,held.canPublish],['hold',null,null,false,false])
  assert.deepEqual(await s.open(),observed)
  s.unchanged()
})

test('K05 | 当時の任命原本が費用照会中に失効したら掲載照合だけ保留し、当時の観測を維持',async()=>{
  const s=await scenario(true)
  const {read,issue,historical}=s.placement()
  issue()
  const observed=await s.open()
  assert.ok(observed.state==='adopted'&&observed.observation?.values)
  s.records.accounting.signedConversion=async()=>{historical.stop.abort();return s.signed}
  const held=await read()
  assert.ok(historical.stop.signal.aborted)
  assert.deepEqual([held.state,held.observation,held.costs,held.canPublish,held.canSpend],['hold',null,null,false,false])
  assert.deepEqual(await s.open(),observed)
  s.unchanged()
})
