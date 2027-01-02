import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CreateInboundInput } from '../actions/inbound'
import type { OrderRef } from '../contracts/operations'
import { isQuantityUnit, type QuantityUnit } from '../process/package-spec'
import { todayInJapan } from '../process/stages'
import { completedNotes } from '../shipping/completed-notes'
import { readPages } from '../supabase/read-pages'
import { isInventoryInteger } from '../utils/inventory-validation'
import { amount, check, id, instantNs, isoDay, stableSnapshot } from './check'
import { closedReceiptPlans, readAllocatedStock, preparePurchaseStock, readBookedReceipt, readBookedUnits, readStockDeal, type PurchaseRegister } from './stock-source'
import { prepareReplenishment, type InboundItem, type PurchaseReplenishmentReader, type SupplyReader } from './replenishment'
import { stockId } from '../warehouse/stock-ledger'
import { readInvoicePackets, readReceiptScope } from './factory-receipts'

type Scope=Awaited<ReturnType<typeof readReceiptScope>>
type Purchase={id:string;deal_id:string;factory_id:string;status:'ordered'|'cancelled';source_quote_id:string;production?:unknown;itemName?:unknown;
  quantity:number;variant:string;spec:string;revision:string;unit:QuantityUnit;frozen:number}
type Quote={id:string;deal_id:string;status:string;factory_id:string;variant_id:string;spec_revision:string;production?:unknown;
  price_revision:string|null;quantity:number;quantity_unit:string}
type Lot={id:string;deal_id:string;order_id:string;quantity:number;unit:string}
type One<T>=T|T[]|null
type Plan={id:string;order_id:string;deal_id:string;client_id:string;factory_id:string;quantity:number;
  phase1:boolean;unit:string;created_at:string;
  fulfillment_loads:One<{lot_id:string;shipping_ref:string;pickup_on:string}>;
  shipment_delivery_documents:One<{id:string;document_number:string;plan:string;client:string;units:string;
    qty:string;ref:string;received:string}>;
  shipment_mail_receipts:{id:string;event_key:string;status:string}[]}
type Event={id:string;plan_id:string;kind:'factory_dispatched'|'carrier_delivered';occurred_at:string}
type Receipt={id:string;plan_id:string;received_on:string;quantity:number;created_by:string}
type Inspection=Omit<Receipt,'quantity'> & {accepted:number;defective:number;resolves:string|null}
const reason='注文と配送・検収の記録を確認してください'
const events=['factory_dispatched','carrier_delivered']
const day=(timestamp:string)=>new Date(timestamp).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'})
function one<T>(value:One<T>){
  check(value!==undefined,reason)
  if(!Array.isArray(value))return value
  check(value.length===0 || (value.length===1 && value[0]!=null),reason)
  return value[0]??null
}

async function evidence(db:SupabaseClient,ref:OrderRef,scope:Scope,details:boolean|'inbound',postedBy?:bigint){
  const invoice=await readInvoicePackets(db,ref,scope)
  const response=await db.from('client_document_responses').select('packet_id,decision')
    .eq('packet_id',invoice.approvalId).single()
  check(!response.error && response.data?.packet_id===invoice.approvalId && response.data.decision==='approved',reason)
  const stage=await db.from('deals').select('id,client_id,sales_user_id,archived_at,simple_status')
    .eq('id',ref.dealId).single()
  const deal=stage.data
  check(!stage.error && deal?.id===ref.dealId && deal.client_id===ref.clientId && deal.sales_user_id===scope.actorId &&
    deal.archived_at===null && ['paid','data_confirmed','in_production','shipped','delivered'].includes(deal.simple_status),reason)

  // Keep all plans, including a missing load, and all orders, including a cancellation.
  // An inner join or pre-filter could silently remove an unresolved shipment.
  async function forDeal<T extends {id:string;deal_id:string}>(table:string,fields:string){
    const result=await readPages<T>((from,to)=>{
      const query=db.from(table).select(fields,{count:'exact'}).eq('deal_id',ref.dealId)
      if(table==='deal_quotes')query.eq('status','approved')
      return query.order('id').range(from,to).returns<T[]>()
    })
    check(!result.error && result.rows.every(row=>id(row.id) && row.deal_id===ref.dealId),reason)
    return result.rows
  }
  const [orders,quotes,lots,plans]=await Promise.all([
    forDeal<Purchase>('factory_purchase_orders','id,deal_id,factory_id,status,source_quote_id,quantity,'+
      'variant:snapshot->>variant_id,spec:snapshot->>spec_revision,revision:snapshot->>agreement_revision,'+
      'unit:snapshot->>quantity_unit,frozen:snapshot->quantity'+
      (details==='inbound'?',itemName:snapshot->item_name':details?',production:snapshot->production_lead_days':'')),
    forDeal<Quote>('deal_quotes','id,deal_id,status,factory_id,variant_id,spec_revision,price_revision,quantity,quantity_unit'+
      (details===true?',production:factory_response->line->production_lead_days':'')),
    forDeal<Lot>('fulfillment_lots','id,deal_id,order_id,quantity,unit'),
    forDeal<Plan>('shipment_plans','id,order_id,deal_id,client_id,factory_id,quantity,created_at,'+
      'phase1:snapshot->phase1,unit:snapshot->>quantity_unit,fulfillment_loads(lot_id,shipping_ref,pickup_on),'+
      'shipment_delivery_documents(id,document_number,plan:snapshot->>plan_id,client:snapshot->>client_id,'+
      'units:snapshot->>quantity_unit,qty:snapshot->>quantity,ref:snapshot->>shipping_ref,received:snapshot->>received_on),'+
      'shipment_mail_receipts(id,event_key,status)'),
  ])
  check(orders.length===scope.lines.length && quotes.length===orders.length &&
    orders.every(o=>o.status==='ordered') && plans.every(p=>p.client_id===ref.clientId && p.phase1===true),reason)
  const notices=plans.flatMap(p=>p.shipment_mail_receipts)
  check(new Set(notices.map(n=>n.id)).size===notices.length,reason)
  const reports:Event[]=[],milestones:Event[]=[],receipts:Receipt[]=[],inspections:Inspection[]=[]
  for(let start=0;start<plans.length;start+=64){
    const ids=plans.slice(start,start+64).map(p=>p.id)
    async function forPlans<T extends {id:string;plan_id:string}>(table:string,fields:string,onlyEvents=false){
      const result=await readPages<T>((from,to)=>{
        const query=db.from(table).select(postedBy===undefined?fields:fields+',created_at',{count:'exact'}).in('plan_id',ids)
        if(onlyEvents)query.in('kind',events)
        return query.order('id').range(from,to).returns<T[]>()
      })
      check(!result.error && result.rows.every(row=>id(row.id) && ids.includes(row.plan_id)),reason)
      // #9 permits an earlier receipt date. It cannot establish that the
      // inspection was already on file at the close of that earlier month.
      if(postedBy!==undefined)for(const row of result.rows)
        check('created_at' in row && id(row.created_at) && instantNs(row.created_at)<=postedBy,reason)
      return result.rows
    }
    const [r,m,c,i]=await Promise.all([
      forPlans<Event>('fulfillment_reports','id,plan_id,kind,occurred_at',true),
      forPlans<Event>('shipment_milestones','id,plan_id,kind,occurred_at',true),
      forPlans<Receipt>('shipment_customer_receipts','id,plan_id,quantity,received_on,created_by'),
      forPlans<Inspection>('fulfillment_inspections','id,plan_id,accepted,defective,resolves,received_on,created_by'),
    ])
    reports.push(...r)
    milestones.push(...m)
    receipts.push(...c)
    inspections.push(...i)
  }
  for(const rows of [reports,inspections,receipts])check(new Set(rows.map(r=>r.id)).size===rows.length,reason)
  check(stableSnapshot(reports)===stableSnapshot(milestones),reason)
  return {stage:deal.simple_status as string,invoice,orders,quotes,lots,plans,reports,receipts,inspections}
}

type Evidence=Awaited<ReturnType<typeof evidence>>

