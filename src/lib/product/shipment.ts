import { isDeepStrictEqual as same } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { InboundLine, InboundShipmentRow } from '../actions/inbound'
import { validFreight, type FreightLine } from '../freight/model'
import { inspectionTotals, isStaffOrder, planAction, segments, type DeliveryPlan, type Queue } from '../fulfillment/model'
import { arrivalMessage } from '../handoffs/domain'
import { receiptVariance } from '../handoffs/forecast'
import { loadHandoffSummaries } from '../handoffs/load'
import { staffFocus } from '../handoffs/signals'
import type { HandoffSummary } from '../handoffs/types'
import { artworkId, artworkDigest } from '../process/artwork'
import { validQuantity } from '../process/offer-format'
import { isQuantityUnit } from '../process/package-spec'
import { readSupply, supplyToday } from '../process/supply-terms'

const exact={count:'exact'} as const
const id=(v:unknown):v is string=>typeof v==='string' && artworkId.test(v)
const count=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0
const instant=(v:unknown):v is string=>typeof v==='string' && Number.isFinite(Date.parse(v))
const day=(v:unknown):v is string=>instant(v) && /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toISOString().startsWith(v)
const restricted={dispatch:false,changeAgreement:false} as const
const held=Object.freeze({state:'held',...restricted,next:'担当案件の発注・配送・入庫と納期の最新記録を再確認'} as const)

function check(value:unknown):asserts value {
  if(!value)throw Error('Shipment evidence unavailable or inconsistent')
}

async function rows<T>(query:PromiseLike<{data:T[]|null;count:number|null;error:unknown}>){
  const result=await query
  check(!result.error && Array.isArray(result.data) && result.data.length===result.count)
  return result.data
}

async function assigned(db:SupabaseClient,dealId:string){
  const {data,error}=await db.auth.getUser()
  const actor=data?.user?.id
  check(!error && id(actor))
  const users=await rows(db.from('profiles').select('id,role',exact).eq('id',actor))
  check(users.length===1 && users[0].id===actor && users[0].role==='sales')
  const deals=await rows(db.from('deals').select('id,client_id,sales_user_id,archived_at,simple_status',exact).eq('id',dealId))
  const d=deals[0]
  check(deals.length===1 && d.id===dealId && id(d.client_id) && d.sales_user_id===actor && d.archived_at===null)
  return {actor,dealId,company:d.client_id,status:d.simple_status}
}
type Owner=Awaited<ReturnType<typeof assigned>>
type Inbound=Pick<InboundShipmentRow,'id'|'client_id'|'deal_id'|'status'|'shipped_on'|'eta_date'|'received_at'> & {
  purchase_order_id:string|null
  lines:Pick<InboundLine,'id'|'shipment_id'|'quantity_unit'|'expected_quantity'|'received_quantity'|'expected_cartons'|'received_cartons'>[]
}

function warehouse(s:Inbound, unit:string){
  check(id(s.id) && (s.status==='received'||s.status==='in_transit') &&
    (s.eta_date===null || day(s.eta_date)) && (s.shipped_on===null || day(s.shipped_on)) && s.lines.length===1)
  const l=s.lines[0]
  check(id(l.id) && l.shipment_id===s.id && l.quantity_unit===unit && validQuantity(l.expected_quantity))
  check(s.status==='received' ?
    instant(s.received_at) && count(l.received_quantity) && l.received_quantity<=l.expected_quantity :
    s.received_at===null && l.received_quantity===null)
  // A warehouse receipt is not customer acceptance. Stock can subsequently be
  // pooled: an item ID does not identify this PO's outbound consignment.
  return {id:s.id,status:s.status,expected:l.expected_quantity,received:l.received_quantity,
    shippedOn:s.shipped_on,etaOn:s.eta_date,receivedAt:s.received_at,onward:'unlinked' as const}
}

