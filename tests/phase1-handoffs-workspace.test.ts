import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { loadCases, loadCaseWorkspace, type CaseListRow } from '../src/lib/process/cases'
import { caseView, compactTime, compareCases, defaultColumns, moveColumn, readColumns } from '../src/lib/handoffs/workspace'
import type { HandoffSummary } from '../src/lib/handoffs/types'
import { shippingPath, signalEvidence, contactReview, type ShippingSignal } from '../src/lib/handoffs/signals'
import { foldedSummary } from '../src/lib/handoffs/domain'
import { loadCustomerDateSummaries, loadHandoffSummaries } from '../src/lib/handoffs/load'

const self = randomUUID(), other = randomUUID()
const today = '2027-01-10', asOf = Date.parse(today+'T09:00+09:00')
const schedule: HandoffSummary = {
  desiredOn:'2027-01-24',firstForecastOn:'2027-01-20',originalOn:'2027-01-22',agreedOn:'2027-01-24',
  etaFrom:'2027-01-22',etaOn:'2027-01-24',actualOn:null,proposedOn:null,updatedAt:'2027-01-09T16:00Z',
  nextUpdateAt:'2027-01-15T06:00Z',risk:false,openCount:0,next:null,planCount:2,receivedCount:1,partial:true,
}
const task = {
  id:randomUUID(),owner:'Same name',ownerId:self,party:'us' as const,action:'Safety check',priority:0,dueAt:'2027-01-11T06:00Z',
}
const base = {
  id:randomUUID(),owner:'Same name',sales_user_id:other,financialHold:false,complete:false,stage:3,
  action:{step:4,party:'us',label:'Prior work',reason:'Stage 3'},last_activity_at:'2027-01-08T12:00Z',
  desired_delivery_date:schedule.desiredOn,delivery:{dueOn:'2027-01-13',transitDays:8},
} as CaseListRow
const view = (s: HandoffSummary | undefined, patch: Partial<CaseListRow> = {})=>caseView({...base,...patch},s,self,today,asOf)

test('case list · 100 synthetic deals share a single summary request and retain finance instructions',async()=>{
  const raw = Array.from({length:100},(_,i)=>({
    id:randomUUID(),deal_code:'T-'+i,simple_status:'quoting',process_stage:3,created_at:'2027-01-08T12:00Z',
    deal_products:[1,2].map(()=>({id:randomUUID(),deal_product_variants:[]})),deal_quotes:[],documents:[],
    rfq_requests:[],customer_confirmations:[],price_offers:[],order_agreements:[],deal_receipts:[],
    production_sample_rounds:[],inbound_shipments:[],deal_intakes:null,deal_shipments:null,deal_productions:null,
    desired_delivery_date:schedule.desiredOn,sales_user:{display_name:'Same name'},sales_user_id:other,
    client_document_packets:i%5===0 ? [{status:'active'}] : [],
  }))
  const c = { summaries:0,finance:0 }
  let omit=false
  const db = {
    from(table:string){assert.equal(table,'deals'); return this},
    select(){return this},is(){return this},order(){return this},range(){return this},
    returns(){return Promise.resolve({data:raw,count:raw.length,error:null})},
    async rpc(name:string,args:{p_deal_ids:string[]}) {
      if (name==='phase1_shared_finance') {
        c.finance++
        const ids=raw.filter(r=>r.client_document_packets.length).map(r=>r.id)
        assert.deepEqual(args.p_deal_ids,ids)
        if(omit)ids.pop()
        return {data:Object.fromEntries(ids.map(id=>[id,[{
          document_type:'quotation',status:'active',current_price:true,decision:'revision_requested',
        }]])),error:null}
      }
      assert.equal(name,'phase1_handoff_summaries')
      assert.deepEqual(args.p_deal_ids,raw.map(d=>d.id))
      c.summaries++
      return {data:Object.fromEntries(raw.map(d=>[d.id,schedule])),error:null}
    },
  } as unknown as Parameters<typeof loadCaseWorkspace>[0]
  const workspace = await loadCaseWorkspace(db)
  assert.equal(workspace.handoffError,null)
  assert.equal(Object.keys(workspace.handoffs).length,100)
  assert.equal(workspace.rows[0].action.label,'顧客の修正依頼を確認する')
  assert.equal(workspace.rows[0].financialHold,true)
  assert.equal(workspace.rows[1].financialHold,false)
  assert.equal(workspace.rows[1].productCount,2)
  assert.deepEqual(c,{summaries:1,finance:1})
  assert.deepEqual(await loadCases(db),workspace.rows)
  assert.deepEqual(c,{summaries:1,finance:2})
  assert.equal(workspace.rows.filter(r=>r.financialHold).length,20)
  omit=true
  await assert.rejects(loadCases(db),/共有済みの帳票/)
})