function reconcilePlan(plan:Plan,data:Evidence,today:string){
  const belongs=(row:{plan_id:string})=>row.plan_id===plan.id
  const timeline=data.reports.filter(belongs)
  check(timeline.every(r=>events.includes(r.kind)) && new Set(timeline.map(r=>r.kind)).size===timeline.length,reason)
  const sent=timeline.find(r=>r.kind==='factory_dispatched'),arrived=timeline.find(r=>r.kind==='carrier_delivered')
  const created=instantNs(plan.created_at)
  check(day(plan.created_at)<=today && (sent || data.stage==='in_production'),reason)
  if(sent)check(instantNs(sent.occurred_at)>=created && day(sent.occurred_at)<=today,reason)
  if(arrived)check(sent && instantNs(arrived.occurred_at)>=instantNs(sent.occurred_at) && day(arrived.occurred_at)<=today,reason)

  // A receipt mirrors only the accepted part of an inspection. A recheck must
  // resolve one exact, previously defective part on this same plan.
  const receipts=new Map(data.receipts.filter(belongs).map(r=>[r.id,r]))
  const checks=data.inspections.filter(belongs)
  const resolved=new Set<string>()
  let accepted=0,defects=0,resolvedDefects=0,last=''
  for(const i of checks){
    check(arrived && id(i.created_by) && isoDay(i.received_on) && day(arrived.occurred_at)<=i.received_on &&
      i.received_on<=today && amount(i.accepted) && amount(i.defective) && i.accepted+i.defective>0,reason)
    if(i.resolves!==null){
      const prior=checks.find(p=>p.id===i.resolves)
      check(prior && prior.resolves===null && !resolved.has(prior.id) && prior.defective===i.accepted &&
        i.defective===0 && prior.received_on<=i.received_on,reason)
      resolved.add(prior.id)
      resolvedDefects+=i.accepted
    }
    defects+=i.defective
    if(!i.accepted)continue
    const r=receipts.get(i.id)
    check(r && r.quantity===i.accepted && r.received_on===i.received_on && r.created_by===i.created_by,reason)
    receipts.delete(i.id)
    accepted+=r.quantity
    if(last<r.received_on)last=r.received_on
  }
  const openDefects=defects-resolvedDefects
  check(!receipts.size && amount(accepted) && amount(openDefects) && accepted+openDefects<=plan.quantity,reason)
  const full=accepted===plan.quantity
  const doc=one(plan.shipment_delivery_documents)
  const mail=one(plan.shipment_mail_receipts)
  check(Array.isArray(plan.shipment_mail_receipts) && (!doc || (full && doc.received===last &&
    doc.client===plan.client_id && doc.plan===plan.id && doc.qty===String(accepted) && doc.units===plan.unit &&
    doc.ref===one(plan.fulfillment_loads)?.shipping_ref && id(doc.id) && id(doc.document_number))) &&
    (!mail || (doc && id(mail.id) && mail.event_key===plan.id+':delivery' &&
      ['reserved','accepted','unknown','rejected'].includes(mail.status))),reason)
  if(data.stage==='delivered')check(full && doc && mail?.status==='accepted',reason)
  return {accepted,openDefects,resolvedDefects,full}
}

function project(data:Evidence,scope:Scope,ref:OrderRef,today:string){
  const {orders,quotes,lots,plans,stage}=data
  const delivered=stage==='delivered',shipped=delivered || stage==='shipped'
  check((shipped || stage==='in_production' || !plans.length) &&
    [...plans,...lots].every(row=>orders.some(o=>o.id===row.order_id)),reason)
  const shippingRefs=new Set<string>()
  // Preserve agreement order. Never add differently specified SKUs or units.
  const lines=scope.lines.map((line,index)=>{
    const q=quotes.find(r=>r.id===line.quote_id)
    const o=orders.find(r=>r.source_quote_id===line.quote_id)
    check(q && o && q.status==='approved' && q.variant_id===data.invoice.lines[index].variantId &&
      o.variant===q.variant_id && id(o.spec) && q.spec_revision===o.spec && id(o.factory_id) &&
      o.factory_id===q.factory_id && o.revision===scope.revision &&
      (line.spec_revision===undefined || line.spec_revision===o.spec) &&
      (q.price_revision===null?q.id:q.price_revision)===line.price_revision &&
      isQuantityUnit(o.unit) && o.unit===q.quantity_unit && o.unit===line.quantity_unit &&
      o.quantity===line.quantity && o.frozen===o.quantity && o.quantity===q.quantity,reason)
    const remaining=new Map<string,number>()
    let allocated=0
    for(const lot of lots.filter(l=>l.order_id===o.id)){
      check(lot.unit===o.unit && amount(lot.quantity,1),reason)
      remaining.set(lot.id,lot.quantity)
      allocated+=lot.quantity
    }
    check(allocated<=o.quantity,reason)
    const result={unit:o.unit,ordered:o.quantity,planned:0,accepted:0,openDefects:0,resolvedDefects:0,planCount:0,receivedCount:0}
    for(const p of plans.filter(p=>p.order_id===o.id)){
      const load=one(p.fulfillment_loads)
      check(load && p.factory_id===o.factory_id && p.unit===o.unit && amount(p.quantity,1) && id(load.shipping_ref) &&
        !shippingRefs.has(load.shipping_ref) && isoDay(load.pickup_on),reason)
      shippingRefs.add(load.shipping_ref)
      const left=remaining.get(load.lot_id)
      check(left!==undefined && p.quantity<=left,reason)
      remaining.set(load.lot_id,left-p.quantity)
      const counts=reconcilePlan(p,data,today)
      result.planCount++
      result.planned+=p.quantity
      result.accepted+=counts.accepted
      result.openDefects+=counts.openDefects
      result.resolvedDefects+=counts.resolvedDefects
      if(counts.full)result.receivedCount++
    }
    if(shipped)check(result.planned===o.quantity,reason)
    return result
  })
  if(delivered)check(completedNotes(ref.dealId,ref.clientId,orders.map(o=>({
    id:o.id,deal_id:o.deal_id,status:o.status,quantity:o.quantity,snapshot:{spec_revision:o.spec,quantity_unit:o.unit},
  })),plans),reason)
  return {state:'read',delivery:delivered?'delivered':'pending',warehouseOnHand:null,lines} as const
}

type Delivery=ReturnType<typeof project>

// Interleave the two observations: order, stock, order, stock. An allocation
// committed during the second order read can change without a stock version
// change. Each comparison ends at its own last read, never at a future save.
async function checkDelivery<T>(db:SupabaseClient,reference:OrderRef,today:string,
  projectResult:(view:Delivery,order:{first:Evidence;scope:Scope;ref:OrderRef;recheck:()=>Promise<void>})=>Promise<T>,
  details:boolean|'inbound'=false){
  try{
    check(typeof today==='string' && isoDay(today),reason)
    const ref=structuredClone(reference)
    const scope=await readReceiptScope(db,ref)
    const first=await evidence(db,ref,scope,details)
    async function recheck(){
      check(stableSnapshot(first)===stableSnapshot(await evidence(db,ref,scope,details)) &&
        stableSnapshot(scope)===stableSnapshot(await readReceiptScope(db,ref)),reason)
    }
    const result=await projectResult(project(first,scope,ref,today),{first,scope,ref,recheck})
    check(stableSnapshot(ref)===stableSnapshot(reference),reason)
    return result
  }catch{return {state:'held'} as const}
}

export function readDeliveryBalance(db:SupabaseClient,reference:OrderRef,today:string){
  return checkDelivery(db,reference,today,async(view,{recheck})=>{
    await recheck()
    return view
  })
}

// A selected warehouse item is not a customer delivery. Only report the
// disjoint counts for a fully allocated, single-line PO with its own receipt.
// No inference of the customer's usage, warehouse count or stock by lot.
export async function readOrderStock(db:SupabaseClient,reference:OrderRef,today:string,
  selected:Parameters<typeof readAllocatedStock>[1],dispatchFrom?:string){
  return orderStock(db,reference,today,{selected},dispatchFrom)
}

// The deal page already has these two keys. A replacement PO, even for
// identical goods, must not silently replace the one viewed by the salesperson.
export function readOrderStockByPurchase(db:SupabaseClient,dealId:string,orderId:string,
  today:string,dispatchFrom?:string){
  return byPurchase(db,dealId,orderId,today,dispatchFrom,false)
}

