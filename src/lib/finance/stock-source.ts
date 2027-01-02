import type { SupabaseClient } from '@supabase/supabase-js'
import type { InventoryTxRow } from '../actions/inventory'
import type { ShipmentRequestItemRow, ShipmentRequestRow } from '../actions/shipment-requests'
import { readPages } from '../supabase/read-pages'
import { isInventoryInteger } from '../utils/inventory-validation'
import { stockId, type stockVersion } from '../warehouse/stock-ledger'
import { amount, check, id, instantNs, isoDay, stableSnapshot } from './check'
import { dispatchPeriod, reviewReplenishmentInputs, unknownUsage } from './usage'

type Version = ReturnType<typeof stockVersion>
type Item = Version & {cartons_verified:boolean|null}
type Movement = Omit<InventoryTxRow,'note'|'destination'> & {deal_id:string|null;created_by:string|null}
type Request = Pick<ShipmentRequestRow,'id'|'client_id'|'status'|'shipped_at'> &
  {updated_at:string;confirmed_by:string|null;shipped_by:string|null;desired_date?:string|null;request_no?:string}
type Line = Pick<ShipmentRequestItemRow,'id'|'request_id'|'item_id'|'quantity'> & {request:Request|null}
const mismatch='担当案件、在庫の版、入出庫と確保の明細を確認してください'
const uuid=(v:unknown):v is string=>id(v) && stockId.test(v)
const quantity=(n:unknown)=>isInventoryInteger(n,0)

// Use the signed-in sales client before looking up an agreement or receipt.
export async function readStockDeal(db:SupabaseClient,dealId:string,expectedClient?:string){
  check(uuid(dealId),mismatch)
  const auth=await db.auth.getUser()
  const actor=auth.data.user?.id
  check(!auth.error && uuid(actor),mismatch)
  const profile=await db.from('profiles').select('id,role').eq('id',actor).single()
  check(!profile.error && profile.data?.id===actor && profile.data.role==='sales',mismatch)
  const query=db.from('deals').select('id,client_id,sales_user_id,archived_at')
    .eq('id',dealId).eq('sales_user_id',actor)
  if(expectedClient!==undefined)query.eq('client_id',expectedClient)
  const deal=await query.single()
  const client:unknown=deal.data?.client_id
  check(!deal.error && deal.data?.id===dealId && uuid(client) && (expectedClient===undefined || expectedClient===client) &&
    deal.data.sales_user_id===actor && deal.data.archived_at===null,mismatch)
  return {actor,client}
}

async function itemVersion(db:SupabaseClient,seen:Pick<Version,'id'|'deal'|'client'>){
  const {data,error}=await db.from('inventory_items')
    .select('id,client:client_id,deal:deal_id,unit,quantity:quantity_on_hand,cartons:cartons_on_hand,updatedAt:updated_at,cartons_verified')
    .eq('id',seen.id).eq('client_id',seen.client).eq('deal_id',seen.deal).single<Item>()
  check(!error && data?.id===seen.id && data.client===seen.client && data.deal===seen.deal &&
    (data.cartons_verified===null || typeof data.cartons_verified==='boolean'),mismatch)
  return data
}

// The selected stockVersion is a comparison only. Preserve SQL nulls.
async function current(db:SupabaseClient,seen:Version){
  check(uuid(seen.deal) && uuid(seen.client),mismatch)
  const {actor}=await readStockDeal(db,seen.deal,seen.client)
  const {cartons_verified,...version}=await itemVersion(db,seen)
  check(instantNs(version.updatedAt)===instantNs(seen.updatedAt) &&
    stableSnapshot({...version,updatedAt:seen.updatedAt})===stableSnapshot(seen),mismatch)
  return {actor,cartons_verified}
}

