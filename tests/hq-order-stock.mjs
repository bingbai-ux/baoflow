// Extra branch of #9's isolated cup journey. Ship 60 straight to the
// customer, receive the remaining 40 into stock and request 10 from there.
// The separate --supply pair sends both approved orders to the warehouse.
import {isDeepStrictEqual as same} from 'node:util'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {readOrderStock,readOrderStockByPurchase,readOrderSupplyByPurchase} from '../src/lib/finance/delivery-balance.ts'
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

export async function verifyOrderStock({staff,colleague,client,foreign,orderId,company,dealId,agreementId,today,uuid,inspect,
  order,other,readAtClose}){
  const {ref,actors,plus,through,cutoff}=await isolatedStock({staff,colleague,client,foreign,company,dealId,agreementId,today})
  const verifySupply=verifyPurchaseSupply({staff,colleague,foreign,ref,orderId,order,other,
    salesId:actors.get(staff),buyerId:actors.get(client),from:today,through,cutoff,readAtClose})
  const inbound=(q,item_id)=>staff.rpc('create_inbound_shipment_atomic',{
    p_input:{purchase_order_id:orderId,deal_id:dealId,client_id:company,request_key:uuid(),
      ...(item_id?{shipped_on:today}:{}),
      lines:[{item_name:'合成カップ',quantity_unit:'個',item_id,expected_quantity:q,expected_cartons:q===20?1:2}]},
    p_shipment_no:'TEST-'+uuid()})
  // Direct plans already consume 60 approved units. A second allocation
  // to stock must fit the remaining 40, including concurrent receipts.
  const rejected=await inbound(41)
  check(rejected.error?.message==='Allocation exceeds QC approved cumulative quantity' && !rejected.data,'direct and stored units counted twice')
  const selected=(actor=staff,order=orderId,asOf=today,from)=>readOrderStockByPurchase(actor,dealId,order,asOf,from)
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
  // #9 may book the second consignment against an item created by the
  // first receipt. Neither a missing plan nor a booked plan is an arrival.
  async function receive(itemId){
    const {shipmentId}=await read(inbound(20,itemId),'book consignment')
    const receipt=()=>read(staff.from('inbound_shipment_items')
      .select('id,item_id,expected_quantity,quantity_unit,received_quantity,received_cartons').eq('shipment_id',shipmentId).single(),'receive line')
    const line=await receipt()
    check(line.expected_quantity===20 && line.quantity_unit==='個' && line.received_quantity===null &&
      line.item_id===(itemId??null),'planned receipt')
    held(await selected())
    if(itemId){
      held(await selected(staff,orderId,cutoff,today))
      held(await supply(client))
      held(await supply(foreign))
      held(await supply(staff,cutoff,uuid()))
      await consignment([{quantity:20,eta:null}])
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
    const post=()=>read(staff.rpc('receive_inbound_shipment_atomic',{p_shipment_id:shipmentId,
      p_received:[{line_id:line.id,quantity_unit:'個',received_quantity:20,received_cartons:1}]}),'book inbound')
    check((await post()).success && (await post()).success,'idempotent inbound confirmation')
    const arrived=await receipt()
    check(arrived.item_id && arrived.received_quantity===20 && arrived.received_cartons===1,'posted receipt')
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
  await reference(2)
  if(inspect)await inspect('received',40,'250円')
  held(await estimate(colleague))
  held(await estimate(client))
  held(await estimate(foreign))
  held(await estimate(staff,month))
  held(await invoice(staff,orderId,current))
  const opened=await snapshot()
  const view=(version=opened,actor=staff,source=ref)=>readOrderStock(actor,source,today,version)
  const paired=async (version=opened,asOf=today,from)=>{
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
  held(await view(opened,staff,{...ref,seq:seq+1}))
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
  const header=await requestUnits(null,4,6)
  check(header.status==='requested' && same(await paired(),expected(0)),'request is not a hold')
  await reserve(header)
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
  for(let attempt=0;attempt<2;attempt++){
    await read(staff.rpc('ship_shipment_request_atomic',{p_request_id:header.id}),'ship or recover')
    const next=await snapshot()
    check(same(await paired(next),expected(0,true)),'outbound and released hold')
    await dispatch(next,cutoff,today,10,0)
    // A stock snapshot after the requested cutoff cannot prove a prior zero.
    await dispatch(next,today,plus(today,-1),null,0)
  }
  // Pending requests are not reservations. Check the effect of further
  // requests and cancellation against the same selected purchase.
  const posted=await snapshot()
  const afterShipment=await inventory()
  check(afterShipment.quantity_on_hand===30 && afterShipment.cartons_on_hand===2 && afterShipment.cartons_verified===false,
    'shipment left an unverified former carton count')
  await afterRecord(afterShipment.updated_at)
  const movement=await read(staff.from('inventory_transactions').select('id,quantity_delta')
    .eq('item_id',item).eq('tx_type','outbound').single(),'one posted outbound')
  check(movement.quantity_delta===-10,'only the requested ten left inventory')
  await verifySupply(posted,{movementId:movement.id,requestId:header.id})
  check(same(posted,await snapshot()),'forecast must not change stock')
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
export async function verifyPairStock({staff,colleague,client,foreign,company,dealId,agreementId,orders,today,uuid,readCaseAtClose}){
  const {ref,actors,through,cutoff}=await isolatedStock({staff,colleague,client,foreign,company,dealId,agreementId,today})
  const salesId=actors.get(staff),buyerId=actors.get(client)
  const profile=await read(staff.from('profiles').select('role').eq('id',salesId).single(),'assigned role')
  const deal=await read(staff.from('deals').select('sales_user_id,client_id,simple_status,archived_at')
    .eq('id',dealId).single(),'assigned stock case')
  check(profile.role==='sales' && deal.sales_user_id===salesId && deal.client_id===company &&
    deal.archived_at===null && deal.simple_status==='in_production','assigned sales case before allocation')
  const rows=await read(staff.from('factory_purchase_orders').select('id,source_quote_id,status,quantity,snapshot')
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
    const {shipmentId}=await read(staff.rpc('create_inbound_shipment_atomic',{
      p_input:{purchase_order_id:order.id,deal_id:dealId,client_id:company,request_key:uuid(),
        ...(itemId?{shipped_on:today,eta_date:cutoff}:{}),
        lines:[{item_name:'合成カップ '+order.snapshot.specification.fields.capacity,quantity_unit:'個',
          item_id:itemId,expected_quantity:quantity,expected_cartons:quantity/20}]},
      p_shipment_no:'TEST-'+uuid()}),'book stock for this order')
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
    return {post,arrival:{shipmentId,lineId:planned.id,updatedAt:plan.updated_at}}
  }
  const first=await (await schedule(issued[0],80)).post()
  const second=await (await schedule(issued[1],100)).post()
  check(first!==second,'one dedicated stock item for each PO')
  const original=await schedule(issued[0],20,first)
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
    return {...arrival,updatedAt:row.updated_at}
  }
  await verify(pending,original.arrival,revise)
  check(same(await inventory(),pending),'delay and cancellation changed no stock')
  const remaining=await schedule(issued[0],20,first)
  check(remaining.arrival.shipmentId!==original.arrival.shipmentId && same(await inventory(),pending),
    'new replacement plan without posting')
  check(await remaining.post()===first && await remaining.post()===first,'same receipt retry')
  const posted=await inventory()
  check(same(posted[1],pending[1]),'second PO untouched by first receipt')
  await verify(posted,null)
  const month=previousMonth(today)
  for(const {orderId} of orders)await storageHeld(staff,dealId,orderId,month,today,'sales')
  check(same(await inventory(),posted),'POS correction changed no stock')
  console.log('PASS HQ sales pair / #9 issued 100 each. 20 delayed, cancelled, unplanned, replaced. Received 80 + 20 once and 100. '+
    'Synthetic close, grants, counts and POS 8 and 5 to 7 only. No reorder or accounting authority.')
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
    {contract:missing,warehouse:missing,approvals:missing,book:missing})
  check(same(result,{state:'held',invoiceJpy:null,matchedInvoiceJpy:null,journal:null,activeCount:null,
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
  await absent()
  console.log('PASS HQ company storage / assigned administrator reached the missing invoice on both POs. '+
    'No storage amount, journal, posting or allocation. Customer stopped before invoice lookup.')
}
