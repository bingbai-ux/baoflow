import type { SupabaseClient } from '@supabase/supabase-js'
import { readPages } from '../supabase/read-pages'
import { storageInvoiceAmounts, validateStorageInvoice, type StorageInvoiceInput, type StorageInvoiceSnapshot } from '../utils/storage-invoice'
import { stockId } from '../warehouse/stock-ledger'
import type { OrderRef } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import { traceApprovedJournal, type JournalApproval } from './accounting'
import type { JournalCorrection } from './case-accounting'
import { admin, amount, check, id, instantNs, isoDay, stableSnapshot } from './check'
import { readClosedDirect } from './delivery-balance'
import { assignedAgreement, readInvoicePackets } from './factory-receipts'
import { readStockDeal } from './stock-source'
import { orderedMovements, reviewWarehouseBill, sameHolding, type WarehouseMonth, type WarehouseContext } from './warehouse'

// 022 adds the issue columns. 051 copies the approved figures into metadata.
// Read only the fields needed for reconciliation, never the full metadata.
const basis=['month','issue_date','due_date','method','confirmed','basis','cartons','monthly_rate',
  'in_count','in_rate','out_count','out_rate','tax_rate'] as const
const documentFields='id,deal_id,document_type,document_number,version,created_at,updated_at,issued_at,issued_by_user_id,'+
  'client_id:metadata->client_id,snapshot_version:metadata->snapshot_version,'+
  'bill_client:metadata->snapshot->client->id,bill_version:metadata->snapshot->version,'+
  'bill_number:metadata->snapshot->document_number,bill_created:metadata->snapshot->created_at,'+
  'issuer:metadata->snapshot->issuer->name,registration:metadata->snapshot->issuer->registration_number,'+
  'confirmed_by:metadata->snapshot->confirmed_by,currency:metadata->snapshot->currency,'+
  'subtotal:metadata->snapshot->subtotal,tax:metadata->snapshot->tax,total:metadata->snapshot->total,'+
  basis.map(key=>key+':metadata->snapshot->input->'+key).join(',')
type IssuedBill={
  id:string;client_id:string;billing_month:string;status:string;created_by:string;request_id:string
  created_at:string;updated_at:string;invoice_document_id:string
  storage_fee:number;handling_fee_in:number;handling_fee_out:number;total_amount:number
  snapshot:StorageInvoiceSnapshot & {confirmed_by:string;document_number:string}
  document:Pick<StorageInvoiceInput,typeof basis[number]> & {
    id:string;deal_id:string|null;document_type:string;document_number:string;version:number
    created_at:string;updated_at:string;issued_at:string;issued_by_user_id:string
    client_id:string;snapshot_version:number;bill_client:string;bill_version:number;bill_number:string;bill_created:string
    issuer:string;registration:string|null;confirmed_by:string;currency:string;subtotal:number;tax:number;total:number
  }
}
const reason='法人の保管請求と発行済み書類を確認してください'
const uuid=(value:unknown)=>id(value) && stockId.test(value)

// 051 issues a company-wide bill and its document together. Check the status
// after reading the unique company/month, never filter out an unresolved row.
async function issued(db:SupabaseClient,client:string,month:string){
  const {data,count,error}=await db.from('storage_billing').select(
    'id,client_id,billing_month,status,created_by,request_id,created_at,updated_at,invoice_document_id,'+
    'storage_fee,handling_fee_in,handling_fee_out,total_amount,snapshot,'+
    'document:documents('+documentFields+')',{count:'exact'})
    .eq('client_id',client).eq('billing_month',month).limit(2).returns<IssuedBill[]>()
  check(!error && count===1 && data?.length===1,reason)
  const row=data[0],{snapshot:s,document:doc}=row
  check(uuid(row.id) && uuid(row.request_id) && uuid(row.created_by) && row.client_id===client &&
    row.billing_month===month && row.status==='invoiced' && s?.version===1 && s.client?.id===client &&
    s.confirmed_by===row.created_by && s.currency==='JPY' && id(s.issuer?.name) &&
    s.input?.month===month && !validateStorageInvoice(s.input),reason)
  const issuedAt=instantNs(s.created_at,reason)
  const prefix='STI-'+s.input.issue_date.slice(0,7).replace('-','')+'-'
  check(uuid(row.invoice_document_id) && doc?.id===row.invoice_document_id && doc.deal_id===null &&
    doc.document_type==='storage_invoice' && doc.version===s.version && doc.document_number===s.document_number &&
    id(s.document_number) && s.document_number.startsWith(prefix) && /^\d{3,}$/.test(s.document_number.slice(prefix.length)) &&
    s.input.issue_date<=new Date(s.created_at).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'}) &&
    issuedAt<=BigInt(Date.now())*BigInt(1_000_000) &&
    [row.created_at,row.updated_at,doc.created_at,doc.updated_at,doc.issued_at].every(t=>instantNs(t,reason)===issuedAt),reason)
  check(doc.client_id===client && doc.bill_client===client && doc.snapshot_version===s.version &&
    doc.bill_version===s.version && doc.bill_number===s.document_number && doc.bill_created===s.created_at &&
    doc.issued_by_user_id===row.created_by && doc.confirmed_by===s.confirmed_by &&
    doc.issuer===s.issuer.name && doc.registration===(s.issuer.registration_number??null) &&
    doc.currency===s.currency && doc.subtotal===s.subtotal && doc.tax===s.tax && doc.total===s.total &&
    basis.every(key=>doc[key]===s.input[key]),reason)
  const fees=storageInvoiceAmounts(s.input)
  check(row.storage_fee===fees.storage && row.handling_fee_in===fees.inbound && row.handling_fee_out===fees.outbound &&
    row.total_amount===fees.total && s.subtotal===fees.subtotal && s.tax===fees.tax && s.total===fees.total,reason)
  return row
}