// The regular balance still requires every receipt. Only this planning
// observation can show an explicitly linked, not yet received consignment.
export function readOrderSupplyByPurchase(db:SupabaseClient,dealId:string,orderId:string,
  today:string,dispatchFrom:string,reader?:SupplyReader){
  return byPurchase(db,dealId,orderId,today,dispatchFrom,true,reader)
}

const previousDay=(today:string)=>new Date(Date.parse(today)-86400000).toISOString().slice(0,10)

// Staff open this at any time of day. Never advance the closing date
// just to include a posted receipt. The optional manual lookup is exclusive
// of any replenishment reader. Normal reads never select request numbers.
export function readCurrentOrderSupply(db:SupabaseClient,dealId:string,orderId:string,source?:SupplyReader|'outbound-requests'){
  const observedAt=new Date().toISOString()
  const today=todayInJapan()
  const reader=source==='outbound-requests'?undefined:source
  const from=reader?.source==='record'?reader.from:previousDay(today)
  return byPurchase(db,dealId,orderId,today,from,true,reader,observedAt,source==='outbound-requests')
}

// Only the current sales assignee may combine the register with explicitly
// shared evidence. Never fall back to a dispatch count or an earlier result.
export async function readReplenishmentByPurchase(db:SupabaseClient,dealId:string,orderId:string,
  today:string,dispatchFrom:string,reader:SupplyReader){
  const result=await readOrderSupplyByPurchase(db,dealId,orderId,today,dispatchFrom,reader)
  return result.state==='read' && result.replenishment ? result.replenishment : {state:'held'} as const
}

async function salesAgreement(db:SupabaseClient,dealId:string){
  const {actor,client}=await readStockDeal(db,dealId)
  const {data:a,error}=await db.from('order_agreements').select('id,deal_id,seq,status,revision:snapshot->>revision')
    .eq('deal_id',dealId).eq('status','agreed').single<{id:string;deal_id:string;seq:number;status:string;revision:string}>()
  check(!error && a && id(a.id) && a.deal_id===dealId && a.status==='agreed' && amount(a.seq,1) && id(a.revision),reason)
  const ref={dealId,clientId:client,agreementId:a.id,seq:a.seq}
  return {actor,ref,revision:a.revision}
}

async function byPurchase(db:SupabaseClient,dealId:string,orderId:string,
  today:string,dispatchFrom:string|undefined,arrivals:boolean,reader?:SupplyReader,observedAt?:string,requestNumbers=false){
  try{
    if(requestNumbers)check(typeof window==='undefined' && observedAt && arrivals && !reader,reason)
    check(id(orderId) && stockId.test(orderId) && isoDay(today),reason)
    if(arrivals)check(id(dispatchFrom) && isoDay(dispatchFrom) && dispatchFrom<today,reason)
    // Record-backed readers are always live. Apply the same Tokyo cutoff
    // as readCaseSupply even when the caller specifies a dispatch window.
    if(reader?.source==='record'){
      observedAt??=new Date().toISOString()
      check(today===todayInJapan() && reader.from===dispatchFrom,reason)
    }
    const {ref,actor,revision}=await salesAgreement(db,dealId)
    return await orderStock(db,ref,today,{actor,orderId,revision,arrivals,reader,observedAt,requestNumbers},dispatchFrom)
  }catch{return {state:'held'} as const}
}

type Period=Parameters<typeof preparePurchaseStock>[4]
type Prepared=Awaited<ReturnType<typeof prepareReplenishment>>
type Stock=Awaited<ReturnType<typeof readAllocatedStock>>
type StockPurchase=Parameters<PurchaseReplenishmentReader['current']>[0]

function stockLine(view:Delivery,first:Evidence,scope:Scope,index:number){
  const {quote_id}=scope.lines[index]
  const order=first.orders.find(o=>o.source_quote_id===quote_id)
  const quote=first.quotes.find(q=>q.id===quote_id)
  const line=view.lines[index]
  check(order && quote && stockId.test(order.id),reason)
  const link={actor:scope.actorId,orderId:order.id,due:line.ordered-line.planned,unit:line.unit}
  return {order,quote,line,link}
}
type StockLine=ReturnType<typeof stockLine>

// Private half of the storage review. Its caller compares both passes
// including the plan and inspection identities, not just accepted totals.
export async function readClosedDirect(db:SupabaseClient,ref:OrderRef,orderId:string,through:string){
  check(typeof window==='undefined' && isoDay(through),reason)
  const scope=await readReceiptScope(db,ref)
  check(scope.role==='admin',reason)
  const data=await evidence(db,ref,scope,false,instantNs(through+'T23:59:59.999999999+09:00'))
  const view=project(data,scope,ref,through)
  const selected=data.orders.find(o=>o.id===orderId)
  check(selected,reason)
  const index=scope.lines.findIndex(l=>l.quote_id===selected.source_quote_id)
  check(index>=0,reason)
  const {line,order,quote,link}=stockLine(view,data,scope,index)
  check(order.id===orderId && line.planCount>0 && line.receivedCount===line.planCount &&
    line.openDefects===0 && line.accepted===line.planned && line.accepted<line.ordered &&
    data.plans.filter(p=>p.order_id===orderId).every(p=>{
      const load=one(p.fulfillment_loads)
      return load && load.pickup_on<=through
    }),reason)
  const plans=await closedReceiptPlans(db,{client:ref.clientId,deal:ref.dealId},link,through)
  return {actorId:scope.actorId,companyId:scope.issuerId,order,priceRevision:quote.price_revision??quote.id,
    accepted:line.accepted,count:line.planCount,plans,proof:stableSnapshot(data)}
}

// Capture request totals within the same observation as the stock ledger.
// The request state is not a customer inspection or a movement-to-request FK.
function prepareDelivery(row:StockLine,plans:Plan[],asOf:string,register:PurchaseRegister){
  const {order,line}=row
  let shipped=0,deliveryRecorded=0,documented=0
  for(const {header,units} of register.requests.values()){
    if(header.status==='shipped')shipped+=units
    if(header.status==='delivered')deliveryRecorded+=units
  }
  // reconcilePlan has checked each note against its fully accepted plan.
  for(const plan of plans){
    if(plan.order_id===order.id && one(plan.shipment_delivery_documents))documented+=plan.quantity
  }
  return ({received,onHand,reserved,available,outbound}:Stock)=>{
    check(todayInJapan()===asOf && line.planned+received===line.ordered &&
      shipped+deliveryRecorded<=outbound,reason)
    // Reservations remain on the shelf. The two outstanding proof counts
    // overlap, so neither may be added to the other.
    const reviewUnits=line.planned+outbound
    return {direct:{planned:line.planned,accepted:line.accepted,openDefects:line.openDefects,documented},
      stock:{received,onHand,reserved,available,outbound,shipped,deliveryRecorded,
        unmatchedOutbound:outbound-shipped-deliveryRecorded,accepted:null,documented:null},
      unverified:{customerInspection:reviewUnits-line.accepted,deliveryNote:reviewUnits-documented}} as const
  }
}

function stockView({order,quote,line}:StockLine,stock:Stock,prepared?:Prepared,delivery?:ReturnType<typeof prepareDelivery>){
  // The original production quote can inform a recheck. It is neither an
  // observed duration nor a lead time promised for a new replenishment.
  const {dispatchReview:review,...counts}=stock
  const days=order.production,answer=quote.production
  let previousProductionDays:number|null=null
  if(review && review.outbound!==null && days!=null && answer!=null){
    check(amount(days) && days<=2147483647 && days===answer,reason)
    previousProductionDays=days
  }
  const replenishment=prepared && review?prepared.project(review.pending,review.outbound):null
  // Only record owners that verified the reverse item links return inbound.
  // Older readers can keep their estimate without certifying the allocation.
  const deliveryReview=delivery && (!prepared || replenishment?.inbound)?delivery(stock):null
  return {state:'read',unit:line.unit,ordered:line.ordered,...(replenishment?{replenishment}:{}),
    ...(deliveryReview?{deliveryReview}:{}),
    direct:{planned:line.planned,accepted:line.accepted,
    openDefects:line.openDefects,resolvedDefects:line.resolvedDefects,planCount:line.planCount,receivedCount:line.receivedCount},
    stock:{...counts,...(review?{dispatchReview:{...review,previousProductionDays}}:{})}} as const
}