async function records(db:SupabaseClient,item:string,withDates:boolean,requestNumbers=false){
  // A left join keeps lines with a missing/invisible header detectable.
  const [movements,lines]=await Promise.all([
    readPages<Movement>((from,to)=>db.from('inventory_transactions')
      .select('id,item_id,deal_id,quantity_unit,tx_type,quantity_delta,cartons_delta,occurred_on,created_at,created_by',{count:'exact'})
      .eq('item_id',item).order('created_at').order('id').range(from,to).returns<Movement[]>()),
    readPages<Line>((from,to)=>db.from('shipment_request_items')
      .select('id,item_id,request_id,quantity,request:shipment_requests(id,client_id,status,updated_at,confirmed_by,shipped_at,shipped_by'+
        (withDates?',desired_date':'')+(requestNumbers?',request_no':'')+')',{count:'exact'})
      .eq('item_id',item).order('id').range(from,to).returns<Line[]>())
  ])
  check(!movements.error && !lines.error && movements.rows.length>0,mismatch)
  return {movements:movements.rows,lines:lines.rows}
}

// #9 posts a single outbound per request/item in the shipping transaction.
// Only check its consistency. No request FK, lot or consumption is inferred.
function shipmentKey(actor:string,at:string,units:number){
  return stableSnapshot([actor,String(instantNs(at)),units])
}

function requestUnits(item:Version,lines:Line[],outbounds:Map<string,number>){
  const requests=new Map<string,{header:Request;units:number}>()
  for(const line of lines){
    const r=line.request
    check(uuid(line.id) && line.item_id===item.id && isInventoryInteger(line.quantity,1) &&
      r && uuid(r.id) && r.id===line.request_id && r.client_id===item.client,mismatch)
    const prior=requests.get(r.id)
    check(!prior || stableSnapshot(prior.header)===stableSnapshot(r),mismatch)
    const units=(prior?.units??0)+line.quantity
    check(quantity(units),mismatch)
    requests.set(r.id,{header:r,units})
  }
  let reserved=0,requested=0,requestCount=0
  const byDate=new Map<string|null,number>()
  for(const {header:r,units} of requests.values()){
    const updated=instantNs(r.updated_at)
    if(r.status==='shipped' || r.status==='delivered'){
      check(uuid(r.confirmed_by) && uuid(r.shipped_by) && r.shipped_at &&
        instantNs(r.shipped_at)<=updated,mismatch)
      const key=shipmentKey(r.shipped_by,r.shipped_at,units)
      check(outbounds.get(key)===1,mismatch)
      outbounds.delete(key)
      continue
    }
    check(r.shipped_at===null && r.shipped_by===null,mismatch)
    if(r.status==='confirmed'){
      check(uuid(r.confirmed_by),mismatch)
      reserved+=units
      check(reserved<=item.quantity,mismatch)
    }else if(r.status==='requested'){
      check(r.confirmed_by===null,mismatch)
      requested+=units
      requestCount++
      if(r.desired_date!==undefined){
        const date=r.desired_date
        check(date===null || (id(date) && isoDay(date) && !date.startsWith('0000')),mismatch)
        byDate.set(date,(byDate.get(date)??0)+units)
      }
    }else{
      check(r.status==='cancelled' && (r.confirmed_by===null || uuid(r.confirmed_by)),mismatch)
    }
  }
  return {reserved,requested,requestCount,byDate,requests}
}