// 044 gives the PO a deal and an adopted quote but no customer ID. The signed
// customer documents anchor the company even if the case is later reassigned.
type Purchase={id:string;deal_id:string;status:string;source_quote_id:string;factory_id:string;quantity:number;
  revision:string;spec:string;variant:string;unit:string;frozen:number;
  pieces?:number;width?:number;height?:number;depth?:number;kg?:number}
type Quote=Omit<Purchase,'source_quote_id'|'revision'|'spec'|'variant'|'unit'|'frozen'> & {
  variant_id:string;spec_revision:string;price_revision:string|null;quantity_unit:string}
async function purchase(db:SupabaseClient,dealId:string,orderId:string,sales:Scope|'admin'){
  const {ref,scope:agreement}=await assignedAgreement(db,dealId,null)
  check(uuid(ref.agreementId) && uuid(ref.clientId) && uuid(agreement.actorId) &&
    (sales==='admin'?agreement.role==='admin':
      agreement.role==='sales' && agreement.actorId===sales.actor && ref.clientId===sales.client),reason)
  const {data:o,error}=await db.from('factory_purchase_orders').select(
    'id,deal_id,status,source_quote_id,factory_id,quantity,revision:snapshot->>agreement_revision,'+
    'spec:snapshot->>spec_revision,variant:snapshot->>variant_id,unit:snapshot->>quantity_unit,frozen:snapshot->quantity'+
    (sales==='admin'?',pieces:snapshot->pcs_per_carton,width:snapshot->carton_width_cm,height:snapshot->carton_height_cm,'+
      'depth:snapshot->carton_depth_cm,kg:snapshot->gross_weight_kg':'')
  ).eq('deal_id',dealId).eq('id',orderId).single<Purchase>()
  check(!error && o?.id===orderId && o.deal_id===dealId && o.status==='ordered' && uuid(o.source_quote_id) &&
    uuid(o.factory_id) && uuid(o.revision) && uuid(o.spec) && uuid(o.variant) && amount(o.quantity,1) &&
    o.quantity===o.frozen,reason)
  const line=agreement.lines.find(l=>l.quote_id===o.source_quote_id)
  check(agreement.revision===o.revision &&
    line && line.quantity===o.quantity && line.quantity_unit===o.unit &&
    (line.spec_revision===undefined || line.spec_revision===o.spec),reason)
  const invoice=await readInvoicePackets(db,ref,agreement)
  check(invoice.lines.some(l=>l.quoteId===o.source_quote_id && l.variantId===o.variant),reason)
  const decision=await db.from('client_document_responses').select('packet_id,decision')
    .eq('packet_id',invoice.approvalId).single()
  check(!decision.error && decision.data?.packet_id===invoice.approvalId && decision.data.decision==='approved',reason)
  const quote=await db.from('deal_quotes').select(
    'id,deal_id,status,factory_id,variant_id,spec_revision,price_revision,quantity,quantity_unit'+
    (sales==='admin'?',pieces:factory_response->line->pcs_per_carton,width:factory_response->line->carton_w_cm,'+
      'height:factory_response->line->carton_h_cm,depth:factory_response->line->carton_d_cm,kg:factory_response->line->gross_weight_kg':''))
    .eq('deal_id',dealId).eq('id',o.source_quote_id).single<Quote>()
  const q=quote.data
  check(!quote.error && q?.id===o.source_quote_id && q.deal_id===dealId && q.status==='approved' &&
    q.factory_id===o.factory_id && q.variant_id===o.variant && q.spec_revision===o.spec && q.quantity===o.quantity &&
    q.quantity_unit===o.unit && (q.price_revision===null?q.id:q.price_revision)===line.price_revision,reason)
  if(sales==='admin')for(const k of ['pieces','width','height','depth','kg'] as const)
    check(typeof o[k]==='number' && o[k]===q[k],reason)
  return {ref,agreement,invoice,o,q}
}