// The PO query cannot see a second shipment newly assigned to the same
// shelf. Read the reverse links with the same staff session, in full.
export async function readItemInflows(db:SupabaseClient,itemId:string,register?:PurchaseRegister){
  check(typeof window==='undefined' && stockId.test(itemId),reason)
  type Line=InboundItem & {inbound_shipments:Partial<Pick<PurchaseRegister['plans'][number],
    'received_by'|'received_at'|'shipped_on'>>|null}
  const fields=register?',received_by,received_at,shipped_on':''
  const lines=await readPages<Line>((start,end)=>db.from('inbound_shipment_items')
    .select('id,item_id,shipment_id,quantity_unit,expected_quantity,received_quantity,received_cartons,'+
      'inbound_shipments(id,client_id,deal_id,purchase_order_id,status,updated_at,eta_date'+fields+')',{count:'exact'})
    .eq('item_id',itemId).order('id').range(start,end).returns<Line[]>())
  check(!lines.error && lines.rows.length>0,reason)
  if(register){
    const expected=new Map(register.plans.flatMap(({inbound_shipment_items,...plan})=>inbound_shipment_items
      .filter(line=>line.item_id===itemId).map(line=>[line.id,{...line,inbound_shipments:plan}] as const)))
    for(const row of lines.rows){
      const plan=row.inbound_shipments
      check(id(row.id) && row.item_id===itemId && plan && id(plan.id) &&
        plan.id===row.shipment_id && plan.client_id===register.item.client,reason)
      if(expected.has(row.id)){
        check(stableSnapshot(expected.get(row.id))===stableSnapshot(row),reason)
        expected.delete(row.id)
        continue
      }
      // A different order is immaterial only when the records prove that
      // it contributed no stock. A missing receipt is not a zero receipt.
      check((plan.status==='cancelled' && plan.received_at===null && plan.received_by===null &&
        row.received_quantity===null && row.received_cartons===null) ||
        (plan.status==='received' && id(plan.received_at) && id(plan.received_by) &&
        row.received_quantity===0 && (row.received_cartons===null || row.received_cartons===0)),reason)
    }
    check(!expected.size,reason)
  }
  return lines.rows
}

// requestUnits has grouped only this item's lines by their actual request ID.
// Use #9's printed reference for manual lookup, never as a movement or receipt ID.
function outboundReferences(requests:PurchaseRegister['requests']){
  const seen=new Set<string>()
  const rows=[]
  for(const {header:{request_no:requestNo,status},units} of requests.values()){
    check(id(requestNo) && !seen.has(requestNo),reason)
    seen.add(requestNo)
    if(status!=='shipped' && status!=='delivered')continue
    check(/^SR-[a-f0-9]{32}$/.test(requestNo),reason)
    rows.push({requestNo,quantity:units,status} as const)
  }
  return rows
}

async function prepareLine(db:SupabaseClient,ref:OrderRef,row:StockLine,period:Period,
  reader?:SupplyReader|{source:'catalog';itemId:string},plans?:Plan[]){
  const {order,link}=row
  check(amount(link.due,1),reason)
  let prepared:Prepared|undefined
  let purchase:StockPurchase|undefined
  let delivery:ReturnType<typeof prepareDelivery>|undefined
  let outboundRequests:ReturnType<typeof outboundReferences>|undefined
  const observe=reader||plans?async (register:PurchaseRegister)=>{
    check(period?.arrivals,reason)
    const {remaining,shortReceived,unplanned}=register.remainder
    if(plans && !remaining)delivery=prepareDelivery(row,plans,period.asOf,register)
    if(delivery && period.requestNumbers)outboundRequests=outboundReferences(register.requests)
    if(!reader){
      // Attaching an observer enables remainder tracking. Preserve the
      // register-only rule: a named in-transit booking can remain open,
      // but neither an unallocated unit nor a short receipt is a booking.
      check(!unplanned && !shortReceived,reason)
      const verify=async()=>{if(delivery)await readItemInflows(db,register.item.id,register)}
      await verify()
      return verify
    }
    purchase={...ref,salesId:link.actor,orderId:order.id,
      agreementRevision:order.revision,variantId:order.variant,specRevision:order.spec,
      itemId:register.item.id,updatedAt:register.item.updatedAt,unit:link.unit,asOf:period.asOf,from:period.from}
    if(reader.source==='catalog'){
      const verify=async()=>{
        if(register.item.id===reader.itemId)await readItemInflows(db,reader.itemId,register)
        check(todayInJapan()===period.asOf,reason)
      }
      await verify()
      return verify
    }
    prepared=await prepareReplenishment(reader,purchase,register)
    return prepared.recheck
  }:undefined
  const finish=await preparePurchaseStock(db,ref.dealId,ref.clientId,link,period,observe)
  return {row,finish,prepared,purchase,delivery,outboundRequests}
}

type StockChoice={selected:Parameters<typeof readAllocatedStock>[1]} |
  {actor:string;orderId:string;revision:string;arrivals:boolean;reader?:SupplyReader;observedAt?:string;requestNumbers:boolean}
function orderStock(db:SupabaseClient,reference:OrderRef,today:string,choice:StockChoice,dispatchFrom?:string){
  const item='selected' in choice?{...choice.selected}:null
  return checkDelivery(db,reference,today,async(view,{first,scope,ref,recheck})=>{
    const period=dispatchFrom===undefined?undefined:{from:dispatchFrom,asOf:today,
      arrivals:'arrivals' in choice && choice.arrivals,observedAt:'observedAt' in choice?choice.observedAt:undefined}
    if('selected' in choice){
      check(view.lines.length===1 && item && item.deal===ref.dealId && item.client===ref.clientId,reason)
      const row=stockLine(view,first,scope,0)
      check(row.line.unit===item.unit && amount(row.link.due,1),reason)
      const stock=await readAllocatedStock(db,item,row.link,recheck,period)
      check(stableSnapshot(item)===stableSnapshot(choice.selected),reason)
      return stockView(row,stock)
    }
    check(scope.role==='sales' && scope.actorId===choice.actor && scope.revision===choice.revision &&
      (view.lines.length===1 || choice.reader?.source==='record'),reason)
    const selected=first.orders.find(o=>o.id===choice.orderId)
    check(selected,reason)
    const index=scope.lines.findIndex(l=>l.quote_id===selected.source_quote_id)
    const row=stockLine(view,first,scope,index)
    const plans=choice.observedAt && (!choice.reader || choice.reader.source==='record')?first.plans:undefined
    const {finish,prepared,delivery,outboundRequests}=await prepareLine(db,ref,row,
      period && {...period,requestNumbers:choice.requestNumbers},choice.reader,plans)
    await recheck()
    const result=stockView(row,await finish(),prepared,delivery)
    if(!choice.requestNumbers)return result
    // The request list belongs to this purchase's verified item, not to a
    // specific customer inspection. No partial list for unmatched movements.
    check(outboundRequests && result.deliveryReview?.stock.unmatchedOutbound===0,reason)
    return {...result,orderId:choice.orderId,outboundRequests} as const
  },dispatchFrom!==undefined)
}

