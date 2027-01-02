import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { arrivalMessage, canAnswer, compareDay, deliveryMetrics, elapsed, foldedSummary, forecastDeadline, japanTime, noticeLabel } from '../src/lib/handoffs/domain'
import { loadCustomerDateSummaries, loadHandoffSummaries, readHandoffDetails } from '../src/lib/handoffs/load'
import { estimateDelivery, reminderCandidate, responseMinutes, type DeliveryPlan, type ReviewPolicy } from '../src/lib/handoffs/timing'
import type { HandoffDetails, HandoffSummary, Notice } from '../src/lib/handoffs/types'

const summary: HandoffSummary = {
  desiredOn:'2027-01-19', firstForecastOn:'2027-01-20', originalOn:'2027-01-22', agreedOn:'2027-01-24',
  etaFrom:'2027-01-22', etaOn:'2027-01-24', actualOn:null, proposedOn:null, updatedAt:'2027-01-11T10:00:00Z',
  nextUpdateAt:'2027-01-12T08:00:00Z', risk:false, openCount:0, next:null, planCount:2,receivedCount:1, partial:true,
}

test('delivery · the original promise, most recent agreement, estimate and receipt have independent meanings',()=>{
  const current = arrivalMessage(summary,Date.parse('2027-01-11T10:00Z'))
  assert.equal(current.value,'2027/01/22 〜 2027/01/24')
  assert.equal(current.title,'残りの到着見込み')
  assert.equal(compareDay(summary.etaOn,summary.originalOn,'当初の約束'),'当初の約束より2日遅い')
  assert.equal(compareDay(summary.etaOn,summary.agreedOn,'合意日'),'合意日どおり')
  assert.equal(compareDay(summary.etaOn,null,'未確認'),'')
  assert.equal(arrivalMessage(summary,Date.parse('2027-01-12T08:00Z')).stale,true)
  assert.equal(arrivalMessage({...summary,etaOn:null},0).value,'未確認')
  assert.equal(japanTime('2027-01-11T18:10:00Z'),'2027/01/12 03:10')
  assert.equal(japanTime(null),'未記録')
  assert.equal(deliveryMetrics([summary]).original.fraction,null)
  const delivered = {...summary,actualOn:'2027-01-23'}
  const original = {...delivered,planCount:0,receivedCount:0,partial:false}
  assert.equal(arrivalMessage(original,0).title,'到着日')
  assert.equal(foldedSummary(original,false).detail,'到着日 2027/01/23')
  assert.equal(arrivalMessage(delivered,0).title,'全数の受領日')
  const alternate = {...summary,actualOn:'2027-01-24',etaOn:null,originalOn:null}
  assert.deepEqual(deliveryMetrics([summary,delivered,alternate]),{
    original:{count:1,hit:0,fraction:0},latest:{count:2,hit:2,fraction:1},meanAbsoluteErrorDays:1,forecastCount:1,
  })
})

test('delivery · only a live proposal in the correct customer projection can be answered',()=>{
  const dateId = randomUUID()
  const at='2027-01-05T01:10Z', nextAt='2027-01-14T02:30Z'
  const record: HandoffDetails = {
    audience:'customer',summary:{...summary,proposedOn:'2027-01-25'}, dateId, readonly:false,
    dates:[{id:dateId,kind:'propose',day:'2027-01-25',from:null,reason:'日程のご相談',at,basis:'schedule',nextAt}],
    moreDates:false,tasks:[],recent:[],notices:[],scopes:[],staff:[],
  }
  const now=Date.parse(at)
  assert.doesNotMatch(foldedSummary({...summary,proposedOn:null},false).base,/回答/)
  assert.equal(foldedSummary(record.summary,false).badge,'要回答')
  assert.match(foldedSummary(record.summary,false).detail,/2027\/01\/25/)
  assert.equal(foldedSummary({...summary,risk:true},false).badge,'日程を確認')
  const work = {id:randomUUID(),party:'us' as const,owner:null,action:'図面を照合する',priority:3,dueAt:nextAt}
  assert.equal(foldedSummary({...summary,next:work,openCount:1},true).badge,'担当未定')
  assert.equal(foldedSummary({...summary,next:{...work,priority:1},openCount:1},true).badge,'期限超過')
  assert.equal(canAnswer(record,now),true)
  for (const changed of [{readonly:true},{dateId:randomUUID()},{summary},{dates:[]}]) {
    assert.equal(canAnswer({...record,...changed},now),false)
  }
  assert.equal(canAnswer(record,Date.parse(nextAt)),false)
  assert.equal(canAnswer({...record,audience:'staff'},now),false)
  assert.equal(readHandoffDetails(record,'staff'),null)
  assert.equal(readHandoffDetails({...record,dates:[{...record.dates[0],evidence:'internal'}]},'customer'),null)
  assert.equal(readHandoffDetails({...record,staff:[{name:'private'}]},'customer'),null)
  assert.equal(readHandoffDetails({...record,lastChat:{client:at}},'customer'),null)
  for(const lastChat of [{operator:at},{client:'yesterday'},null,[]]){
    assert.equal(readHandoffDetails({...record,audience:'staff',lastChat},'staff'),null)
  }
  assert.equal(readHandoffDetails({...record,summary:{...summary,openCount:1}},'customer'),null)
  assert.deepEqual(readHandoffDetails({...record,privateMetadata:'internal'},'customer'),record)
  const publication={id:dateId,day:summary.etaOn,from:summary.etaFrom,beforeFrom:null,beforeOn:null,
    at,nextAt:summary.nextUpdateAt,basis:'production',reason:'出荷週の見直し'}
  assert.deepEqual(readHandoffDetails({...record,publication},'customer')?.publication,publication)
  assert.equal(readHandoffDetails({...record,publication:{...publication,evidence:'private'}},'customer'),null)
  assert.equal(readHandoffDetails({...record,publication:{...publication,day:'2027-04-01'}},'customer'),null)
  assert.equal(readHandoffDetails({...record,unresolvedParties:['client']},'customer'),null)

})

