import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { ForecastTrial } from '../src/components/handoffs/forecast-trial'
import { receiptVariance, trialDelivery, type ForecastPlan } from '../src/lib/handoffs/forecast'

const today = '2027-01-04'
const plan: ForecastPlan = {
  production:'2027-01-05', quality:'2027-01-06', papers:'2027-01-07',
  food:'required', precheck:'2027-01-07', filing:'required', filed:'2027-01-08', inspection:'2027-01-12',
  departures:[
    {cutoff:'2027-01-06',leaves:'2027-01-06',arrives:'2027-01-07'},
    {cutoff:'2027-01-07',leaves:'2027-01-07',arrives:'2027-01-08'},
    {cutoff:'2027-01-12',leaves:'2027-01-13',arrives:'2027-01-14'},
  ],
  clearance:'1-2', domestic:'0〜1', closures:['2027-01-11'], verifiedOn:today,
  factoryDays:'1-2', factoryClosures:['2027-01-06'], target:'2027-01-15',
}
function success(changes: Partial<ForecastPlan> = {}, asOf = today) {
  const trial = trialDelivery({...plan,...changes},asOf)
  if ('error' in trial) assert.fail(trial.error)
  return trial
}
function fail(changes: Partial<ForecastPlan>, pattern = /./, asOf = today) {
  const trial = trialDelivery({...plan,...changes},asOf)
  if (!('error' in trial)) assert.fail('Expected an explicit unknown / error')
  assert.match(trial.error,pattern)
  assert.equal('selected' in trial,false)
}
const trip = (date: string) => ({ cutoff:date, leaves:date, arrives:date })

test('forecast · parallel food filing, transport and paperwork meet at clearance, no automatic commitment',()=>{
  const original = structuredClone(plan)
  const t = success()
  assert.equal(t.ready,'2027-01-07')
  assert.equal(t.selected.number,2)
  assert.match(t.excluded[0],/準備/)
  assert.deepEqual(t.selected.waitingFor,['食品届の審査'])
  assert.equal(t.selected.gate,'2027-01-12')
  assert.equal(t.selected.releaseFrom,'2027-01-13')
  assert.equal(t.selected.release,'2027-01-14')
  assert.equal(t.selected.from,'2027-01-13')
  assert.equal(t.selected.day,'2027-01-15')
  assert.equal(t.latestCutoff,'2027-01-07')
  assert.match(t.evidence,/食品届 2027-01-08 審査 2027-01-12/)
  assert.match(t.evidence,/到着 2027-01-13〜2027-01-15/)
  assert.match(t.evidence,/製造開始期限 2027-01-04/)
  assert.doesNotMatch(t.evidence,/合意|承認|許可済/)
  assert.deepEqual(plan,original)
})

test('forecast · pre-dispatch assessment and import filing are fully independent',()=>{
  const filingOnly = success({food:'not_required',precheck:'',departures:[plan.departures[0]]})
  assert.equal(filingOnly.ready,'2027-01-06')
  assert.equal(filingOnly.selected.release,'2027-01-14')
  const checksOnly = success({filing:'not_required',filed:'',inspection:''})
  assert.equal(checksOnly.selected.gate,'2027-01-08')
  assert.equal(checksOnly.selected.releaseFrom,'2027-01-12')
  assert.equal(checksOnly.selected.day,'2027-01-14')
  assert.match(checksOnly.evidence,/食品届不要/)
  assert.doesNotMatch(checksOnly.evidence,/審査/)
  const papers = success({papers:'2027-01-15'})
  assert.deepEqual(papers.selected.waitingFor,['輸入書類'])
  assert.equal(papers.selected.from,'2027-01-18')
  assert.equal(papers.latestCutoff,null)
  assert.equal(papers.latestStart,null)
})

test('forecast · earliest final day and latest viable cutoff describe different choices, never a blended range',()=>{
  const result = success({target:'2027-01-19',departures:[plan.departures[2],plan.departures[1]]})
  assert.equal(result.selected.number,2)
  assert.equal(result.selected.cutoff,'2027-01-07')
  assert.equal(result.selected.day,'2027-01-15')
  assert.equal(result.latestCutoff,'2027-01-12')
  assert.equal(result.latestStart,'2027-01-08')
  assert.equal(result.daysToStart,4)
  assert.doesNotMatch(result.evidence,/日本着 2027-01-14/)
  assert.equal(success({target:'2027-01-14'}).latestCutoff,null)
})

test('forecast · explicitly switching the displayed departure also changes the private evidence, only for eligible choices',()=>{
  const chosen = trialDelivery(plan,today,3)
  if ('error' in chosen) assert.fail(chosen.error)
  assert.equal(chosen.selected.number,3)
  assert.equal(chosen.selected.from,'2027-01-15')
  assert.equal(chosen.selected.day,'2027-01-19')
  assert.match(chosen.evidence,/日本着 2027-01-14/)
  assert.match(chosen.evidence,/到着 2027-01-15〜2027-01-19/)
  assert.doesNotMatch(chosen.evidence,/日本着 2027-01-08/)
  for (const id of [1,4]) assert.ok('error' in trialDelivery(plan,today,id))
})

