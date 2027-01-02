// Extra branch of #9's isolated cup journey. Ship 60 straight to the
// customer, receive the remaining 40 into stock and request 10 from there.
// The separate --supply pair sends both approved orders to the warehouse.
import {randomUUID} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {readPackingCheck} from '../src/lib/product/packing-check.ts'
import {readCaseShipment,readPurchaseAllocation,readPurchaseWork,readInboundQuality} from '../src/lib/product/shipment.ts'
import {bindPortalReorder} from '../src/lib/commerce/portal-reorder.ts'
import {readCustomerInspection,readPartialDelivery,readDeliveredSource} from '../src/lib/commerce/delivered-source.ts'
import {assignedAgreement} from '../src/lib/finance/factory-receipts.ts'
import {accountingReview,mockAccounting} from '../src/lib/finance/accounting.ts'
import {storageInvoiceAmounts} from '../src/lib/utils/storage-invoice.ts'
import {paperCup} from './fixtures/standard-cup.ts'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {readOrderStock,readOrderStockByPurchase,readOrderSupplyByPurchase,readCurrentOrderSupply,readPurchaseDeliveryReview,readPurchaseInboundAllocation,
  readPurchaseInboundReceipt,readSubmittedInboundReceipt,preparePurchaseInboundInput} from '../src/lib/finance/delivery-balance.ts'
import {readCompanyStorageBill,readCurrentStorageEstimateByPurchase,readStorageAccounting,
  readStorageBillByPurchase} from '../src/lib/finance/storage-bill.ts'
import {stockVersion} from '../src/lib/warehouse/stock-ledger.ts'
import {verifyPairSupply,verifyPurchaseSupply} from './hq-supply.mjs'

/** @returns {asserts ok} */
function check(ok,stage){
  if(!ok)throw Error('HQ split stock: '+stage)
}
async function read(result,stage){
  const {data,error}=await result
  check(!error && data!=null,stage)
  return data
}

// Check after the recorded instant, allowing at most one second of drift
// between the test runner and the isolated database. Do not change clocks.
async function afterRecord(timestamp){
  const recorded=Date.parse(timestamp)
  const wait=recorded+1-Date.now()
  check(Number.isFinite(wait) && wait<=1000,'isolated record clock')
  if(wait>0)await new Promise(resolve=>setTimeout(resolve,wait))
  check(Date.now()>recorded,'recorded instant reached')
}

// The unassigned part of a purchase is not necessarily QC-approved.
// Both readers resolve the current salesperson, selected PO and edition.
// This comparison is not an instruction to create, retry or ship a plan.
async function compareAllocation(staff,dealId,orderId,specRevision,directPlanned,inboundBooked){
  const reserved=directPlanned+inboundBooked,unallocated=100-reserved
  const key=Object.freeze({id:dealId,order:orderId})
  const before=await readPurchaseAllocation(staff,key)
  check(same(before,{state:'read',orderId,specRevision,quantity:100,unit:'個',unallocated,
    approved:100,reserved,current:true,available:unallocated,dispatch:false}),
    'same reviewed purchase, reserved quantity and current QC evidence')
  const actual=await readPurchaseInboundAllocation(staff,dealId,orderId)
  const work=await readPurchaseWork(staff,key)
  const {priority,...after}=work
  check(same(actual,{state:'read',orderId,unit:'個',ordered:100,directPlanned,inboundBooked,unallocated}) &&
    priority!==undefined && same(before,after),'selected purchase remains the same across finance and shipping')
  return work
}

// Evaluate the one next action with existing, authorised reads. This
// isolated comparison issues no instruction and cannot book or retry.
// Existing assigned work and discrepancies come before an open balance.
function allocationStep(work,current,booking){
  const hold={kind:'review',orderId:null}
  if(work.state!=='read' || current.state!=='read' || work.dispatch!==false ||
    current.selected?.orderId!==work.orderId)return hold
  const {orderId,priority,unallocated}=work
  const order=current.orders.find(o=>o.orderId===orderId)
  if(!order || order.specRevision!==work.specRevision || order.quantity!==work.quantity ||
    order.unit!==work.unit || order.unallocated!==unallocated)return hold
  if(priority){
    if(priority.orderId!==null && !current.orders.some(p=>p.orderId===priority.orderId))return hold
    return priority
  }
  if(priority!==null)return hold
  if(!unallocated){
    const others=current.orders.filter(o=>o.orderId!==orderId && o.unallocated>0)
    if(others.length>1)return hold
    // Never turn a different order's balance into a booking on this one.
    return others.length?{kind:'select',orderId:others[0].orderId}:{kind:'allocated',orderId}
  }
  if(!work.current || work.available===null || work.available<unallocated)return {kind:'quality',orderId}
  if(!booking || order.warehouse.length!==1)return hold
  const {receipt,lineId,itemId,draft}=booking,[first]=order.warehouse
  if(receipt.state!=='read' || receipt.canResend!==false || receipt.orderId!==orderId ||
    receipt.unit!==order.unit || receipt.shipmentId!==first.id || receipt.lineId!==lineId ||
    receipt.status!==first.status || receipt.expectedQuantity!==first.expected ||
    receipt.receivedQuantity!==first.received)return hold
  // Only an identified open receipt establishes the wait. A reservation
  // without dates is not evidence of dispatch or an overdue shipment.
  if(first.status==='in_transit' && first.received===null)return {kind:'await-receipt',orderId}
  if(first.status!=='received' || first.expected!==first.received || !itemId ||
    draft.state!=='read' || draft.orderId!==orderId || draft.unallocated!==unallocated ||
    draft.unit!==work.unit || draft.quality?.available!==work.available ||
    draft.preparation?.purchase_order_id!==orderId || draft.preparation.line.item_id!==itemId)return hold
  return {kind:'review-next',orderId}
}

// Keep the real next action in the signed-in example. Evaluate the same
// quantities without that priority only as a labelled synthetic contrast.
function checkPriority(work,current,booking,expected){
  const actual=allocationStep(work,current,booking)
  if(work.priority){
    check(same(actual,work.priority) && actual.party===current.party && actual.action===current.next,
      'one existing priority, with its original owner and target')
  }else check(same(actual,expected),'selected next review')
  const isolated={...work,priority:null}
  check(same(allocationStep(isolated,current,booking),expected),'separate balance-only comparison')
  return actual.kind
}

async function isolatedActors(databases){
  const {url:local}=checkedTarget(process.env)
  check(local==='http://127.0.0.1:56081' && process.env.BAO_TEST_BUILT==='1' &&
    process.env.BAO_TEST_REVIEW==='fixture' && process.env.BAO_TEST_STACK==='isolated' && /^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'') &&
    process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200' && process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs'),
    'isolated runner required')
  const actors=new Map()
  for(const db of databases){
    const url=new URL(db.supabaseUrl)
    check(url.origin===local && url.pathname==='/','local database required')
    const {data,error}=await db.auth.getUser()
    check(!error && data.user?.id && data.user.email?.endsWith('@example.test'),'synthetic account required')
    actors.set(db,data.user.id)
  }
  check(new Set(actors.values()).size===databases.length,'distinct synthetic logins required')
  return actors
}

// Synthetic boundary only. Not counted as an actor completing the five-party UI.
export async function verifyPartialLimit({staff,colleague,client,foreign,...selection}){
  const actors=await isolatedActors([staff,colleague,client,foreign])
  const {partialCeiling}=await import('./hq-partial-inbound.mjs')
  return partialCeiling({staff,actorId:actors.get(staff),...selection,afterRecord})
}

export async function verifyPartialShort({staff,colleague,client,foreign,...selection}){
  const actors=await isolatedActors([staff,colleague,client,foreign])
  const {partialShort}=await import('./hq-partial-inbound.mjs')
  return partialShort({...selection,staff,actorId:actors.get(staff),afterRecord})
}