function reconcile(item:Version,verified:boolean|null,{movements,lines}:Awaited<ReturnType<typeof records>>){
  let units=0,boxes:number|null=null,known=false
  const through=instantNs(item.updatedAt)
  const outbounds=new Map<string,number>()
  // This is the posted balance, not a dated lot report. Corrections are new
  // signed entries and backdated entries affect the register when posted.
  for(const m of movements){
    const q=m.quantity_delta,c=m.cartons_delta
    check(uuid(m.id) && m.item_id===item.id && (m.deal_id===null || m.deal_id===item.deal) &&
      m.quantity_unit===item.unit && uuid(m.created_by) && id(m.occurred_on) && isoDay(m.occurred_on) &&
      instantNs(m.created_at)<=through && isInventoryInteger(q,-2147483647) && q!==0 &&
      ((m.tx_type==='inbound' && q>0) || (m.tx_type==='outbound' && q<0) || m.tx_type==='adjust') &&
      (c===null || isInventoryInteger(c,-2147483647)),mismatch)
    if(m.tx_type==='outbound'){
      const key=shipmentKey(m.created_by,m.created_at,-q)
      outbounds.set(key,(outbounds.get(key)??0)+1)
    }
    // Mirror apply_inventory_delta. A missing delta leaves a numeric register
    // behind but breaks carton verification until a known zero opening.
    known=c!==null && (known || (units===0 && (boxes??0)===0))
    if(c!==null)boxes=(boxes??0)+c
    units+=q
    check(quantity(units) && (boxes===null || quantity(boxes)),mismatch)
  }
  check(units===item.quantity && boxes===item.cartons && verified===known,mismatch)
  const {reserved,requested,requestCount,byDate,requests}=requestUnits(item,lines,outbounds)
  const result={state:'read',unit:item.unit,onHand:units,reserved,available:units-reserved,
    movementCount:movements.length,consumed:null,counted:null,cartons:known?boxes:null} as const
  return {result,requested,requestCount,byDate,requests}
}

type Allocation=Readonly<{actor:string;orderId:string;due:number;unit:string}>
type Link=Allocation & {reviewOn?:string;observedAt?:string;trackRemainder?:boolean;requestNumbers?:boolean}
type Inbound={id:string;client_id:string;deal_id:string;purchase_order_id:string;status:string;
  source_request_key?:string|null;created_by?:string|null;
  received_by:string|null;received_at:string|null;updated_at?:string;eta_date?:string|null;shipped_on?:string|null;
  inbound_shipment_items:Array<{id:string;shipment_id:string;item_id:string|null;quantity_unit:string;
    expected_quantity:number;received_quantity:number|null;received_cartons:number|null}>}

// #9 reserves the expected units once per non-cancelled line, even after a
// short receipt. The first booking can precede creation of an inventory item.
async function bookings(db:SupabaseClient,item:Pick<Version,'deal'|'client'>,link:Link,cutoff:bigint|null,receipt=false){
  const rows=await readPages<Inbound>((from,to)=>db.from('inbound_shipments').select(
    'id,client_id,deal_id,purchase_order_id,status,received_by,received_at,'+
    (receipt?'source_request_key,created_by,':'')+
    (cutoff===null?'':link.reviewOn?'eta_date,shipped_on,updated_at,':'updated_at,')+
    'inbound_shipment_items(id,shipment_id,item_id,quantity_unit,expected_quantity,received_quantity,received_cartons)',
    {count:'exact'}).eq('purchase_order_id',link.orderId).order('id').range(from,to).returns<Inbound[]>())
  check(!rows.error,mismatch)
  const ids=new Set<string>(),shipments=new Set<string>()
  let scheduled=0,cancelledCount=0
  for(const plan of rows.rows){
    check(uuid(plan.id) && !shipments.has(plan.id) && plan.client_id===item.client && plan.deal_id===item.deal &&
      plan.purchase_order_id===link.orderId && Array.isArray(plan.inbound_shipment_items) &&
      plan.inbound_shipment_items.length===1,mismatch)
    shipments.add(plan.id)
    const [line]=plan.inbound_shipment_items
    check(uuid(line.id) && !ids.has(line.id) && line.shipment_id===plan.id &&
      line.quantity_unit===link.unit && isInventoryInteger(line.expected_quantity,1),mismatch)
    ids.add(line.id)
    if(plan.status==='cancelled')cancelledCount++
    else{
      scheduled+=line.expected_quantity
      check(scheduled<=link.due,mismatch)
    }
    if(cutoff!==null){
      check(id(plan.updated_at) && instantNs(plan.updated_at)<=cutoff &&
        (plan.received_at===null || instantNs(plan.received_at)<=instantNs(plan.updated_at)),mismatch)
    }
    // #9 excludes cancelled plans from the allocation. Verify the original
    // plan had no receipt; even a recorded zero is different from SQL null.
    if(plan.status==='cancelled' || plan.status==='in_transit'){
      check(plan.received_by===null && plan.received_at===null &&
        line.received_quantity===null && line.received_cartons===null,mismatch)
      check(line.item_id===null || uuid(line.item_id),mismatch)
    }else{
      check(plan.status==='received' && uuid(plan.received_by) && id(plan.received_at) &&
        amount(line.received_quantity) && line.received_quantity<=line.expected_quantity &&
        (uuid(line.item_id) || (line.item_id===null && line.received_quantity===0)) &&
        (line.received_cartons===null || quantity(line.received_cartons)) &&
        (line.received_quantity>0 || !line.received_cartons),mismatch)
    }
  }
  return {plans:rows.rows,scheduled,cancelledCount}
}