test('list · one call per 200 distinct deal IDs, exact scopes, missing and partial failures are visible',async()=>{
  type Reader = Parameters<typeof loadHandoffSummaries>[0]
  const ids=Array.from({length:201},()=>randomUUID())
  let calls=0
  const db = {rpc:async(name:string,{p_deal_ids}:{p_deal_ids:string[]})=>{
    calls++
    assert.equal(name,'phase1_handoff_summaries')
    assert.ok(p_deal_ids.length<=200)
    return {data:Object.fromEntries(p_deal_ids.map(id=>[id,summary]))}
  }} as unknown as Reader
  assert.deepEqual(await loadHandoffSummaries(db,[]),{rows:{},error:null})
  const batch=await loadHandoffSummaries(db,[...ids,ids[0]])
  assert.equal(calls,2)
  assert.equal(batch.error,null)
  assert.equal(Object.keys(batch.rows).length,201)
  const unrelated=randomUUID()
  const partial={rpc:async(_:string,{p_deal_ids}:{p_deal_ids:string[]})=>{
    if (p_deal_ids.length===1) throw Error('offline')
    return {data:{[ids[0]]:summary,[ids[1]]:{...summary,planCount:-1},[unrelated]:summary}}
  }} as unknown as Reader
  const result=await loadHandoffSummaries(partial,[...ids,'invalid-id'])
  assert.ok(result.error)
  assert.deepEqual(result.rows,{[ids[0]]:summary})
  const publicDb = {rpc:async(name:string)=>{
    assert.equal(name,'phase1_customer_dates')
    return {data:{[ids[0]]:{...summary,internal:'private'}}}
  }} as unknown as Reader
  assert.deepEqual(await loadCustomerDateSummaries(publicDb,[ids[0]]),{rows:{[ids[0]]:summary},error:null})
})

test('timing · parallel prerequisites, cutoff, Japan closures, weekends and required inspection',()=>{
  const plan: DeliveryPlan = {
    production:'2027-01-05',quality:'2027-01-06',papers:'2027-01-07',food:'required',precheck:'2027-01-07',inspection:'2027-01-12',
    departures:[
      {cutoff:'2027-01-06',leaves:'2027-01-06',arrives:'2027-01-07'},
      {cutoff:'2027-01-07',leaves:'2027-01-07',arrives:'2027-01-08'},
      {cutoff:'2027-01-12',leaves:'2027-01-13',arrives:'2027-01-14'},
    ],clearance:2,domestic:1,closures:['2027-01-11'],calendarChecked:true,target:'2027-01-15',
  }
  const result=estimateDelivery(plan)
  assert.ok(!('error' in result))
  assert.equal(result.ready,'2027-01-07')
  assert.equal(result.cutoff,'2027-01-07')
  assert.equal(result.release,'2027-01-14')
  assert.equal(result.delivery,'2027-01-15')
  assert.equal(result.latestCutoff,'2027-01-07')
  const noFood=estimateDelivery({...plan,food:'not_required',departures:[plan.departures[1]]})
  assert.ok(!('error' in noFood))
  assert.equal(noFood.release,'2027-01-13')
  assert.equal(noFood.delivery,'2027-01-14')
  for (const changes of [{calendarChecked:false},{quality:''},{inspection:''},{papers:'2027-02-30'},{domestic:NaN},
    {clearance:1.5},{closures:['unknown']},{departures:[]},{production:'2027-01-13'}]) {
    assert.ok('error' in estimateDelivery({...plan,...changes}))
  }
  assert.ok('error' in estimateDelivery({...plan,food:'unknown'}))
  assert.ok('error' in estimateDelivery({...plan,food:'not_required',clearance:1,
    departures:[{...plan.departures[1],arrives:'9999-12-31'}]}))
  assert.ok('error' in estimateDelivery({...plan,target:'2027-02-30'}))
})