// A selected purchase must be current on both sides of the company read,
// even if the amount did not change. Keep both private snapshots here.
type Scope=Awaited<ReturnType<typeof readStockDeal>>
async function checkedCompany<T>(db:SupabaseClient,dealId:string,month:string,
  observe:(scope:Scope)=>Promise<T>,selected?:{orderId:string}){
  check(typeof window==='undefined' && id(month) && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month) &&
    (!selected || uuid(selected.orderId)),reason)
  const scope=await readStockDeal(db,dealId)
  const before=selected && stableSnapshot(await purchase(db,dealId,selected.orderId,scope))
  const stamp=stableSnapshot(await observe(scope))
  const latest=await observe(scope)
  check(stamp===stableSnapshot(latest),reason)
  if(selected)check(before===stableSnapshot(await purchase(db,dealId,selected.orderId,scope)),reason)
  check((await readStockDeal(db,dealId,scope.client)).actor===scope.actor,reason)
  return latest
}

function amounts(row:IssuedBill){
  return {method:row.snapshot.input.method,cartons:row.snapshot.input.cartons,storageJpy:row.storage_fee,
    inboundJpy:row.handling_fee_in,outboundJpy:row.handling_fee_out,taxJpy:row.snapshot.tax,totalJpy:row.total_amount}
}
const held={state:'held'} as const

export async function readCompanyStorageBill(db:SupabaseClient,dealId:string,month:string){
  try{
    const bill=await checkedCompany(db,dealId,month,s=>issued(db,s.client,month))
    return {state:'read',scope:'company',month,...amounts(bill)} as const
  }catch{return held}
}

// 051 issues only v1 with no predecessor. Ask the issuer for the replaced
// and current invoices. Accounting corrections refer to journals, and #9
// packet replacements cover sales documents, not these storage invoices.
export async function readStorageBillByPurchase(db:SupabaseClient,dealId:string,orderId:string,month:string){
  try{
    const bill=await checkedCompany(db,dealId,month,s=>issued(db,s.client,month),{orderId})
    const {input,version}=bill.snapshot
    return {state:'read',scope:'company',month,correctionHistory:'unknown',plannedJpy:null,bankReceivedJpy:null,
      issued:{version,issueDate:input.issue_date,dueDate:input.due_date,...amounts(bill)}} as const
  }catch{return held}
}

// #9's inventory reference, not historical billing terms. Count the whole
// company without loading another deal's stock. A subset cannot be priced
// as the company total, even if the omitted cartons happen to be zero.
type Inventory={id:string;client_id:string;deal_id:string;updated_at:string;cartons_verified:boolean;cartons_on_hand:number}
async function currentStorage(db:SupabaseClient,dealId:string,{client,actor}:Scope){
  const count=await db.from('inventory_items').select('id',{count:'exact',head:true}).eq('client_id',client)
  check(!count.error && amount(count.count,1),reason)
  const {rows,error}=await readPages<Inventory>((from,to)=>db.from('inventory_items').select(
    'id,client_id,deal_id,updated_at,cartons_verified,cartons_on_hand',{count:'exact'})
    .eq('client_id',client).eq('deal_id',dealId).order('id').range(from,to).returns<Inventory[]>())
  check(!error && rows.length===count.count,reason)
  const now=BigInt(Date.now())*BigInt(1_000_000)
  let cartons=0
  for(const item of rows){
    check(uuid(item.id) && item.client_id===client && item.deal_id===dealId && instantNs(item.updated_at)<=now &&
      item.cartons_verified===true && amount(item.cartons_on_hand),reason)
    cartons+=item.cartons_on_hand
  }
  check(amount(cartons),reason)
  // Check company assignment in the query. Do not fetch the staff list,
  // other rates, contact details, or billing records.
  const rate=await db.from('clients').select('id,updated_at,monthly:storage_rate_config->monthly_per_carton')
    .eq('id',client).eq('uses_storage_service',true).contains('assigned_sales_ids',[actor]).single()
  const value:unknown=rate.data?.monthly
  check(!rate.error && rate.data?.id===client && instantNs(rate.data.updated_at)<=now &&
    typeof value==='number' && Number.isFinite(value) && value>=0,reason)
  // Match the whole-yen display in StorageFeeSection. No handling fee or tax.
  const storageJpy=Math.round(cartons*value)
  check(amount(storageJpy),reason)
  return {rows,rate:rate.data,storageJpy}
}

const currentMonth=()=>new Date(Date.now()).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'}).slice(0,7)
export async function readCurrentStorageEstimateByPurchase(db:SupabaseClient,dealId:string,orderId:string,month:string){
  try{
    check(month===currentMonth(),reason)
    const {storageJpy}=await checkedCompany(db,dealId,month,s=>currentStorage(db,dealId,s),{orderId})
    check(month===currentMonth(),reason)
    return {state:'reference',scope:'company',month,basis:'current-cartons',storageJpy} as const
  }catch{return held}
}