test('forecast · factory lead time uses the upper bound, its own holidays and a signed calendar-day deadline',()=>{
  assert.equal(success().latestStart,today)
  assert.equal(success().daysToStart,0)
  assert.equal(success({factoryClosures:[]}).latestStart,'2027-01-05')
  const cutoff = '2027-01-07'
  const late = success({verifiedOn:cutoff},cutoff)
  assert.equal(late.latestStart,today)
  assert.equal(late.daysToStart,-3)
  assert.match(late.excluded[0],/締切済み/)
  const closed = success({factoryDays:'0',departures:[trip('2027-01-10')]})
  assert.equal(closed.latestStart,'2027-01-08')
  assert.equal(success({factoryDays:''}).daysToStart,null)
  assert.equal(success({target:null}).latestStart,null)
  assert.equal(success({target:'2026-12-31'}).latestCutoff,null)
})

test('forecast · verified same-day, weekend rollover, year boundary and leap day',()=>{
  const same = (date: string, extra: Partial<ForecastPlan> = {}) => success({
    production:date,quality:date,food:'not_required',papers:date,filing:'not_required',departures:[trip(date)],
    clearance:'0',domestic:'0',verifiedOn:date,target:date,factoryDays:'0',...extra,
  },date)
  const leap = same('2028-02-29')
  assert.equal(leap.selected.day,'2028-02-29')
  assert.equal(leap.selected.from,leap.selected.day)
  assert.equal(leap.daysToStart,0)
  assert.equal(same('2027-01-09').selected.day,'2027-01-12')
  assert.equal(same('2027-12-31',{clearance:'1',closures:['2028-01-03']}).selected.day,'2028-01-04')
  assert.equal(same('2027-01-08',{domestic:'0～1'}).selected.day,'2027-01-12')
  assert.equal(same('9999-12-31').selected.day,'9999-12-31')
  assert.equal(same('9999-12-30',{clearance:'1'}).selected.day,'9999-12-31')
  fail({departures:[trip('9999-12-31')],clearance:'0',domestic:'0',closures:['9999-12-31']},/範囲/)
  fail({departures:[trip('9999-12-30')],clearance:'0',domestic:'2'},/範囲/)
  const first = '0001-01-01'
  fail({production:first,quality:first,papers:first,food:'not_required',filing:'not_required',departures:[trip(first)],
    clearance:'0',domestic:'0',verifiedOn:first,target:first,factoryDays:'1'},/製造開始日/,first)
})

test('forecast · missing, expired or stale inputs yield no date',()=>{
  fail({verifiedOn:null},/確認/)
  fail({},/本日/,'2027-01-05')
  fail({verifiedOn:'2027-01-13'},/締切済み/,'2027-01-13')
  fail({departures:[plan.departures[0]]},/間に合いません/)
  for (const partial of [
    {production:''},{quality:''},{papers:''},{food:'unknown'},{filing:'unknown'},{precheck:''},{filed:''},
    {inspection:''},{departures:[]},{clearance:''},{domestic:'   '},{closures:['未定']},
  ] satisfies Partial<ForecastPlan>[]) fail(partial)
})

test('forecast · partial dates, reversed milestones, impossible years and fabricated business days are rejected',()=>{
  for (const partial of [
    {quality:'2027-01-04'},{filed:'2027-01-13'},{inspection:'2027-02-29'},{target:'2027-02-30'},
    {departures:[{...plan.departures[1],leaves:'2027-01-06'}]},
    {departures:[{...plan.departures[1],arrives:'2027-01-06'}]},
    {departures:[trip('9999-12-31')]},{target:'0000-01-01'},{factoryClosures:['2027-13-03']},
  ]) fail(partial)
  for (const text of ['1.5','-1','2-1','1-','01/03','366','1e2','　']) {
    fail({clearance:text})
    fail({domestic:text})
    if (text.trim()) fail({factoryDays:text})
  }
})

test('forecast · missing receipts stay unknown and completed dates compare to the whole interval',()=>{
  const dates = {etaFrom:'2027-01-13',etaOn:'2027-01-15'}
  const deviation = (actualOn:string|null)=>receiptVariance({...dates,actualOn})
  assert.equal(deviation(null),null)
  assert.equal(deviation('2027-01-11'),-2)
  for (const date of ['2027-01-13','2027-01-14','2027-01-15']) assert.equal(deviation(date),0)
  assert.equal(deviation('2027-01-18'),3)
  assert.equal(receiptVariance({...dates,etaFrom:null,actualOn:'2027-01-14'}),-1)
  assert.equal(receiptVariance({...dates,etaOn:null,actualOn:'2027-01-14'}),null)
  assert.equal(receiptVariance({...dates,etaOn:'2027-01-12',actualOn:'2027-01-14'}),null)
})

test('forecast · the preview starts folded and unverified, with no named fields, submit, agreement or outgoing action',()=>{
  const render = (target:string|null) => renderToStaticMarkup(createElement(ForecastTrial,{
    target,label:'合意日',replace:false,apply:()=>assert.fail('must not transfer on render'),
  }))
  const markup = render(plan.target)
  assert.match(markup,/準備状況と便の予定から試算/)
  assert.match(markup,/製造の最遅開始日/)
  assert.equal(markup.match(/<option value="unknown" selected=""/g)?.length,2)
  assert.doesNotMatch(markup,/<form|type="submit"| name=|checked=|<details[^>]* open=|掲載|合意する|転記|href=/)
  assert.doesNotMatch(render(null),/製造の最遅開始日/)
})