// Use the original route and inspection records. Never infer a handover from
// scheduled dates, compute a second ETA, or turn a carrier report into receipt.
function direct(plan:DeliveryPlan){
  check(id(plan.id) && validQuantity(plan.quantity) && (plan.method==='air'||plan.method==='sea') &&
    day(plan.pickup_on) && Array.isArray(plan.legs) && Array.isArray(plan.actions) && Array.isArray(plan.reports) &&
    Array.isArray(plan.inspections) && Array.isArray(plan.open) && count(plan.accepted))
  const events=new Map(plan.reports.map(report=>[report.kind,report.occurred_at]))
  check(events.size===plan.reports.length && plan.reports.every(r=>instant(r.occurred_at)))
  const legs=segments.map(segment=>{
    const matches=plan.legs.filter(leg=>leg.segment===segment)
    check(matches.length===1)
    const l=matches[0]
    check(id(l.id) && day(l.due_on) && typeof l.live==='boolean' && typeof l.revoked==='boolean' && !(l.live && l.revoked))
    return {segment,dueOn:l.due_on,assignment:l.revoked?'revoked':l.live?'current':'inactive',
      awaiting:plan.actions.filter(task=>task.segment===segment).map(task=>task.kind)}
  })
  check(plan.legs.length===legs.length && new Set(plan.legs.map(l=>l.id)).size===legs.length)
  const deliveredAt=events.get('carrier_delivered')??null
  const totals=inspectionTotals(plan)
  check(totals && count(totals.remaining) && count(totals.held) && plan.open.every(i=>validQuantity(i.defective)))
  let accepted=0, unresolved=0, latest:string|null=null
  for(const i of plan.inspections){
    check(deliveredAt && day(i.received_on) && i.received_on>=supplyToday(new Date(deliveredAt)) &&
      count(i.accepted) && count(i.defective) && typeof i.recheck==='boolean' && (!i.recheck || i.defective===0))
    accepted+=i.accepted
    unresolved+=i.recheck?-i.accepted:i.defective
    if(i.accepted && (!latest || latest<i.received_on))latest=i.received_on
  }
  check(accepted===plan.accepted && unresolved===totals.held)
  const reported=plan.reports.map(({kind,occurred_at})=>({kind,at:occurred_at}))
  return {id:plan.id,method:plan.method,quantity:plan.quantity,pickupOn:plan.pickup_on,legs,reported,
    dispatchedAt:events.get('factory_dispatched')??null,deliveredAt,
    accepted,held:totals.held,uninspected:totals.remaining,acceptedOn:totals.complete?latest:null,
    next:planAction('staff',plan)}
}

type Purchase={id:string;deal_id:string;factory_id:string;source_quote_id:string;status:string;quantity:number;
  unit:string;units:number;revision:string;variant:string;supply:unknown
  agreement:string;perCarton:number;width:number;height:number;depth:number;gross:number}

// Only #9's reviewed actual record covers a quote's *complete* set of plans.
// A rate class or a saved estimate is not an invoice, customs proof or surcharge.
function freightFor(po:Purchase,plans:ReturnType<typeof direct>[],lines:FreightLine[]){
  const matched=lines.filter(row=>row.id===po.source_quote_id)
  const row=matched[0]
  if(matched.length!==1 || row.expected.state!=='actual' || !id(row.expected.actual) || !row.actual)return null
  const b=row.expected.basis as FreightLine['expected']['basis'] & {factory_id:string;variant_id:string}
  const records=row.expected.plans
  if(b.factory_id!==po.factory_id || b.variant_id!==po.variant || b.spec_revision!==po.revision ||
    b.unit!==po.unit || b.quantity!==po.quantity || !records || records.length!==plans.length ||
    !plans.length || plans.some(p=>!p.acceptedOn || records.filter(r=>r.id===p.id && r.quantity===p.quantity).length!==1) ||
    plans.reduce((n,p)=>n+p.quantity,0)!==po.quantity || !validQuantity(row.actual.version))return null
  return {revision:row.actual.version,recorded:true as const}
}

type Consignment = Readonly<{id:string;quantity:number} & (
  {kind:'direct';clearanceId:string;revision:number} | {kind:'warehouse';lineId:string}
)>
type OrderLink = Readonly<{dealId:string;companyId:string;orderId:string;factoryId:string;quoteId:string;
  specRevision:string;variantId:string;agreementRevision:string;quantity:number;unit:string}>