// A 051 invoice covers a company month. The PO is a cross-check only. Neither
// the issuer name nor a journal's project code is authority to allocate it.
// All owners return their own retained binding. No email, raw snapshot,
// recipient, account, grant, forecast or customer usage goes to a reader.
type Lookup=Readonly<{dealId:string;orderId:string;month:string;asOf:string}>
type StorageKey=Lookup & OrderRef & Readonly<{
  actorId:string;companyId:string;agreementRevision:string;variantId:string;specRevision:string
  quoteId:string;supplierId:string;units:number;unit:string;priceRevision:string
  billingId:string;invoiceId:string;invoiceVersion:number;number:string;issuedAt:string;requestId:string;confirmedBy:string
  issuer:string;registration:string;reportId:string;issueDate:string;dueDate:string;totalJpy:number
}>
type Part<T>=(lookup:Lookup)=>Promise<Readonly<{key:StorageKey;record:T;invalidated:AbortSignal}>|null>
type MonthlyEvidence=Readonly<{scope:'company';complete:true;reportRevision:number;statement:WarehouseMonth
  receipts:readonly {shipmentId:string;lineId:string;movementId:string}[]}>
type Amendment=Pick<JournalCorrection,'evidenceId'|'status'|'coverage'|'before'|'after'>
// Retained independently of the current warehouse statement and the book.
// A cancellation refers to the last approved edition, not a new zero report.
export type StorageReportApproval=Readonly<{
  approvalId:string;approvedOn:string;action:'approve'|'correct'|'cancel';replaces:string|null
  status:'approved'|'pending'|'withdrawn';coverage:'whole'|'partial';monthly:MonthlyEvidence
}>
type ReportHistory=Readonly<{complete:true;versions:readonly StorageReportApproval[]}>
export interface StorageAccountingRecords {
  contract:Part<Pick<WarehouseContext,'terms'|'offer'>>
  warehouse:Part<MonthlyEvidence>
  reports:Part<ReportHistory>
  approvals:Part<Readonly<{officeId:string;closedThrough:string;complete:true;reportApprovalId:string
    monthly:MonthlyEvidence;terms:WarehouseContext['terms'];versions:readonly JournalApproval[];corrections:readonly Amendment[]}>>
  // Only an authorized, bound null record confirms the book is unavailable.
  book:Part<Parameters<typeof traceApprovedJournal>[1]|null>
}

// The cash review and the purchase review share the same server-owned
// directory. Only the first PO is the source of the physical receipt.
export type StorageOwners=Readonly<{orderId:string;records:StorageAccountingRecords
  references?:ReadonlyMap<string,StorageAccountingRecords|null>}>

export function retainStorageOwners(owner:StorageOwners){
  const {orderId,records,references}=owner
  check(records && (references===undefined||references instanceof Map),reason)
  const entries:[string,StorageAccountingRecords|null][]=references?[...references]:[]
  const linked=entries.map(([id,source])=>{
    check(id!==orderId && source,reason)
    return {orderId:id,records:source}
  })
  const active=()=>owner.orderId===orderId && owner.records===records && owner.references===references &&
    (!references || references.size===linked.length && linked.every(row=>references.get(row.orderId)===row.records))
  return {orderId,records,linked,active}
}

const same=(left:unknown,right:unknown)=>stableSnapshot(left)===stableSnapshot(right)
type Movement=WarehouseMonth['movements'][number] & {deal_id:string|null;created_by:string}
type ReceiptLine={id:string;shipment_id:string;item_id:string;quantity_unit:string;expected_quantity:number
  received_quantity:number;inbound_shipments:{id:string;client_id:string;deal_id:string;purchase_order_id:string
    status:string;received_at:string;received_by:string}}

// The close and the physical receipt check must use the very same inbound
// movements. A signed list alone cannot link an outbound or another item to a
// receipt. The purchase review also checks each link against the warehouse.
function receiptLinks({statement,receipts}:MonthlyEvidence){
  const inbound=new Set(statement.movements.filter(m=>m.tx_type==='inbound').map(m=>m.id))
  const links=new Map<string,MonthlyEvidence['receipts'][number]>()
  const lines=new Set<string>()
  for(const row of receipts){
    check(id(row.shipmentId)&&!links.has(row.shipmentId)&&id(row.lineId)&&!lines.has(row.lineId)&&
      id(row.movementId)&&inbound.delete(row.movementId),reason)
    links.set(row.shipmentId,row)
    lines.add(row.lineId)
  }
  check(!inbound.size,reason)
  return links
}

