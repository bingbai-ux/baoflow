import { fitsProduct } from '../contracts/catalog'
import type { OrderRef, Reservation } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { todayInJapan } from '../process/stages'
import { amount, check, id, instantNs, isoDay, stableSnapshot } from './check'
import type { ReorderSource } from './reorder'
import type { PurchaseRegister } from './stock-source'
import { dispatchPeriod, estimateUsage, type UsageAuthority, type UsageSignal } from './usage'
import { sameHolding, type Arrival, type Balance, type Forecast } from './warehouse'

type Purchase=OrderRef & Readonly<{
  salesId:string;orderId:string;agreementRevision:string;variantId:string;specRevision:string
  itemId:string;updatedAt:string;unit:string;asOf:string;from:string
}>
type Incoming=Omit<Arrival,'eta'> & Readonly<{shipmentId:string;updatedAt:string;status:'in_transit';eta:string|null}>
type Shipment=PurchaseRegister['plans'][number]
export type InboundItem=Shipment['inbound_shipment_items'][number] & {
  inbound_shipments:Pick<Shipment,'id'|'client_id'|'deal_id'|'purchase_order_id'|'status'|'updated_at'|'eta_date'>|null
}
type Evidence=Pick<ReorderSource,'offer'|'stopped'|'ordersVerified'> & Readonly<{
  source:'synthetic';purchase:Purchase;buyer:ClientScope;master:Balance['master']
  count:Balance['holding'] & {verified:boolean;evidenceId:string;quantity:number;asOf:string;updatedAt:string}
  links:readonly {movementId:string;requestId:string}[]
  plan:Omit<Forecast,'arrivals'> & {arrivals:readonly Incoming[]}
  signal:UsageSignal|null;authority:(UsageAuthority & {salesId:string})|null
}>

// Server only. Supply independent current records for this exact purchase,
// including permission to share with this salesperson and the complete list
// of open arrivals. No stocktake, POS, dispatch link or grant is inferred.
export interface ReplenishmentReader {
  source?:'synthetic'
  current(purchase:Purchase):Promise<Evidence|null>
  nowMs():number
}

// The server supplies the window and the warehouse's binding to the
// approved SKU. A grant, a count or a product name is not that binding.
// The owner invalidates a snapshot on any change, including withdrawal
// or a cancelled arrival while the final inventory query is in flight.
export interface PurchaseReplenishmentReader {
  source:'record'
  from:string
  bound?():boolean
  current(purchase:Purchase):Promise<(Omit<Evidence,'source'> & Readonly<{
    source:'record';invalidated:AbortSignal;itemLines?:readonly InboundItem[];declaration?:true
    adopted:Balance['holding'] & Readonly<{
      orderId:string;variantId:string;productReference:string;packingReference:string
    }>
  }>)|null>
}
export type SupplyReader=ReplenishmentReader|PurchaseReplenishmentReader

type CurrentSupply=NonNullable<Awaited<ReturnType<PurchaseReplenishmentReader['current']>>>
// The grant and the warehouse need to point to the same approved item
// before reading a customer's private declaration and again at use.
export function matchesPurchaseMaster(ref:Purchase,adopted:CurrentSupply['adopted'],{product,packing}:Balance['master']){
  return adopted.orderId===ref.orderId && adopted.variantId===ref.variantId &&
    adopted.productReference===product.basis.reference && adopted.packingReference===packing.basis.reference &&
    product.basis.kind==='approved' && packing.basis.kind==='approved' && fitsProduct(product,packing) &&
    adopted.sku===product.sku && adopted.specRevision===product.specRevision && adopted.unit===product.unit &&
    adopted.packingRevision===packing.packingRevision
}

const reason='担当、棚卸、使用量の同意と補充条件の最新版を確認してください'