// An order fully assigned to direct delivery has no warehouse owner.
// Exclude it only if the PO also has no conflicting inbound booking or
// receipt. A cancelled booking still has to prove it was never received.
async function directOrders(db:SupabaseClient,ref:OrderRef,ids:string[]){
  type Inbound=PurchaseRegister['plans'][number]
  type Plan=Pick<Inbound,'id'|'client_id'|'deal_id'|'purchase_order_id'|'status'|'received_by'|'received_at'> &
    {inbound_shipment_items:Pick<Inbound['inbound_shipment_items'][number],
      'id'|'shipment_id'|'received_quantity'|'received_cartons'>[]}
  const excluded:Plan[]=[]
  for(let start=0;start<ids.length;start+=64){
    const orders=ids.slice(start,start+64)
    const plans=await readPages<Plan>((from,to)=>db.from('inbound_shipments')
      .select('id,client_id,deal_id,purchase_order_id,status,received_by,received_at,'+
        'inbound_shipment_items(id,shipment_id,received_quantity,received_cartons)',
      {count:'exact'}).in('purchase_order_id',orders).order('id').range(from,to).returns<Plan[]>())
    check(!plans.error,reason)
    for(const plan of plans.rows){
      const [line]=plan.inbound_shipment_items
      check(orders.includes(plan.purchase_order_id)&&plan.deal_id===ref.dealId&&plan.client_id===ref.clientId&&
        stockId.test(plan.id)&&plan.status==='cancelled'&&plan.received_at===null&&plan.received_by===null&&
        plan.inbound_shipment_items.length===1&&stockId.test(line.id)&&line.shipment_id===plan.id&&line.received_quantity===null&&
        line.received_cartons===null,reason)
      excluded.push(plan)
    }
  }
  return stableSnapshot(excluded)
}

// Both the stock selector and the forecast start at the same signed order.
// A configured record owner can choose its reporting period only after the
// agreement and selected purchase have been identified.
async function assignedCase<T>(db:SupabaseClient,dealId:string,
  read:(ref:OrderRef,rows:StockLine[],periodFor:(from:string)=>NonNullable<Period>,recheck:()=>Promise<void>,
    companyId:string,plans:Evidence['plans'])=>Promise<T>,details:true|'inbound'=true){
  try{
    const observedAt=new Date().toISOString(),asOf=todayInJapan()
    check(typeof window==='undefined',reason)
    const periodFor=(from:string)=>{
      check(isoDay(from) && from<asOf && todayInJapan()===asOf,reason)
      return {from,asOf,observedAt,arrivals:true}
    }
    const assignment=await salesAgreement(db,dealId)
    return await checkDelivery(db,assignment.ref,asOf,async(view,{first,scope,ref,recheck})=>{
      check(scope.role==='sales' && scope.actorId===assignment.actor && scope.revision===assignment.revision,reason)
      const rows=view.lines.map((_,i)=>stockLine(view,first,scope,i))
      const warehouse=rows.filter(row=>row.link.due>0)
      check(warehouse.length>0,reason)
      if(warehouse.length===rows.length)return read(ref,rows,periodFor,recheck,scope.issuerId,first.plans)
      const direct=rows.filter(row=>row.link.due===0).map(row=>row.order.id)
      check(warehouse.length+direct.length===rows.length,reason)
      const before=await directOrders(db,ref,direct)
      return read(ref,warehouse,periodFor,async()=>{
        await recheck()
        check(await directOrders(db,ref,direct)===before,reason)
      },scope.issuerId,first.plans)
    },details)
  }catch{return {state:'held'} as const}
}

// The server wires #17's assigned salesperson reader. Only the draft needs
// its current QC edition. The ordinary allocation view is still read-only.
type QualityReader=(db:SupabaseClient,key:Readonly<{
  dealId:string;companyId:string;salesId:string;quoteId:string;orderId:string;specRevision:string
}>)=>Promise<Readonly<{state:'held';dispatch:false}|{
  state:'read';dispatch:false;orderId:string;specRevision:string;unit:string;quantity:number
  approved:number;reserved:number;unallocated:number;current:boolean;available:number|null;evidence:string
}>>

type CheckedAllocation=Awaited<ReturnType<typeof inboundAllocation>>
type InboundView=Extract<CheckedAllocation,{state:'checked'}>['view']|{readonly state:'held'}

// Before the first warehouse booking there is no stock item to select.
// A QC balance does not grant permission to book. The write-time limit
// belongs to #9. Do not derive arrival dates or cartons from this PO.
export async function readPurchaseInboundAllocation(db:SupabaseClient,dealId:string,orderId:string,readQuality?:QualityReader):Promise<InboundView>{
  const result=await inboundAllocation(db,dealId,orderId,readQuality)
  return result.state==='checked'?result.view:result
}

// After an interrupted response, show only the current booking on this PO.
// Neither a match nor an absent row establishes the original write payload
// or permits a retry. A warehouse receipt is not a customer inspection.
export function readPurchaseInboundReceipt(db:SupabaseClient,dealId:string,orderId:string,requestKey:string){
  return inboundReceipt(db,dealId,orderId,requestKey)
}

type PartialBooking=Readonly<{
  version:1;quality:string;agreement_id:string;price_revision:string
  direct:number;booked:number;approved:number;origin_line?:string
}>
type SubmittedBooking=CreateInboundInput & {partial?:PartialBooking}
const partialPrefix='IB-P1-'

// The counts are those submitted before booking. A later arrival or
// reservation cannot supply a missing field in the original request.
function submittedBooking(input:SubmittedBooking,dealId:string,orderId:string){
  const {lines,request_key:key,client_id:client,shipped_on:shipped,eta_date:eta}=input
  const versioned=Object.hasOwn(input,'partial')
  const allowed=versioned?['partial']:['shipped_on','eta_date']
  check(id(dealId) && stockId.test(dealId) && id(key) && stockId.test(key) && id(client) && stockId.test(client) &&
    input.deal_id===dealId && input.purchase_order_id===orderId &&
    (shipped==null || id(shipped) && isoDay(shipped)) && (eta==null || id(eta) && isoDay(eta)) &&
    Object.keys(input).every(k=>['deal_id','client_id','purchase_order_id','request_key','lines',...allowed].includes(k)) &&
    Array.isArray(lines) && lines.length===1,reason)
  const [line]=lines
  check(Object.keys(line).every(k=>['item_id','item_name','quantity_unit','expected_quantity','expected_cartons'].includes(k)) &&
    (line.item_id==null || id(line.item_id) && stockId.test(line.item_id)) && id(line.item_name) &&
    id(line.quantity_unit) && isQuantityUnit(line.quantity_unit) && isInventoryInteger(line.expected_quantity,1) &&
    (line.expected_cartons==null || isInventoryInteger(line.expected_cartons,0)),reason)
  const partial=versioned?input.partial:undefined
  if(versioned){
    check(partial && partial.version===1 && line.quantity_unit==='個' && line.expected_cartons===1 &&
      Object.keys(partial).every(k=>['version','quality','agreement_id','price_revision','direct','booked','approved','origin_line'].includes(k)) &&
      id(partial.quality) && /^[0-9a-f]{64}$/.test(partial.quality) &&
      id(partial.agreement_id) && stockId.test(partial.agreement_id) &&
      id(partial.price_revision) && stockId.test(partial.price_revision) &&
      isInventoryInteger(partial.direct,1) && isInventoryInteger(partial.approved,1) &&
      (partial.booked===0?line.item_id===null && !Object.hasOwn(partial,'origin_line'):
        partial.booked===line.expected_quantity && id(line.item_id) && id(partial.origin_line) && stockId.test(partial.origin_line)) &&
      partial.direct+partial.booked+line.expected_quantity<=partial.approved,reason)
  }
  // 20261231092000 stores SHA-256 of jsonb_strip_nulls(p_input)::text.
  // Only the two allowlisted shapes above, including the optional v1 object.
  const text=(row:Record<string,unknown>):string=>'{'+Object.keys(row).filter(k=>row[k]!=null)
    .sort((a,b)=>a.length-b.length || (a<b?-1:a>b?1:0))
    .map(k=>JSON.stringify(k)+': '+(k==='lines'?'['+text(line)+']':
      k==='partial'&&partial?text(partial):JSON.stringify(row[k]))).join(', ')+'}'
  const digest='\\x'+createHash('sha256').update(text({...input}),'utf8').digest('hex')
  return {key,client,digest,unit:line.quantity_unit,quantity:line.expected_quantity,name:line.item_name,item:line.item_id,partial}
}