test('follow-up · elapsed and office minutes are independent, unknown calendars stay unknown',()=>{
  const policy:ReviewPolicy={opens:9*60,closes:18*60,closures:['2027-01-11'],warningMinutes:180,minGapMinutes:60}
  const task={openedAt:'2027-01-08T17:00+09:00',respondedAt:'2027-01-12T10:00+09:00',closedAt:'2027-01-12T12:00+09:00'}
  assert.equal(responseMinutes(task,0,policy),120)
  assert.equal(responseMinutes(task,0,null),null)
  assert.equal(responseMinutes({...task,respondedAt:null},Date.parse('2027-01-11T19:00+09:00'),policy),60)
  assert.deepEqual(elapsed(task,0),{first:5340,held:5460})
})

test('follow-up · only eligible candidates, no repeat on reply, inactive target or unknown delivery',()=>{
  const task={id:randomUUID(),dueAt:'2027-01-12T11:00+09:00',respondedAt:null,closedAt:null,blocked:false}
  const notice:Notice={id:randomUUID(),kind:'task',party:'client',at:'2027-01-08T14:00+09:00',status:'accepted',confirmedAt:null,supersededAt:null}
  const policy:ReviewPolicy={opens:540,closes:1080,closures:['2027-01-11'],warningMinutes:180,minGapMinutes:60}
  const context={now:Date.parse('2027-01-12T10:00+09:00'),lastSentAt:Date.parse(notice.at),policy,recipientVerified:true,usedKeys:new Set<string>()}
  const due=reminderCandidate(task,notice,context)
  assert.equal(due?.stage,'today')
  assert.equal(reminderCandidate(task,notice,{...context,usedKeys:new Set([due!.key])}),null)
  assert.equal(reminderCandidate(task,notice,{...context,now:Date.parse('2027-01-12T12:00+09:00')})?.stage,'overdue')
  assert.equal(reminderCandidate(task,notice,{...context,lastSentAt:context.now-1000}),null)
  assert.equal(reminderCandidate(task,notice,{...context,recipientVerified:false}),null)
  assert.equal(reminderCandidate(task,notice,{...context,policy:null}),null)
  assert.equal(reminderCandidate({...task,respondedAt:notice.at},notice,context),null)
  assert.equal(reminderCandidate({...task,blocked:true},notice,context),null)
  assert.equal(reminderCandidate(task,{...notice,supersededAt:notice.at},context),null)
  for (const status of ['draft','unknown','rejected'] as const) {
    assert.equal(reminderCandidate(task,{...notice,status},context),null)
  }
  for (const date of ['2027-01-12T21:00','2027-01-11T11:00','2027-01-09T12:00']) {
    assert.equal(reminderCandidate({...task,dueAt:notice.at},notice,{...context,now:Date.parse(date+'+09:00')}),null)
  }
  assert.equal(noticeLabel(notice),'送信受付・相手の確認は未記録')
  assert.equal(noticeLabel({...notice,status:'draft'}),'未送信')
  assert.equal(noticeLabel({...notice,status:'unknown'}),'送信結果不明・再送保留')
  assert.equal(noticeLabel({...notice,status:'rejected'}),'送信失敗')
})

test('folded ETAs expire at the review deadline or Japanese midnight without inventing a new promise',()=>{
  const then=Date.parse('2027-01-12T08:00:00Z')
  assert.equal(forecastDeadline(summary),then)
  assert.match(foldedSummary(summary,false,then-1).detail,/残りの到着見込み 2027\/01\/22 〜 2027\/01\/24/)
  assert.match(foldedSummary(summary,false,then).detail,/前回の見込み・再確認が必要/)
  assert.equal(forecastDeadline({...summary,nextUpdateAt:null}),Date.parse('2027-01-24T15:00:00Z'))
  assert.equal(forecastDeadline({...summary,actualOn:'2027-01-24'}),null)
  assert.match(foldedSummary({...summary,etaOn:null},false,then-1).detail,/未確認 ・ 次回更新予定 2027\/01\/12 17:00/)
  assert.doesNotMatch(foldedSummary({...summary,etaOn:null},false,then).detail,/次回更新予定/)
  assert.match(foldedSummary({...summary,proposedOn:'2027-01-26'},false,then).detail,/2027\/01\/26 ・ 前回の見込み/)
  assert.equal(foldedSummary(undefined,false,then).detail,'')
})