type Bill=Readonly<{provider_id:string;invoice:string;line:string;currency:string;total:string;extra:string}>
type Original=Readonly<{
  purchase:OrderLink;route:Consignment;id:string;revision:number;sha256:string;status:'approved'|'pending'|'revoked'
  etaOn:string|null
  rate:{offerId:string;priceRevision:string;version:number;providerId:string;method:'sea'|'air';chargeableKg:string}|null
  measured:{cartons:number;grossGrams:number;volumeMm3:number}|null
  handover:{incoterm:string;place:string;dispatchedAt:string;receivedAt:string;domesticAt:string|null}|null
  importerId:string|null
  customs:{importerId:string;permit:string;permittedAt:string}|null
  billing:{actualId:string;version:number;entries:readonly Bill[]}|null
}>

// Resolve the current independently approved manifest, import and invoice
// records on the server. Never construct them by copying the lookup keys.
export type ReadShipmentOriginals=(request:Readonly<{
  actorId:string;purchase:OrderLink;routes:readonly Consignment[]
}>)=>Promise<readonly Original[]|null>

const status=(match:unknown)=>match?'matched' as const:'unverified' as const
const present=(v:unknown):v is string=>typeof v==='string' && !!v.trim()
// #9 uses decimal strings with up to ten fractional digits. Preserve exact
// quantities when adding split chargeable weights. Blank extra is not zero.
function decimal(s:unknown){
  if(typeof s!=='string'||!/^(0|[1-9]\d{0,11})(\.\d{1,10})?$/.test(s))return null
  const [whole,part='']=s.split('.')
  return BigInt(whole+part.padEnd(10,'0'))
}
function invoiceKey(b:Bill){
  check(id(b.provider_id) && present(b.invoice) && present(b.line) && ['USD','JPY','CNY'].includes(b.currency))
  return JSON.stringify([b.provider_id,b.invoice.replace(/\s/g,'').toLowerCase(),b.line.replace(/\s/g,'').toLowerCase()])
}

// Only a complete, disjoint allocation can be reconciled. Extra is already
// part of total. No split by quantity, currency conversion or second charge.
function invoices(line:FreightLine|undefined,records:(Original|undefined)[]){
  const bill=line?.actual, actual=line?.expected.actual
  if(!bill || !id(actual) || !Array.isArray(bill.data?.entries) || !bill.data.entries.length)return false
  const parts=records.map(row=>row?.billing)
  if(parts.some(p=>!p || p.actualId!==actual || p.version!==bill.version ||
      !Array.isArray(p.entries) || !p.entries.length))return false
  const entries=parts.flatMap(p=>p!.entries)
  const index=new Map(entries.map(b=>[invoiceKey(b),b]))
  if(index.size!==entries.length || index.size!==bill.data.entries.length)return false
  return bill.data.entries.every(raw=>{
    const key=invoiceKey(raw as Bill),source=index.get(key)
    const total=decimal(raw.total),extra=decimal(raw.extra)
    return source && index.delete(key) && total!==null && extra!==null && extra<=total &&
      source.currency===raw.currency && decimal(source.total)===total && decimal(source.extra)===extra
  })
}

function loadSize(po:Purchase,quantity:number,cartons:number|null|undefined){
  // Do not treat the last part-filled box as a full one. Keep all axes
  // and mass in the source units; compare only lossless integer conversions.
  if(po.unit!=='個' || !validQuantity(cartons) || !validQuantity(po.perCarton) || po.perCarton*cartons!==quantity ||
    ![po.width,po.height,po.depth,po.gross].every(Number.isFinite))return null
  const edges=[po.width,po.height,po.depth].map(cm=>cm*10)
  const grams=po.gross*1000
  const volumeMm3=edges.reduce((v,e)=>v*e,cartons)
  const grossGrams=grams*cartons
  if(![...edges,grams,grossGrams,volumeMm3].every(validQuantity))return null
  return {cartons,grossGrams,volumeMm3}
}