// One dedicated item, no opening balance. The certified month covers only
// warehouse movements, even when a separate part of the PO went directly
// to the buyer. Never infer a past stock count from today's inventory.
async function monthlyReceipts(db:SupabaseClient,key:StorageKey,monthly:MonthlyEvidence){
  const report=monthly.statement
  check(uuid(report.itemId) && report.openingUnits===0 && report.clientId===key.clientId &&
    report.specRevision===key.specRevision && report.unit===key.unit && report.month===key.month,reason)
  const next=new Date(key.month+'-01T00:00:00Z')
  next.setUTCMonth(next.getUTCMonth()+1)
  const [receipts,movements,forward,direct,owner]=await Promise.all([
    readPages<ReceiptLine>((start,end)=>db.from('inbound_shipment_items').select(
      'id,shipment_id,item_id,quantity_unit,expected_quantity,received_quantity,'+
      'inbound_shipments(id,client_id,deal_id,purchase_order_id,status,received_at,received_by)',{count:'exact'})
      .eq('item_id',report.itemId).order('id').range(start,end).returns<ReceiptLine[]>()),
    readPages<Movement>((start,end)=>db.from('inventory_transactions').select(
      'id,item_id,deal_id,quantity_unit,tx_type,quantity_delta,occurred_on,created_at,created_by',{count:'exact'})
      .eq('item_id',report.itemId).lt('occurred_on',next.toISOString().slice(0,10))
      .order('id').range(start,end).returns<Movement[]>()),
    db.from('inbound_shipments').select('id',{head:true,count:'exact'}).eq('purchase_order_id',key.orderId),
    db.from('shipment_plans').select('id',{head:true,count:'exact'}).eq('order_id',key.orderId),
    db.from('inventory_items').select('id,client_id,deal_id,unit').eq('id',report.itemId)
      .eq('client_id',key.clientId).eq('deal_id',key.dealId).single(),
  ])
  check(!receipts.error && !movements.error && receipts.rows.length>0 && !forward.error && amount(forward.count,1) &&
    !direct.error && amount(direct.count) && !owner.error && owner.data?.id===report.itemId &&
    owner.data.client_id===key.clientId && owner.data.deal_id===key.dealId && owner.data.unit===key.unit,reason)
  const recorded=direct.count?receipts.rows.filter(r=>r.inbound_shipments.status==='received'):receipts.rows
  const links=receiptLinks(monthly)
  check(recorded.length===links.size && (direct.count>0 || forward.count===recorded.length),reason)
  const inbound=new Map<string,string>(),ids=new Set<string>()
  const stamp=(actor:string,t:string,n:number)=>JSON.stringify([actor,String(instantNs(t)),n])
  let received=0
  for(const r of recorded){
    const s=r.inbound_shipments
    check(uuid(r.id) && uuid(s?.id) && !ids.has(s.id) && s.id===r.shipment_id && s.client_id===key.clientId &&
      s.deal_id===key.dealId && s.purchase_order_id===key.orderId && s.status==='received' && uuid(s.received_by) &&
      r.item_id===report.itemId && r.quantity_unit===key.unit && amount(r.received_quantity,1) &&
      r.received_quantity===r.expected_quantity,reason)
    const proof=links.get(s.id)
    check(proof && proof.lineId===r.id && uuid(proof.movementId),reason)
    inbound.set(stamp(s.received_by,s.received_at,r.received_quantity),proof.movementId)
    ids.add(s.id)
    received+=r.received_quantity
  }
  check(amount(received,1) && received<=key.units && inbound.size===ids.size,reason)
  let split:Awaited<ReturnType<typeof readClosedDirect>>|undefined
  if(direct.count>0){
    check(received<key.units,reason)
    const {dealId,agreementId,seq,clientId}=key
    const through=new Date(next.getTime()-86400000).toISOString().slice(0,10)
    split=await readClosedDirect(db,{dealId,agreementId,seq,clientId},key.orderId,through)
    const {order}=split
    check(split.actorId===key.actorId && split.companyId===key.companyId && split.count===direct.count &&
      split.plans.length===forward.count &&
      split.priceRevision===key.priceRevision && order.source_quote_id===key.quoteId &&
      order.factory_id===key.supplierId && order.variant===key.variantId && order.spec===key.specRevision &&
      order.revision===key.agreementRevision && order.unit===key.unit && order.quantity===key.units,reason)
    // A cancelled reservation without an item is visible only by PO.
    // Every line naming a shelf must also match the reverse item lookup.
    const reverse=new Map(receipts.rows.map(r=>[r.id,r]))
    for(const s of split.plans){
      const [line]=s.inbound_shipment_items
      if(line.item_id===null){
        check(s.status==='cancelled',reason)
        continue
      }
      const {id,shipment_id,item_id,quantity_unit,expected_quantity,received_quantity}=line
      check(item_id===report.itemId && same(reverse.get(id),{id,shipment_id,item_id,quantity_unit,
        expected_quantity,received_quantity,inbound_shipments:{id:s.id,client_id:s.client_id,
          deal_id:s.deal_id,purchase_order_id:s.purchase_order_id,status:s.status,
          received_at:s.received_at,received_by:s.received_by}}) && reverse.delete(id),reason)
    }
    check(!reverse.size,reason)
    const cutoff=instantNs(next.toISOString().slice(0,10)+'T00:00:00+09:00')
    check(movements.rows.every(m=>instantNs(m.created_at)<cutoff),reason)
  }
  check(received+(split?.accepted??0)===key.units,reason)
  const posted=movements.rows.map(({created_by,deal_id,...m})=>{
    check(uuid(m.id) && uuid(created_by) && (deal_id===null || deal_id===key.dealId),reason)
    if(m.tx_type==='inbound'){
      const keyOfReceipt=stamp(created_by,m.created_at,m.quantity_delta)
      check(deal_id===key.dealId && inbound.get(keyOfReceipt)===m.id && inbound.delete(keyOfReceipt),reason)
    }
    return m
  })
  const ordered=(rows:WarehouseMonth['movements'])=>orderedMovements(report,rows,key.issuedAt,key.month)
    .map(m=>({...m,created_at:String(instantNs(m.created_at))}))
  check(!inbound.size && same(ordered(posted),ordered(report.movements)),reason)
  return {receipts:receipts.rows,movements:movements.rows,split}
}

