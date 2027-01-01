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
import { artworkId } from '../process/artwork'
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
  lines:Pick<InboundLine,'id'|'shipment_id'|'quantity_unit'|'expected_quantity'|'received_quantity'>[]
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
  unit:string;units:number;revision:string;variant:string;supply:unknown}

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

async function snapshot(db:SupabaseClient,owner:Owner){
  const {dealId,company}=owner
  const [ordered,manifest,inbound,calendar,charges]=await Promise.all([
    rows(db.from('factory_purchase_orders').select(`
      id,deal_id,factory_id,status,quantity,source_quote_id,unit:snapshot->>quantity_unit,
      units:snapshot->quantity,revision:snapshot->>spec_revision,variant:snapshot->>variant_id,supply:snapshot->supply_terms`,exact)
      .eq('deal_id',dealId).eq('status','ordered').order('id')),
    rows(db.from('shipment_plans').select(`
      id,deal_id,client_id,order_id,factory_id,quantity,unit:snapshot->>quantity_unit,method:snapshot->>method`,exact)
      .eq('deal_id',dealId)),
    rows(db.from('inbound_shipments').select(`
      id,deal_id,client_id,purchase_order_id,status,shipped_on,eta_date,received_at,
      lines:inbound_shipment_items(id,shipment_id,quantity_unit,expected_quantity,received_quantity)`,exact)
      .eq('deal_id',dealId).order('id')),
    loadHandoffSummaries(db,[dealId]),
    db.rpc('phase1_freight',{p_deal_id:dealId}),
  ])
  const orders=ordered as Purchase[]
  const purchaseIds=new Set(orders.map(po=>po.id))
  const warehouseRows=(inbound as Inbound[]).filter(row=>row.status!=='cancelled')
  const planById=new Map(manifest.map(row=>[row.id,row]))
  check(orders.length && purchaseIds.size===orders.length && !calendar.error && calendar.rows[dealId] &&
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
    const storage=warehouseRows.filter(w=>w.purchase_order_id===po.id).map(s=>warehouse(s,po.unit))
    const planned=plans.reduce((sum,p)=>sum+p.quantity,0)
    const booked=storage.reduce((sum,s)=>sum+s.expected,0)
    check(planned+booked===order.reserved)
    // The PO freezes the original handover. Quote expiry governs new orders,
    // not an old consignment. A term alone never proves physical transfer.
    const terms=readSupply(po.supply)
    const handover=terms?{state:'recorded' as const,incoterm:terms.incoterm,place:terms.named_place}
      :{state:'unverified' as const}
    return {orderId:po.id,specRevision:po.revision,unit:po.unit,quantity:po.quantity,
      unallocated:po.quantity-order.reserved,split:plans.length+storage.length>1,
      handover,plans,warehouse:storage,freightRecord:freightFor(po,plans,costs)}
  }
  const result:Awaited<ReturnType<typeof readOrder>>[]=[]
  for(const po of orders)result.push(await readOrder(po))
  check(!planById.size)
  return {orders:result,summary:calendar.rows[dealId],source:orders}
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
export async function readCaseShipment(db:SupabaseClient,selection:Readonly<{id:string}>){
  if(typeof window!=='undefined' || !id(selection?.id))return held
  const key={id:selection.id}
  if(!same(key,selection))return held
  try{
    const owner=await assigned(db,key.id)
    const before=structuredClone(await snapshot(db,owner))
    if(!same(before,await snapshot(db,owner)) || !same(owner,await assigned(db,key.id)) || !same(selection,key))return held
    return reconcile(before.orders,before.summary)
  }catch{return held}
}