test('case list · safety, expired deadlines, payment checks and approvals precede routine work',()=>{
  const safety = view({...schedule,next:task,openCount:1},{financialHold:true})
  const late = view({...schedule,next:{...task,priority:1,dueAt:'2027-01-09T12:00Z'},openCount:1},{financialHold:true})
  const finance = view({...schedule,next:{...task,priority:5},openCount:1},{financialHold:true})
  const approval = view({...schedule,next:{...task,priority:2},openCount:1})
  const missing = view({...schedule,next:{...task,priority:3,owner:null,ownerId:null},openCount:1})
  const normal = view({...schedule,next:{...task,priority:5},openCount:1})
  assert.deepEqual([missing,normal,late,approval,finance,safety].sort((a,b)=>compareCases(a,b,'priority')),
    [safety,late,finance,approval,missing,normal])
  assert.equal(safety.assignedTask?.id,task.id)
  assert.equal(safety.mine,true)
  assert.equal(view(schedule).mine,false)
  assert.equal(missing.mine,false)
  assert.equal(missing.nextOwner,'担当未定')
  assert.equal(finance.assignedTask,null)
  assert.equal(finance.replyAt,task.dueAt)
  assert.equal(late.overdue,true)
  assert.equal(late.scheduleRisk,true)
  assert.equal(compareCases(late,safety,'reply')<0,true)
})

test('case list · a partial shipment never becomes a final arrival or another shipment’s legacy estimate',()=>{
  const eta = view(schedule)
  assert.equal(eta.arrivalText,'2027/01/22 〜 2027/01/24')
  assert.equal(eta.arrival.comparison,'合意日どおり')
  assert.equal(eta.originalDiff,2)
  assert.equal(eta.updatedAt,schedule.updatedAt)
  assert.equal(eta.scheduleRisk,false)
  assert.equal(view({...schedule,nextUpdateAt:'2027-01-09T16:00Z'}).arrival.kind,'stale')
  const incomplete = view({...schedule,etaFrom:null,etaOn:null},{complete:true})
  assert.equal(incomplete.complete,false)
  assert.equal(incomplete.nextLabel,'残りの便の受領を確認')
  assert.equal(incomplete.party,'us')
  assert.equal(view({...schedule,partial:false,receivedCount:0},{complete:true}).complete,false)
  assert.equal(incomplete.arrival.kind,'missing')
  assert.equal(incomplete.originalDiff,null)
  const completed = view({...schedule,partial:false,receivedCount:2,actualOn:'2027-01-23'},{complete:true})
  assert.equal(completed.arrival.kind,'actual')
  assert.equal(completed.etaFrom,null)
  assert.equal(completed.originalDiff,1)
  assert.equal(completed.complete,true)
  const legacy = view(undefined)
  assert.equal(legacy.arrival.date,'2027-01-21')
  assert.equal(legacy.handoff,undefined)
  assert.equal(compareCases(legacy,eta,'eta')<0,true)
  assert.equal(compareCases(legacy,eta,'updated')>0,true)
})