function balanceOf({item,requests,reserved,cartonsVerified,outbounds}:PurchaseRegister,
  {links,master,count}:Pick<Evidence,'links'|'master'|'count'>):Balance{
  const clientId=item.client
  check(id(clientId) && clientId===count.clientId,reason)
  const reservations:Reservation[]=[]
  for(const [requestId,{header,units}] of requests){
    if(header.status==='requested')continue
    const state=header.status==='confirmed'?'held':header.status==='cancelled'?'released':'shipped'
    reservations.push({clientId,itemId:item.id,unit:item.unit,requestId,quantity:units,state})
  }
  // #9 has no dispatch-to-request foreign key. Compare the separate links to
  // the actual postings; matching a quantity or date alone is not evidence.
  check(Array.isArray(links) && links.length===outbounds.length,reason)
  const pairs=new Map<string,string>(links.map(l=>[l.movementId,l.requestId]))
  check(pairs.size===links.length && new Set(pairs.values()).size===links.length,reason)
  const dispatches=outbounds.map(m=>{
    const requestId=pairs.get(m.id)
    const row=requestId && requests.get(requestId)
    check(requestId && row && row.header.shipped_at && row.header.shipped_by===m.created_by &&
      instantNs(row.header.shipped_at)===instantNs(m.created_at) && row.units===-m.quantity_delta,reason)
    return {id:m.id,requestId,item_id:item.id,clientId,quantity_unit:item.unit,
      occurred_on:m.occurred_on,quantity_delta:m.quantity_delta}
  })
  return {holding:count,master,counted:count.quantity,reservations,dispatches,
    stock:{id:item.id,client_id:clientId,deal_id:item.deal,unit:item.unit,updated_at:item.updatedAt,
      quantity_on_hand:item.quantity,reserved_quantity:reserved,
      cartons_on_hand:item.cartons,cartons_verified:cartonsVerified}}
}

function checkArrivals({plans,observedAt,remainder}:PurchaseRegister,ref:Purchase,plan:Evidence['plan'],verified:boolean){
  const own=new Map(plans.filter(p=>p.status==='in_transit').map(p=>[p.id,p]))
  const known=new Set(plans.map(p=>p.id)),seen=new Set<string>()
  const cutoff=instantNs(verified && observedAt?observedAt:ref.asOf+'T00:00:00Z')
  const scheduled:Arrival[]=[]
  let undated=0,overdue=0,confirmed=0,tentative=0
  for(const a of plan.arrivals){
    check(sameHolding(plan,a) && id(a.orderId) && a.status==='in_transit' && id(a.shipmentId) &&
      !seen.has(a.shipmentId) && amount(a.quantity,1) && instantNs(a.updatedAt)<=cutoff &&
      (a.eta===null || isoDay(a.eta)) && (a.confidence==='confirmed'||a.confidence==='tentative'),reason)
    seen.add(a.shipmentId)
    if(a.orderId!==ref.orderId){
      check(!verified && !known.has(a.shipmentId),reason)
    }else{
      const row=own.get(a.shipmentId)
      check(row?.updated_at && instantNs(row.updated_at)===instantNs(a.updatedAt) &&
        row.eta_date===a.eta && row.inbound_shipment_items[0].expected_quantity===a.quantity,reason)
      own.delete(a.shipmentId)
    }
    if(a.eta===null)undated+=a.quantity
    else if(a.eta<ref.asOf)overdue+=a.quantity
    else{
      if(a.confidence==='confirmed')confirmed+=a.quantity
      else tentative+=a.quantity
      // Only the forward and reverse #9 reads identify distinct shipments
      // within a single order. Other readers retain order-level deduplication.
      scheduled.push({...a,eta:a.eta,shipmentId:verified?a.shipmentId:undefined})
    }
  }
  check(!own.size,reason)
  const unresolved=remainder.unplanned+remainder.shortReceived+undated+overdue
  check(verified?unresolved+confirmed+tentative===remainder.remaining:unresolved===0,reason)
  const inbound=verified?{...remainder,confirmed,tentative,undated,overdue}:null
  return {scheduled,inbound,held:unresolved>0}
}