async function reconcileOrder(owner:Owner,po:Purchase,directs:DeliveryPlan[],incoming:Inbound[],costs:FreightLine[],
  view:{unallocated:number;plans:ReturnType<typeof direct>[];warehouse:ReturnType<typeof warehouse>[];
    freightRecord:ReturnType<typeof freightFor>},read?:ReadShipmentOriginals|null){
  const purchase:OrderLink={dealId:po.deal_id,companyId:owner.company,orderId:po.id,factoryId:po.factory_id,
    quoteId:po.source_quote_id,specRevision:po.revision,variantId:po.variant,agreementRevision:po.agreement,
    quantity:po.quantity,unit:po.unit}
  const routes:Consignment[]=[
    ...directs.map(p=>({kind:'direct' as const,id:p.id,quantity:p.quantity,clearanceId:p.clearance_id!,revision:p.revision!})),
    ...incoming.map(w=>({kind:'warehouse' as const,id:w.id,quantity:w.lines[0].expected_quantity,lineId:w.lines[0].id})),
  ]
  const covered=routes.length>0 && view.unallocated===0
  const linked=id(po.agreement) && routes.every(r=>r.kind==='warehouse' || id(r.clearanceId)&&validQuantity(r.revision))
  const raw=read && routes.length && linked?
    structuredClone(await read(structuredClone({actorId:owner.actor,purchase,routes}))):null
  check(raw===null || Array.isArray(raw))
  const originals=new Map<string,Original>()
  const routeKey=(r:Consignment)=>r.kind+'/'+r.id
  const documents=new Set<string>()
  for(const row of raw??[]){
    check(same(row.purchase,purchase) && routes.some(r=>same(r,row.route)) &&
      id(row.id) && validQuantity(row.revision) && typeof row.sha256==='string' && artworkDigest.test(row.sha256) &&
      !documents.has(row.id) && !originals.has(routeKey(row.route)))
    documents.add(row.id)
    originals.set(routeKey(row.route),row)
  }
  const approved=routes.map(r=>originals.get(routeKey(r))).map(row=>row?.status==='approved'?row:undefined)
  const candidates=costs.filter(c=>c.id===po.source_quote_id)
  const line=candidates.length===1?candidates[0]:undefined
  const expected=line?.expected,basis=expected?.basis as (FreightLine['expected']['basis'] & {factory_id:string;variant_id:string})|undefined
  const rate=line?.rate,data=rate?.data
  // The approved offer freezes rate.version. expected.head may already
  // refer to a newer quote. Never select by that pointer or by amount.
  const frozen=expected && ['receiving','actual'].includes(expected.state) && id(expected.offer) &&
    basis && basis.factory_id===po.factory_id && basis.variant_id===po.variant && basis.spec_revision===po.revision &&
    basis.quantity===po.quantity && basis.unit===po.unit && id(basis.price_revision) &&
    line?.classification==='contract' && rate && validQuantity(rate.version) &&
    data?.classification==='contract' && id(data.provider_id) && (data.method==='sea'||data.method==='air') &&
    data.method===basis.method && day(data.applies_on) && day(data.valid_from) && day(data.valid_to) &&
    data.valid_from<=data.applies_on && data.applies_on<=data.valid_to && present(data.source)
  const weights=approved.map(row=>decimal(row?.rate?.chargeableKg))
  const sum=weights.reduce<bigint>((n,w)=>n+(w??BigInt(0)),BigInt(0))
  const aligned=approved.map((o,i)=>!!(frozen && o?.rate && o.rate.version===rate.version &&
    o.rate.offerId===expected.offer && o.rate.priceRevision===basis.price_revision &&
    o.rate.providerId===data.provider_id && o.rate.method===data.method && (!directs[i] || directs[i].method===data.method)))
  const rated=covered && aligned.every(Boolean) && weights.every(w=>w!==null && w>BigInt(0)) && sum===decimal(data?.chargeable_kg)
  const billed=rated && !!view.freightRecord && invoices(line,approved)
  const terms=readSupply(po.supply)
  const rows=routes.map((route,i)=>{
    const original=approved[i],plan=directs[i],p=view.plans[i],w=view.warehouse[i-directs.length]
    const inbound=incoming[i-directs.length]?.lines[0]
    const cartons=plan?.cartons??inbound?.expected_cartons
    const size=loadSize(po,route.quantity,cartons)
    const measured=!!size && same(original?.measured,size) && (!w || w.status!=='received' ||
      w.expected===w.received && inbound.received_cartons===cartons)
    const transfer=original?.handover
    const received=plan?.reports.find(r=>r.kind==='china_received')
    const domestic=plan?.reports.find(r=>r.kind==='out_for_delivery')
    const permit=plan?.reports.find(r=>r.kind==='import_permit')
    const clearance=original?.customs
    const handed=terms && transfer && transfer.incoterm===terms.incoterm && transfer.place===terms.named_place &&
      instant(transfer.dispatchedAt) && instant(transfer.receivedAt) &&
      Date.parse(transfer.receivedAt)>=Date.parse(transfer.dispatchedAt) &&
      (p ? transfer.dispatchedAt===p.dispatchedAt && transfer.receivedAt===received?.occurred_at &&
        domestic && transfer.domesticAt===domestic.occurred_at && (!p.deliveredAt || Date.parse(domestic.occurred_at)<=Date.parse(p.deliveredAt)) :
        transfer.domesticAt===null && w.shippedOn===supplyToday(new Date(transfer.dispatchedAt)) && transfer.receivedAt===w.receivedAt)
    const importer=id(original?.importerId) && original.importerId===clearance?.importerId
    const customs=importer && clearance && present(clearance.permit) && instant(clearance.permittedAt) &&
      (p ? permit?.reference===clearance.permit && permit.occurred_at===clearance.permittedAt &&
        (!domestic || Date.parse(permit.occurred_at)<=Date.parse(domestic.occurred_at)) :
        w.receivedAt && Date.parse(clearance.permittedAt)<=Date.parse(w.receivedAt))
    const deliveredOn=p?.deliveredAt?supplyToday(new Date(p.deliveredAt)):null
    // Warehouse arrival is never a forecast for the final customer.
    const etaOn=p && !deliveredOn && day(original?.etaOn) && original.etaOn>=supplyToday()?original.etaOn:null
    return {id:route.id,kind:route.kind,quantity:route.quantity,approved:!!original,
      rate:status(aligned[i]),packing:size,measurements:status(measured),handover:status(handed),
      importer:status(importer),customs:status(customs),additionalCharges:status(billed),
      etaOn,deliveredOn,acceptedOn:p?.acceptedOn??null}
  })
  const last=(days:(string|null)[])=>covered && days.every(day=>day!==null)?days.sort().at(-1)??null:null
  const deliveredOn=last(rows.map(row=>row.deliveredOn)),acceptedOn=last(rows.map(row=>row.acceptedOn))
  const etaOn=deliveredOn?null:last(rows.map(row=>row.deliveredOn??row.etaOn))
  const originalsStatus={freight:status(billed && rows.every(r=>r.measurements==='matched')),
    customs:status(covered && rows.every(r=>r.customs==='matched')),additionalCharges:status(billed)}
  const matched=acceptedOn && originalsStatus.freight==='matched' && originalsStatus.customs==='matched' &&
    rows.every(r=>r.handover==='matched')
  const result={orderId:po.id,state:matched?'matched' as const:'held' as const,
    rateRevision:frozen?rate.version:null,actualRevision:view.freightRecord?.revision??null,
    routes:rows,chargeableWeight:status(rated),originals:originalsStatus,etaOn,deliveredOn,acceptedOn}
  // Keep the private records only for the second consistency read.
  return {result,raw,line}
}