// Retrieve the two originals in one bounded read. Never reuse the first
// booking number as evidence that its item actually entered inventory.
async function partialRows(db:SupabaseClient,actor:string,deal:string,order:string,asOf:string,client:string){
  const {data,error,count}=await db.from('inbound_shipments').select(
    'id,shipment_no,source_request_key,source_input_digest,created_by,status,received_by,received_at,updated_at,inbound_shipment_items(id,shipment_id,item_id,item_name,quantity_unit,expected_quantity,expected_cartons,received_quantity,received_cartons)',
    {count:'exact'}).eq('purchase_order_id',order).eq('deal_id',deal).eq('client_id',client)
    .eq('created_by',actor).order('id').limit(2)
  check(!error && data && count===data.length && count>=1 && count<=2,reason)
  return data.map(row=>{
    check(row.created_by===actor && id(row.id) && stockId.test(row.id) &&
      row.shipment_no===partialPrefix+row.id.replaceAll('-','').slice(0,12).toUpperCase() &&
      id(row.source_request_key) && stockId.test(row.source_request_key) && id(row.source_input_digest) &&
      /^\\x[0-9a-f]{64}$/.test(row.source_input_digest) && id(row.updated_at) && instantNs(row.updated_at)<=instantNs(asOf) &&
      Array.isArray(row.inbound_shipment_items) && row.inbound_shipment_items.length===1,reason)
    return {...row,line:row.inbound_shipment_items[0]}
  })
}

async function partialSource(db:SupabaseClient,actor:string,deal:string,order:string,asOf:string,
  input:ReturnType<typeof submittedBooking>){
  const p=input.partial
  check(p,reason)
  const rows=await partialRows(db,actor,deal,order,asOf,input.client)
  const matches=rows.filter(r=>r.source_request_key===input.key)
  const [target]=matches
  check(matches.length===1 && target.source_input_digest===input.digest &&
    (target.status==='in_transit'||target.status==='received'),reason)
  const sameLine=(row:typeof target)=>row.line.shipment_id===row.id && row.line.item_name===input.name &&
    row.line.quantity_unit===input.unit && row.line.expected_quantity===input.quantity && row.line.expected_cartons===1
  check(sameLine(target) && (p.booked?target.line.item_id===input.item:target.status==='received'||target.line.item_id===null),reason)
  const origin=p.booked?rows.find(r=>r.id!==target.id && r.line.id===p.origin_line):null
  if(p.booked)check(origin && sameLine(origin) && origin.status==='received' &&
    origin.line.item_id===input.item && origin.line.received_quantity===p.booked && origin.line.received_cartons===1 &&
    id(origin.received_by) && stockId.test(origin.received_by) && id(origin.received_at) &&
    instantNs(origin.received_at)<=instantNs(origin.updated_at),reason)
  return {id:target.id,status:target.status,target,origin:origin??null}
}

// A receipt number alone is insufficient for matching a lost response.
// Keep the digest on the server and restrict its read to the assigned
// creator and this exact request. Older rows without the stamp stay held.
export async function readSubmittedInboundReceipt(db:SupabaseClient,dealId:string,orderId:string,input:SubmittedBooking){
  try{
    const original=submittedBooking(structuredClone(input),dealId,orderId)
    const result=await inboundReceipt(db,dealId,orderId,original.key,original)
    check(result.state==='read' && submittedBooking(input,dealId,orderId).digest===original.digest,reason)
    return {...result,original:'matched'} as const
  }catch{return {state:'held',canResend:false} as const}
}

async function inboundReceipt(db:SupabaseClient,dealId:string,orderId:string,requestKey:string,
  original?:ReturnType<typeof submittedBooking>){
  const held={state:'held',canResend:false} as const
  if(!id(orderId) || !stockId.test(orderId) || !id(requestKey))return held
  const full=requestKey===`${orderId}:full`
  if(!full && !stockId.test(requestKey))return held
  const result=await assignedCase(db,dealId,async(ref,rows,periodFor,recheck)=>{
    const matches=rows.filter(row=>row.order.id===orderId)
    check(matches.length===1,reason)
    const {line,link,quote}=matches[0]
    check(!full || line.planned===0,reason)
    const partial=original?.partial
    if(partial)check(partial.agreement_id===ref.agreementId && partial.price_revision===quote.price_revision &&
      partial.direct===line.planned && partial.approved<=line.ordered,reason)
    const period=periodFor(previousDay(todayInJapan()))
    const observedAt=period.observedAt
    check(observedAt,reason)
    const verify=async()=>{
      if(!original)return null
      check(!full && original.client===ref.clientId && original.unit===line.unit,reason)
      if(partial)return partialSource(db,link.actor,dealId,orderId,observedAt,original)
      const {data,error}=await db.from('inbound_shipments').select('id,shipment_no,source_input_digest,status,updated_at')
        .eq('purchase_order_id',orderId).eq('deal_id',dealId).eq('client_id',ref.clientId)
        .eq('source_request_key',requestKey).eq('created_by',link.actor).single()
      check(!error && data && data.source_input_digest===original.digest && id(data.id) && id(data.shipment_no) &&
        !data.shipment_no.startsWith(partialPrefix) &&
        (data.status==='in_transit' || data.status==='received') && id(data.updated_at) &&
        instantNs(data.updated_at)<=instantNs(observedAt),reason)
      return {id:data.id,number:data.shipment_no,status:data.status,updatedAt:data.updated_at}
    }
    const expected=await verify()
    const receipt=await readBookedReceipt(db,{deal:ref.dealId,client:ref.clientId},
      {...link,ordered:line.ordered},observedAt,recheck,requestKey)
    if(original)check(expected && receipt.shipmentId===expected.id && receipt.status===expected.status &&
      receipt.lineId!==partial?.origin_line &&
      receipt.expectedQuantity===original.quantity && stableSnapshot(await verify())===stableSnapshot(expected),reason)
    check(todayInJapan()===period.asOf,reason)
    return {state:'read',canResend:false,orderId,unit:line.unit,...receipt} as const
  },'inbound')
  return result.state==='read'?result:held
}

// #17 owns the comparison. The composition root supplies readPackingCheck,
// never a caller-provided packing result or an unchecked order selection.
type PackingReader=(db:SupabaseClient,key:Readonly<{
  dealId:string;companyId:string;agreementId:string;quoteId:string;orderId:string;specRevision:string
}>)=>Promise<Readonly<{
  state:'match'|'mismatch'|'held';unit?:string;requested?:number;reply?:number;ordered?:number
  manufacture:boolean;purchase:boolean
}>|null>

type CartonChoice=Readonly<{
  actorId:string;company:string;agreementId:string;quoteId:string;requestKey:string
  first:null|{shipmentId:string;lineId:string;input:SubmittedBooking}
}>
type CartonInput={
  request_key:string;client_id:string;deal_id:string;purchase_order_id:string
  lines:[{item_id:string|null;item_name:string;quantity_unit:'個';expected_quantity:number;expected_cartons:1}]
  partial:PartialBooking
}
const cartonId=(value:unknown):value is string=>id(value) && stockId.test(value) && value.toLowerCase()===value

// A cancelled plan is not an empty history. For the next carton require the
// whole first carton on this item's verified ledger, even for a preview.
async function cartonStock(db:SupabaseClient,order:string,booked:number,quantity:number,
  item:string|null,receipts:PurchaseRegister['plans']){
  if(booked===0){
    check(item===null,reason)
    const {error,count}=await db.from('inbound_shipments').select('id',{count:'exact'})
      .eq('purchase_order_id',order).limit(1)
    check(!error && count===0,reason)
    return null
  }
  const [plan]=receipts
  check(booked===quantity && cartonId(item) && receipts.length===1 && plan.status==='received',reason)
  const [posted]=plan.inbound_shipment_items
  check(posted.item_id===item && posted.received_quantity===quantity && posted.received_cartons===1,reason)
  return plan
}

// Tie the posted carton to the assigned creator's booking through the final
// order read. Keep the source key and stamp private, outside the review view.
async function verifyPostedCarton(plan:PurchaseRegister['plans'][number],name:string,
  read:()=>Promise<Awaited<ReturnType<typeof partialRows>>[number]>){
  const target=await read(),[posted]=plan.inbound_shipment_items
  check(target.id===plan.id && target.status===plan.status && target.updated_at===plan.updated_at &&
    target.received_by===plan.received_by && target.received_at===plan.received_at &&
    target.line.id===posted.id && target.line.shipment_id===plan.id && target.line.item_id===posted.item_id &&
    target.line.item_name===name && target.line.quantity_unit===posted.quantity_unit &&
    target.line.expected_quantity===posted.expected_quantity && target.line.expected_cartons===1 &&
    target.line.received_quantity===posted.received_quantity && target.line.received_cartons===1,reason)
  const before=stableSnapshot(target)
  return async()=>check(stableSnapshot(await read())===before,reason)
}