// Read before and after the original order recheck. The existing stock
// reader then rechecks reservations, movements, receipts and assignment.
export async function prepareReplenishment(reader:SupplyReader,ref:Purchase,register:PurchaseRegister){
  const record=reader.source==='record'
  const bound=record?reader.bound:undefined
  const current=reader.current
  const active=()=>reader.source==='record'&&reader.current===current&&reader.bound===bound&&
    (!bound||bound.call(reader))
  const guards:AbortSignal[]=[]
  const nowMs=()=>reader.source==='record'?Date.now():reader.nowMs()
  const load=async()=>{
    if(!record){
      const row=await reader.current({...ref})
      check(row?.source==='synthetic',reason)
      return structuredClone(row)
    }
    check(typeof window==='undefined' && active() && ref.from===reader.from && ref.asOf===todayInJapan(),reason)
    const row=await reader.current({...ref})
    check(row?.source==='record' && row.invalidated instanceof AbortSignal && !row.invalidated.aborted,reason)
    const {invalidated,...data}=row
    guards.push(invalidated)
    if(data.itemLines!==undefined){
      // Compare the complete membership, including posted and cancelled
      // lines. Neither a balanced total nor a matching ETA identifies a PO.
      const expected=register.plans.flatMap(({id,client_id,deal_id,purchase_order_id,status,updated_at,eta_date,
        inbound_shipment_items})=>inbound_shipment_items.filter(line=>line.item_id===ref.itemId)
        .map(line=>({...line,inbound_shipments:{id,client_id,deal_id,purchase_order_id,status,updated_at,eta_date}})))
      const byId=(a:InboundItem,b:InboundItem)=>a.id.localeCompare(b.id)
      check(stableSnapshot(expected.sort(byId))===stableSnapshot([...data.itemLines].sort(byId)),reason)
    }
    const {adopted,master,plan}=data
    check(sameHolding(adopted,plan) && matchesPurchaseMaster(ref,adopted,master),reason)
    return structuredClone(data)
  }
  const start=nowMs()
  const first=await load()
  const observedAt=first.source==='record'?register.observedAt:undefined
  const opening=Date.parse(ref.asOf+(observedAt?'T00:00:00+09:00':'T00:00:00Z'))
  check(first.stopped===false && first.ordersVerified===true &&
    stableSnapshot(first.purchase)===stableSnapshot(ref) && first.buyer.clientId===ref.clientId &&
    first.authority?.active===true && first.authority.salesId===ref.salesId &&
    amount(start) && start>=opening &&
    start>=first.authority.fromMs && start<first.authority.untilMs,reason)
  const {count,plan,signal,authority,buyer,offer}=first
  check(plan.asOf===ref.asOf && plan.specRevision===ref.specRevision && plan.itemId===ref.itemId &&
    plan.unit===ref.unit && plan.consentActive===true && count.verified===true &&
    id(count.evidenceId) && count.asOf===ref.asOf && instantNs(count.updatedAt)===instantNs(ref.updatedAt) &&
    sameHolding(plan,count) && signal && (signal.source==='declared-estimate' || signal.from===ref.from),reason)
  // A correction recorded after the stock observation belongs to the
  // next read, even when all usage owners already agree on its revision.
  if(observedAt)check(instantNs(signal.recordedAt)<=instantNs(observedAt),reason)
  const verified=first.source==='record' && first.itemLines!==undefined
  const {scheduled,inbound,held}=checkArrivals(register,ref,plan,verified)
  const todayReceipt=verified?register.todayReceipt:undefined
  const todayDispatch=verified && first.declaration && signal.source==='declared-estimate'?register.todayDispatch:undefined
  const balance=balanceOf(register,first)
  const through=new Date(Date.parse(ref.asOf)-86400000).toISOString().slice(0,10)
  const recheck=async()=>check(stableSnapshot(first)===stableSnapshot(await load()),reason)
  function project(pending:{requested:number;bookShortfall:number}|null,outbound:number|null){
    // The live count already includes today's shipments. Only receipts
    // leave prior-day dispatches intact, even if the DB date is yesterday.
    if(!pending || outbound===null){
      const live=todayReceipt??todayDispatch
      if(!live)return null
      const {requested}=live
      pending={requested,bookShortfall:Math.max(0,requested-(register.item.quantity-register.reserved))}
      outbound=todayReceipt?dispatchPeriod(balance.dispatches,ref.from,through).quantity:null
    }
    const now=nowMs()
    check(amount(now) && now>=start && (!record || guards.length===2 &&
      !guards.some(s=>s.aborted) && active() && reader.from===ref.from && ref.asOf===todayInJapan()),reason)
    // Still verify consent, history and count when dates are missing. No
    // projected shortage, quantity or deadline is released in that case.
    const basis=observedAt?{kind:'approved' as const,observedAt,receivedAt:todayReceipt?.receivedAt,
      posted:todayDispatch?.posted}:
      record?'approved':'synthetic'
    const result=estimateUsage(buyer,offer,balance,{...plan,arrivals:scheduled},signal,authority,now,basis)
    check(result.state==='forecast',reason)
    const p=result.projection
    const {approval,artwork,production,inspection,freight,customs,local,buffer}=plan.leadDays
    // Different observation windows need not be equally long. Keep the
    // recent pace visible without inventing a threshold or extrapolating it.
    const recent=plan.history.slice(-2).map(({from,through,quantity})=>({
      from,through,quantity,days:(Date.parse(through)-Date.parse(from))/86400000+1,
    }))
    // Return only the arithmetic needed for human review. A customer's
    // draft permission and an inferred order are deliberately out of scope.
    const [previous,latest]=recent
    const pace=recent.length<2?null:
      BigInt(latest.quantity)*BigInt(previous.days)-BigInt(previous.quantity)*BigInt(latest.days)
    return {state:'read',source:first.source,action:'review',asOf:p.asOf,unit:p.unit,
      ...(record?{canSend:false,canOrder:false,revision:plan.revision,
        dailyUseChange:pace===null?null:pace>0?'up':pace<0?'down':'same',
        tentativeUnits:p.tentative,deadlinePassed:held?null:p.reorderBy!==null && p.reorderBy<p.asOf}:{}),
      ...(inbound?{inbound:{...inbound,held}}:{}),
      counted:balance.counted,onHand:balance.stock.quantity_on_hand,reserved:balance.stock.reserved_quantity,
      available:p.available,requested:pending.requested,bookShortfall:pending.bookShortfall,
      dispatch:{from:ref.from,through,outbound},
      usage:{source:result.source,confidence:result.confidence,days:p.days,recent,
        consumed:result.source==='pos'?p.total:null,estimated:result.source==='pos'?null:p.total},
      arrivals:plan.arrivals.map(({quantity,eta,confidence})=>({quantity,eta,confidence:eta && eta>=ref.asOf?confidence:null})),
      leadDays:{approval,artwork,production,inspection,freight,customs,local,buffer},
      lead:p.lead,safetyUnits:plan.safetyUnits,horizon:p.horizon,
      coverDays:plan.coverDays,warningDays:plan.warningDays,minimumUnits:plan.minimumUnits,multiple:plan.multiple,
      stockoutOn:held?null:p.stockoutOn,reorderBy:held?null:p.reorderBy,quantity:held?null:p.quantity} as const
  }
  // Internal only. A second PO must not claim this item's stock or the same
  // usage evidence, even if the two sets of quantities happen to agree.
  const proof={item:ref.itemId,count:count.evidenceId,usage:signal.evidenceId,
    // A new declaration or a second item number cannot split an all-sites rate.
    pool:signal.source==='declared-estimate'?
      stableSnapshot([signal.clientId,signal.sku,signal.specRevision,signal.packingRevision,signal.unit]):null,
    entries:signal.source==='declared-estimate'?[]:signal.ids}
  return {recheck,project,proof}
}