type BookingPreparation={asOf:string;observe:NonNullable<Initial['observe']>}

// Keep the two booking reads on either side of the signed PO recheck.
async function verifiedBookings(db:SupabaseClient,item:Pick<Version,'deal'|'client'>,
  link:Allocation,observedAt:string,recheck:(scheduled:number)=>Promise<void>,
  prepare?:BookingPreparation,lookup=false){
  check(typeof window==='undefined' && uuid(item.deal) && uuid(item.client) &&
    uuid(link.orderId) && isInventoryInteger(link.due,1),mismatch)
  const cutoff=instantNs(observedAt)
  const owner=await readStockDeal(db,item.deal,item.client)
  check(owner.actor===link.actor,mismatch)
  const target=prepare?{...link,observedAt,reviewOn:prepare.asOf,trackRemainder:true}:link
  const first=await bookings(db,item,target,cutoff,lookup)
  // Only a posted receipt can establish the destination for the next load.
  // Reuse this same first read, then verify its item, postings and reverse links.
  if(prepare && first.scheduled>0 && first.scheduled<link.due){
    const receipt=await allocation(db,item,target,first)
    const finish=await linkedStock(db,{deal:item.deal,client:item.client},target,receipt,prepare.observe)
    await recheck(first.scheduled)
    await finish()
    return first
  }
  await recheck(first.scheduled)
  check(stableSnapshot(first)===stableSnapshot(await bookings(db,item,target,cutoff,lookup)) &&
    stableSnapshot(owner)===stableSnapshot(await readStockDeal(db,item.deal,item.client)),mismatch)
  return first
}

export async function readBookedUnits(db:SupabaseClient,item:Pick<Version,'deal'|'client'>,
  link:Allocation,observedAt:string,recheck:(scheduled:number)=>Promise<void>,prepare?:BookingPreparation){
  return (await verifiedBookings(db,item,link,observedAt,recheck,prepare)).scheduled
}

// Look up an existing receipt only. Keep all reservations in both reads to
// check the PO limit, but never return another key, a creator or a digest.
export async function readBookedReceipt(db:SupabaseClient,item:Pick<Version,'deal'|'client'>,
  link:Allocation & {ordered:number},observedAt:string,recheck:()=>Promise<void>,requestKey:string){
  // #9's full-order key must be supplied verbatim. Never fall back to it
  // when a split receipt is missing, even for a single remaining booking.
  const full=requestKey===`${link.orderId}:full`
  check(full?link.due===link.ordered:uuid(requestKey),mismatch)
  const {plans}=await verifiedBookings(db,item,link,observedAt,recheck,undefined,true)
  const selected=plans.filter(p=>p.source_request_key===requestKey)
  const [plan]=selected
  check(selected.length===1 && plan.created_by===link.actor &&
    (plan.status==='in_transit'||plan.status==='received'),mismatch)
  const [line]=plan.inbound_shipment_items
  if(full)check(plans.filter(p=>p.status!=='cancelled').length===1 && line.expected_quantity===link.ordered,mismatch)
  return {shipmentId:plan.id,lineId:line.id,status:plan.status,
    expectedQuantity:line.expected_quantity,receivedQuantity:line.received_quantity} as const
}