// The stock check alone cannot prove the original versioned request.
async function checkCartonOrigin(db:SupabaseClient,input:CartonInput,first:CartonChoice['first'],
  actor:string,observedAt:string,receipts:PurchaseRegister['plans']){
  const {deal_id:deal,purchase_order_id:order,partial,lines:[line]}=input
  const plan=await cartonStock(db,order,partial.booked,line.expected_quantity,line.item_id,receipts)
  if(first===null){
    check(!plan,reason)
    return
  }
  const original=submittedBooking(first.input,deal,order)
  check(plan && plan.id===first.shipmentId && plan.inbound_shipment_items[0].id===first.lineId &&
    original.partial?.booked===0 && cartonId(original.key) && original.key!==input.request_key && original.client===input.client_id &&
    original.partial.agreement_id===partial.agreement_id && original.partial.price_revision===partial.price_revision &&
    original.partial.direct===partial.direct && original.quantity===line.expected_quantity && original.name===line.item_name,reason)
  return verifyPostedCarton(plan,original.name,async()=>
    (await partialSource(db,actor,deal,order,observedAt,original)).target)
}

function inboundAllocation(db:SupabaseClient,dealId:string,orderId:string,readQuality?:QualityReader,
  selection?:{before:string;quantity:number;readPackingCheck:PackingReader;carton?:CartonChoice}|
    {reviewCarton:true;readPackingCheck:PackingReader}){
  return assignedCase(db,dealId,async(ref,rows,periodFor,recheck,issuer,plans)=>{
    const matches=rows.filter(row=>row.order.id===orderId)
    check(matches.length===1 && (readQuality===undefined || typeof readQuality==='function'),reason)
    const {line,link,order,quote}=matches[0]
    const draft=selection && 'before' in selection?selection:undefined
    const choice=draft?.carton
    const preview=selection && 'reviewCarton' in selection
    let candidate:Omit<CartonChoice,'first'|'requestKey'> & {quantity:number}|undefined
    let carton:CartonInput|undefined
    if(choice)check(choice.actorId===link.actor && choice.company===ref.clientId &&
      choice.agreementId===ref.agreementId && choice.quoteId===quote.id && cartonId(quote.price_revision) &&
      line.planned>0,reason)
    const period=periodFor(previousDay(todayInJapan()))
    check(period.observedAt,reason)
    const destination:{item_id:string|null}={item_id:null}
    let receipts:PurchaseRegister['plans']=[]
    const qualityKey=Object.freeze({dealId,companyId:ref.clientId,salesId:link.actor,
      quoteId:quote.id,orderId,specRevision:order.spec})
    let qc:Awaited<ReturnType<QualityReader>>|undefined
    const prepare=readQuality?{asOf:period.asOf,async observe(register:PurchaseRegister){
      if(choice || preview)check(register.cartonsVerified,reason)
      const verify=async()=>{await readItemInflows(db,register.item.id,register)}
      await verify()
      destination.item_id=register.item.id
      receipts=register.plans
      return verify
    }}:undefined
    function review(booked:number){
      check(todayInJapan()===period.asOf,reason)
      const summary={state:'read',orderId,unit:line.unit,ordered:line.ordered,
        directPlanned:line.planned,inboundBooked:booked,unallocated:link.due-booked} as const
      if(!prepare)return summary
      const reserved=booked+summary.directPlanned
      check(qc?.state==='read' && qc.dispatch===false && qc.orderId===orderId &&
        qc.specRevision===order.spec && qc.unit===summary.unit && qc.quantity===summary.ordered &&
        qc.reserved===reserved && qc.unallocated===summary.unallocated &&
        isInventoryInteger(qc.approved,reserved) && qc.approved<=summary.ordered &&
        typeof qc.current==='boolean' && (!qc.current || qc.approved>0) &&
        qc.available===(qc.current?qc.approved-reserved:null) &&
        typeof qc.evidence==='string' && /^[0-9a-f]{64}$/.test(qc.evidence),reason)
      const quality={current:qc.current,approved:qc.approved,available:qc.available}
      if(!quality.available)return {...summary,quality,preparation:null} as const
      check(id(order.itemName) && (!booked || destination.item_id),reason)
      // A quantity alone cannot identify a reviewed assignment, edition or
      // previous receipt. Keep source identities out of the #9 input.
      const reviewKey=createHash('sha256').update(stableSnapshot({ref,issuer,link,order,quote,receipts,quality:qc.evidence,
        direct:plans.filter(p=>p.order_id===orderId).map(p=>[p.id,p.quantity])})).digest('hex')
      return {...summary,quality,reviewKey,preparation:{purchase_order_id:orderId,deal_id:dealId,client_id:ref.clientId,
        line:{...destination,item_name:order.itemName,quantity_unit:line.unit}}} as const
    }
    // Run the packing check between the two assigned-order and stock reads.
    // A stale selection cannot select a different quote for the reader.
    async function verify(booked:number){
      let confirmOrigin:(()=>Promise<void>)|undefined
      if(readQuality)qc=structuredClone(await readQuality(db,qualityKey))
      if(selection){
        const current=review(booked)
        check(current.unit==='個' && 'quality' in current && current.quality.available!==null,reason)
        if(draft)check(draft.quantity<=current.quality.available && draft.quantity<=current.unallocated &&
          stableSnapshot(current)===draft.before,reason)
        const packingKey=Object.freeze({
          dealId:ref.dealId,companyId:ref.clientId,agreementId:ref.agreementId,
          quoteId:quote.id,orderId:order.id,specRevision:order.spec,
        })
        const packing=await selection.readPackingCheck(db,packingKey)
        check(packing?.state==='match' && packing.unit===current.unit && amount(packing.requested,1) &&
          packing.requested===packing.reply && packing.reply===packing.ordered &&
          packing.manufacture===false && packing.purchase===false,reason)
        if(preview){
          const quantity=packing.requested
          check([dealId,orderId,link.actor,ref.clientId,ref.agreementId,quote.id,quote.price_revision].every(cartonId) &&
            line.planned>0 && current.preparation && isInventoryInteger(quantity,1) &&
            quantity<=current.quality.available && quantity<=current.unallocated,reason)
          const before=stableSnapshot(packing)
          const plan=await cartonStock(db,orderId,booked,quantity,destination.item_id,receipts)
          if(plan){
            const asOf=period.observedAt
            check(asOf,reason)
            confirmOrigin=await verifyPostedCarton(plan,current.preparation.line.item_name,async()=>{
              const rows=await partialRows(db,link.actor,dealId,orderId,asOf,ref.clientId)
              check(rows.length===1,reason)
              return rows[0]
            })
          }
          check(stableSnapshot(await selection.readPackingCheck(db,packingKey))===before,reason)
          candidate={actorId:link.actor,company:ref.clientId,agreementId:ref.agreementId,quoteId:quote.id,quantity}
        }else if(choice && draft){
          check(packing.ordered===draft.quantity && current.preparation && qc?.state==='read' &&
            cartonId(quote.price_revision) && period.observedAt,reason)
          const {line:product,...source}=current.preparation
          carton={...source,request_key:choice.requestKey,
            lines:[{...product,quantity_unit:'個',expected_quantity:draft.quantity,expected_cartons:1}],
            partial:{version:1,quality:qc.evidence,agreement_id:ref.agreementId,price_revision:quote.price_revision,
              direct:line.planned,booked,approved:qc.approved,...(choice.first===null?{}:{origin_line:choice.first.lineId})}}
          submittedBooking(carton,dealId,orderId)
          confirmOrigin=await checkCartonOrigin(db,carton,choice.first,link.actor,period.observedAt,receipts)
        }
        check(readQuality && stableSnapshot(qc)===stableSnapshot(await readQuality(db,qualityKey)),reason)
      }
      await recheck()
      if(confirmOrigin)await confirmOrigin()
    }
    const view=review(await readBookedUnits(db,{deal:ref.dealId,client:ref.clientId},link,period.observedAt,verify,prepare))
    return {state:'checked',view,carton,candidate} as const
  },readQuality?'inbound':true)
}

