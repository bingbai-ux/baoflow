import assert from 'node:assert/strict'
import test from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { segments, type DeliveryPlan } from '../src/lib/fulfillment/model'
import type { DateEvent, HandoffSummary } from '../src/lib/handoffs/types'
import { readCaseShipment, readInboundQuality, readPurchaseAllocation, readPurchaseSchedule, readPurchaseWork,
  type ReadShipmentDates, type ReadShipmentOriginals } from '../src/lib/product/shipment'

const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
test('担当発注の工場回答・合意版・ロットと直送便で再試算。変更提案、合意、配達、検収を区別',async t=>{
  const today='2027-01-07'
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T01:00:00Z')})
  const id=uid(1),order=uid(2),client=uid(3),actor=uid(4),factory=uid(5),spec=uid(6),variant=uid(7)
  const agreement=uid(8),quote=uid(9),price=uid(10),termsId=uid(11),lot=uid(12),submission=uid(13)
  const flight:DeliveryPlan={id:uid(14),clearance_id:uid(15),revision:2,lot_id:lot,pickup_on:'2027-01-08',
    method:'air',shipping_ref:'test',cartons:1,quantity:100,accepted:0,dispatch_ready:true,
    legs:segments.map((segment,i)=>({id:uid(20+i),segment,actor:'test',due_on:'2027-01-13',
      expires_at:'2027-02-01T00:00:00Z',live:true,revoked:false})),
    food:{inspection_required:false,filing_required:false,manufacturer:'test',certificate:'test',material_scope:'test'},
    reports:[],actions:[],open:[],inspections:[]}
  const calendar:HandoffSummary={desiredOn:null,agreedOn:'2027-01-13',originalOn:'2027-01-13',proposedOn:null,
    firstForecastOn:'2027-01-13',etaOn:'2027-01-13',etaFrom:null,actualOn:null,updatedAt:today+'T00:00:00Z',
    nextUpdateAt:null,planCount:1,receivedCount:0,partial:false,risk:false,openCount:0,next:null}
  const po={id:order,deal_id:id,factory_id:factory,status:'ordered',source_quote_id:quote,agreement,quantity:100,
    revision:spec,units:100,unit:'個',variant,productionDays:3}
  const tables:Record<string,object[]>={
    profiles:[{id:actor,role:'sales'}],deals:[{id,client_id:client,sales_user_id:actor,archived_at:null,simple_status:'in_production'}],
    factory_purchase_orders:[po],inbound_shipments:[],
    shipment_plans:[{id:flight.id,order_id:order,deal_id:id,client_id:client,factory_id:factory,quantity:100,unit:'個',method:'air'}],
    order_agreements:[{id:uid(16),deal_id:id,seq:2,status:'agreed',revision:agreement,
      lines:[{quote_id:quote,quantity:100,quantity_unit:'個',price_revision:price}]}],
    deal_quotes:[{id:quote,deal_id:id,status:'approved',factory_id:factory,variant_id:variant,spec_revision:spec,quantity:100,
      price_revision:price,invitation:uid(17),days:3,quantity_unit:'個',unit:'個',units:100,variant,spec}],
    factory_terms_agreements:[{order_id:order,terms_id:termsId}],
    factory_production_starts:[{order_id:order,terms_id:termsId,started_on:'2027-01-01',expected_completion_on:'2027-01-05'}],
    factory_final_terms:[{id:termsId,order_id:order,version:2,lead_days:4}],
    fulfillment_lots:[{id:lot,deal_id:id,order_id:order,quantity:100,unit:'個',submission_id:submission,
      completion:{id:submission,version:1,order_id:order,completed_on:'2027-01-05',
        review:{submission_id:submission,order_id:order,decision:'approved',created_at:'2027-01-06T01:00:00Z'}}}],
  }
  const flights=[flight]
  const production={id:order,deal_id:id,deal_status:'in_production',spec_revision:spec,unit:'個',
    quantity:100,reserved:100,approved:100,submission_id:submission as string|null,qc_version:1 as number|null,
    qc_current:true,lots:[{id:lot,quantity:100,remaining:0}],plans:flights}
  const byOrder=new Map([[order,production]])
  const deadline='2027-01-10T12:00:00Z'
  const event=(n:number,kind:DateEvent['kind'],on:string):DateEvent=>({
    id:uid(n),kind,day:on,from:null,basis:kind==='accept'?'client':'schedule',reason:'private evidence',
    at:'2027-01-06T'+String(n-30).padStart(2,'0')+':00:00Z',nextAt:kind==='accept'?null:deadline})
  // The original proposal is on the previous page when the latest one is pending.
  const history=[...Array.from({length:18},(_,i)=>event(49-i,'forecast','2027-01-13')),
    event(31,'accept','2027-01-13'),event(30,'propose','2027-01-13')]
  const db={auth:{getUser:async()=>({data:{user:{id:actor}}})},
    from(table:string){
      const data=structuredClone(tables[table])
      return {select(){return this},eq(){return this},order(){return this},data,count:data.length,error:null}
    },
    async rpc(name:string,args:Record<string,unknown>){
      if(name==='phase1_handoff_summaries')return {data:{[id]:structuredClone(calendar)}}
      if(name==='phase1_handoff_details'){
        assert.equal(args.p_deal_id,id)
        assert.equal(args.p_audience,'staff')
        const start=args.p_before===null?0:history.findIndex(e=>e.id===args.p_before)+1
        assert.ok(!args.p_before||start>0)
        const {id:version,day,from,at,nextAt,basis,reason}=history.find(e=>e.kind==='forecast')!
        return {data:structuredClone({audience:'staff',summary:start?calendar:{...calendar,criteriaClient:client},
          dates:history.slice(start,start+20),moreDates:start+20<history.length,dateId:history[0].id,readonly:false,
          tasks:[],recent:[],staff:[],scopes:[],notices:[],...(start?{}:{publication:{id:version,day,from,at,nextAt,
            basis,reason,beforeOn:'2027-01-13',beforeFrom:null}})})}
      }
      if(name==='phase1_freight')return {error:true}
      assert.equal(name,'fulfillment_context_v1')
      return {data:{actor:'staff',order:structuredClone(byOrder.get(String(args.p_order_id)))}}
    }} as unknown as SupabaseClient
  let arrives='2027-01-11',version=1
  const dates:ReadShipmentDates=async({key})=>({key,version,status:'approved',
    trips:[{planId:flight.id,calendar:{verifiedOn:today,departures:[{cutoff:'2027-01-08',leaves:'2027-01-09',arrives}],
      food:'not_required',filing:'not_required',precheck:'',filed:'',inspection:'',papers:'2027-01-08',
      factoryDays:'',factoryClosures:[],closures:[],clearance:'1',domestic:'1'}}]})
  const read=(source:ReadShipmentDates|null=dates)=>readCaseShipment(db,{id,order},null,source)
  const current=async()=>{
    const result=await read()
    assert.ok(result.state==='read' && result.dates)
    assert.equal(result.changeAgreement,false)
    return result.dates
  }
  const first=await current()
  assert.deepEqual([first.quotedDays,first.agreedDays,first.expectedCompletionOn,first.lots[0].qualityOn,
    first.plans[0].japanExpectedOn,first.finalBy],[3,4,'2027-01-05','2027-01-06','2027-01-11','2027-01-13'])
  assert.deepEqual(first.plans[0].basis,{source:'calendar',verifiedOn:today,version})
  assert.deepEqual([first.plans[0].pickupOn,first.plans[0].factoryDispatchedOn,
    first.plans[0].internationalDepartureExpectedOn,first.plans[0].internationalDepartedOn],
    ['2027-01-08',null,'2027-01-09',null])
  assert.deepEqual([first.plans[0].customsExpectedBy,first.plans[0].customsClearedOn],['2027-01-12',null])
  arrives='2027-01-15';version++
  calendar.proposedOn='2027-01-19'
  const later=await current()
  assert.deepEqual([later.finalBy,later.agreedOn,later.differenceDays],['2027-01-19','2027-01-13',6])
  assert.deepEqual([later.lots[0].finalBy,later.lots[0].acceptedOn],['2027-01-19',null])
  for(const change of ['order','revision']){
    const altered=await read(async request=>{
      const row=await dates(request)
      assert.ok(row)
      const {key}=row
      return {...row,key:change==='order'?{...key,purchase:{...key.purchase,orderId:uid(99)}}:
        {...key,plans:key.plans.map(p=>({...p,revision:p.revision-1}))}}
    })
    assert.equal(altered.state,'held')
  }
  const missing=await read(null)
  assert.ok(missing.state==='read'&&missing.dates?.state==='held'&&missing.dates.finalBy===null)
  calendar.nextUpdateAt=deadline
  history.unshift(event(50,'propose',calendar.proposedOn))
  async function schedule(){
    const result=await readPurchaseSchedule(db,{id,order},null,dates)
    assert.ok(result.state==='read' && result.dates?.caseDates)
    assert.equal(result.changeAgreement,false)
    assert.equal(result.dispatch,false)
    assert.ok(!JSON.stringify(result).includes('private evidence'))
    return result.dates
  }
  const pending=await schedule()
  assert.deepEqual([pending.orderVersion?.termsVersion,pending.orderVersion?.specRevision,
    pending.caseDates?.original?.proposalId,pending.caseDates?.current?.on,pending.caseDates?.latestProposal?.state,
    pending.caseDates?.published?.on,pending.expectedDeliveryOn,pending.deliveredOn],
  [2,spec,uid(30),'2027-01-13','pending','2027-01-13','2027-01-19',null])
  const changed=await readPurchaseSchedule(db,{id,order},null,async request=>{
    const row=await dates(request)
    assert.ok(row?.key.revision)
    return {...row,key:{...row.key,revision:{...row.key.revision,dateId:uid(99)}}}
  })
  assert.equal(changed.state,'held')
  assert.equal((await readPurchaseSchedule(db,{id,order:uid(80)})).state,'held')
  const assigned=tables.deals
  tables.deals=[{...assigned[0],sales_user_id:uid(79)}]
  assert.equal((await readPurchaseSchedule(db,{id,order})).state,'held')
  tables.deals=assigned
  history.unshift(event(51,'accept',calendar.proposedOn))
  calendar.agreedOn=calendar.proposedOn;calendar.proposedOn=null
  assert.equal((await current()).differenceDays,0)
  const agreed=await schedule()
  assert.deepEqual([agreed.caseDates?.original?.on,agreed.caseDates?.previous?.on,agreed.caseDates?.current?.on,
    agreed.caseDates?.latestProposal?.decisionId],['2027-01-13','2027-01-13','2027-01-19',uid(51)])
  // A reported departure supersedes the calendar even if the factory
  // report is missing. It cannot supply either that report or an ETA.
  flight.pickup_on=today
  flight.reports=[{kind:'international_departed',occurred_at:'2027-01-06T23:00:00Z'}]
  const departed=await schedule()
  assert.deepEqual([departed.plans[0].factoryDispatchedOn,departed.plans[0].internationalDepartedOn,
    departed.plans[0].internationalDepartureExpectedOn,departed.plans[0].japanExpectedOn,
    departed.plans[0].customsExpectedBy,departed.finalBy],[null,today,null,null,null,null])
  flight.pickup_on='2027-01-08'
  // After dispatch, a fresh notice belongs to one plan and may show an
  // estimate while neither arrival nor clearance has been reported.
  t.mock.timers.setTime(Date.parse('2027-01-10T01:00:00Z'))
  flight.reports=[{kind:'factory_dispatched',occurred_at:'2027-01-08T01:00:00Z'}]
  const transit={actorId:actor,planId:flight.id,verifiedOn:'2027-01-10',japanExpectedOn:'2027-01-15',
    customsExpectedFrom:'2027-01-18',customsExpectedBy:'2027-01-18'}
  const approval={importerId:uid(82),permit:'private permit',permittedAt:'2027-01-18T02:00:00Z'}
  const purchase={dealId:id,companyId:client,orderId:order,factoryId:factory,quoteId:quote,
    specRevision:spec,variantId:variant,agreementRevision:agreement,quantity:100,unit:'個'}
  let route={kind:'direct' as const,id:uid(14),quantity:100,clearanceId:uid(15),revision:2}
  let verified=false,etaOn='2027-01-19'
  const carrier:ReadShipmentOriginals=async({actorId})=>actorId===actor?[{
    purchase,route,id:uid(81),revision:3,sha256:'a'.repeat(64),status:'approved',
    etaOn,transit,rate:null,measured:null,handover:null,billing:null,
    importerId:approval.importerId,customs:verified?approval:null,
  }]:null
  async function track(){
    const result=await readPurchaseSchedule(db,{id,order},carrier,dates)
    assert.ok(result.state==='read'&&result.dates)
    assert.doesNotMatch(JSON.stringify(result),/private permit|actorId|private evidence/)
    return result.dates.plans
  }
  const [sailing]=await track()
  assert.equal(sailing.factoryDispatchedOn,'2027-01-08')
  assert.deepEqual(sailing.basis,{source:'manifest',version:3,verifiedOn:'2027-01-10'})
  assert.deepEqual([sailing.japanExpectedOn,sailing.japanArrivedOn,sailing.customsExpectedBy,
    sailing.customsReportedOn,sailing.customsClearedOn,sailing.deliveryBy,sailing.deliveredOn],
    ['2027-01-15',null,'2027-01-18',null,null,'2027-01-19',null])
  transit.verifiedOn='2027-01-09'
  const [stale]=await track()
  assert.deepEqual([stale.japanExpectedOn,stale.deliveryBy,stale.unconfirmed.customs],[null,null,'stale'])
  t.mock.timers.setTime(Date.parse('2027-01-18T03:00:00Z'))
  transit.verifiedOn='2027-01-18'
  flight.reports.push({kind:'japan_arrived',occurred_at:'2027-01-15T04:00:00Z'})
  const [port]=await track()
  assert.deepEqual([port.japanExpectedOn,port.japanArrivedOn,port.customsExpectedBy,port.customsClearedOn],
    [null,'2027-01-15','2027-01-18',null])
  flight.reports.push({kind:'import_permit',reference:approval.permit,occurred_at:approval.permittedAt})
  const [reported]=await track()
  assert.deepEqual([reported.customsReportedOn,reported.customsClearedOn,reported.unconfirmed.customs],
    ['2027-01-18',null,'permit-unverified'])
  verified=true
  const [cleared]=await track()
  assert.deepEqual([cleared.customsExpectedBy,cleared.customsClearedOn,cleared.deliveredOn],[null,'2027-01-18',null])
  verified=false
  t.mock.timers.setTime(Date.parse('2027-01-20T02:00:00Z'))
  flight.reports=[{kind:'factory_dispatched',occurred_at:'2027-01-08T01:00:00Z'},
    {kind:'japan_arrived',occurred_at:'2027-01-15T04:00:00Z'},
    {kind:'carrier_delivered',occurred_at:'2027-01-19T07:00:00Z'}]
  const delivered=await current()
  assert.deepEqual([delivered.plans[0].deliveredOn,delivered.acceptedOn],['2027-01-19',null])
  flight.quantity=40
  const second={...structuredClone(flight),id:uid(73),clearance_id:uid(74),quantity:60,
    legs:flight.legs.map((leg,i)=>({...leg,id:uid(60+i)})),reports:flight.reports.slice(0,2)}
  flights.push(second)
  const manifest=tables.shipment_plans[0]
  tables.shipment_plans=flights.map(f=>({...manifest,id:f.id,quantity:f.quantity}))
  calendar.planCount=2
  flight.inspections=[{received_on:'2027-01-20',accepted:40,defective:0,recheck:false,evidence:'test'}]
  flight.accepted=40;calendar.receivedCount=1;calendar.partial=true
  const partial=await readPurchaseSchedule(db,{id,order})
  assert.ok(partial.state==='read'&&partial.dates?.state==='held'&&partial.dates.acceptedOn===null&&
    partial.dates.deliveredOn===null&&partial.dates.plans[1].japanArrivedOn==='2027-01-15')
  // A notice addressed to another flight or reader cannot replace an
  // actual report, or take its sibling's acceptance away.
  route={kind:'direct',id:uid(73),quantity:60,clearanceId:uid(74),revision:2}
  transit.verifiedOn='2027-01-20'
  const [complete,other]=await track()
  assert.deepEqual([complete.acceptedOn,other.unconfirmed.delivery,other.japanArrivedOn,other.deliveryBy],
    ['2027-01-20','scope','2027-01-15',null])
  transit.planId=second.id
  transit.actorId=uid(79)
  assert.equal((await track())[1].unconfirmed.delivery,'scope')
  assert.equal((await readPurchaseSchedule(db,{id,order},async req=>(await carrier(req))!.map(row=>({
    ...row,purchase:{...row.purchase,companyId:uid(79)}})))).state,'held')
  // The second consignment only has an international departure. Its own
  // approved estimate contributes to the order without changing the first receipt.
  transit.actorId=actor
  transit.japanExpectedOn='2027-01-21';transit.customsExpectedFrom=transit.customsExpectedBy='2027-01-22'
  const inbound=second.reports
  second.reports=[{kind:'international_departed',occurred_at:'2027-01-19T18:00:00Z'}]
  etaOn='2027-01-23'
  const split=await readPurchaseSchedule(db,{id,order},carrier,dates)
  assert.ok(split.state==='read'&&split.dates)
  const [received,outstanding]=split.dates.plans
  assert.deepEqual([received.acceptedOn,outstanding.factoryDispatchedOn,outstanding.internationalDepartedOn,
    outstanding.japanExpectedOn,outstanding.customsExpectedBy,split.dates.expectedDeliveryOn,
    split.dates.deliveredOn,split.dates.acceptedOn],
    ['2027-01-20',null,'2027-01-20','2027-01-21','2027-01-22','2027-01-23',null,null])
  second.reports=inbound
  second.reports.push({kind:'carrier_delivered',occurred_at:'2027-01-20T00:00:00Z'})
  const arrived=await schedule()
  assert.deepEqual([arrived.expectedDeliveryOn,arrived.deliveredOn,arrived.acceptedOn],[null,'2027-01-20',null])
  second.inspections=[{received_on:'2027-01-20',accepted:60,defective:0,recheck:false,evidence:'test'}]
  second.accepted=60;calendar.receivedCount=2;calendar.actualOn='2027-01-20';calendar.partial=false
  assert.equal((await current()).acceptedOn,'2027-01-20')
  assert.equal((await schedule()).acceptedOn,'2027-01-20')

  await t.test('直送60個の検収後、残りの手配・入庫予定・実入庫を区別し、指示と差異を優先',async()=>{
    const plans=Array.from({length:3},(_,i)=>({...structuredClone(flight),id:uid(100+i),quantity:20,accepted:20,
      legs:flight.legs.map((leg,j)=>({...leg,id:uid(110+4*i+j)})),
      inspections:[{received_on:'2027-01-20',accepted:20,defective:0,recheck:false,evidence:'test'}]}))
    production.plans=plans
    tables.shipment_plans=plans.map(p=>({...manifest,id:p.id,quantity:20}))
    Object.assign(calendar,{planCount:3,receivedCount:3,actualOn:null,partial:true})
    const booking=(n:number,received:number|null)=>({id:uid(n),deal_id:id,client_id:client,purchase_order_id:order,
      status:received===null?'in_transit':'received',shipped_on:'2027-01-18',eta_date:'2027-01-20',
      received_at:received===null?null:'2027-01-20T01:00:00Z',
      lines:[{id:uid(n+2),shipment_id:uid(n),quantity_unit:'個',expected_quantity:20,received_quantity:received}]})
    const check=async(next:string,party='us',handoff:unknown=null)=>{
      const result=await readCaseShipment(db,{id})
      assert.ok(result.state==='read')
      assert.deepEqual([result.next,result.party,result.handoff,result.schedule.acceptedOn],[next,party,handoff,null])
      return result.orders
    }
    production.reserved=60
    await check('配送・入庫の未手配分を確認')
    production.reserved=80
    tables.inbound_shipments=[booking(130,null)]
    await check('配送・入庫の未手配分を確認')
    production.reserved=100
    tables.inbound_shipments.push(booking(131,null))
    await check('倉庫の入庫予定と実績を照合')
    tables.inbound_shipments[0]=booking(130,20)
    await check('倉庫の入庫予定と実績を照合')
    Object.assign(plans[0],{accepted:0,inspections:[]})
    calendar.receivedCount=2
    await check('顧客が検収','client',{planId:plans[0].id})
    tables.inbound_shipments[1]=booking(131,19)
    await check('倉庫の入庫差異を確認')
    calendar.openCount=1
    calendar.next={id:uid(134),party:'warehouse',owner:null,action:'棚番を確認',dueAt:deadline,priority:0}
    await check('棚番を確認','warehouse',{taskId:uid(134),dueAt:deadline})
    calendar.openCount=0;calendar.next=null
    plans[0].accepted=20;plans[0].inspections=structuredClone(plans[1].inspections)
    calendar.receivedCount=3
    tables.inbound_shipments[1]=booking(131,20)
    await check('倉庫から先の引渡記録を照合')
    const other=uid(140)
    tables.factory_purchase_orders.push({...po,id:other,source_quote_id:uid(141),variant:uid(142),quantity:20,units:20})
    const secondOrder={...production,id:other,quantity:20,reserved:0,approved:12,submission_id:uid(143),lots:[],plans:[]}
    byOrder.set(other,secondOrder)
    const rows=await check('配送・入庫の未手配分を確認')
    assert.deepEqual(rows.map(o=>[o.orderId,o.unallocated,o.warehouse.length]),[[order,0,2],[other,20,0]])
    const inspect=(order:string)=>readPurchaseAllocation(db,{id,order})
    const held={state:'held',dispatch:false}
    const a={state:'read',orderId:order,specRevision:spec,unit:'個',quantity:100,unallocated:0,
      approved:100,reserved:100,current:true,available:0,dispatch:false}
    const b={...a,orderId:other,quantity:20,unallocated:20,approved:12,reserved:0,available:12}
    assert.deepEqual(await inspect(order),a)
    assert.deepEqual(await inspect(other),b)
    const work=(order:string)=>readPurchaseWork(db,{id,order})
    assert.deepEqual(await work(order),{...a,priority:null})
    assert.deepEqual(await work(other),{...b,priority:null})
    const accepted=plans[0].inspections
    Object.assign(plans[0],{accepted:0,inspections:[]})
    calendar.receivedCount=2
    assert.deepEqual(await work(other),{...b,priority:{kind:'inspection',orderId:order,party:'client',action:'顧客が検収'}})
    tables.inbound_shipments[1]=booking(131,19)
    assert.deepEqual(await work(other),{...b,priority:{kind:'shortage',orderId:order,party:'us',action:'倉庫の入庫差異を確認'}})
    tables.inbound_shipments.push({...booking(136,19),purchase_order_id:other})
    byOrder.set(other,{...secondOrder,approved:20,reserved:20})
    assert.deepEqual(await work(order),{...a,priority:{kind:'shortage',orderId:null,party:'us',action:'倉庫の入庫差異を確認'}})
    byOrder.set(other,secondOrder)
    tables.inbound_shipments.pop()
    calendar.openCount=1
    calendar.next={id:uid(134),party:'warehouse',owner:null,action:'棚番を確認',dueAt:deadline,priority:0}
    assert.deepEqual(await work(other),{...b,priority:{kind:'assigned',orderId:null,party:'warehouse',action:'棚番を確認'}})
    calendar.openCount=0;calendar.next=null
    calendar.signalCount=1
    calendar.signals=[{code:'inspect',priority:2,party:'client',owner:null,segment:null,orderId:order,orderNo:'A',
      planId:plans[0].id,reference:null,dueOn:null,overdue:false,lastReportAt:null,version:null,
      quantity:20,accepted:0,held:0,unit:'個'}]
    assert.deepEqual(await work(other),{...b,priority:{kind:'assigned',orderId:order,party:'client',action:'受領数量と不良の有無を確認'}})
    calendar.signals[0].orderId=other
    assert.deepEqual(await work(other),held)
    delete calendar.signals;delete calendar.signalCount
    Object.assign(plans[0],{accepted:20,inspections:accepted})
    calendar.receivedCount=3
    tables.inbound_shipments[1]=booking(131,20)
    const target={dealId:id,companyId:client,salesId:actor,quoteId:uid(141),orderId:other,specRevision:spec}
    const reviewed=await readInboundQuality(db,target)
    assert.ok(reviewed.state==='read' && /^[a-f0-9]{64}$/.test(reviewed.evidence))
    assert.deepEqual(reviewed,{...b,evidence:reviewed.evidence})
    for(const field of ['salesId','orderId','companyId','quoteId','specRevision']){
      assert.deepEqual(await readInboundQuality(db,{...target,[field]:uid(149)}),held)
    }
    for(const changed of [{qc_version:2},{submission_id:uid(146)}]){
      byOrder.set(other,{...secondOrder,...changed})
      const related=await readInboundQuality(db,target)
      assert.ok(related.state==='read' && related.available===12 && related.evidence!==reviewed.evidence)
    }
    byOrder.set(other,secondOrder)
    assert.deepEqual(await inspect(uid(144)),held)
    tables.deals=[{...assigned[0],sales_user_id:uid(145)}]
    assert.deepEqual(await inspect(other),held)
    assert.deepEqual(await work(other),held)
    tables.deals=assigned
    byOrder.set(other,{...secondOrder,qc_current:false})
    assert.deepEqual(await inspect(other),{...b,current:false,available:null})
    const unapproved={...secondOrder,approved:0,qc_current:false,submission_id:null,qc_version:null}
    byOrder.set(other,unapproved)
    assert.deepEqual(await inspect(other),{...b,approved:0,current:false,available:null})
    Reflect.deleteProperty(unapproved,'qc_version')
    assert.deepEqual(await inspect(other),held)
    assert.deepEqual(await inspect(order),a)
    byOrder.set(other,{...secondOrder,approved:21})
    assert.deepEqual(await inspect(other),held)
    byOrder.set(order,{...production,approved:80})
    assert.deepEqual(await inspect(order),held)
    byOrder.set(order,production)

    // The quantity is unchanged while the selected approval changes.
    let versions=0,submissions=0
    byOrder.set(other,{...secondOrder,get qc_version(){return ++versions}})
    assert.deepEqual(await inspect(other),held)
    assert.equal(versions,2)
    byOrder.set(other,{...secondOrder,get submission_id(){return uid(150+submissions++)}})
    assert.deepEqual(await inspect(other),held)
    assert.equal(submissions,2)
    byOrder.set(other,secondOrder)
    assert.deepEqual(await check('配送・入庫の未手配分を確認'),rows)
    tables.inbound_shipments[1]={...booking(131,20),purchase_order_id:other}
    assert.equal((await readCaseShipment(db,{id})).state,'held')
    assert.deepEqual(await inspect(order),held)
  })
})