// A stock projection additionally requires a real item and matched postings.
async function allocation(db:SupabaseClient,item:Pick<Version,'deal'|'client'>,link:Link,
  observed?:Awaited<ReturnType<typeof bookings>>){
  const cutoff=link.reviewOn?instantNs(link.observedAt??link.reviewOn+'T00:00:00Z'):null
  const {plans,scheduled,cancelledCount}=observed??await bookings(db,item,link,cutoff)
  const postings=new Map<string,number|null>()
  const inTransit:{quantity:number;eta:string|null}[]=[]
  let total=0,shortReceived=0,itemId:string|undefined
  for(const plan of plans){
    const [line]=plan.inbound_shipment_items
    if(plan.status==='cancelled')continue
    if(plan.status==='in_transit'){
      const {eta_date:eta,shipped_on:shipped}=plan
      check(cutoff!==null && uuid(line.item_id) && (eta===null || (id(eta) && isoDay(eta))) &&
        (shipped===null || (id(shipped) && isoDay(shipped) && link.reviewOn && shipped<=link.reviewOn &&
          (eta===null || shipped<=eta))),mismatch)
      inTransit.push({quantity:line.expected_quantity,eta})
      continue
    }
    check(uuid(line.item_id) && line.received_quantity!==null && plan.received_by && plan.received_at,mismatch)
    itemId??=line.item_id
    shortReceived+=line.expected_quantity-line.received_quantity
    if(line.received_quantity===0)continue // #9 posts no movement for a zero receipt.
    total+=line.received_quantity
    // #9 posts the receipt and the movement in the same transaction. Two
    // indistinguishable postings cannot establish a one-to-one match.
    const key=shipmentKey(plan.received_by,plan.received_at,line.received_quantity)
    check(total<=link.due && !postings.has(key),mismatch)
    postings.set(key,line.received_cartons)
  }
  const unplanned=link.due-scheduled
  check(total>0 && (link.trackRemainder || (!shortReceived && !unplanned)),mismatch)
  check(uuid(itemId) && plans.every(p=>{
    const key=p.inbound_shipment_items[0].item_id
    return key===null || key===itemId
  }),mismatch)
  return {postings,plans,itemId,received:total,inTransit:cutoff===null?undefined:inTransit,
    remainder:{remaining:link.due-total,unplanned,shortReceived,cancelledCount}}
}

type Receipt=Awaited<ReturnType<typeof allocation>>

// The assigned monthly review has already verified the direct part of
// this PO. Read every remaining line in the forward direction, including
// cancelled reservations, without reading the current inventory balance.
export async function closedReceiptPlans(db:SupabaseClient,item:Pick<Version,'deal'|'client'>,
  link:Allocation,through:string){
  check(typeof window==='undefined' && isoDay(through) && isInventoryInteger(link.due,1),mismatch)
  const receipt=await allocation(db,item,{...link,reviewOn:through,
    observedAt:through+'T23:59:59.999999999+09:00',trackRemainder:false})
  check(receipt.received===link.due && !receipt.inTransit?.length,mismatch)
  return receipt.plans
}

async function snapshot(db:SupabaseClient,item:Version,link?:Link,initial?:Receipt){
  const [data,allocationView]=await Promise.all([records(db,item.id,link?.reviewOn!==undefined,link?.requestNumbers),
    initial??(link?allocation(db,item,link):null)])
  if(allocationView){
    check(allocationView.itemId===item.id && data.movements[0].tx_type==='inbound',mismatch)
    const remaining=new Map(allocationView.postings)
    for(const movement of data.movements){
      if(movement.tx_type==='outbound')continue
      check(movement.tx_type==='inbound' && movement.deal_id===item.deal && uuid(movement.created_by),mismatch)
      const key=shipmentKey(movement.created_by,movement.created_at,movement.quantity_delta)
      check(remaining.get(key)===movement.cartons_delta && remaining.delete(key),mismatch)
    }
    check(!remaining.size,mismatch)
  }
  return {data,plans:allocationView?.plans}
}

