import { handoffId } from '../handoffs/load'
import { customerShipments } from '../portal/customer-shipping'
import { customerWorkspace } from '../portal/customer-workspace'
import { conditions, previewTerms, type ConditionKey } from '../process/contract-terms'
import { isQuantityUnit, type QuantityUnit } from '../process/package-spec'
import { shippingOrders } from '../shipping/queue'
import type { createClient } from '../supabase/server'
import { stableStamp } from './checkout'
import { matchesSubtotal } from './forecast'
import { canReorder } from './reorder-eligibility'

type Database=Pick<Awaited<ReturnType<typeof createClient>>,'auth'|'rpc'|'from'>
type Document={id:string;company_id:string;deal_id:string;document_type:string;status:string;stage:string;total:string}
type Packet={
  id:string;client_id:string;deal_id:string;document_type:string;status:string;approval_packet_id:string|null
  document_id:string;original:string;kind:string
  agreement:string;revision:string;issuer:string;lines:unknown;subtotal:string;tax:string;total:string
  terms:unknown;origin:unknown;replaces:unknown;reprices:unknown;carry:unknown;reissue:unknown
}
export type DeliveredSource={state:'held'} | {
  state:'read';quantity:number;unit:QuantityUnit;previousTotalJpy:number;receivedCount:number;canReorder:false
}

function requireFact(ok:unknown):asserts ok {
  if(!ok)throw new Error('納品済みの注文と共有書類を確認してください')
}
const uuid=(v:unknown):v is string=>typeof v==='string' && handoffId.test(v)
const record=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==='object' && !Array.isArray(v)