async function snapshot(db:SupabaseClient,owner:Owner,selected?:string,read?:ReadShipmentOriginals|null){
  const {dealId,company}=owner
  const [ordered,manifest,inbound,calendar,charges]=await Promise.all([
    rows(db.from('factory_purchase_orders').select(`
      id,deal_id,factory_id,status,quantity,source_quote_id,unit:snapshot->>quantity_unit,
      units:snapshot->quantity,revision:snapshot->>spec_revision,variant:snapshot->>variant_id,supply:snapshot->supply_terms,
      agreement:snapshot->>agreement_revision,perCarton:snapshot->pcs_per_carton,width:snapshot->carton_width_cm,
      height:snapshot->carton_height_cm,depth:snapshot->carton_depth_cm,gross:snapshot->gross_weight_kg`,exact)
      .eq('deal_id',dealId).eq('status','ordered').order('id')),
    rows(db.from('shipment_plans').select(`
      id,deal_id,client_id,order_id,factory_id,quantity,unit:snapshot->>quantity_unit,method:snapshot->>method`,exact)
      .eq('deal_id',dealId)),
    rows(db.from('inbound_shipments').select(`
      id,deal_id,client_id,purchase_order_id,status,shipped_on,eta_date,received_at,
      lines:inbound_shipment_items(id,shipment_id,quantity_unit,expected_quantity,received_quantity,expected_cartons,received_cartons)`,exact)
      .eq('deal_id',dealId).order('id')),
    loadHandoffSummaries(db,[dealId]),
    db.rpc('phase1_freight',{p_deal_id:dealId}),
  ])
  const orders=ordered as Purchase[]
  const purchaseIds=new Set(orders.map(po=>po.id))
  const warehouseRows=(inbound as Inbound[]).filter(row=>row.status!=='cancelled')
  const planById=new Map(manifest.map(row=>[row.id,row]))
  check(orders.length && (!selected || purchaseIds.has(selected)) && purchaseIds.size===orders.length && !calendar.error && calendar.rows[dealId] &&
    planById.size===manifest.length && new Set(warehouseRows.map(row=>row.id)).size===warehouseRows.length &&
    warehouseRows.every(row=>row.deal_id===dealId && row.client_id===company && id(row.purchase_order_id) &&
      purchaseIds.has(row.purchase_order_id)))
  const costs=!charges.error && validFreight(charges.data) && !charges.data.archived?charges.data.rows:[]
  async function readOrder(po:Purchase){
    check(id(po.id) && id(po.source_quote_id) && id(po.factory_id) && po.status==='ordered' &&
      po.deal_id===dealId && id(po.revision) && id(po.variant) && isQuantityUnit(po.unit) &&
      validQuantity(po.quantity) && po.quantity===po.units)
    const {data,error}=await db.rpc('fulfillment_context_v1',{p_deal_id:dealId,p_order_id:po.id,p_cursor:null})
    const {actor,order}=data as Queue
    check(!error && actor==='staff' && order && isStaffOrder(order) && order.id===po.id && order.deal_id===dealId &&
      order.deal_status===owner.status && order.spec_revision===po.revision && order.unit===po.unit &&
      order.quantity===po.quantity && count(order.reserved) && order.reserved<=po.quantity && Array.isArray(order.plans))
    const plans=order.plans.map(plan=>{
      const row=planById.get(plan.id)
      check(row && row.deal_id===dealId && row.order_id===po.id && row.client_id===company &&
        row.factory_id===po.factory_id && row.quantity===plan.quantity && row.unit===po.unit && row.method===plan.method)
      planById.delete(plan.id)
      return direct(plan)
    })
    const incoming=warehouseRows.filter(w=>w.purchase_order_id===po.id)
    const storage=incoming.map(s=>warehouse(s,po.unit))
    const planned=plans.reduce((sum,p)=>sum+p.quantity,0)
    const booked=storage.reduce((sum,s)=>sum+s.expected,0)
    check(planned+booked===order.reserved)
    // The PO freezes the original handover. Quote expiry governs new orders,
    // not an old consignment. A term alone never proves physical transfer.
    const terms=readSupply(po.supply)
    const handover=terms?{state:'recorded' as const,incoterm:terms.incoterm,place:terms.named_place}
      :{state:'unverified' as const}
    const view={orderId:po.id,specRevision:po.revision,unit:po.unit,quantity:po.quantity,
      unallocated:po.quantity-order.reserved,split:plans.length+storage.length>1,
      handover,plans,warehouse:storage,freightRecord:freightFor(po,plans,costs)}
    const audit=selected===po.id?await reconcileOrder(owner,po,order.plans,incoming,costs,view,read):null
    return {view,audit}
  }
  const result:Awaited<ReturnType<typeof readOrder>>[]=[]
  for(const po of orders)result.push(await readOrder(po))
  check(!planById.size)
  return {orders:result.map(row=>row.view),summary:calendar.rows[dealId],source:orders,
    audit:result.find(row=>row.audit)?.audit??null}
}