// A corrected report need not have the same revision as the invoice or the
// journal. Follow the whole approved chain, regardless of import order.
function matchReportHistory(key:StorageKey,current:MonthlyEvidence,history:ReportHistory){
  check(history.complete===true && history.versions.length>0,reason)
  const versions=[...history.versions].sort((a,b)=>a.monthly.reportRevision-b.monthly.reportRevision ||
    Number(a.action==='cancel')-Number(b.action==='cancel'))
  const seen=new Set<string>()
  for(const [index,entry] of versions.entries()){
    const prior=versions[index-1],{monthly,action}=entry,{statement}=monthly
    check(id(entry.approvalId) && !seen.has(entry.approvalId) && entry.status==='approved' &&
      entry.coverage==='whole' && isoDay(entry.approvedOn) && entry.approvedOn<=key.asOf &&
      entry.approvedOn.slice(0,7)>=key.month && entry.replaces===(prior?.approvalId??null) &&
      monthly.scope==='company' && monthly.complete===true && statement.verified===true &&
      statement.month===key.month && statement.evidenceId===key.reportId &&
      statement.contractRevision===current.statement.contractRevision && sameHolding(statement,current.statement),reason)
    if(prior)check(prior.approvedOn<=entry.approvedOn && prior.action!=='cancel',reason)
    if(action==='cancel')check(prior && same(monthly,prior.monthly),reason)
    else check(action===(prior?'correct':'approve') && monthly.reportRevision===index+1,reason)
    seen.add(entry.approvalId)
  }
  const head=versions[versions.length-1]
  check(same(head.monthly,current),reason)
  return head
}

// The approved journal and each whole correction must be independently
// available. Journal revisions never create a new invoice or bank receipt.
function matchStorageJournal(key:StorageKey,
  approval:NonNullable<Awaited<ReturnType<StorageAccountingRecords['approvals']>>>['record'],
  book:Parameters<typeof traceApprovedJournal>[1]){
  const {versions,corrections}=approval
  check(approval.officeId===book.mapping.officeId &&
    approval.closedThrough===book.mapping.closedThrough && corrections.length===versions.length-1,reason)
  const trace=traceApprovedJournal({role:'admin',actorId:key.actorId},book,versions,key.asOf)
  const seen=new Set<string>()
  for(const version of versions){
    const s=version.source
    check(s.kind==='storage' && s.state==='matched' && s.companyId===key.companyId && s.dealId===key.dealId &&
      s.sourceId===key.invoiceId && s.originalId===key.reportId && s.partyId===key.clientId &&
      s.amount.currency==='JPY' && s.amount.minor===key.totalJpy && s.bankReference===null,reason)
    if(s.revision===1){check(s.postedOn===key.issueDate,reason);continue}
    const change=corrections.find(c=>c.after.externalId===version.externalId)
    check(change && id(change.evidenceId) && !seen.has(change.evidenceId) && change.status==='approved' &&
      change.coverage==='whole' && same(change.after,version) &&
      same(change.before,versions.find(v=>v.externalId===s.replaces)),reason)
    seen.add(change.evidenceId)
  }
  return trace
}

type StorageOrder=Pick<StorageKey,'orderId'|'supplierId'|'units'|'unit'|'variantId'|'specRevision'|'quoteId'|'priceRevision'>
type StorageReference=Readonly<{order:StorageOrder;records:StorageAccountingRecords}>