test('case list · column choices keep required work visible, date labels use Japan time',()=>{
  assert.deepEqual(readColumns('next.bad.eta.toString.next.change'),['next','eta','change'])
  assert.deepEqual(readColumns('next'),defaultColumns)
  assert.deepEqual(readColumns(null),defaultColumns)
  const keys = readColumns('next.eta.stage')
  assert.deepEqual(moveColumn(keys,'stage',-1),['next','stage','eta'])
  assert.deepEqual(moveColumn(keys,'next',-1),keys)
  assert.deepEqual(keys,['next','eta','stage'])
  assert.equal(compactTime('2026-12-31T15:01Z',today),'01/01 00:01')
  assert.equal(compactTime('2026-12-31T13:01Z',today),'2026/12/31 22:01')
  assert.equal(compactTime(null,today),'未記録')
})

test('shipment alerts · keep a single next owner and use only local evidence links',async()=>{
  const signal:ShippingSignal={
    code:'food_cleared',priority:0,party:'carrier',segment:'import',owner:'Import contact',dueOn:'2027-01-12',
    overdue:false,orderId:randomUUID(),orderNo:'PO-1',planId:randomUUID(),reference:'Internal shipment',
    lastReportAt:'2027-01-09T12:00Z',unit:'個',accepted:0,held:0,quantity:100,version:2,
  }
  const state={...schedule,signals:[signal],signalCount:2}
  const item=view(state,{financialHold:true})
  assert.equal(item.party,'carrier')
  assert.equal(item.priority,0)
  assert.equal(item.open,2)
  assert.equal(item.nextOwner,'Import contact')
  assert.equal(item.nextLabel,'食品届出の審査結果を確認')
  assert.equal(item.replyAt,null)
  assert.equal(item.signal?.dueOn,signal.dueOn)
  assert.equal(foldedSummary(state,true).badge,'重要')
  assert.ok(!foldedSummary(state,false).detail.includes('Import contact'))
  assert.equal(shippingPath(base.id,signal),`/deals/${base.id}/shipping?order=${signal.orderId}&plan=${signal.planId}`)
  assert.equal(shippingPath(base.id,{...signal,code:'qc_extra'}),`/deals/${base.id}/production?order=${signal.orderId}`)
  assert.match(signalEvidence({...signal,code:'defect',accepted:80,held:20}),/良品 80 \/ 100個 ・ 不良保留 20個/)
  type Reader = Parameters<typeof loadHandoffSummaries>[0]
  const response=(value:HandoffSummary)=>({rpc:async()=>({data:{[base.id]:value},error:null})}) as unknown as Reader
  assert.equal((await loadHandoffSummaries(response(state),[base.id])).error,null)
  assert.deepEqual((await loadCustomerDateSummaries(response(state),[base.id])).rows,{})
  assert.deepEqual((await loadHandoffSummaries(response({...state,signals:[{...signal,orderId:'../unsafe'}]}),[base.id])).rows,{})
})

test('shipment and notice alerts · expired assumptions trigger staff review, never an automatic send',()=>{
  const due={...task,party:'factory' as const,owner:null,ownerId:null,priority:1,dueAt:'2027-01-08T12:00Z'}
  assert.equal(contactReview(due),null)
  assert.equal(contactReview({...task,noticeStatus:'unknown'}),null)
  assert.match(contactReview({...due,noticeStatus:'unknown'})!.action,/再送せず/)
  assert.match(contactReview({...due,noticeStatus:'draft'})!.action,/初回連絡/)
  assert.match(contactReview({...due,noticeStatus:'rejected'})!.action,/失敗理由/)
  assert.match(contactReview({...due,noticeStatus:'accepted'})!.action,/回答と送付先を照合/)
  assert.equal(contactReview({...due,priority:4,noticeStatus:'accepted'}),null)
  const unsent={...schedule,next:{...due,priority:4,dueAt:'2027-01-20T17:00+09:00',noticeStatus:'draft' as const},openCount:1}
  assert.equal(foldedSummary(unsent,true).badge,'通知未送信')
  assert.equal(view(unsent).reason,'通知未送信')
  assert.equal(view(unsent).party,due.party)
  assert.equal(view(unsent).nextLabel,due.action)
  assert.equal(foldedSummary({...unsent,next:{...unsent.next,noticeStatus:'accepted'}},true).badge,'回答待ち')
  const late=view({...schedule,next:{...due,noticeStatus:'accepted'},openCount:1})
  assert.equal(late.party,'us')
  assert.equal(late.focus?.origin,'notice')
  assert.equal(late.replyAt,due.dueAt)
  assert.equal(late.open,1)
  assert.equal(view({...schedule,dateIssue:'stale'}).nextLabel,'最新の到着見込みを確認')
  assert.equal(view({...schedule,dateIssue:'expired'}).party,'us')
  assert.equal(view({...schedule,dateIssue:'declined'}).reason,'再調整の依頼あり')
  assert.equal(view({...schedule,dateIssue:'stale',actualOn:'2027-01-10'}).focus,null)
})