type Orders=Awaited<ReturnType<typeof snapshot>>['orders']
function reconcile(orders:Orders,s:HandoffSummary){
  const plans=orders.flatMap(o=>o.plans)
  const done=plans.filter(p=>p.acceptedOn!==null)
  const complete=orders.every(o=>!o.unallocated && !o.warehouse.length) && done.length===plans.length
  const actual=complete ? done.map(p=>p.acceptedOn).sort().at(-1) : null
  check(plans.length===s.planCount && done.length===s.receivedCount && actual===s.actualOn &&
    s.partial===(!complete && plans.some(p=>p.accepted>0)) &&
    [s.desiredOn,s.firstForecastOn,s.originalOn,s.agreedOn,s.etaOn,s.etaFrom,s.actualOn,s.proposedOn]
      .every(value=>value===null || day(value)) && (!s.etaFrom || (s.etaOn && s.etaFrom<=s.etaOn)))
  const focus=staffFocus(s)
  const signal=focus?.shipping
  if(signal)check(orders.some(o=>o.orderId===signal.orderId && (!signal.planId || o.plans.some(p=>p.id===signal.planId))))
  const arrival=arrivalMessage(s,Date.now())
  const short=orders.some(o=>o.warehouse.some(w=>w.received!==null && w.received<w.expected))
  const waiting=plans.find(p=>p.deliveredAt && !p.acceptedOn)
  const next=focus?.action??s.next?.action??(short?'倉庫の入庫差異を確認':waiting?waiting.next:
    orders.some(o=>o.warehouse.length)?'倉庫から先の引渡記録を照合':
    s.actualOn?'全数検収の記録を確認':arrival.stale?'到着見込みを再確認':'配送の未手配分と次の引渡しを確認')
  const handoff=signal?{orderId:signal.orderId,planId:signal.planId,segment:signal.segment,dueOn:signal.dueOn}:
    !focus && s.next?{taskId:s.next.id,dueAt:s.next.dueAt}:
    !focus && !short && waiting?{planId:waiting.id}:null
  return {state:'read',...restricted,orders,next,handoff,party:focus?.party??s.next?.party??(!short && waiting?'client':'us'),
    schedule:{desiredOn:s.desiredOn,firstForecastOn:s.firstForecastOn,originalOn:s.originalOn,
      agreedOn:s.agreedOn,proposedOn:s.proposedOn,etaFrom:s.etaFrom,etaOn:s.etaOn,
      nextUpdateAt:s.nextUpdateAt,issue:s.dateIssue??null,risk:s.risk,stale:arrival.stale,
      partial:s.partial,acceptedOn:s.actualOn,varianceDays:receiptVariance(s)},
    originals:{freight:'unverified',customs:'unverified',additionalCharges:'unverified'}} as const
}

/** Server-only, one assigned deal. No charges, dispatch or customer promise are changed. */
export async function readCaseShipment(db:SupabaseClient,selection:Readonly<{id:string;order?:string}>,
  read?:ReadShipmentOriginals|null){
  if(typeof window!=='undefined' || !id(selection?.id))return held
  const key=selection.order===undefined?{id:selection.id}:{id:selection.id,order:selection.order}
  if(!same(key,selection) || (key.order!==undefined && !id(key.order)) || (read && !key.order))return held
  try{
    const owner=await assigned(db,key.id)
    const before=structuredClone(await snapshot(db,owner,key.order,read))
    if(!same(before,await snapshot(db,owner,key.order,read)) || !same(owner,await assigned(db,key.id)) || !same(selection,key))return held
    const summary=reconcile(before.orders,before.summary)
    const selected=before.audit?.result
    return {...summary,...(selected?{selected}:{}),
      originals:selected && before.orders.length===1?selected.originals:summary.originals}
  }catch{return held}
}