// Holds can change without a new inventory_items version. Compare both
// full lists and the active assignment again before returning.
// Server-only projection for the separately authorised usage check. Never
// include movement identifiers or the original request rows in the sales view.
export type PurchaseRegister={
  item:Version;cartonsVerified:boolean|null;reserved:number
  requests:ReturnType<typeof requestUnits>['requests'];outbounds:Movement[];plans:Inbound[]
  observedAt?:string;remainder:Receipt['remainder']
  todayReceipt?:{receivedAt:string;requested:number}
  todayDispatch?:{posted:Pick<Movement,'id'|'created_at'>[];requested:number}
}
// snapshot has paired every inbound with one receipt on this PO. A live
// dispatch also needs independent movement-to-request links in balanceOf.
// Neither posting can reconstruct a historical close.
function todayPosting(link:Link|undefined,item:Version,{movements,lines}:Awaited<ReturnType<typeof records>>,requested:number){
  if(!link?.trackRemainder || !link.observedAt || !link.reviewOn)return
  const asOf=link.reviewOn,cutoff=instantNs(asOf+'T00:00:00+09:00')
  const last=movements.at(-1),observed=instantNs(link.observedAt)
  // #9 writes current_date on the DB. Before 09:00 in Japan the UTC
  // date is yesterday, so use the actual posting instant for the cut-off.
  if(!last || instantNs(last.created_at)<cutoff || instantNs(last.created_at)!==instantNs(item.updatedAt) ||
    instantNs(item.updatedAt)>observed || !movements.every(m=>instantNs(m.created_at)<cutoff ?
      m.occurred_on<asOf : m.occurred_on===asOf || m.occurred_on===new Date(m.created_at).toISOString().slice(0,10)))return
  const posted=movements.filter(m=>m.tx_type==='outbound' && instantNs(m.created_at)>=cutoff)
  if(last.tx_type==='inbound' && !posted.length && lines.every(l=>l.request && instantNs(l.request.updated_at)<cutoff))
    return {todayReceipt:{receivedAt:last.created_at,requested}}
  if(last.tx_type==='outbound' && lines.every(l=>l.request && instantNs(l.request.updated_at)<=observed))
    return {todayDispatch:{posted:posted.map(({id,created_at})=>({id,created_at})),requested}}
}
type Initial={scope:Awaited<ReturnType<typeof current>>;receipt:Receipt
  observe?:(register:PurchaseRegister)=>Promise<()=>Promise<void>>}
async function prepareVerification(db:SupabaseClient,seen:Version,link?:Link,initial?:Initial){
  check(uuid(seen.id) && uuid(seen.client) && uuid(seen.deal) && id(seen.unit) &&
    quantity(seen.quantity) && (seen.cartons===null || quantity(seen.cartons)),mismatch)
  const scope=initial?.scope??await current(db,seen)
  if(link)check(link.actor===scope.actor && uuid(link.orderId) &&
    isInventoryInteger(link.due,1) && link.unit===seen.unit,mismatch)
  const first=await snapshot(db,seen,link,initial?.receipt)
  const balance=reconcile(seen,scope.cartons_verified,first.data)
  const recheckUsage=await initial?.observe?.({item:seen,cartonsVerified:scope.cartons_verified,
    reserved:balance.result.reserved,requests:balance.requests,
    ...todayPosting(link,seen,first.data,balance.requested),
    outbounds:first.data.movements.filter(m=>m.tx_type==='outbound'),plans:initial.receipt.plans,
    observedAt:link?.observedAt,remainder:initial.receipt.remainder})
  return async()=>{
    if(recheckUsage)await recheckUsage()
    check(stableSnapshot(first)===stableSnapshot(await snapshot(db,seen,link)) &&
      stableSnapshot(scope)===stableSnapshot(await current(db,seen)),mismatch)
    return {...balance,data:first.data}
  }
}

async function verified(db:SupabaseClient,seen:Version,link?:Link,recheckOrder?:()=>Promise<void>){
  const finish=await prepareVerification(db,seen,link)
  if(recheckOrder)await recheckOrder()
  return finish()
}

export async function readStockSource(db:SupabaseClient,selected:Version){
  try{return (await verified(db,{...selected})).result}
  catch{return {state:'held'} as const}
}

