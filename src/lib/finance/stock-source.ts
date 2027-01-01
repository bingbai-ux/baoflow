import type { SupabaseClient } from '@supabase/supabase-js'
import type { InventoryTxRow } from '../actions/inventory'
import type { ShipmentRequestItemRow, ShipmentRequestRow } from '../actions/shipment-requests'
import { readPages } from '../supabase/read-pages'
import { isInventoryInteger } from '../utils/inventory-validation'
import { stockId, type stockVersion } from '../warehouse/stock-ledger'
import { check, id, instantNs, isoDay, stableSnapshot } from './check'

type Version = ReturnType<typeof stockVersion>
type Item = Version & {cartons_verified:boolean|null}
type Movement = Omit<InventoryTxRow,'note'|'destination'> & {deal_id:string|null;created_by:string|null}
type Request = Pick<ShipmentRequestRow,'id'|'client_id'|'status'|'shipped_at'> &
  {updated_at:string;confirmed_by:string|null;shipped_by:string|null}
type Line = Pick<ShipmentRequestItemRow,'id'|'request_id'|'item_id'|'quantity'> & {request:Request|null}
const mismatch='担当案件、在庫の版、入出庫と確保の明細を確認してください'
const uuid=(v:unknown):v is string=>id(v) && stockId.test(v)
const quantity=(n:unknown)=>isInventoryInteger(n,0)

// Use the signed-in sales client. The selected stockVersion is a comparison
// only, never proof of ownership. Keep the #9 projection (including SQL nulls).
async function current(db:SupabaseClient,seen:Version){
  const auth=await db.auth.getUser()
  const actor=auth.data.user?.id
  check(!auth.error && uuid(actor),mismatch)
  const profile=await db.from('profiles').select('id,role').eq('id',actor).single()
  check(!profile.error && profile.data?.id===actor && profile.data.role==='sales',mismatch)
  const deal=await db.from('deals').select('id,client_id,sales_user_id,archived_at')
    .eq('id',seen.deal).eq('client_id',seen.client).eq('sales_user_id',actor).single()
  check(!deal.error && deal.data?.id===seen.deal && deal.data.client_id===seen.client &&
    deal.data.sales_user_id===actor && deal.data.archived_at===null,mismatch)
  const {data,error}=await db.from('inventory_items')
    .select('id,client:client_id,deal:deal_id,unit,quantity:quantity_on_hand,cartons:cartons_on_hand,updatedAt:updated_at,cartons_verified')
    .eq('id',seen.id).eq('client_id',seen.client).eq('deal_id',seen.deal).single<Item>()
  check(!error && data && (data.cartons_verified===null || typeof data.cartons_verified==='boolean'),mismatch)
  const {cartons_verified,...version}=data
  check(instantNs(version.updatedAt)===instantNs(seen.updatedAt) &&
    stableSnapshot({...version,updatedAt:seen.updatedAt})===stableSnapshot(seen),mismatch)
  return {actor,cartons_verified}
}

async function records(db:SupabaseClient,item:string){
  // A left join keeps lines with a missing/invisible header detectable.
  const [movements,lines]=await Promise.all([
    readPages<Movement>((from,to)=>db.from('inventory_transactions')
      .select('id,item_id,deal_id,quantity_unit,tx_type,quantity_delta,cartons_delta,occurred_on,created_at,created_by',{count:'exact'})
      .eq('item_id',item).order('created_at').order('id').range(from,to).returns<Movement[]>()),
    readPages<Line>((from,to)=>db.from('shipment_request_items')
      .select('id,item_id,request_id,quantity,request:shipment_requests(id,client_id,status,updated_at,confirmed_by,shipped_at,shipped_by)',{count:'exact'})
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

function reservedUnits(item:Version,lines:Line[],outbounds:Map<string,number>){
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
  let reserved=0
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
    }else{
      check((r.status==='requested' && r.confirmed_by===null) ||
        (r.status==='cancelled' && (r.confirmed_by===null || uuid(r.confirmed_by))),mismatch)
    }
  }
  return reserved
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
  const reserved=reservedUnits(item,lines,outbounds)
  return {state:'read',unit:item.unit,onHand:units,reserved,available:units-reserved,
    movementCount:movements.length,consumed:null,counted:null,cartons:known?boxes:null} as const
}

// Server-side read only. Holds can change without a new inventory_items version.
// Compare both full lists and the active assignment again before returning.
export async function readStockSource(db:SupabaseClient,selected:Version){
  try{
    const seen={...selected}
    check(uuid(seen.id) && uuid(seen.client) && uuid(seen.deal) && id(seen.unit) &&
      quantity(seen.quantity) && (seen.cartons===null || quantity(seen.cartons)),mismatch)
    const scope=await current(db,seen)
    const first=await records(db,seen.id)
    const result=reconcile(seen,scope.cartons_verified,first)
    check(stableSnapshot(first)===stableSnapshot(await records(db,seen.id)) &&
      stableSnapshot(scope)===stableSnapshot(await current(db,seen)),mismatch)
    return result
  }catch{
    return {state:'held'} as const
  }
}