// An additional PO points to the same company charge, not another receipt.
// Compare every independently retained copy before using one set of books.
function sharedStorage(targets:readonly {key:StorageKey;records:StorageAccountingRecords}[],guards:AbortSignal[]){
  return async function read<T>(select:(records:StorageAccountingRecords)=>Part<T>,
    first?:NonNullable<Awaited<ReturnType<Part<T>>>>){
    const rows=await Promise.all(targets.map(async({key,records},i)=>{
      const {dealId,orderId,month,asOf}=key
      const part=i===0&&first?first:await select(records).call(records,{dealId,orderId,month,asOf})
      check(part && same(part.key,key) && part.invalidated instanceof AbortSignal &&
        !part.invalidated.aborted && part.record!==undefined,reason)
      guards.push(part.invalidated)
      return structuredClone(part.record)
    }))
    check(rows.every(row=>same(row,rows[0])),reason)
    return rows[0]
  }
}

// The current cash reader already has a sealed company invoice, ledger,
// statement and stock snapshot. Bind that same snapshot to both independent
// approval histories. This is never evidence of a PO allocation or a receipt.
export async function readStorageClosing(actor:StaffScope,
  scope:OrderRef & StorageOrder & Pick<StorageKey,'actorId'|'companyId'|'agreementRevision'|'asOf'>,
  warehouse:WarehouseContext & {invoiceId:string;reportRevision:number;book:Parameters<typeof traceApprovedJournal>[1]|null},
  officeId:string,closedThrough:string,records:StorageAccountingRecords,references:readonly StorageReference[]=[]){
  admin(actor)
  check(typeof window==='undefined' && actor.actorId===scope.actorId,reason)
  const {statement,bill,offer,terms}=warehouse,{month}=statement
  const {dealId,orderId,asOf}=scope
  const lookup={dealId,orderId,asOf,month}
  const guards:AbortSignal[]=[]
  const read=async()=>{
    const retained=await records.warehouse({...lookup})
    check(retained && retained.invalidated instanceof AbortSignal && !retained.invalidated.aborted,reason)
    const key=structuredClone(retained.key)
    const registration=bill.issuer.registration_number
    check(id(registration) && [key.billingId,key.requestId,key.number,key.confirmedBy,key.variantId].every(id) &&
      'document_number' in bill && key.number===bill.document_number && 'confirmed_by' in bill && key.confirmedBy===bill.confirmed_by &&
      bill.input.issue_date.slice(0,7)>month && same(key,{...key,...scope,month,
        invoiceId:warehouse.invoiceId,invoiceVersion:bill.version,issuedAt:bill.created_at,issuer:bill.issuer.name,
        registration,reportId:statement.evidenceId,issueDate:bill.input.issue_date,dueDate:bill.input.due_date,totalJpy:bill.total}),reason)
    const linked=references.map(({order,records})=>{
      const {orderId,supplierId,units,unit,variantId,specRevision,quoteId,priceRevision}=order
      return {key:{...key,orderId,supplierId,units,unit,variantId,specRevision,quoteId,priceRevision},records}
    })
    const part=sharedStorage([{key,records},...linked],guards)
    const monthly=await part(r=>r.warehouse,retained)
    check(same(monthly.statement,statement) && monthly.reportRevision===warehouse.reportRevision,reason)
    const [contract,reports,approval,book]=await Promise.all([
      part(r=>r.contract),part(r=>r.reports),part(r=>r.approvals),part(r=>r.book)])
    check(same(contract,{terms,offer}) && book && same(book,warehouse.book) &&
      approval.officeId===officeId && approval.closedThrough===closedThrough,reason)
    return {key,monthly,reports,approval,book,...(linked.length?{references:linked.map(row=>row.key)}:{})}
  }
  const first=await read(),{key,monthly,reports,approval,book}=first
  const head=matchReportHistory(key,monthly,reports)
  receiptLinks(monthly)
  check(head.action!=='cancel' && approval.complete===true && approval.reportApprovalId===head.approvalId &&
    same(approval.monthly,monthly) && same(approval.terms,terms),reason)
  const journal=matchStorageJournal(key,approval,book)
  check(journal.state==='active' && journal.versions.at(-1)!.postedOn>=head.approvedOn &&
    same(first,await read()) && guards.every(g=>!g.aborted),reason)
  return {versions:journal.versions.map(({revision,externalId})=>({revision,externalId})),
    approvals:approval.versions.map(v=>v.approvalId),changes:approval.corrections.map(c=>c.evidenceId),
    guards,stamp:stableSnapshot(first)}
}