// The current register cannot reconstruct an earlier stock or reservation.
// A dated dispatch count is not consent, physical stock or a usage rate.
type Period=Readonly<{from:string;asOf:string;observedAt?:string}>
// #9's desired date is a request, not a promised delivery or a reservation.
// Compare cumulative dated demand against the available register alone.
// Neither an earlier ETA nor a same-day ETA proves stock will be usable.
function requestTiming({byDate,requested,result:{available}}:Awaited<ReturnType<typeof verified>>,
  inTransit:NonNullable<Receipt['inTransit']>){
  check([...byDate.values()].reduce((sum,q)=>sum+q,0)===requested,mismatch)
  const undatedUnits=byDate.get(null)??0
  let cumulative=0
  const dated=[...byDate].filter((row):row is [string,number]=>row[0]!==null)
  for(const [date,units] of dated.sort(([a],[b])=>a.localeCompare(b))){
    cumulative+=units
    if(cumulative<=available)continue
    const arrivingLater=inTransit.some(p=>p.eta===null)?null:
      inTransit.reduce((sum,p)=>sum+(p.eta!==null && p.eta>date?p.quantity:0),0)
    return {undatedUnits,firstDatedGap:{desiredDate:date,requestedThrough:cumulative,
      bookShortfall:cumulative-available,arrivingLater}}
  }
  return {undatedUnits,firstDatedGap:null}
}

function reviewDispatches({from,asOf}:Period,item:Version,verifiedStock:Awaited<ReturnType<typeof verified>>,
  inTransit?:Receipt['inTransit'],live=false){
  const {data,requested,requestCount,result:{reserved,available}}=verifiedStock
  check(id(from) && isoDay(from) && isoDay(asOf) && from<asOf,mismatch)
  // The dated ledger report retains its inclusive UTC cut-off. Live
  // replenishment closes the previous business day before Tokyo midnight.
  const cutoff=instantNs(asOf+(live?'T00:00:00+09:00':'T00:00:00Z'))
  const closed=(stamp:string)=>live?instantNs(stamp)<cutoff:instantNs(stamp)<=cutoff
  const through=new Date(Date.parse(asOf)-86400000).toISOString().slice(0,10)
  const stockCurrent=closed(item.updatedAt) && data.movements.every(m=>m.occurred_on<asOf)
  const current=stockCurrent && data.lines.every(line=>line.request && closed(line.request.updated_at))
  const outbound=current?dispatchPeriod(data.movements.filter(m=>m.tx_type==='outbound'),from,through).quantity:null
  // Phase 1 confirms a request against on-hand less *confirmed* units. The
  // open requests for this item are a what-if total at cutoff, independent
  // of the dispatch window. They do not reduce stock or authorise a split.
  check(Number.isSafeInteger(requested),mismatch)
  const pending=current?{asOf,requestCount,requested,bookShortfall:Math.max(0,requested-available)}:null
  const timing=current && inTransit?requestTiming(verifiedStock,inTransit):null
  const gap=pending?.bookShortfall?
    'この品目の未確保の依頼をすべて賄うには帳簿上の残数が不足します。依頼ごとの数量と入庫予定を確認してください。':''
  const reason=outbound===null?'基準日より新しい記録があります。基準日と前日までの在庫を確認してください。':
    outbound>0?'期間内の出庫は実消費と区別し、移動や返品の有無と使用実績を確認してください。':
    reserved>0?'確保中の数量は出庫に含めず、出荷状況と使用実績を確認してください。':
    '期間内に出庫がなくても消費ゼロとは限りません。使用実績を確認してください。'
  const {missingInputs,reason:checks}=reviewReplenishmentInputs({plan:null,from,through,inTransit})
  check(checks,mismatch)
  // Only the assigned salesperson has been rechecked. Suggest one record to
  // inspect, never assume a warehouse assignment or permission to use sales.
  function next(){
    if(!stockCurrent)return {record:'入出庫履歴',action:'基準日前日までの入出庫と記帳時点を照合'}
    if(!pending)return {record:'出荷依頼',action:'基準時点を過ぎて更新された依頼の確保状況を照合'}
    if(timing?.firstDatedGap?.arrivingLater && missingInputs.arrivals!=='overdue')
      return {record:'入庫予定',action:'未確保の出荷依頼の希望日より遅い入庫予定と帳簿上の不足を照合'}
    if(inTransit?.length)return {record:'入庫予定',action:missingInputs.arrivals==='overdue'?
      '到着予定を過ぎた便の受取記録または新しい到着日を確認':'未入庫の便ごとの数量と到着予定日を確認'}
    if(pending.bookShortfall>0)return {record:'出荷依頼',action:'未確保の依頼ごとの数量と帳簿上の不足を照合'}
    if(pending.requestCount>0)return {record:'出荷依頼',action:'未確保の依頼ごとの数量と確保状況を照合'}
    if(reserved>0)return {record:'出荷依頼',action:'確保中の数量と出荷状況を照合'}
    return {record:'顧客の利用同意',action:'補充検討への同意の有無と対象品目・有効期間を確認'}
  }
  return {from,through,outbound,pending,...(inTransit?{inTransit,timing}:{}),missingInputs,
    usage:unknownUsage(gap+reason+checks),next:{role:'sales',...next()} as const}
}