// share_packet emits decimal text. Reject any significant digits lost during conversion.
function value(raw:unknown){
  requireFact(typeof raw==='string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw))
  const normalized=raw.includes('.')?raw.replace(/0+$/,'').replace(/\.$/,''):raw
  const n=Number(raw)
  requireFact(String(n)===normalized && n<=Number.MAX_SAFE_INTEGER)
  return n
}

function edition(p:Packet){
  requireFact(uuid(p.agreement) && uuid(p.revision) && uuid(p.issuer) &&
    p.replaces===null && p.reprices===null && p.carry===null && p.reissue===null &&
    (p.origin===null || (Array.isArray(p.origin) && p.origin.length===0)) &&
    Array.isArray(p.lines) && p.lines.length===1)
  const line:unknown=p.lines[0]
  requireFact(record(line) && uuid(line.quote_id) && uuid(line.variant_id) && isQuantityUnit(line.quantity_unit))
  const quantity=value(line.quantity),unitJpy=value(line.unit_jpy),net=value(line.net),total=value(p.total),tax=value(p.tax)
  requireFact([quantity,net,tax,total].every(Number.isSafeInteger) && matchesSubtotal(quantity,unitJpy,net) &&
    net===value(p.subtotal) && net+tax===total && value(line.gross)===total)
  const terms=p.terms
  requireFact(record(terms) && terms.rounding==='half_upfront_ceil_yen' && value(terms.total_jpy)===total)
  const choice=(Object.keys(conditions) as ConditionKey[]).find(key=>
    conditions[key].mode===terms.mode && conditions[key].balance===terms.balance_due)
  const expected=choice && previewTerms(total,{choice,freight:'',schedule:''})?.payment_conditions
  requireFact(expected && expected.upfront_jpy===terms.upfront_jpy &&
    expected.shipment_required_jpy===terms.shipment_required_jpy)
  return {agreement:p.agreement,revision:p.revision,issuer:p.issuer,quote:line.quote_id,variant:line.variant_id,
    quantity,unit:line.quantity_unit,unitJpy,net,tax,total,choice}
}

// Only this customer's two current documents. Use the public decision stages,
// never the finance detail RPC (which also returns bank data and references).
async function documents(db:Database,company:string,deal:string,invoiceId:string){
  const [summary,packets]=await Promise.all([
    db.rpc('phase1_customer_documents',{p_active_only:true},{count:'exact'})
      .select('id,company_id,deal_id,document_type,status,stage,total')
      .eq('company_id',company).eq('deal_id',deal).order('id').range(0,1).returns<Document[]>(),
    db.from('client_document_packets').select(
      'id,client_id,deal_id,document_type,status,approval_packet_id,agreement:snapshot->>agreement_id,'+
      'document_id,original:snapshot->>document_id,kind:snapshot->>type,'+
      'revision:snapshot->>revision,issuer:snapshot->company->>id,lines:snapshot->lines,'+
      'subtotal:snapshot->>subtotal,tax:snapshot->>tax,total:snapshot->>total,terms:snapshot->payment_conditions,'+
      'origin:snapshot->payment_origin_packet_ids,replaces:snapshot->>replaces_packet_id,'+
      'reprices:snapshot->>reprices_invoice_id,carry:snapshot->>payment_carry_jpy,reissue:snapshot->>reissue_kind',
      {count:'exact'}).eq('client_id',company).eq('deal_id',deal).eq('status','active')
      .order('id').range(0,1).returns<Packet[]>(),
  ])
  const rows=summary.data,issued=packets.data
  requireFact(!summary.error && !packets.error && summary.count===2 && packets.count===2 &&
    Array.isArray(rows) && Array.isArray(issued) && rows.length===2 && issued.length===2)
  const read=(kind:'quotation'|'invoice')=>{
    const p=issued.find(row=>row.document_type===kind),d=rows.find(row=>row.document_type===kind)
    requireFact(p && d && uuid(p.id) && p.id===d.id && d.company_id===company && p.client_id===company &&
      uuid(p.document_id) && p.original===p.document_id && p.kind===kind &&
      d.deal_id===deal && p.deal_id===deal && p.status==='active' && d.status==='active' &&
      d.stage===(kind==='invoice'?'settled':'approved') && value(d.total)===value(p.total))
    return {id:p.id,original:p.original,approval:p.approval_packet_id,line:edition(p)}
  }
  const quote=read('quotation'),invoice=read('invoice')
  requireFact(quote.id!==invoice.id && quote.original!==invoice.original && quote.approval===null && invoice.approval===quote.id &&
    invoice.id===invoiceId && stableStamp([invoice.line])===stableStamp([quote.line]))
  return {quoteId:quote.id,invoiceId,line:invoice.line,originals:[quote.original,invoice.original]}
}

async function delivered(db:Database,actor:string,sourceId:string){
  const ws=await customerWorkspace(db)
  const company=ws.companyId
  const matches=ws.deals.filter(d=>d.id===sourceId)
  requireFact(ws.actorId===actor && uuid(company) && matches.length===1)
  const deal=matches[0]
  requireFact(canReorder(deal,ws.dates) && deal.document?.stage==='settled' && deal.jobs?.length)
  // Only follow a shipment link generated by customerWorkspace. Its display
  // label is not a quantity source. Recheck the typed plans on the same login.
  const orderId=deal.jobs[0].href.split('?')[0].split('/').at(-1)
  requireFact(uuid(orderId))
  const [bill,shipment]=await Promise.all([
    documents(db,company,sourceId,deal.document.id),
    db.rpc('phase1_shipping_queue',{p_actor:'client',p_order_id:orderId}),
  ])
  const orders=shippingOrders('client',shipment.data)
  requireFact(!shipment.error && orders?.length===1)
  const order=orders[0],{quantity,unit}=bill.line
  requireFact(order.id===orderId && order.case_id===sourceId && order.proof===null &&
    order.unit===unit && order.quantity===quantity && order.plans.length===deal.jobs.length &&
    order.plans.every(plan=>plan.delivered && plan.held===0 && plan.accepted===plan.quantity) &&
    order.plans.reduce((sum,p)=>sum+p.quantity,0)===quantity &&
    stableStamp([customerShipments([sourceId],orders).get(sourceId)])===stableStamp([deal.jobs]))
  return {
    owner:{role:'client' as const,actorId:actor,clientId:company},
    workspace:{actorId:actor,companyId:company,deals:[deal],dates:{error:null,rows:{[sourceId]:ws.dates.rows[sourceId]}}},
    orderId,line:bill.line,edition:stableStamp([orderId,bill]),receivedCount:order.plans.length,
    stamp:stableStamp([actor,company,sourceId,orderId,deal.jobs,ws.dates.rows[sourceId],bill,order.plans]),
  }
}

// Internal server read. The callback's second read must complete before the
// assigned transaction commits. Do not serialize this object to the customer.
export async function beginDelivery(db:Database,sourceId:string){
  requireFact(uuid(sourceId))
  const start=await db.auth.getUser(),actor=start.data.user?.id
  requireFact(!start.error && uuid(actor))
  const first=await delivered(db,actor,sourceId)
  return {...first,async confirm(current:()=>Database){
    const again=await delivered(current(),actor,sourceId)
    const end=await current().auth.getUser()
    requireFact(!end.error && end.data.user?.id===actor && first.stamp===again.stamp)
  }}
}

// Server-only history read for one delivered line, with the customer's existing
// connection. A paid invoice grants neither a current offer nor artwork rights.
// Re-reading detects observed changes, not a transaction or a lock for writes.
export async function readDeliveredSource(db:Database,sourceId:string):Promise<DeliveredSource>{
  try{
    const session=await beginDelivery(db,sourceId)
    await session.confirm(()=>db)
    const {quantity,unit,total}=session.line
    return {state:'read',quantity,unit,previousTotalJpy:total,receivedCount:session.receivedCount,canReorder:false}
  }catch{return {state:'held'}}
}
