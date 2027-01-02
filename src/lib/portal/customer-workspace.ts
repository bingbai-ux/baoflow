import { customerCalendar, handoffId, loadCustomerDateSummaries } from '../handoffs/load'
import { readPages } from '../supabase/read-pages'
import type { createClient } from '../supabase/server'
import type { PortalDeal } from '../actions/portal-data'
import { documentPointer } from './document-list'
import { customerShipments } from './customer-shipping'
import type { InboundShipmentRow } from '../actions/inbound'
import type { InventoryItemRow, OutboundHistoryRow } from '../actions/inventory'
import type { ShipmentRequestRow } from '../actions/shipment-requests'

export type CustomerStock = Pick<InventoryItemRow,'id'|'item_name'|'item_code'|'unit'|'quantity_on_hand'|
  'cartons_on_hand'|'thumbnail_url'|'warehouse_name'|'location_note'|'cartons_verified'> & {reserved_quantity:number}
export type CustomerRequest = Pick<ShipmentRequestRow,'id'|'request_no'|'destination_name'|'created_at'|'desired_date'|'status'> & {
  items: { quantity:number; item:{item_name:string;unit:string} }[]
}
export type CustomerInbound = Pick<InboundShipmentRow,'id'|'deal_id'|'shipment_no'|'tracking_number'|'eta_date'> & {
  lines:Pick<InboundShipmentRow['lines'][number],'item_name'|'expected_quantity'|'quantity_unit'>[]
}
type Account = {id:string; profileId:string; role:string; label:string|null; company:string|null
  dateMode:'inline'|'separate'|'unavailable';dates:unknown;orders:unknown}
type Entry =
  | {section:'account';payload:Account}
  | {section:'deal';payload:PortalDeal}
  | {section:'stock';payload:CustomerStock}
  | {section:'request';payload:CustomerRequest}
  | {section:'arrival';payload:CustomerInbound}
  | {section:'sent';payload:OutboundHistoryRow}
type Row = Entry & {id:string;company_id:string|null;ordinal:number}
type Database = Awaited<ReturnType<typeof createClient>>

const invalid=()=>new Error('会社と入出庫の記録を照合できません。再読込してください。')

// The RPC projects only customer-facing fields. Reconstruct the objects
// explicitly before passing them to the browser, including nested lines.
export async function customerWorkspace(db:Pick<Database,'rpc'>) {
  const {rows,error}=await readPages<Row>(async (from,to)=>{
    const page=await db.rpc('phase1_customer_workspace',{p_dates:from===0}, {count:'exact'})
      .order('section').order('ordinal').order('id').range(from,to)
    return {data:Array.isArray(page.data)?page.data:null,count:page.count,error:page.error}
  })
  const head=rows[0]
  if (error || head?.section!=='account' || head.id!=='account' || !handoffId.test(head.payload?.id) ||
      head.payload.profileId!==head.payload.id || head.payload.role!=='client' ||
      head.ordinal!==0 || (head.company_id===null ? rows.length!==1 : !head.company_id || !head.payload.company)) throw invalid()

  const deals:PortalDeal[]=[],items:CustomerStock[]=[],inbound:CustomerInbound[]=[]
  const requests:CustomerRequest[]=[],outbound:OutboundHistoryRow[]=[]
  const offset=new Map<string,number>()
  for(const row of rows.slice(1)) {
    const ordinal=(offset.get(row.section) || 0)+1
    if(!row.company_id || row.company_id!==head.company_id || !row.payload?.id ||
       row.id!==row.section+':'+row.payload.id || row.ordinal!==ordinal)throw invalid()
    offset.set(row.section,ordinal)
    switch(row.section) {
      case 'deal': {
        const {id,deal_code,deal_name,simple_status,desired_delivery_date,last_activity_at}=row.payload
        const document=documentPointer(row.payload.document,id)
        deals.push({id,deal_code,deal_name,simple_status,desired_delivery_date,last_activity_at,document})
        break
      }
      case 'stock': {
        const {id,item_name,item_code,unit,quantity_on_hand,reserved_quantity,cartons_on_hand,cartons_verified,thumbnail_url,warehouse_name,location_note}=row.payload
        if(!Number.isSafeInteger(quantity_on_hand) || !Number.isSafeInteger(reserved_quantity) || reserved_quantity < 0 ||
           (cartons_verified === true && (!Number.isSafeInteger(cartons_on_hand) || Number(cartons_on_hand) < 0))) throw invalid()
        items.push({id,item_name,item_code,unit,quantity_on_hand,reserved_quantity,cartons_on_hand,cartons_verified,thumbnail_url,warehouse_name,location_note})
        break
      }
      case 'arrival': {
        const {id,deal_id,shipment_no,tracking_number,eta_date,lines}=row.payload
        if(!Array.isArray(lines)||lines.some(x=>!Number.isSafeInteger(x.expected_quantity)))throw invalid()
        inbound.push({id,deal_id,shipment_no,tracking_number,eta_date,lines:lines.map(({item_name,expected_quantity,quantity_unit})=>
          ({item_name,expected_quantity,quantity_unit}))})
        break
      }
      case 'request': {
        const {id,request_no,destination_name,created_at,desired_date,status,items:lines}=row.payload
        if(!Array.isArray(lines)||lines.some(x=>!x.item||!Number.isSafeInteger(x.quantity)))throw invalid()
        requests.push({id,request_no,destination_name,created_at,desired_date,status,
          items:lines.map(({quantity,item})=>({quantity,item:{item_name:item.item_name,unit:item.unit}}))})
        break
      }
      case 'sent': {
        const {id,item_id,quantity_delta,occurred_on,destination,note,created_at,item}=row.payload
        if(!Number.isSafeInteger(quantity_delta)||item?.client_id!==head.company_id)throw invalid()
        outbound.push({id,item_id,quantity_delta,occurred_on,destination,note,created_at,
          item:{item_name:item.item_name,unit:item.unit,client_id:item.client_id}})
        break
      }
      default:throw invalid()
    }
  }
  const ids=deals.map(d=>d.id)
  if(head.company_id){
    const jobs=customerShipments(ids,head.payload.orders)
    for(const deal of deals)if(jobs.has(deal.id))deal.jobs=jobs.get(deal.id)
  }
  const {dateMode}=head.payload
  if(!['inline','separate','unavailable'].includes(dateMode) || (dateMode==='separate')!==(ids.length>200))throw invalid()
  const dates=dateMode==='separate'?await loadCustomerDateSummaries(db,ids):
    customerCalendar(ids,dateMode==='inline'?head.payload.dates:null)
  return {actorId:head.payload.id,companyId:head.company_id,userLabel:head.payload.label,company:head.payload.company,items,inbound,requests,outbound,deals,dates}
}