// Internal review only. No request key, previous payload or authority to book.
export async function readCartonSelection(db:SupabaseClient,dealId:string,orderId:string,
  readPackingCheck:PackingReader,readQuality:QualityReader){
  const held={state:'held'} as const
  if(!cartonId(dealId) || !cartonId(orderId) || typeof readPackingCheck!=='function' ||
    typeof readQuality!=='function')return held
  const result=await inboundAllocation(db,dealId,orderId,readQuality,{reviewCarton:true,readPackingCheck})
  if(result.state!=='checked' || !result.candidate)return held
  return {state:'reviewed',selection:{...result.candidate,dealId,orderId,view:result.view}} as const
}

// Server-side draft only. The caller supplies a selection and its earlier
// review, never an item to trust. #9 still owns QC, reservation and retries.
export async function preparePurchaseInboundInput(db:SupabaseClient,dealId:string,orderId:string,
  reviewed:InboundView,quantity:number,readPackingCheck:PackingReader,
  readQuality:QualityReader){
  try{
    check(reviewed.state==='read' && 'preparation' in reviewed && reviewed.preparation &&
      reviewed.orderId===orderId && reviewed.preparation.deal_id===dealId &&
      isInventoryInteger(quantity,1) && quantity<=reviewed.unallocated && reviewed.quality.available!==null &&
      quantity<=reviewed.quality.available && typeof readQuality==='function' && typeof readPackingCheck==='function',reason)
    const before=stableSnapshot(reviewed)
    const result=await inboundAllocation(db,dealId,orderId,readQuality,{before,quantity,readPackingCheck})
    check(result.state==='checked',reason)
    const current=result.view
    check(current.state==='read' && 'preparation' in current && current.preparation &&
      quantity<=current.unallocated && stableSnapshot(current)===before && stableSnapshot(reviewed)===before,reason)
    const {line,...source}=current.preparation
    const input={...source,lines:[{...line,expected_quantity:quantity}]} satisfies CreateInboundInput
    return {state:'prepared',input} as const
  }catch{return {state:'held'} as const}
}

// One reviewed carton. Never infer an earlier request from the
// inventory item. The selected original must be supplied unchanged by #9.
export async function prepareReviewedCarton(db:SupabaseClient,selection:CartonChoice & {
  dealId:string;orderId:string;quantity:number;view:InboundView
},readPackingCheck:PackingReader,readQuality:QualityReader){
  try{
    const frozen=structuredClone(selection)
    const {dealId,orderId,actorId,company,agreementId,quoteId,requestKey,view,quantity,first}=frozen
    check([dealId,orderId,actorId,company,agreementId,quoteId,requestKey].every(cartonId) &&
      (first===null || cartonId(first.shipmentId) && cartonId(first.lineId)) &&
      view.state==='read' && 'preparation' in view && view.preparation && view.orderId===orderId &&
      view.preparation.deal_id===dealId && view.preparation.client_id===company &&
      isInventoryInteger(quantity,1) && view.quality.available!==null && quantity<=view.quality.available &&
      quantity<=view.unallocated && typeof readPackingCheck==='function' && typeof readQuality==='function',reason)
    const before=stableSnapshot(view)
    const result=await inboundAllocation(db,dealId,orderId,readQuality,{before,quantity,readPackingCheck,carton:frozen})
    check(result.state==='checked' && result.carton && stableSnapshot(result.view)===before &&
      isDeepStrictEqual(selection,frozen),reason)
    return {state:'prepared',input:result.carton} as const
  }catch{return {state:'held'} as const}
}

// Current sales handoff for a fully received, dedicated warehouse allocation.
// A request status describes dispatch, never the customer's inspection. The
// ledger has no movement-to-request FK. Keep request references separate.
export function readPurchaseDeliveryReview(db:SupabaseClient,dealId:string,orderId:string){
  return assignedCase(db,dealId,async(ref,rows,periodFor,recheck,_issuer,plans)=>{
    const matches=rows.filter(row=>row.order.id===orderId)
    check(matches.length===1,reason)
    const {line}=matches[0],period=periodFor(previousDay(todayInJapan()))
    const {finish,delivery,outboundRequests}=await prepareLine(db,ref,matches[0],
      {...period,requestNumbers:true},undefined,plans)
    check(delivery && outboundRequests,reason)
    await recheck()
    const view=delivery(await finish())
    check(view.stock.unmatchedOutbound===0,reason)
    return {state:'read',orderId,unit:line.unit,ordered:line.ordered,...view,outboundRequests} as const
  })
}

// Private selector for the catalog owner. A stock unit may be identified
// before consent. Never resolve it from a SKU, position or latest receipt.
export function readCaseStockItem<T>(db:SupabaseClient,dealId:string,from:string,clientId:string,itemId:string,
  lookup:(purchase:StockPurchase)=>Promise<T|null>){
  return assignedCase(db,dealId,async(ref,rows,periodFor,recheck)=>{
    const period=periodFor(from)
    check(ref.clientId===clientId && stockId.test(itemId),reason)
    const pending=[]
    for(const row of rows){
      const {finish,purchase}=await prepareLine(db,ref,row,period,{source:'catalog',itemId})
      check(purchase,reason)
      pending.push({finish,purchase})
    }
    const matches=pending.filter(p=>p.purchase.itemId===itemId)
    check(matches.length===1,reason)
    const selection=await lookup(matches[0].purchase)
    check(selection,reason)
    await recheck()
    for(const {finish} of pending)await finish()
    check(todayInJapan()===period.asOf,reason)
    return {state:'read',selection} as const
  })
}

export type AssignedStock=Readonly<OrderRef & {
  salesId:string;companyId:string;orderId:string;agreementRevision:string
}>
type ReaderForOrder=(orderId:string)=>PurchaseReplenishmentReader|null
type SelectedStock=Readonly<{
  orderId:string;resolve:(key:AssignedStock)=>Promise<{from:string;forOrder:ReaderForOrder}|null>
}>

// Server only. All first observations precede the common agreement recheck.
// Publish nothing until every receipt and usage record has been reread. The
// final projections run together without awaiting between consent checks.
export function readCurrentCaseSupply(db:SupabaseClient,dealId:string,
  ...selection:[from:string,forOrder:ReaderForOrder]|[selected:SelectedStock]){
  return assignedCase(db,dealId,async(ref,rows,periodFor,recheck,companyId,plans)=>{
    let owners
    if(selection.length===1){
      const {orderId,resolve}=selection[0]
      const selected=rows.filter(row=>row.order.id===orderId)
      check(selected.length===1 && amount(selected[0].link.due,1),reason)
      const {link,order}=selected[0]
      owners=await resolve(Object.freeze({...ref,salesId:link.actor,companyId,orderId,agreementRevision:order.revision}))
      check(owners,reason)
    }else owners={from:selection[0],forOrder:selection[1]}
    const {from,forOrder}=owners
    const period=periodFor(from)
    const pending=[]
    for(const row of rows){
      const reader=forOrder(row.order.id)
      check(reader?.source==='record' && reader.from===from,reason)
      const {finish,prepared,delivery}=await prepareLine(db,ref,row,period,reader,plans)
      check(prepared,reason)
      pending.push({row,finish,prepared,delivery})
    }
    for(const key of ['item','count','usage'] as const)
      check(new Set(pending.map(p=>p.prepared.proof[key])).size===pending.length,reason)
    const pools=pending.map(p=>p.prepared.proof.pool).filter(pool=>pool!==null)
    const entries=pending.flatMap(p=>p.prepared.proof.entries)
    check(new Set(pools).size===pools.length && new Set(entries).size===entries.length,reason)
    await recheck()
    const verified=[]
    for(const {row,finish,prepared,delivery} of pending)verified.push({row,stock:await finish(),prepared,delivery})
    const orders=verified.map(({row,stock,prepared,delivery})=>{
      const result=stockView(row,stock,prepared,delivery)
      check(result.replenishment?.source==='record',reason)
      return {orderId:row.order.id,...result}
    })
    return {state:'read',orders} as const
  })
}