async function isolatedStock({staff,colleague,client,foreign,company,dealId,agreementId,today}){
  const actors=await isolatedActors([staff,colleague,client,foreign])
  const {seq}=await read(staff.from('order_agreements').select('seq').eq('id',agreementId).eq('deal_id',dealId)
    .eq('status','agreed').single(),'current agreement')
  const ref={clientId:company,dealId,agreementId,seq}
  // Close this synthetic day at the next UTC cutoff. Only the check date
  // advances. Neither the database clock nor the recorded timestamps move.
  const plus=(date,n)=>new Date(Date.parse(date)+n*86400000).toISOString().slice(0,10)
  const through=[today,new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'})].sort().at(-1)
  const cutoff=plus(through,1)
  return {ref,actors,plus,through,cutoff}
}

export async function verifyOrderStock({warehouse,quoteId,staff,colleague,client,foreign,orderId,company,dealId,agreementId,today,uuid,inspect,
  order,other,readAtClose,inspectUsage,inspectTrial,versioned=false}){
  const {ref,actors,plus,through,cutoff}=await isolatedStock({staff,colleague,client,foreign,company,dealId,agreementId,today})
  check(!versioned || warehouse,'only the isolated five-person fixture may exercise the candidate')
  const book=versioned?(await import('./hq-partial-inbound.mjs')).partialExercise(staff,colleague,actors.get(staff),afterRecord):null
  const verifySupply=verifyPurchaseSupply({staff,colleague,client,foreign,ref,orderId,order,other,
    salesId:actors.get(staff),buyerId:actors.get(client),from:today,through,cutoff,readAtClose,inspectUsage,inspectTrial})
  check(typeof order.item_name==='string' && order.item_name.trim() &&
    order.quantity_unit==='個' && order.quantity===100,'frozen name and unit on this order')
  const onFile=itemId=>({purchase_order_id:orderId,deal_id:dealId,client_id:company,
    line:{item_id:itemId??null,item_name:order.item_name,quantity_unit:order.quantity_unit}})
  // Only the isolated fixture supplies the selected quantity, carton
  // evidence, dispatch date and request ID. This is not a booking UI.
  const selection=({line,...source},quantity)=>({...source,lines:[{...line,expected_quantity:quantity}]})
  const bookingInput=({lines:[line],...source},cartons,requestKey)=>({...source,request_key:requestKey,
    ...(line.item_id?{shipped_on:today}:{}),lines:[{...line,expected_cartons:cartons}]})
  const inbound=input=>staff.rpc('create_inbound_shipment_atomic',{p_input:input,p_shipment_no:'TEST-'+uuid()})
  let previous
  async function prepare(itemId){
    const view=await readPurchaseInboundAllocation(staff,dealId,orderId,readInboundQuality)
    const booked=itemId?20:0
    check(/^[0-9a-f]{64}$/.test(view.reviewKey) && same(view,{reviewKey:view.reviewKey,state:'read',orderId,unit:'個',ordered:100,directPlanned:60,inboundBooked:booked,
      unallocated:40-booked,quality:{approved:100,current:true,available:40-booked},preparation:onFile(itemId)}) && view.unallocated>=20,
      'assigned sales must see the same frozen line and remaining units after '+booked)
    if(previous)held(await preparePurchaseInboundInput(staff,dealId,orderId,previous,20,readPackingCheck,readInboundQuality))
    let matched=false
    const proposed=await preparePurchaseInboundInput(staff,dealId,orderId,view,20,async(db,selection)=>{
      check(same(selection,{dealId,companyId:company,orderId,agreementId,quoteId,specRevision:order.spec_revision}),
        'same order, agreement, approved quotation and edition for packing')
      const packing=await readPackingCheck(db,selection)
      check(packing.state==='match' && packing.unit===view.unit && packing.requested===20 &&
        packing.reply===20 && packing.ordered===20 && !packing.manufacture && !packing.purchase,
        'the cup request, factory reply and signed purchase must agree on 20 per carton')
      matched=true
      return packing
    },readInboundQuality)
    check(matched,'cannot prepare inbound units without their original approved packing details')
    check(same(proposed,{state:'prepared',input:selection(onFile(itemId),20)}),
      'only the rechecked line and selected units, without guessed cartons or dates')
    previous=view
    console.log('PASS HQ prepared consignment / 20 of',view.unallocated,'QC available',view.quality.available,itemId?'same received item':'original line')
    return proposed.input
  }
  async function assignment(booked){
    return compareAllocation(staff,dealId,orderId,order.spec_revision,60,booked)
  }
  // Direct plans already consume 60 approved units. A second allocation
  // to stock must fit the remaining 40, including concurrent receipts.
  const rejected=await inbound(bookingInput(selection(onFile(),41),2,uuid()))
  // The isolated method check runs before the line reaches the QC guard.
  // The dedicated race in --partial-limit exercises the QC guard itself.
  const refusal=versioned?'PARTIAL_INBOUND_METHOD':'Allocation exceeds QC approved cumulative quantity'
  check(rejected.error?.message===refusal && !rejected.data,'unapproved ordinary booking on split order')
  // Inspection timestamps belong to the Tokyo day. Keep the dated
  // movement window on the original posting date, including before 09:00.
  const selected=(actor=staff,order=orderId,asOf=through,from)=>readOrderStockByPurchase(actor,dealId,order,asOf,from)
  const supply=(actor=staff,asOf=cutoff,order=orderId)=>readOrderSupplyByPurchase(actor,dealId,order,asOf,today)
  const held=result=>check(same(result,{state:'held'}),'unverified or changed evidence')
  const month='2025-03'
  const current=new Date().toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'}).slice(0,7)
  check(current!==month,'separate current stock from historical billing')
  const estimate=(actor=staff,when=current)=>readCurrentStorageEstimateByPurchase(actor,dealId,orderId,when)
  const invoice=(db,order=orderId,when=month)=>readStorageBillByPurchase(db,dealId,order,when)
  async function consignment(inTransit,asOf=cutoff){
    const view=await supply(staff,asOf)
    check(view.state==='read','consignment review available')
    const {stock}=view,review=stock?.dispatchReview
    const received=inTransit.length?20:40
    check(view.state==='read' && view.ordered===100 && view.direct.accepted===60 &&
      stock.received===received && stock.onHand===received && stock.available===received &&
      stock.outbound===0 && stock.reserved===0 && stock.cartons===received/20 &&
      stock.movementCount===received/20 && stock.consumed===null && stock.counted===null,
      'only posted consignments increase the stock balance')
    const overdue=inTransit.some(p=>p.eta!==null && p.eta<asOf)
    check(same(review?.inTransit,inTransit) && review.through===plus(asOf,-1) && review.outbound===0 &&
      review.missingInputs.arrivals===(overdue?'overdue':'missing') && review.missingInputs.counted &&
      review.usage.state==='unknown' && review.usage.quantity===null && review.usage.reorderBy===null &&
      review.next.role==='sales' && review.next.record===(inTransit.length?'入庫予定':'顧客の利用同意'),
      'an inbound plan is not confirmed stock, consumption or a reorder')
  }
  async function partial(){
    const actual=await readPartialDelivery(client,dealId,orderId)
    check(same(await readCustomerInspection(client,dealId,orderId),
      {state:'read',quantity:100,unit:'個',directAccepted:60,canReorder:false}),
      'the signed-in direct quantity cannot include any warehouse movement')
    check(same(actual,{state:'read',scope:'partial',quantity:100,unit:'個',directAccepted:60,canReorder:false}),
      'only the signed-in customer can inspect the three direct cartons')
    // The same server binding used by readPortalPurchase, on the customer
    // session only. No order ID or synthetic selling adapter is supplied.
    const portal=bindPortalReorder(client,dealId,actors.get(client),null,company)
    check(same(await portal.history(),{...actual,state:'held'}),'customer history must keep the direct total on hold')
    held(await readDeliveredSource(client,dealId))
  }
  if(warehouse){
    await partial()
    for(const db of [staff,foreign])held(await readPartialDelivery(db,dealId,orderId))
    held(await readPartialDelivery(client,dealId,uuid()))
    held(await bindPortalReorder(client,dealId,actors.get(client),null,uuid()).history())
    held(await bindPortalReorder(client,dealId,actors.get(foreign),null,company).history())
    await assignment(0)
    for(const db of [client,colleague,foreign])held(await readPurchaseInboundAllocation(db,dealId,orderId))
    held(await readPurchaseInboundAllocation(staff,dealId,uuid()))
    for(const db of [client,colleague,foreign])held(await readPurchaseInboundAllocation(db,dealId,orderId,readInboundQuality))
  }
  // Compare the named bookings with the three direct cartons on this case.
  // Only a matching booking line supplies its expected number of cartons.
  const arrivals=new Map(),requests=new Map()
  // In the five-person case the fixture withholds the booking response.
  // Its operator retains only the submitted fields, never the returned ID.
  async function checkBookings(){
    check(requests.size===arrivals.size,'one request per consignment')
    for(const [request,{shipmentId,lineId,input}] of requests){
      const receivedQuantity=arrivals.get(shipmentId)
      const result=await readPurchaseInboundReceipt(staff,dealId,orderId,request)
      check(same(result,{state:'read',canResend:false,orderId,shipmentId,lineId,
        status:receivedQuantity===null?'in_transit':'received',unit:'個',expectedQuantity:20,receivedQuantity}),
        'same request, plan and line, separate planned and received quantities')
      check(same(await readSubmittedInboundReceipt(staff,dealId,orderId,input),{...result,original:'matched'}),
        'same content and receipt, including after the item and dates become known')
    }
  }
  async function firstBooking(itemId){
    check(requests.size===1 && arrivals.size===1,'one original booking to compare')
    const [[key,{shipmentId,lineId}]]=requests
    const observed=await readPurchaseInboundReceipt(staff,dealId,orderId,key)
    const current=await readCaseShipment(staff,{id:dealId,order:orderId})
    const row=current.state==='read' && current.orders.find(o=>o.orderId===orderId)
    check(row && row.warehouse.length===1 && row.specRevision===order.spec_revision &&
      row.unallocated===20,'selected order remains partially allocated')
    const [plan]=row.warehouse
    // The initial form supplied no dispatch or arrival date. An open plan
    // identifies an unposted receipt; it cannot prove movement in transit.
    check(same(observed,{state:'read',canResend:false,orderId,shipmentId,lineId,unit:'個',
      expectedQuantity:20,status:itemId?'received':'in_transit',receivedQuantity:itemId?20:null}) &&
      plan.id===shipmentId && plan.expected===observed.expectedQuantity && plan.status===observed.status &&
      plan.received===observed.receivedQuantity && plan.shippedOn===null && plan.etaOn===null,
      'the first PO booking has no recorded transport dates')
    const work=await assignment(20)
    const next=await readPurchaseInboundAllocation(staff,dealId,orderId,readInboundQuality)
    if(itemId){
      check(next.state==='read' && next.unallocated===20 && next.quality?.available===20 &&
        same(next.preparation,onFile(itemId)),
        'only the first posted receipt identifies the item for the remaining carton')
    }else held(next)
    const booking={receipt:observed,lineId,itemId,draft:next}
    const kind=itemId?'review-next':'await-receipt'
    const actual=checkPriority(work,current,booking,{kind,orderId})
    const noTask={...work,priority:null}
    check(same(allocationStep(noTask,current,{...booking,receipt:{state:'held',canResend:false}}),
      {kind:'review',orderId:null}),'no reason or retry inferred from a missing receipt')
    if(itemId){
      check(same(allocationStep({...noTask,approved:92,available:12},current,booking),
        {kind:'quality',orderId}),'a smaller QC balance cannot authorize the outstanding carton')
      check(same(allocationStep(noTask,current,{...booking,itemId:uuid()}),
        {kind:'review',orderId:null}),'a different item cannot continue the booking')
    }
    check(same(observed,await readPurchaseInboundReceipt(staff,dealId,orderId,key)),
      'same receipt before and after the assignment review')
    console.log('PASS HQ selected work / actual',actual,'without priority (synthetic)',kind,'no ETA, no resend')
    console.log('PASS HQ first warehouse booking / 20 remaining, shipment unknown,',
      itemId?'first 20 received, same item available for review':'no receipt or item yet, do not schedule again')
  }
  async function shipmentProgress(){
    const review=await readCaseShipment(staff,{id:dealId,order:orderId})
    check(review.state==='read' && review.orders.length===1 && review.selected?.orderId===orderId &&
      review.selected.state==='held' && !review.schedule.acceptedOn && review.schedule.partial,
      'same purchase and partial delivery calendar at '+arrivals.size+' bookings')
    const [po]=review.orders
    check(po.orderId===orderId && po.unit==='個' && po.quantity===100 && po.specRevision===order.spec_revision &&
      po.unallocated===40-20*arrivals.size && po.plans.length===3 &&
      po.plans.every(p=>p.quantity===20 && p.accepted===20) && po.warehouse.length===arrivals.size,
      'same version, three direct cartons and separate warehouse destinations')
    const routes=review.selected.routes.filter(route=>route.kind==='warehouse')
    check(routes.length===arrivals.size && routes.every(route=>route.packing?.cartons===1 && route.quantity===20 &&
      !route.approved && !route.acceptedOn),'planned cartons only, no new delivery or inspection')
    for(const [id,received] of arrivals){
      const found=po.warehouse.filter(w=>w.id===id)
      check(found.length===1 && found[0].expected===20 && found[0].received===received &&
        routes.filter(route=>route.id===id).length===1,'named receipt agrees with the selected route')
    }
    // Do not hide an outstanding assigned job with a generic suggestion.
    const action=po.unallocated?'配送・入庫の未手配分を確認':
      po.warehouse.some(w=>w.received===null)?'倉庫の入庫予定と実績を照合':'倉庫から先の引渡記録を照合'
    if(!review.handoff)check(review.next===action,'partial order must point to its open task')
    console.log('PASS HQ signed shipment / booked',arrivals.size*20,'unallocated',po.unallocated,
      'received',po.warehouse.filter(w=>w.received===20).length*20,review.handoff?'assigned task':action)
  }
  async function recoverBooking(input){
    // Keep the existing direct fixture (C) separate from the sales UI.
    // Discard the response body, including its shipment ID. A setup
    // error must still stop the exercise rather than simulate a success.
    const {error}=await inbound(input)
    check(!error,'one synthetic submission before withholding its response')
    const timestamp=await read(staff.from('inbound_shipments').select('updated_at')
      .eq('deal_id',dealId).eq('client_id',company).eq('purchase_order_id',orderId)
      .eq('source_request_key',input.request_key).single(),'fixture clock only')
    await afterRecord(timestamp.updated_at)
    const held={state:'held',canResend:false}
    const lookup=(db,original)=>readSubmittedInboundReceipt(db,dealId,orderId,original)
    check(same(await lookup(colleague,input),held) && same(await lookup(staff,
      {...input,lines:[{...input.lines[0],expected_cartons:2}]}),held),'wrong salesperson or carton evidence cannot resume')
    for(const key of requests.keys()){
      check(same(await lookup(staff,{...input,request_key:key}),held),
        'the other twenty-unit booking is not this request')
    }
    const receipt=await lookup(staff,input)
    check(receipt.state==='read' && receipt.original==='matched' && receipt.canResend===false &&
      receipt.orderId===orderId && receipt.unit==='個' && receipt.status==='in_transit' &&
      receipt.expectedQuantity===20 && receipt.receivedQuantity===null &&
      receipt.shipmentId && receipt.lineId && !arrivals.has(receipt.shipmentId),
      'recover both identifiers from the original fields only')
    console.log('PASS HQ response withheld / original',requests.size+1,'one accepted plan, no repeat, received quantity unknown')
    return receipt
  }
  // #9 may book the second consignment against an item created by the
  // first receipt. Neither a missing plan nor a booked plan is an arrival.
  async function receive(itemId){
    // No quantity or existing item selector on #9's versioned shipping desk.
    // This setup remains a synthetic booking, never a staff UI confirmation.
    const prepared=warehouse?await prepare(itemId):selection(onFile(itemId),20)
    const requestKey=uuid()
    const booking=book?await book({dealId,company,orderId,agreementId,quoteId,requestKey,quantity:20,
      view:previous,first:itemId?requests.values().next().value:null}):null
    const input=book?booking.input:bookingInput(prepared,1,requestKey)
    const {shipmentId,lineId}=book?booking:warehouse?await recoverBooking(input):await read(inbound(input),'book consignment')
    if(warehouse){
      const booking=await read(staff.from('inbound_shipments').select('updated_at,received_at,status,shipped_on,eta_date')
        .eq('id',shipmentId).eq('purchase_order_id',orderId).eq('deal_id',dealId).eq('client_id',company)
        .single(),'booked at source')
      check(booking.status==='in_transit'&&booking.received_at===null,'before warehouse receipt')
      if(book)check(booking.shipped_on===null && booking.eta_date===null,'the operator supplied no transport dates')
      const ahead=Date.parse(booking.updated_at)-Date.now()
      await afterRecord(booking.updated_at)
      await assignment(itemId?40:20)
      const next=await readPurchaseInboundAllocation(staff,dealId,orderId,readInboundQuality)
      held(await preparePurchaseInboundInput(staff,dealId,orderId,previous,20,readPackingCheck,readInboundQuality))
      if(!itemId)held(next)
      else check(next.state==='read' && next.unallocated===0 && next.quality?.available===0 && next.preparation===null,
        'no further booking after the second plan')
      check(!arrivals.has(shipmentId),'new consignment ID')
      arrivals.set(shipmentId,null)
      await shipmentProgress()
      console.log('PASS HQ booking / prior to receipt, observed clock offset ms',ahead)
    }
    const receipt=()=>read(staff.from('inbound_shipment_items')
      .select('id,item_id,item_name,expected_quantity,quantity_unit,received_quantity,received_cartons').eq('shipment_id',shipmentId).single(),'receive line')
    const line=await receipt()
    if(warehouse){
      check(!requests.has(requestKey),'distinct inbound request')
      check(lineId===line.id,'recovered line matches the original consignment')
      requests.set(requestKey,{shipmentId,lineId,input})
      await checkBookings()
      if(!itemId){
        await firstBooking(null)
        const blocked={state:'held',canResend:false}
        for(const db of [client,foreign,colleague])check(same(await readPurchaseInboundReceipt(db,dealId,orderId,requestKey),
          blocked),'inbound receipt stays with its assigned salesperson')
        check(same(await readPurchaseInboundReceipt(staff,dealId,orderId,uuid()),blocked),'unknown receipt is not an invitation to resend')
      }
    }
    check(line.expected_quantity===20 && line.quantity_unit==='個' && line.received_quantity===null &&
      line.item_id===(itemId??null) && line.item_name===order.item_name,'planned receipt')
    held(await selected())
    if(itemId){
      held(await selected(staff,orderId,cutoff,today))
      held(await supply(client))
      held(await supply(foreign))
      held(await supply(staff,cutoff,uuid()))
      await consignment([{quantity:20,eta:null}])
      if(book){
        if(inspect)await inspect('inbound',20,'125円','未確認')
        await consignment([{quantity:20,eta:null}],plus(cutoff,1))
      }else{
        // Same ETA edit as #9's updateInboundField, only on this synthetic PO.
        const updated=await read(staff.from('inbound_shipments').update({eta_date:cutoff})
          .eq('id',shipmentId).eq('purchase_order_id',orderId).eq('deal_id',dealId).eq('client_id',company)
          .eq('status','in_transit').is('eta_date',null).select('eta_date,shipped_on,received_at,updated_at').single(),'confirm plan date')
        check(updated.eta_date===cutoff && updated.shipped_on===today && updated.received_at===null,'plan date without a receipt')
        await consignment([{quantity:20,eta:cutoff}])
        await verifySupply(await snapshot(),{shipmentId,lineId:line.id,updatedAt:updated.updated_at})
        if(inspect)await inspect('inbound',20,'125円',cutoff)
        await consignment([{quantity:20,eta:cutoff}],plus(cutoff,1))
        held(await selected(staff,orderId,cutoff,today))
      }
    }
    // The warehouse must have recorded this exact delivery before the
    // office replays it. A failed floor action never falls through.
    if(warehouse){
      await warehouse.receive(shipmentId)
      const observed=await read(staff.from('inbound_shipments').select('updated_at,status')
        .eq('id',shipmentId).eq('purchase_order_id',orderId).single(),'receipt before idempotency checks')
      check(observed.status==='received' && arrivals.get(shipmentId)===null,'warehouse recorded this plan once')
      await afterRecord(observed.updated_at)
      arrivals.set(shipmentId,20)
      await checkBookings()
    }
    // The new path uses the warehouse's own receipt once; keep the older
    // replay exercise separate from a check of how many writes are needed.
    const post=()=>read(staff.rpc('receive_inbound_shipment_atomic',{p_shipment_id:shipmentId,
      p_received:[{line_id:line.id,quantity_unit:'個',received_quantity:20,received_cartons:1}]}),'book inbound')
    if(!book)check((await post()).success && (await post()).success,'idempotent inbound confirmation')
    const arrived=await receipt()
    check(arrived.item_id && arrived.received_quantity===20 && arrived.received_cartons===1,'posted receipt')
    if(warehouse){
      await shipmentProgress()
      if(!itemId)await firstBooking(arrived.item_id)
    }
    return arrived.item_id
  }
  const item=await receive()
  const inventory=()=>read(staff.from('inventory_items').select(
    'id,client_id,deal_id,unit,quantity_on_hand,cartons_on_hand,cartons_verified,updated_at')
    .eq('id',item).eq('client_id',company).eq('deal_id',dealId).single(),'stock version')
  const snapshot=async()=>stockVersion(await inventory())
  async function reference(cartons){
    const row=await inventory()
    check(row.quantity_on_hand===20*cartons && row.cartons_verified===true && row.cartons_on_hand===cartons,
      'only received cartons are verified')
    await afterRecord(row.updated_at)
    check(same(await estimate(),{state:'reference',scope:'company',month:current,basis:'current-cartons',
      storageJpy:125*cartons}),'synthetic company storage reference only')
    check(same(await inventory(),row),'reference must not change recorded inventory')
  }
  await reference(1)
  held(await selected())
  held(await supply())
  check(await receive(item)===item,'both receipts use the dedicated item')
  await consignment([])
  if(warehouse){
    await assignment(40)
    check(requests.size===2,'two assigned inbound requests')
    console.log('PASS HQ inbound lookup / two equal bookings, each before and after warehouse receipt, no resend. Wrong actor or request held.')
    console.log('PASS HQ allocation / sales owner PO 100, direct 60, booked 0 to 20 to 40. Remainder 40 to 20 to 0. Frozen line, second receipt same item, synthetic bookings.')
  }
  await reference(2)
  if(inspect)await inspect('received',40,'250円')
  async function handoff(reserved,outbound,requestNo){
    // Assigned sales can look up the printed request in the same read as the
    // stock position. A purchase's ordinary supply view never needs that number.
    const snapshot=await readCurrentOrderSupply(staff,dealId,orderId,'outbound-requests')
    check(snapshot.state==='read'&&snapshot.orderId===orderId&&snapshot.stock.onHand===40-outbound&&
      snapshot.stock.reserved===reserved&&snapshot.stock.available===40-outbound-reserved&&snapshot.deliveryReview,
      'same order, delivery and outbound reading')
    const review={state:snapshot.state,orderId:snapshot.orderId,unit:snapshot.unit,ordered:snapshot.ordered,
      ...snapshot.deliveryReview,outboundRequests:snapshot.outboundRequests}
    check(review.state==='read'&&review.unit==='個'&&review.ordered===100&&review.orderId===orderId&&
      review.direct.planned===60&&review.direct.accepted===60&&review.direct.openDefects===0&&review.direct.documented===0&&
      same(review.stock,{received:40,onHand:40-outbound,reserved,available:40-outbound-reserved,outbound,
        shipped:outbound,deliveryRecorded:0,unmatchedOutbound:0,accepted:null,documented:null})&&
      same(review.outboundRequests,outbound?[{requestNo,quantity:outbound,status:'shipped'}]:[])&&
      review.unverified.customerInspection===outbound&&review.unverified.deliveryNote===60+outbound,
      'order handoff must distinguish reservations, dispatches and customer inspection')
    console.log('PASS HQ handoff / 60 direct accepted, 40 received, held',reserved,'outbound',outbound,
      'available',review.stock.available,'customer inspection unconfirmed',review.unverified.customerInspection)
  }
  if(warehouse){
    await handoff(0,0)
    held(await readPurchaseDeliveryReview(colleague,dealId,orderId))
    held(await readPurchaseDeliveryReview(client,dealId,orderId))
    for(const db of [client,colleague,foreign])held(await readCurrentOrderSupply(db,dealId,orderId,'outbound-requests'))
  }
  held(await estimate(colleague))
  held(await estimate(client))
  held(await estimate(foreign))
  held(await estimate(staff,month))
  held(await invoice(staff,orderId,current))
  const opened=await snapshot()
  const view=(version=opened,actor=staff,source=ref)=>readOrderStock(actor,source,through,version)
  const paired=async (version=opened,asOf=through,from)=>{
    const direct=await readOrderStock(staff,ref,asOf,version,from)
    const result=await selected(staff,orderId,asOf,from)
    check(direct.state==='read' && result.state==='read' && same(direct,result),'purchase selection agrees with explicit inventory version')
    return result
  }
  const expected=(reserved,shipped=false)=>({state:'read',unit:'個',ordered:100,
    direct:{planned:60,accepted:60,openDefects:0,resolvedDefects:1,planCount:3,receivedCount:3},
    stock:{received:40,outbound:shipped?10:0,onHand:shipped?30:40,reserved,available:(shipped?30:40)-reserved,
      consumed:null,counted:null,cartons:shipped?null:2,movementCount:shipped?3:2}})
  check(same(await paired(),expected(0)),'current stock and reinspected unit')
  held(await selected(foreign))
  held(await selected(client))
  held(await selected(staff,uuid()))
  held(await view(opened,foreign))
  held(await view(opened,client))
  held(await view(opened,staff,{...ref,seq:ref.seq+1}))
  held(await view({...opened,quantity:41}))
  async function requestUnits(desired_date,...quantities){
    const items=quantities.map(quantity=>({item_id:item,quantity}))
    const request=await read(client.rpc('phase1_request_shipment',{p_request_id:uuid(),p_input:{
      client_id:company,destination_name:'合成店舗',desired_date,items}}),'request stock')
    return read(staff.from('shipment_requests').select('id,status,shipment_request_items(id,item_id,quantity)')
      .eq('client_id',company).eq('request_no',request.requestNo).single(),'request header')
  }
  async function reserve(r){
    const p_lines=r.shipment_request_items.map(l=>[l.id,l.item_id,l.quantity])
    await read(staff.rpc('phase1_confirm_shipment',{p_id:r.id,p_lines}),'confirm shipment')
  }
  const header=warehouse?await warehouse.requestUnits(actors.get(client),item):await requestUnits(null,4,6)
  check(header.status==='requested' && same(await paired(),expected(0)),'request is not a hold')
  if(warehouse)await warehouse.reserve(header)
  else await reserve(header)
  if(inspect)await inspect('reserved',40,'250円')
  if(warehouse)await handoff(10,0)
  check(same(opened,await snapshot()) && same(await paired(),expected(10)),'reserve exactly once')
  await reference(2)
  const dispatch=async(version,asOf,from,count,reserved)=>{
    const result=await paired(version,asOf,from)
    const stock=result.stock,review=stock?.dispatchReview,usage=review?.usage
    check(result.state==='read' && stock.reserved===reserved && stock.consumed===null && stock.counted===null &&
      review?.from===from && review.through===plus(asOf,-1) && review.outbound===count &&
      same(review.pending,count===null?null:{asOf,requestCount:0,requested:0,bookShortfall:0}) &&
      usage.state==='unknown' && usage.source===null && usage.confidence==='unknown' && usage.action==='review' &&
      usage.stockoutOn===null && usage.reorderBy===null && usage.quantity===null && usage.reason,
      'dispatch is not usage or authority to reorder')
    const {dispatchReview,...balance}=stock
    check(same({...result,stock:balance},expected(reserved,!reserved)) && dispatchReview===review,
      'stock movement must agree with the unextended receipt')
  }
  await dispatch(opened,cutoff,today,0,10)
  if(warehouse)await warehouse.ship(header.id)
  for(let attempt=0;attempt<2;attempt++){
    await read(staff.rpc('ship_shipment_request_atomic',{p_request_id:header.id}),'ship or recover')
    const next=await snapshot()
    check(same(await paired(next),expected(0,true)),'outbound and released hold')
    await dispatch(next,cutoff,today,10,0)
    // A stock snapshot after the requested cutoff cannot prove a prior zero.
    if(through===today)await dispatch(next,today,plus(today,-1),null,0)
    else{
      // Yesterday's UTC observation predates the local inspection day.
      // Both selectors must withhold it instead of returning a prior zero.
      held(await readOrderStock(staff,ref,today,next,plus(today,-1)))
      held(await selected(staff,orderId,today,plus(today,-1)))
    }
  }
  // Pending requests are not reservations. Check the effect of further
  // requests and cancellation against the same selected purchase.
  const posted=await snapshot()
  if(warehouse){
    await handoff(0,10,header.request_no)
    await partial()
    console.log('PASS HQ signed-in buyer / purchase history direct 60 of 100 before and after warehouse dispatch, no reorder')
    const ordinary=await readCurrentOrderSupply(staff,dealId,orderId)
    check(ordinary.state==='read'&&ordinary.stock.onHand===30&&!('outboundRequests' in ordinary)&&
      !JSON.stringify(ordinary).includes(header.request_no),'no request numbers on ordinary supply')
  }
  const afterShipment=await inventory()
  check(afterShipment.quantity_on_hand===30 && afterShipment.cartons_on_hand===2 && afterShipment.cartons_verified===false,
    'shipment left an unverified former carton count')
  await afterRecord(afterShipment.updated_at)
  const movement=await read(staff.from('inventory_transactions').select('id,quantity_delta')
    .eq('item_id',item).eq('tx_type','outbound').single(),'one posted outbound')
  check(movement.quantity_delta===-10,'only the requested ten left inventory')
  // Only read the signed agreement and the existing factory order. The
  // separate comparison quote cannot replace either or add a PO here.
  const signed=async()=>Promise.all([
    read(staff.from('order_agreements').select('id,seq,status,snapshot').eq('deal_id',dealId)
      .eq('status','agreed').single(),'agreed before and after the buyer lookup'),
    read(staff.from('factory_purchase_orders').select('id,source_quote_id,status,quantity,snapshot')
      .eq('deal_id',dealId).single(),'one original order for this deal'),
  ])
  const retained=await signed()
  check(retained[0].id===agreementId&&retained[1].id===orderId&&retained[1].quantity===100,'signed purchase for 100 units')
  await verifySupply(posted,{movementId:movement.id,requestId:header.id})
  check(same(posted,await snapshot())&&same(retained,await signed()),'forecast must not change stock or the agreed order')
  console.log('PASS HQ P1 / signed agreement and single original PO for 100 units unchanged after estimate, amendment and withdrawal.')
  console.log('PASS HQ purchase supply / isolated login and PO 100, direct 60, received 40, dispatched 10.'+
    ' Synthetic next close, grant, count 30, POS 8, tentative arrival cleared. Review only.')
  held(await estimate())
  if(inspect)await inspect('outbound',30,'未確認')
  const demand=async(reserved,requestCount,requested,bookShortfall)=>{
    const {stock}=await paired(posted,cutoff,today)
    const {dispatchReview:review,...balance}=stock
    check(same(balance,expected(reserved,true).stock) && review?.outbound===10 &&
      same(review.pending,{asOf:cutoff,requestCount,requested,bookShortfall}) &&
      review.usage.state==='unknown' && review.usage.quantity===null && review.usage.action==='review',
    'pending demand and recorded stock must remain distinct')
    check(review.previousProductionDays===20 && review.next.role==='sales' && review.next.record==='出荷依頼' &&
      review.next.action===(bookShortfall?'未確保の依頼ごとの数量と帳簿上の不足を照合':'確保中の数量と出荷状況を照合') &&
      same(review.missingInputs,{counted:true,history:true,arrivals:'missing',
        leadDays:['approval','artwork','production','inspection','freight','customs','local','buffer']}),
    'the previous factory quote is not a new production date or a stock count')
    const dated=await supply()
    check(dated.state==='read','pending requests available')
    const timing=dated.stock?.dispatchReview?.timing
    const firstDatedGap=requested?{desiredDate:plus(cutoff,2),requestedThrough:requested,bookShortfall,
      arrivingLater:0}:null
    check(same(timing,{undatedUnits:0,firstDatedGap}) && dated.stock.available===balance.available &&
      dated.stock.dispatchReview.usage.quantity===null,'requested dates are not reservations, consumption or arrivals')
    const {reason}=review.usage
    check(reason.includes(today+'～'+review.through) && /実棚.*使用量.*所要日数.*入荷予定/.test(reason) &&
      reason.includes('帳簿上の残数が不足')===(bookShortfall>0),'distinguish missing evidence from a shortfall')
  }
  const first=await requestUnits(null,4)
  await reserve(first)
  const nextRequest=await requestUnits(plus(cutoff,1),5,10)
  const lastRequest=await requestUnits(plus(cutoff,2),16)
  await demand(4,2,31,5)
  await reserve(nextRequest)
  await demand(19,1,16,5)
  const cancelled=await read(staff.from('shipment_requests').update({status:'cancelled'})
    .eq('id',lastRequest.id).eq('status','requested').select('status').single(),'withdraw pending shipment')
  check(cancelled.status==='cancelled','withdrawn before reservation')
  await demand(19,0,0,0)
  check(same(posted,await snapshot()),'requests alone do not move inventory')
  // The earlier month is a separate company bill. It is not a cost for
  // this order, evidence of the present lot size or proof of payment.
  const billFor=(db,key=dealId,when=month)=>readCompanyStorageBill(db,key,when)
  held(await billFor(staff))
  const original=await read(staff.rpc('issue_storage_invoice',{p_request_id:uuid(),p_client_id:company,p_input:{
    confirmed:true,basis:'SYNTHETIC COMPANY MONTH',method:'end_of_month',
    recipient:'warehouse-review@example.test',payment_details:'SYNTHETIC ONLY',
    month,issue_date:'2025-04-01',due_date:'2025-04-30',cartons:2,monthly_rate:125,
    in_count:2,in_rate:25,out_count:1,out_rate:70,tax_rate:10,
  }}),'one isolated monthly original')
  check(original.client_id===company && original.created_by===actors.get(staff) &&
    original.status==='invoiced' && original.total_amount===407 &&
    original.invoice_document_id && original.billing_month===month,'company invoice issued in fixture only')
  await afterRecord(original.created_at)
  const shown=await billFor(staff)
  check(shown.state==='read' && same(shown,{state:'read',scope:'company',month,method:'end_of_month',cartons:2,storageJpy:250,
    inboundJpy:50,outboundJpy:70,taxJpy:37,totalJpy:407}),'month and private document must agree')
  const {method,cartons,storageJpy,inboundJpy,outboundJpy,taxJpy,totalJpy}=shown
  const linked=await invoice(staff)
  check(same(linked,{state:'read',scope:'company',month,correctionHistory:'unknown',
    plannedJpy:null,bankReceivedJpy:null,issued:{version:1,issueDate:'2025-04-01',dueDate:'2025-04-30',
      method,cartons,storageJpy,inboundJpy,outboundJpy,taxJpy,totalJpy}}),'same company bill from approved purchase')
  await storageHeld(staff,dealId,orderId,month,today,'sales')
  held(await invoice(client))
  held(await invoice(colleague))
  held(await invoice(foreign))
  held(await invoice(staff,dealId))
  held(await invoice(staff,orderId,'2025-04'))
  held(await estimate())
  const unissued=await read(staff.from('storage_billing').select('id')
    .eq('client_id',company).eq('billing_month',current),'current month has no issued bill')
  check(unissued.length===0,'no invoice from reference')
  held(await billFor(client))
  held(await billFor(foreign))
  held(await billFor(staff,orderId))
  held(await billFor(staff,dealId,'2025-04'))
  const unchanged=await read(staff.from('storage_billing').select('id,updated_at,invoice_document_id,status')
    .eq('client_id',company).eq('billing_month',month),'same month after inspection')
  check(unchanged.length===1 && unchanged[0].id===original.id && unchanged[0].status===original.status &&
    unchanged[0].invoice_document_id===original.invoice_document_id &&
    unchanged[0].updated_at===original.updated_at && same(posted,await snapshot()),'read only storage bill')
  const mail=await read(staff.from('document_email_receipts').select('document_id')
    .eq('document_id',original.invoice_document_id),'no delivery request')
  check(mail.length===0 && same(await billFor(staff),shown) && same(await invoice(staff),linked),'no mail attempt or change to the invoice')
  console.log('PASS HQ current storage / 1 then 2 verified cartons, JPY 125 then 250 reference only. Unknown after dispatch. No current bill.')
  console.log('PASS HQ company bill / selected purchase, issued JPY 407. No allocation or mail. Correction history, planned and paid unknown.')
  console.log('PASS HQ usage / previous quote 20 days. Count, actual usage, arrivals and all new lead times missing. One next check.')
  console.log('PASS HQ timing / dated gap on the second request only, cleared by cancellation. No extra stock.')
  console.log('PASS HQ demand / 30 on hand, 4 held, 31 requested, gap 5. Reserving 15 keeps gap 5. Withdrawing 16 clears gap. Reorder and consumption unknown.')
  held(await view())
  console.log('PASS HQ supply / 20 posted, 20 pending with missing, due and overdue dates. Both received once. No usage or reorder.')
  console.log('PASS HQ two receipts / pending and partial held, twice 20 posted once each to the same item')
  console.log('PASS HQ stock by purchase / assigned deal and PO matched versioned stock; wrong PO, foreign and customer held')
  console.log('PASS HQ dispatch / 0 held-as-shipped, 10 posted once after close, earlier count unknown. Physical count, usage and reorder quantity unknown.')
  console.log('PASS HQ split stock / 100 ordered, direct 60 including 1 reinspected, warehouse 40, held 10, outbound 10 once, 30 left. No consumption, no actual count.')
}

// Paired fixture only. Use the signed-in salesperson and #9's existing
// inbound commands. No storage rate, new permission or customer shipment.
export async function verifyPairStock({staff,colleague,client,foreign,company,dealId,agreementId,orders,today,uuid,readCaseAtClose,compareScreens}){
  const {ref,actors,through,cutoff}=await isolatedStock({staff,colleague,client,foreign,company,dealId,agreementId,today})
  const salesId=actors.get(staff),buyerId=actors.get(client)
  const profile=await read(staff.from('profiles').select('role').eq('id',salesId).single(),'assigned role')
  const deal=await read(staff.from('deals').select('sales_user_id,client_id,simple_status,archived_at')
    .eq('id',dealId).single(),'assigned stock case')
  check(profile.role==='sales' && deal.sales_user_id===salesId && deal.client_id===company &&
    deal.archived_at===null && deal.simple_status==='in_production','assigned sales case before allocation')
  const rows=await read(staff.from('factory_purchase_orders').select('id,order_no,source_quote_id,status,quantity,snapshot')
    .eq('deal_id',dealId),'two issued purchase orders')
  check(rows.length===2 && orders.length===2 && orders[0].orderId!==orders[1].orderId,'separate orders')
  const issued=orders.map(({orderId,quoteId,variantId,specRevision})=>{
    const row=rows.find(r=>r.id===orderId)
    check(row?.source_quote_id===quoteId && row.status==='ordered' && row.quantity===100 &&
      row.snapshot.variant_id===variantId && row.snapshot.spec_revision===specRevision,'frozen purchase and quote')
    return row
  })
  const verify=verifyPairSupply({staff,colleague,client,foreign,ref,salesId,buyerId,from:today,through,cutoff,
    orders:issued,readCaseAtClose})
  async function schedule(order,quantity,itemId=null){
    const input={purchase_order_id:order.id,deal_id:dealId,client_id:company,request_key:uuid(),
      ...(itemId?{shipped_on:today,eta_date:cutoff}:{}),
      lines:[{item_name:'合成カップ '+order.snapshot.specification.fields.capacity,quantity_unit:'個',
        item_id:itemId,expected_quantity:quantity,expected_cartons:quantity/20}]}
    const {shipmentId}=await read(staff.rpc('create_inbound_shipment_atomic',{
      p_input:input,p_shipment_no:'TEST-'+uuid()}),'book stock for this order')
    const line=()=>read(staff.from('inbound_shipment_items').select(
      'id,item_id,expected_quantity,quantity_unit,received_quantity,received_cartons')
      .eq('shipment_id',shipmentId).single(),'inbound line')
    const planned=await line()
    check(planned.id && planned.item_id===itemId && planned.expected_quantity===quantity &&
      planned.quantity_unit==='個' && planned.received_quantity===null,'unposted quantity')
    const plan=await read(staff.from('inbound_shipments').select('updated_at,eta_date')
      .eq('id',shipmentId).eq('purchase_order_id',order.id).eq('status','in_transit').single(),'open arrival')
    check(!itemId || plan.eta_date===cutoff,'ETA belongs to this PO')
    const post=async()=>{
      const result=await read(staff.rpc('receive_inbound_shipment_atomic',{p_shipment_id:shipmentId,
        p_received:[{line_id:planned.id,quantity_unit:'個',received_quantity:quantity,received_cartons:quantity/20}]}),
      'post one receipt')
      const received=await line()
      check(result.success && received.id===planned.id && received.item_id && received.received_quantity===quantity &&
        received.received_cartons===quantity/20,'posted receipt quantity')
      return received.item_id
    }
    // Retain the submitted fields only in this isolated caller. A lost
    // response is checked by the assigned reader, not by resubmitting.
    async function checkOriginal(status,changes={}){
      if(status==='received'){
        const posted=await read(staff.from('inbound_shipments').select('updated_at').eq('id',shipmentId)
          .eq('purchase_order_id',order.id).eq('status','received').single(),'recorded receipt time')
        await afterRecord(posted.updated_at)
      }
      const result=await readSubmittedInboundReceipt(staff,dealId,order.id,{...input,...changes})
      if(status==='held'){
        check(same(result,{state:'held',canResend:false}),'no match for a changed or cancelled booking')
        return
      }
      check(same(result,{state:'read',original:'matched',orderId:order.id,shipmentId,lineId:planned.id,
        unit:'個',expectedQuantity:quantity,receivedQuantity:status==='received'?quantity:null,
        canResend:false,status}),'same '+quantity+' units with the original contents while '+status)
    }
    return {post,checkOriginal,arrival:{shipmentId,lineId:planned.id,updatedAt:plan.updated_at}}
  }
  const fullKey=issued[1].id+':full'
  async function wholeBooking(){
    const selected=issued[1]
    check(typeof compareScreens==='function' && selected.order_no &&
      rows.filter(row=>row.order_no===selected.order_no).length===1,'verify the full receipt on a single order')
    await compareAllocation(staff,dealId,selected.id,orders[1].specRevision,0,0)
    const existing=await read(staff.from('inbound_shipments').select('id')
      .eq('purchase_order_id',selected.id),'pre-existing full booking')
    check(!existing.length,'do not repeat an existing reservation')
    // Explicit setup C for the wholly unassigned order. The versioned desk
    // only links to production and shipping. It cannot create this booking.
    const booked=await read(staff.rpc('create_inbound_shipment_atomic',{
      p_input:{purchase_order_id:selected.id,deal_id:dealId,request_key:fullKey,
        lines:[{item_name:selected.snapshot.item_name,quantity_unit:'個',expected_quantity:100,expected_cartons:5}]},
      p_shipment_no:'TEST-'+uuid()}),'synthetic full booking')
    check(booked.success && booked.shipmentId,'full booking setup')
    async function observed(receivedQuantity){
      const original=await read(staff.from('inbound_shipments').select(
        'id,created_by,updated_at,status,inbound_shipment_items(id,expected_quantity,received_quantity,quantity_unit)')
        .eq('deal_id',dealId).eq('client_id',company).eq('purchase_order_id',selected.id)
        .eq('source_request_key',fullKey).single(),'original full receipt')
      await afterRecord(original.updated_at)
      const [line]=original.inbound_shipment_items
      const status=receivedQuantity===null?'in_transit':'received'
      check(original.id===booked.shipmentId && original.created_by===salesId && original.status===status && original.inbound_shipment_items.length===1 &&
        line.expected_quantity===100 && line.received_quantity===receivedQuantity && line.quantity_unit==='個',
        'only this salesperson and one full booking')
      const receipt=await readPurchaseInboundReceipt(staff,dealId,selected.id,fullKey)
      check(same(receipt,{state:'read',canResend:false,orderId:selected.id,shipmentId:original.id,
        lineId:line.id,unit:'個',status,expectedQuantity:100,receivedQuantity}),'current full receipt read back without retry')
      return {shipmentId:original.id,lineId:line.id}
    }
    const planned=await observed(null)
    await read(staff.rpc('receive_inbound_shipment_atomic',{p_shipment_id:planned.shipmentId,
      p_received:[{line_id:planned.lineId,quantity_unit:'個',received_quantity:100,received_cartons:5}]}),
      'synthetic receipt for the full order')
    check(same(await observed(100),planned),'same original receipt on both sides of the synthetic arrival')
    const line=await read(staff.from('inbound_shipment_items').select('item_id,received_cartons')
      .eq('id',planned.lineId).eq('shipment_id',planned.shipmentId).single(),'full item')
    check(line.item_id && line.received_cartons===5,'one receipt for five cartons')
    return line.item_id
  }
  const opening=await schedule(issued[0],80)
  const first=await opening.post()
  await opening.checkOriginal('received')
  const second=await wholeBooking()
  check(first!==second,'one dedicated stock item for each PO')
  async function byOrder(index,booked){
    const {orderId,specRevision}=orders[index]
    return compareAllocation(staff,dealId,orderId,specRevision,0,booked)
  }
  const full=await byOrder(1,100)
  const firstPartial=await byOrder(0,80)
  const fullAgain=await byOrder(1,100)
  const selectionView=await readCaseShipment(staff,{id:dealId,order:full.orderId})
  check(same(full,fullAgain) && full.unallocated===0 && firstPartial.unallocated===20 &&
    selectionView.state==='read' && selectionView.orders.length===2 &&
    selectionView.orders.some(o=>o.orderId===firstPartial.orderId && o.specRevision===firstPartial.specRevision &&
      o.unallocated===20),'other PO remains fully assigned across the selection')
  const action=checkPriority(full,selectionView,null,{kind:'select',orderId:firstPartial.orderId})
  const foreignStep=allocationStep(firstPartial,selectionView,null)
  check(same(foreignStep,{kind:'review',orderId:null}),'the selected order cannot adopt the other balance')
  check(issued[0].order_no && issued[1].order_no!==issued[0].order_no && issued[0].id===firstPartial.orderId,
    'existing PO number available for the separate order selection')
  console.log('PASS HQ two PO focus / actual',action,'without priority (synthetic) select 20 on other PO, no booking')
  const held={state:'held',canResend:false}
  for(const db of [client,colleague,foreign])check(same(
    await readPurchaseInboundReceipt(db,dealId,issued[1].id,fullKey),held),'receipt remains with the assigned staff')
  check(same(await readPurchaseInboundReceipt(staff,dealId,issued[0].id,fullKey),held),
    'the full booking is not transferable to the partial order')
  await compareScreens(issued)
  console.log('PASS HQ paired warehouse / synthetic full booking and receipt 100. Owner lookup, selected balances 0 / 20 / 0.')
  const original=await schedule(issued[0],20,first)
  await afterRecord(original.arrival.updatedAt)
  await original.checkOriginal('in_transit')
  await original.checkOriginal('held',{shipped_on:null})
  await byOrder(0,100)
  const inventory=()=>Promise.all([first,second].map(async id=>stockVersion(await read(staff.from('inventory_items')
    .select('id,client_id,deal_id,unit,quantity_on_hand,cartons_on_hand,cartons_verified,updated_at')
    .eq('id',id).eq('deal_id',dealId).eq('client_id',company).single(),'dedicated inventory'))))
  const pending=await inventory()
  // Only edit this exercise's unposted PO line, with the same updates as
  // #9's updateInboundField and cancelInboundShipment. A stale edit must fail.
  async function revise(arrival,eta){
    check(arrival.shipmentId===original.arrival.shipmentId,'original open consignment only')
    const change=eta===null?{status:'cancelled'}:{eta_date:eta}
    const row=await read(staff.from('inbound_shipments').update(change)
      .eq('id',arrival.shipmentId).eq('purchase_order_id',issued[0].id).eq('client_id',company).eq('deal_id',dealId)
      .eq('status','in_transit').eq('updated_at',arrival.updatedAt).is('received_at',null)
      .select('updated_at,status,eta_date,received_at').single(),'revise open consignment')
    check(row.updated_at && row.updated_at!==arrival.updatedAt && row.received_at===null &&
      (eta===null?row.status==='cancelled':row.status==='in_transit' && row.eta_date===eta),'updated plan only')
    await afterRecord(row.updated_at)
    await original.checkOriginal(eta===null?'held':'in_transit')
    if(eta && eta!==cutoff)await original.checkOriginal('held',{eta_date:eta})
    return {...arrival,updatedAt:row.updated_at}
  }
  await verify(pending,original.arrival,revise)
  check(same(await inventory(),pending),'delay and cancellation changed no stock')
  await byOrder(0,80)
  await byOrder(1,100)
  const remaining=await schedule(issued[0],20,first)
  check(remaining.arrival.shipmentId!==original.arrival.shipmentId && same(await inventory(),pending),
    'new replacement plan without posting')
  check(await remaining.post()===first && await remaining.post()===first,'same receipt retry')
  await original.checkOriginal('held')
  await remaining.checkOriginal('received')
  console.log('PASS HQ original receipt / first 80, same 20 with ETA change, cancellation held after replacement, no booking retry')
  const posted=await inventory()
  check(same(posted[1],pending[1]),'second PO untouched by first receipt')
  const current=await verify(posted,null)
  const month=previousMonth(today)
  for(const {orderId} of orders)await storageHeld(staff,dealId,orderId,month,today,'sales')
  check(same(await inventory(),posted),'POS correction changed no stock')
  console.log('PASS HQ sales pair / #9 issued 100 each. 20 delayed, cancelled, unplanned, replaced. Received 80 + 20 once and 100. '+
    'Synthetic close, grants, counts and POS 8 and 5 to 7 only. No reorder or accounting authority.')
  return current
}

function previousMonth(asOf){
  const first=new Date(asOf.slice(0,7)+'-01T00:00:00Z')
  first.setUTCMonth(first.getUTCMonth()-1)
  return first.toISOString().slice(0,7)
}

// Observe only table names. Each request keeps the actual signed-in client,
// RLS and unmodified response. A generic hold before login is not sufficient.
async function storageHeld(db,deal,order,month,asOf,role){
  const tables=[]
  let consulted=0
  const missing=async()=>{consulted++;return null}
  const observed={auth:db.auth,from(table){tables.push(table);return db.from(table)}}
  const result=await readStorageAccounting(observed,deal,order,month,asOf,
    {contract:missing,warehouse:missing,reports:missing,approvals:missing,book:missing})
  check(same(result,{state:'held',reportRevision:null,reportAction:null,bookStatus:'unverified',invoiceJpy:null,matchedInvoiceJpy:null,journal:null,activeCount:null,
    canPost:false,canIssue:false,canPay:false,canRetry:false,orderShareJpy:null,bankReceivedJpy:null}) &&
    !consulted && tables.includes('profiles'),'no invoice inference, financial record access or authority')
  if(role==='admin'){
    check(tables.includes('factory_purchase_orders') && tables.includes('deal_quotes') &&
      tables.filter(t=>t==='storage_billing').length===1,'assigned administrator reached the missing invoice')
  }else{
    check(!tables.includes('storage_billing') && !tables.includes('factory_purchase_orders') &&
      tables.includes('order_agreements')===(role==='sales'),'sales and customer stop before accounting evidence')
  }
}

// Called after the two supplier journals in --accounts. No company invoice,
// historical stock or billing basis is created to complete this exercise.
export async function verifyAssignedStorage({staff,client,dealId,orders,asOf}){
  const actors=await isolatedActors([staff,client])
  const month=previousMonth(asOf)
  const deal=await read(staff.from('deals').select('client_id,sales_user_id,archived_at')
    .eq('id',dealId).single(),'current case for storage review')
  const admin=await read(staff.from('profiles').select('id,role').eq('id',actors.get(staff)).single(),'assigned administrator')
  const buyer=await read(client.from('profiles').select('id,role,client_id').eq('id',actors.get(client)).single(),'own customer')
  check(admin.role==='admin' && admin.id===deal.sales_user_id && deal.archived_at===null &&
    buyer.role==='client' && buyer.client_id===deal.client_id && orders.length===2 &&
    orders[0].orderId!==orders[1].orderId,'same two-order case with distinct admin and customer')
  const absent=async()=>{
    const result=await staff.from('storage_billing').select('id',{head:true,count:'exact'})
      .eq('client_id',deal.client_id).eq('billing_month',month)
    check(!result.error && result.count===0,'verified absence of a previous-month company bill')
  }
  await absent()
  for(const {orderId} of orders){
    await storageHeld(staff,dealId,orderId,month,asOf,'admin')
    await storageHeld(client,dealId,orderId,month,asOf,'client')
  }
  await verifySyntheticStorage({staff,client,dealId,orders,month,asOf,actorId:admin.id,clientId:deal.client_id})
  await absent()
  console.log('PASS HQ company storage / assigned administrator verified the missing DB invoice on both POs. '+
    'No recorded storage amount, journal, posting or allocation. Customer stopped before invoice lookup.')
}

// This replay supplies ONLY a fictitious prior month. It is separate from
// the two unmodified, signed-in missing-invoice checks above. The order,
// quote, approvals, agreement, profile and login still come from the caller.
export function withSyntheticMonth(db,tables){
  return {auth:db.auth,from(table){
    if(!Object.hasOwn(tables,table)){
      check(['profiles','deals','order_agreements','factory_purchase_orders','client_document_packets',
        'client_document_responses','deal_quotes'].includes(table),'only signed-in purchase sources')
      return db.from(table)
    }
    return {select(fields,options){
      const head=options?.head===true
      check(head===['inbound_shipments','shipment_plans'].includes(table) &&
        (options?.count==='exact'||table==='inventory_items') && fields!=='*','bounded synthetic month projection')
      let rows=tables[table]
      const result=()=>({data:head?null:structuredClone(rows),count:rows.length,error:null})
      return {
        eq(k,v){rows=rows.filter(row=>row[k]===v);return this},
        lt(k,v){rows=rows.filter(row=>row[k]<v);return this},
        order(k){check(k==='id','movement order');return this},
        range(from,to){check(from===0 && to>=rows.length-1,'complete synthetic page');return this},
        limit(n){check(n===2 && rows.length<=n,'unique company bill');return this},
        returns:result,
        single(){check(rows.length===1,'dedicated stock item');return {...result(),data:structuredClone(rows[0])}},
        then(resolve,reject){return Promise.resolve(result()).then(resolve,reject)},
      }
    }}
  }}
}

export function syntheticMonth({ref,scope,month,asOf},po){
  const {clientId,dealId}=ref,{actorId}=scope
  const itemId=randomUUID(),shipmentId=randomUUID(),lineId=randomUUID()
  const invoiceId=randomUUID(),billingId=randomUUID(),requestId=randomUUID(),reportId=randomUUID()
  const issuedAt=asOf+'T00:00:00+09:00',number='STI-'+asOf.slice(0,7).replace('-','')+'-001'
  const issuer='試験用発行元・合成経理',registration='T0000000000001'
  const rates={monthly_rate:125,in_rate:50,out_rate:35}
  const input={month,issue_date:asOf,due_date:asOf,method:'end_of_month',basis:reportId,confirmed:true,
    recipient:'warehouse-review@example.test',payment_details:'SYNTHETIC ONLY',cartons:2,in_count:1,out_count:2,tax_rate:10,...rates}
  const {storage,inbound,outbound,subtotal,tax,total}=storageInvoiceAmounts(input)
  check(total===407,'one synthetic company bill')
  const dates={created_at:issuedAt,updated_at:issuedAt}
  const common={version:1,confirmed_by:actorId,document_number:number,currency:'JPY',subtotal,tax,total}
  const snapshot={...common,input,created_at:issuedAt,client:{id:clientId,name:'合成カフェ'},issuer:{name:issuer,registration_number:registration}}
  const document={...common,...dates,id:invoiceId,deal_id:null,document_type:'storage_invoice',issued_at:issuedAt,
    issued_by_user_id:actorId,client_id:clientId,snapshot_version:1,bill_client:clientId,bill_version:1,bill_number:number,
    bill_created:issuedAt,issuer,registration,month,issue_date:asOf,due_date:asOf,method:input.method,basis:reportId,
    confirmed:true,cartons:2,in_count:1,out_count:2,tax_rate:10,...rates}
  const row={...dates,id:billingId,client_id:clientId,billing_month:month,status:'invoiced',created_by:actorId,
    request_id:requestId,invoice_document_id:invoiceId,storage_fee:storage,handling_fee_in:inbound,handling_fee_out:outbound,
    total_amount:total,snapshot,document}
  const movements=[100,-40,-20].map((quantity_delta,i)=>{
    const day=month+'-0'+(i+1)
    return {id:randomUUID(),item_id:itemId,quantity_unit:po.unit,tx_type:i?'outbound':'inbound',
      quantity_delta,occurred_on:day,created_at:day+'T03:00:00Z'}
  })
  const shipment={id:shipmentId,client_id:clientId,deal_id:dealId,purchase_order_id:po.id,status:'received',
    received_at:movements[0].created_at,received_by:actorId}
  const tables={storage_billing:[row],inventory_items:[{id:itemId,client_id:clientId,deal_id:dealId,unit:po.unit}],
    inbound_shipments:[shipment],shipment_plans:[],inventory_transactions:movements.map(m=>({...m,deal_id:dealId,created_by:actorId})),
    inbound_shipment_items:[{id:lineId,shipment_id:shipmentId,item_id:itemId,quantity_unit:po.unit,expected_quantity:100,
      received_quantity:100,inbound_shipments:shipment}]}
  const product={...paperCup,specRevision:po.spec,sku:'DEMO-CUP-350',specification:po.specification,
    basis:{kind:'approved',reference:'exercise-cup-350'}}
  const packing={sku:product.sku,specRevision:po.spec,packingRevision:'exercise-20',unit:po.unit,unitsPerCarton:20,
    outerMm:{length:300,width:300,height:300},grossGrams:10000,basis:{kind:'approved',reference:'exercise-box-20'}}
  const holding={clientId,itemId,locationId:'exercise-warehouse',unit:po.unit,sku:product.sku,
    specRevision:po.spec,packingRevision:packing.packingRevision}
  const terms={month,clientId,method:input.method,taxRate:10,...rates,revision:'exercise-contract',holding,
    master:structuredClone({product,packing})}
  const statement={...holding,month,verified:true,evidenceId:reportId,contractRevision:terms.revision,
    openingUnits:0,closingUnits:40,countedCartons:2,movements}
  const monthly={scope:'company',complete:true,reportRevision:2,statement,receipts:[{shipmentId,lineId,movementId:movements[0].id}]}
  const binding={...ref,actorId,companyId:scope.issuerId,agreementRevision:scope.revision,month,asOf,
    billingId,invoiceId,invoiceVersion:1,number,issuedAt,requestId,confirmedBy:actorId,issuer,registration,
    reportId,issueDate:asOf,dueDate:asOf,totalJpy:total}
  return {tables,binding,monthly,contract:{terms,offer:{product,packing,price:null}}}
}

// Both purchases are presented with the very same company evidence. A
// different order cannot acquire a copy of the certified item's journal.
export function syntheticClosing({binding,contract,monthly},cancelled){
  const {actorId,companyId,dealId,clientId,asOf,invoiceId,reportId,totalJpy}=binding
  const officeId='exercise-office',closedThrough=new Date(Date.parse(asOf.slice(0,7)+'-01T00:00:00Z')-86400000)
    .toISOString().slice(0,10)
  const mapping={companyId,officeId,partyId:clientId,dealId,bankCompanyId:companyId,closedThrough,
    partner:'exercise',project:'exercise',department:'exercise',account:'storage',taxCategory:'exercise'}
  const history=[],versions=[],corrections=[],entries=[]
  const actions=cancelled?['propose','correct','cancel']:['propose','correct']
  for(const [index,action] of actions.entries()){
    const revision=index+1,previous=versions.at(-1)
    history.push({approvalId:'report-'+revision,approvedOn:asOf,status:'approved',coverage:'whole',
      action:index===0?'approve':action,replaces:history.at(-1)?.approvalId??null,
      monthly:index===0?{...monthly,reportRevision:1,statement:{...monthly.statement,countedCartons:3}}:monthly})
    const source={companyId,kind:'storage',sourceId:invoiceId,revision,partyId:clientId,dealId,originalId:reportId,
      bankReference:null,postedOn:asOf,amount:{currency:'JPY',minor:totalJpy},carryingJpy:totalJpy,settledJpy:totalJpy,
      feeJpy:0,state:'matched',action,replaces:previous?.externalId??null}
    const draft=accountingReview({role:'admin',actorId},source,mapping,mockAccounting(officeId,entries),[])
    check(draft.state==='draft','synthetic storage book projection')
    const externalId='exercise-storage-'+revision
    entries.push({...draft.candidate,externalId})
    const version={approvalId:'journal-'+revision,status:'approved',source,mapping,externalId}
    versions.push(version)
    if(previous)corrections.push({evidenceId:'change-'+revision,status:'approved',coverage:'whole',before:previous,after:version})
  }
  return structuredClone({reports:{complete:true,versions:history},
    approvals:{complete:true,officeId,closedThrough,reportApprovalId:history.at(-1).approvalId,monthly,
      terms:contract.terms,versions,corrections},
    book:{mapping,source:versions.at(-1).source,entries,prior:entries.map(attempt=>({attempt,result:'accepted'}))}})
}

async function verifySyntheticStorage({staff,client,dealId,orders,month,asOf,actorId,clientId}){
  const {ref,scope}=await assignedAgreement(staff,dealId,null)
  check(scope.role==='admin' && scope.actorId===actorId && ref.clientId===clientId &&
    scope.lines.length===2,'same assigned administrator and agreed pair')
  const pair=await read(staff.from('factory_purchase_orders').select(
    'id,source_quote_id,factory_id,quantity,spec:snapshot->>spec_revision,variant:snapshot->>variant_id,'+
    'unit:snapshot->>quantity_unit,specification:snapshot->specification').eq('deal_id',dealId)
    .eq('status','ordered'),'two assigned purchase originals')
  const primary=pair.find(p=>p.specification?.fields?.capacity===350)
  const second=pair.find(p=>p.specification?.fields?.capacity===400)
  check(pair.length===2 && primary && second && primary.spec!==second.spec &&
    pair.every(p=>orders.some(o=>o.orderId===p.id) && p.quantity===100 && p.unit==='個' &&
      scope.lines.some(l=>l.quote_id===p.source_quote_id)),'two distinct approved cup specifications')
  const sample=syntheticMonth({ref,scope,month,asOf},primary)
  const active=syntheticClosing(sample,false),cancelled=syntheticClosing(sample,true)
  const missing={...active,book:null}
  async function inspect(db,po,closing){
    const orderId=po.id,line=scope.lines.find(l=>l.quote_id===po.source_quote_id)
    const key={...sample.binding,orderId,variantId:po.variant,specRevision:po.spec,quoteId:po.source_quote_id,
      supplierId:po.factory_id,units:po.quantity,unit:po.unit,priceRevision:line.price_revision}
    const calls=[],grant=new AbortController()
    const owner=(name,record)=>async lookup=>{
      check(same(lookup,{dealId,orderId,month,asOf}),'fixed source scope')
      calls.push(name)
      return {key,record,invalidated:grant.signal}
    }
    const records={contract:owner('contract',sample.contract),warehouse:owner('warehouse',sample.monthly),
      reports:owner('reports',closing.reports),approvals:owner('approvals',closing.approvals),book:owner('book',closing.book)}
    try{
      const result=await readStorageAccounting(withSyntheticMonth(db,sample.tables),dealId,orderId,month,asOf,records)
      check(result.orderShareJpy===null && result.bankReceivedJpy===null && result.canPost===false &&
        result.canIssue===false && result.canPay===false && result.canRetry===false,'no inferred purchase share or financial operation')
      if(db===client || po===second){
        check(result.state==='held' && result.bookStatus==='unverified' && result.invoiceJpy===null &&
          result.activeCount===null && result.journal===null &&
          (db===client?!calls.length:calls.includes('reports') && !calls.includes('approvals') && !calls.includes('book')),
        'customer sees no evidence and other specification cannot reuse the certified receipt')
      }else{
        check(calls.filter(name=>name==='reports').length===2 && calls.filter(name=>name==='book').length===2 &&
          result.reportRevision===2 && result.scope==='company' && result.month===month,'stable report and book reread')
      }
      return result
    }finally{grant.abort()}
  }
  const both=async closing=>Promise.all([inspect(staff,primary,closing),inspect(staff,second,closing)])
  const posted=await both(active),[first]=posted
  check(first.state==='read' && first.reportAction==='correct' && first.bookStatus==='matched' &&
    first.activeCount===1 && first.matchedInvoiceJpy===407 && first.journal.state==='active' &&
    same(first.journal.versions.map(v=>v.action),['propose','correct']) &&
    posted.filter(r=>r.matchedInvoiceJpy!==null).length===1 && same(posted,await both(active)),
  'one corrected company charge across both purchase paths, unchanged on replay')
  const [absent]=await both(missing)
  check(absent.state==='held' && absent.reportAction==='correct' && absent.bookStatus==='missing' &&
    absent.journal===null && absent.activeCount===null && absent.matchedInvoiceJpy===null,'absent book is not cancellation')
  const [removed]=await both(cancelled)
  check(removed.state==='read' && removed.reportAction==='cancel' && removed.bookStatus==='matched' &&
    removed.journal.state==='cancelled' && removed.activeCount===0 && removed.invoiceJpy===407 &&
    removed.matchedInvoiceJpy===null && same(removed.journal.versions.map(v=>v.action),['propose','correct','cancel']),
  'whole cancellation leaves no active storage journal')
  await inspect(client,primary,active)
  console.log('PASS HQ synthetic month / original assigned order identities, one dedicated item, two purchase paths. '+
    'Corrected JPY 407 once on replay. No allocation, missing book distinct from cancellation. No historical DB write.')
}