test('queue · use the end of the range and the agreed day, preserve unknowns and separate stale arrivals', () => {
  const criteria = {id:randomUUID(),at:'2027-01-10T08:00+09:00',reserveDays:2,exposureYen:null,contracted:null}
  const close = view({...schedule,criteria,desiredOn:'2027-01-30'},{desired_delivery_date:'2027-01-30'})
  assert.equal(close.spare,-2)
  assert.equal(close.reason,'予備日を含め2日不足')
  assert.equal(close.scheduleRisk,true)
  assert.deepEqual(close.indicator,{tone:'tight',note:'予備日を含め2日不足'})
  assert.equal(view({...schedule,criteria,agreedOn:'2027-01-23'}).indicator.tone,'late')
  assert.equal(view({...schedule,criteria:{...criteria,reserveDays:0}}).indicator.tone,'tight')
  assert.equal(view({...schedule,criteria:{...criteria,reserveDays:null}}).indicator.tone,'normal')
  assert.equal(view({...schedule,criteria,actualOn:'2027-01-22'}).indicator.tone,'normal')
  assert.equal(view({...schedule,criteria,dateIssue:'stale',nextUpdateAt:'2027-01-09T12:00Z'}).indicator.tone,'review')
  assert.equal(close.arrival.comparison,'合意日どおり')
  assert.doesNotMatch(close.priorityBasis,/費用|契約/)
  assert.equal(view({...schedule,criteria:{...criteria,reserveDays:0,exposureYen:0}}).spare,0)
  assert.match(view({...schedule,criteria:{...criteria,reserveDays:null,exposureYen:0}}).priorityBasis,/0円/)
  assert.equal(view({...schedule,criteria:{...criteria,reserveDays:null}}).spare,null)
  assert.equal(view({...schedule,criteria,agreedOn:null},{desired_delivery_date:'2027-01-30'}).spare,4)
  assert.equal(view({...schedule,criteria,agreedOn:'2027-01-23'}).priority,0)
  assert.equal(view({...schedule,criteria,actualOn:'2027-01-22'}).spare,null)
  for (const change of [{nextUpdateAt:'2027-01-09T12:00Z'}, {etaOn:null}, {etaOn:'2027-01-09'}]) {
    const unknown=view({...schedule,criteria,...change})
    assert.equal(unknown.spare,null)
    assert.equal(unknown.uncertain,true)
  }
  const beforeInspection={...base.delivery,inspectionRequired:true}
  assert.equal(view(undefined,{delivery:beforeInspection,desired_delivery_date:'2027-01-20'}).indicator.tone,'late')
  assert.equal(view(undefined,{delivery:beforeInspection,desired_delivery_date:'2027-01-30'}).indicator.tone,'review')
  const pending=view({...schedule,next:{...task,dueAt:'2027-01-09T06:00Z'},openCount:1})
  assert.equal(pending.overdue,true)
  assert.equal(pending.scheduleRisk,true)
  assert.equal(pending.indicator.tone,'normal')
  assert.equal(view(undefined).uncertain,false) // failed loads remain explicitly separate
  assert.equal(view({...schedule,criteria,etaOn:null,planCount:0},{delivery:{
    ...base.delivery,inspectionRequired:true}}).uncertain,true)
})

