import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { readFile } from 'node:fs/promises'
import { buyer, cupOffer } from './fixtures/standard-cup'
import { balance, plan, arrival } from './fixtures/finance-warehouse'
import { assumedPlan, declaration, declaredPlan, dispatch, now, observed, sampleAuthority, sampleForecast,
  shipped } from './fixtures/finance-usage'
import { estimateUsage, type UsageStatement } from '../src/lib/finance/usage'
import { forecastReplenishment } from '../src/lib/finance/warehouse'
import { recordSuggestion, withdrawEstimate } from './fixtures/finance-stock'

const permit=sampleAuthority(declaration)
const reported=(s:UsageStatement)=>estimateUsage(buyer,cupOffer,balance,declaredPlan,s,sampleAuthority(s),now)
function unknown(value:ReturnType<typeof estimateUsage>){
  assert.equal(value.state,'unknown')
  assert.deepEqual([value.confidence,value.stockoutOn,value.reorderBy,value.quantity],['unknown',null,null,null])
  assert.ok(!('projection' in value))
}

test('販売記録、申告、出庫推定を分離し、同じ出庫を実消費に入れず、申告値の月割りは最後まで丸めない',()=>{
  const actual=sampleForecast('pos')
  const entered=sampleForecast(declaration)
  const proxy=sampleForecast('dispatch')
  assert.equal(actual.state,'forecast')
  assert.equal(entered.state,'forecast')
  assert.equal(proxy.state,'forecast')
  assert.deepEqual([actual.confidence,actual.action,actual.projection.total],['observed','propose',70])
  assert.deepEqual([entered.confidence,entered.action,entered.projection.total],['reported','review',300])
  assert.deepEqual([proxy.confidence,proxy.action,proxy.projection.total],['proxy','review',84])
  assert.equal(proxy.stockoutOn,'2027-01-11')
  assert.deepEqual([entered.stockoutOn,entered.reorderBy,entered.quantity],['2027-01-13','2027-01-05',100])
  assert.equal(reported({...declaration,period:'day',quantity:10}).stockoutOn,entered.stockoutOn)
  assert.equal(reported({...declaration,quantity:300000001,scale:1000000}).stockoutOn,'2027-01-12')
  assert.equal(reported({...declaration,quantity:299999999,scale:1000000}).stockoutOn,'2027-01-13')
  assert.throws(()=>forecastReplenishment(buyer,cupOffer,balance,
    {...plan,history:[{...plan.history[0],source:'declared'}]}),/消費実績/)
})

test('未入力、撤回、別会社・別拠点、旧版、根拠変更や期限切れでは保存した予測値を返さない',()=>{
  unknown(sampleForecast(null))
  const review=(a:typeof permit,time=now)=>estimateUsage(buyer,cupOffer,balance,declaredPlan,declaration,a,time)
  for(const patch of [{active:false},{purpose:'other' as 'replenishment'},{record:null},{allSitesPool:false},
    {actorId:'another'},{clientId:'other'},{itemId:'another'},{locationId:'other'},{packingRevision:'other'},
    {consentId:'other'},{consentRevision:2},{fromMs:now+1},{untilMs:now},
    {record:{...declaration,revision:2}},{record:{...declaration,quantity:200}}])unknown(review({...permit,...patch}))
  unknown(review(permit,now+86400000))
  for(const patch of [{quantity:0},{quantity:-1},{scale:0},{scale:3},{scale:10000000},{revision:0},
    {recordedAt:'2027-01-05T00:00:01Z'},{recordedAt:'2026-12-25T00:00:00Z'},{specRevision:'other'}])
    unknown(reported({...declaration,...patch}))
  unknown(estimateUsage(buyer,cupOffer,balance,{...declaredPlan,consentActive:false},declaration,permit,now))
  unknown(estimateUsage(buyer,cupOffer,balance,{...declaredPlan,history:plan.history},declaration,permit,now))
  unknown(estimateUsage(buyer,cupOffer,balance,plan,observed,sampleAuthority(null,observed),now))
  unknown(estimateUsage(buyer,cupOffer,balance,{...plan,history:[{...plan.history[0],quantity:71}]},
    observed,sampleAuthority(observed,observed),now))
})

test('出庫の仮定・期間・原記録・返品や移動の除外が不明なら推定しない',()=>{
  for(const patch of [{complete:false},{transfersExcluded:false},{returnsExcluded:false},{assumption:null},
    {ids:['unknown']},{ids:[]},{quantity:80},{through:'2027-01-03'},{from:'2027-01-04'}]){
    const changed={...dispatch,...patch} as unknown as typeof dispatch
    unknown(estimateUsage(buyer,cupOffer,shipped,assumedPlan,changed,sampleAuthority(changed,dispatch),now))
  }
  unknown(estimateUsage(buyer,cupOffer,balance,assumedPlan,dispatch,sampleAuthority(dispatch,dispatch),now))
  unknown(estimateUsage(buyer,cupOffer,shipped,plan,dispatch,sampleAuthority(dispatch,dispatch),now))
})

test('全拠点の使用量で入荷予定を更新し、遅延が続いても同じ不足の案内を重複させない',async()=>{
  const db=new PGlite()
  try{
    await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
    const forecast=(revision:number,eta:string)=>{
      const result=estimateUsage(buyer,cupOffer,balance,{...declaredPlan,revision,arrivals:[{...arrival,eta}]},
        declaration,permit,now)
      assert.equal(result.state,'forecast')
      return result.projection
    }
    const expected=forecast(1,'2027-01-10')
    assert.equal(expected.stockoutOn,null)
    assert.equal((await recordSuggestion(db,buyer,expected)).opened,false)
    const delayed=forecast(2,'2027-01-15')
    const pair=await Promise.all([recordSuggestion(db,buyer,delayed),recordSuggestion(db,buyer,delayed)])
    assert.equal(pair.filter(s=>s.opened).length,1)
    assert.deepEqual([delayed.stockoutOn,delayed.reorderBy,delayed.quantity,delayed.action],
      ['2027-01-13','2027-01-05',50,'review'])
    const later=forecast(3,'2027-01-20')
    assert.ok(later.quantity>delayed.quantity)
    assert.equal((await recordSuggestion(db,buyer,later)).opened,false)
    await assert.rejects(recordSuggestion(db,buyer,delayed),/最新版/)
    await assert.rejects(recordSuggestion(db,buyer,later,true),/最新の提案/)
    assert.equal((await recordSuggestion(db,buyer,forecast(4,'2027-01-10'))).action,'watch')
    const latest=forecast(5,'2027-01-16')
    assert.equal((await recordSuggestion(db,buyer,latest)).opened,true)
    const latestPlan={...declaredPlan,revision:5}
    const withdrawn={...permit,record:null}
    await assert.rejects(withdrawEstimate(db,buyer,latestPlan,permit),/現在の利用停止/)
    await assert.rejects(withdrawEstimate(db,buyer,declaredPlan,withdrawn),/最新の提案/)
    await assert.rejects(withdrawEstimate(db,{...buyer,actorId:'foreign'},latestPlan,withdrawn),/現在の利用停止/)
    await withdrawEstimate(db,buyer,latestPlan,withdrawn)
    await withdrawEstimate(db,buyer,latestPlan,withdrawn)
    await assert.rejects(recordSuggestion(db,buyer,latest),/利用停止/)
    assert.deepEqual((await db.query('select projection,blocked_through from finance_exercise.suggestion')).rows,
      [{projection:null,blocked_through:5}])
  } finally {await db.close()}
})