// Internal evidence for readOrderStock. Its caller pins and rechecks the
// signed allocation. No API exposes an allocation supplied by the customer.
export async function readAllocatedStock(db:SupabaseClient,selected:Version,expected:Allocation,
  recheckOrder?:()=>Promise<void>,period?:Period){
  const item={...selected},link={...expected,reviewOn:undefined}
  return allocated(await verified(db,item,link,recheckOrder),item,link,period)
}

// Resolve the item only from the unique receipt for the already verified PO.
// Include this observation in the two-pass check, not a detached preliminary read.
export async function preparePurchaseStock(db:SupabaseClient,deal:string,client:string,expected:Allocation,
  period?:Period & {arrivals?:boolean;requestNumbers?:boolean},observe?:Initial['observe']){
  const link={...expected,reviewOn:period?.arrivals?period.asOf:undefined,observedAt:period?.observedAt,
    trackRemainder:!!(period?.arrivals && observe),requestNumbers:period?.requestNumbers}
  const scope=await readStockDeal(db,deal,client)
  check(scope.client===client && scope.actor===link.actor && uuid(link.orderId),mismatch)
  const receipt=await allocation(db,{deal,client},link)
  return linkedStock(db,{deal,client},link,receipt,observe,period)
}

async function linkedStock(db:SupabaseClient,{deal,client}:{deal:string;client:string},link:Link,
  receipt:Receipt,observe?:Initial['observe'],period?:Period){
  const {cartons_verified,...item}=await itemVersion(db,{deal,client,id:receipt.itemId})
  const initial={scope:{actor:link.actor,cartons_verified},receipt,observe}
  const finish=await prepareVerification(db,item,link,initial)
  return async()=>allocated(await finish(),item,link,period,initial)
}

function allocated(verifiedStock:Awaited<ReturnType<typeof verified>>,item:Version,link:Link,
  period?:Period,initial?:Initial){
  if(link.observedAt){
    const asOf=link.reviewOn
    const limit=instantNs(link.observedAt)
    check(asOf && instantNs(item.updatedAt)<=limit &&
      verifiedStock.data.movements.every(m=>m.occurred_on<=asOf && instantNs(m.created_at)<=limit) &&
      verifiedStock.data.lines.every(l=>l.request && instantNs(l.request.updated_at)<=limit),mismatch)
  }
  const {onHand,reserved,available,consumed,counted,cartons,movementCount}=verifiedStock.result
  const received=initial?initial.receipt.received:link.due
  return {received,outbound:received-onHand,onHand,reserved,available,consumed,counted,cartons,movementCount,
    ...(period?{dispatchReview:reviewDispatches(period,item,verifiedStock,initial?.receipt.inTransit,
      !!(link.trackRemainder && link.observedAt))}:{})}
}