test('queue · urgency before buffer, JPY exposure, stopped downstream work and explicit contract',()=>{
  const item=(reserveDays:number, exposureYen:number, dependentCount:number, contracted:boolean)=>view({
    ...schedule, next:{...task,priority:2},openCount:dependentCount+1,dependentCount,etaOn:'2027-01-22',
    criteria:{id:randomUUID(),at:'2027-01-10T08:00+09:00', reserveDays,exposureYen,contracted},
  })
  const first=item(1,0,0,false),cost=item(0,200,0,false),downstream=item(0,100,2,false)
  const term=item(0,100,1,true),last=item(0,100,1,false)
  const cash=view(schedule,{financialHold:true,fundsAtRisk:true})
  assert.equal(cash.priority,0)
  assert.match(downstream.priorityBasis,/後続2件/)
  assert.equal(downstream.reason,'後続2件待ち')
  assert.match(term.priorityBasis,/契約上/)
  assert.deepEqual([term,last,first,cost,cash,downstream].sort((a,b)=>compareCases(a,b,'priority')),
    [cash,first,cost,downstream,term,last])
})

test('queue · customer readers reject any wrong projection and staff readers reject malformed terms',async()=>{
  const id=randomUUID()
  const rpc = (extra: object) => ({rpc:async()=>({data:{[id]:{...schedule,...extra}},error:null})}) as never
  const valid={id,at:'2027-01-10T08:00+09:00',reserveDays:0,exposureYen:null,contracted:false}
  for(const privateField of [{criteria:valid},{criteriaClient:null},{dependentCount:0}]) {
    assert.ok((await loadCustomerDateSummaries(rpc(privateField),[id])).error)
    assert.ok((await loadHandoffSummaries(rpc(privateField),[id])).rows[id])
  }
  for(const malformed of [{criteria:{...valid,reserveDays:-1}},{criteria:{...valid,exposureYen:'123'}},
    {criteria:{...valid,contracted:'false'}},{dependentCount:1.2},{criteriaClient:'unknown'}]) {
    assert.ok((await loadHandoffSummaries(rpc(malformed),[id])).error)
  }
})

test('delivery filters and the priority queue follow the accepted date until the final arrival',()=>{
  const desired_delivery_date='2027-01-04'
  const extended=view(schedule,{desired_delivery_date})
  assert.equal(extended.deadline.tone,'ok')
  assert.equal(extended.target,schedule.agreedOn)
  assert.equal(extended.reason,'')
  assert.equal(extended.scheduleRisk,false)
  const early=view({...schedule,agreedOn:'2027-01-13',etaOn:'2027-01-13',etaFrom:null})
  assert.equal(early.deadline.tone,'soon')
  assert.equal(compareCases(early,extended,'target')<0,true)
  assert.equal(compareCases(early,extended,'due')>0,true)
  const proposal=view({...schedule,agreedOn:null,originalOn:null,proposedOn:today},{desired_delivery_date})
  assert.equal(proposal.deadline.tone,'over')
  assert.equal(proposal.target,desired_delivery_date)
  const delivered=view({...schedule,agreedOn:desired_delivery_date,actualOn:today,partial:false,receivedCount:2})
  assert.equal(delivered.deadline.tone,'done')
  assert.equal(delivered.complete,false)
  const old=view({...schedule,etaOn:null,etaFrom:null,partial:false,planCount:0,agreedOn:'2027-01-23'},{desired_delivery_date})
  assert.equal(old.arrival.comparison,'合意日より2日早い')
  assert.equal(old.arrival.difference,2)
})

test('a new order without a plan or an invalidated receipt cannot inherit a final arrival date',()=>{
  const noPlan={...schedule,etaOn:null,etaFrom:null,partial:false,receivedCount:0,planCount:0}
  const delivery={...base.delivery,arrived:true,arrivedOn:today,receiptConfirmed:true}
  const awaiting=view({...noPlan,awaitingPlan:true},{delivery,complete:true})
  assert.equal(awaiting.arrival.kind,'missing')
  assert.equal(awaiting.complete,false)
  assert.equal(awaiting.nextLabel,'残りの出荷予定を確認')
  assert.equal(view(noPlan,{delivery}).arrival.kind,'missing')
  assert.equal(view(noPlan,{delivery:{...delivery,receiptConfirmed:false}}).arrival.kind,'actual')
  assert.equal(view({...noPlan,actualOn:today},{delivery}).arrival.kind,'actual')
})