// The first purchase proves the physical receipt. Other purchases can point
// to that same company journal, but cannot add a receipt or claim a share.
// Require independent order bindings for the entire history, not equal sums.
export async function readStorageAccounting(db:SupabaseClient,dealId:string,orderId:string,month:string,asOf:string,
  sources:StorageAccountingRecords|StorageOwners|null,referenceIds:readonly string[]=[]){
  const blocked={canPost:false,canIssue:false,canPay:false,canRetry:false,orderShareJpy:null,bankReceivedJpy:null} as const
  const withheld={state:'held',invoiceJpy:null,matchedInvoiceJpy:null,journal:null,activeCount:null,...blocked} as const
  try{
    check(typeof window==='undefined' && sources && uuid(dealId) && uuid(orderId) && isoDay(asOf) &&
      id(month) && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month) && month<asOf.slice(0,7),reason)
    check(Array.isArray(referenceIds) && referenceIds.every(uuid),reason)
    // A split directory is authoritative for all references. Do not
    // supplement it with separately selected IDs or a fallback reader.
    const split='records' in sources
    check(!split || sources.orderId===orderId && !('book' in sources) && !referenceIds.length,reason)
    const owners=retainStorageOwners(split?sources:{orderId,records:sources,
      references:new Map(referenceIds.filter(id=>id!==orderId).map(id=>[id,sources]))})
    const targets=[owners,...owners.linked]
    check(targets.every(row=>uuid(row.orderId)),reason)
    const bound=()=>Promise.all(targets.map(row=>purchase(db,dealId,row.orderId,'admin')))
    const purchases=await bound()
    const [{ref,agreement,invoice,o}]=purchases
    check(purchases.every(p=>same(p.ref,ref) && same(p.agreement,agreement) && same(p.invoice,invoice)),reason)
    const row=await issued(db,ref.clientId,month),bill=row.snapshot
    const registration=bill.issuer.registration_number
    check(id(registration) && bill.input.issue_date<=asOf && bill.input.issue_date.slice(0,7)>month &&
      new Date(bill.created_at).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'})<=asOf,reason)
    const keys=purchases.map(({o,q}):StorageKey=>({...ref,orderId:o.id,month,asOf,actorId:agreement.actorId,
      companyId:agreement.issuerId,agreementRevision:agreement.revision,variantId:o.variant,specRevision:o.spec,quoteId:o.source_quote_id,
      supplierId:o.factory_id,units:o.quantity,unit:o.unit,priceRevision:q.price_revision??q.id,
      billingId:row.id,invoiceId:row.invoice_document_id,invoiceVersion:bill.version,number:bill.document_number,
      issuedAt:bill.created_at,requestId:row.request_id,confirmedBy:bill.confirmed_by,
      issuer:bill.issuer.name,registration,reportId:bill.input.basis,
      issueDate:bill.input.issue_date,dueDate:bill.input.due_date,totalJpy:row.total_amount}))
    const [key]=keys
    const guards:AbortSignal[]=[]
    check(owners.active(),reason)
    const read=sharedStorage(keys.map((key,i)=>({key,records:targets[i].records})),guards)
    const warehouse=async()=>{
      const {terms,offer}=await read(r=>r.contract)
      const pack=terms.master.packing
      check(pack.unitsPerCarton===o.pieces && pack.outerMm.width/10===o.width && pack.outerMm.height/10===o.height &&
        pack.outerMm.length/10===o.depth && pack.grossGrams/1000===o.kg,reason)
      const monthly=await read(r=>r.warehouse)
      check(offer.price===null && monthly.scope==='company' && monthly.complete===true && amount(monthly.reportRevision,1),reason)
      reviewWarehouseBill({role:'admin',actorId:key.actorId},offer,terms,monthly.statement,bill,'approved')
      const reports=await read(r=>r.reports)
      const head=matchReportHistory(key,monthly,reports)
      const posted=await monthlyReceipts(db,key,monthly)
      return {terms,offer,monthly,posted,reports,head}
    }
    const first=await warehouse()
    const approvals=await read(r=>r.approvals)
    check(same(first.terms,approvals.terms) && approvals.complete===true &&
      approvals.reportApprovalId===first.head.approvalId && same(approvals.monthly,first.monthly),reason)
    const book=await read(r=>r.book)
    const journal=book===null?null:matchStorageJournal(key,approvals,book)
    if(journal)check((first.head.action!=='cancel' || journal.state==='cancelled') &&
      journal.versions[journal.versions.length-1].postedOn>=first.head.approvedOn,reason)
    check(same(first,await warehouse()) && same(approvals,await read(r=>r.approvals)) &&
      same(book,await read(r=>r.book)) && same(row,await issued(db,ref.clientId,month)) &&
      same(purchases,await bound()) &&
      same(agreement,(await assignedAgreement(db,dealId,ref)).scope) && owners.active() && !guards.some(g=>g.aborted),reason)
    const report={scope:'company',month,reportRevision:first.monthly.reportRevision,
      reportAction:first.head.action} as const
    if(!journal)return {...withheld,...report,bookStatus:'missing'} as const
    return {state:'read',...report,bookStatus:'matched',invoiceVersion:bill.version,invoiceJpy:bill.total,
      journal,activeCount:journal.state==='active'?1:0,
      matchedInvoiceJpy:journal.state==='active'?bill.total:null,...blocked} as const
  }catch{return {...withheld,reportRevision:null,reportAction:null,bookStatus:'unverified'} as const}
}
