import type { SupabaseClient } from '@supabase/supabase-js'
import { readPages } from '../supabase/read-pages'
import { storageInvoiceAmounts, validateStorageInvoice, type StorageInvoiceInput, type StorageInvoiceSnapshot } from '../utils/storage-invoice'
import { stockId } from '../warehouse/stock-ledger'
import { amount, check, id, instantNs, stableSnapshot } from './check'
import { readInvoicePackets, readReceiptScope } from './factory-receipts'
import { readStockDeal } from './stock-source'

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
  revision:string;spec:string;variant:string;unit:string;frozen:number}
async function purchase(db:SupabaseClient,dealId:string,orderId:string,scope:Awaited<ReturnType<typeof readStockDeal>>){
  const {data:o,error}=await db.from('factory_purchase_orders').select(
    'id,deal_id,status,source_quote_id,factory_id,quantity,revision:snapshot->>agreement_revision,'+
    'spec:snapshot->>spec_revision,variant:snapshot->>variant_id,unit:snapshot->>quantity_unit,frozen:snapshot->quantity'
  ).eq('deal_id',dealId).eq('id',orderId).single<Purchase>()
  check(!error && o?.id===orderId && o.deal_id===dealId && o.status==='ordered' && uuid(o.source_quote_id) &&
    uuid(o.factory_id) && uuid(o.revision) && uuid(o.spec) && uuid(o.variant) && amount(o.quantity,1) &&
    o.quantity===o.frozen,reason)
  const selected=await db.from('order_agreements').select('id,deal_id,status,seq')
    .eq('deal_id',dealId).eq('status','agreed').single()
  const a=selected.data
  check(!selected.error && a?.deal_id===dealId && a.status==='agreed' && uuid(a.id) && amount(a.seq,1),reason)
  const ref={dealId,clientId:scope.client,agreementId:a.id,seq:a.seq}
  const agreement=await readReceiptScope(db,ref)
  const line=agreement.lines.find(l=>l.quote_id===o.source_quote_id)
  check(agreement.role==='sales' && agreement.actorId===scope.actor && agreement.revision===o.revision &&
    line && line.quantity===o.quantity && line.quantity_unit===o.unit &&
    (line.spec_revision===undefined || line.spec_revision===o.spec),reason)
  const invoice=await readInvoicePackets(db,ref,agreement)
  check(invoice.lines.some(l=>l.quoteId===o.source_quote_id && l.variantId===o.variant),reason)
  const decision=await db.from('client_document_responses').select('packet_id,decision')
    .eq('packet_id',invoice.approvalId).single()
  check(!decision.error && decision.data?.packet_id===invoice.approvalId && decision.data.decision==='approved',reason)
  const quote=await db.from('deal_quotes').select('id,deal_id,status,factory_id,variant_id,spec_revision,price_revision,quantity,quantity_unit')
    .eq('deal_id',dealId).eq('id',o.source_quote_id).single()
  const q=quote.data
  check(!quote.error && q?.id===o.source_quote_id && q.deal_id===dealId && q.status==='approved' &&
    q.factory_id===o.factory_id && q.variant_id===o.variant && q.spec_revision===o.spec && q.quantity===o.quantity &&
    q.quantity_unit===o.unit && (q.price_revision===null?q.id:q.price_revision)===line.price_revision,reason)
  return stableSnapshot({ref,agreement,invoice,o,q})
}

// A selected purchase must be current on both sides of the company read,
// even if the amount did not change. Keep both private snapshots here.
type Scope=Awaited<ReturnType<typeof readStockDeal>>
async function checkedCompany<T>(db:SupabaseClient,dealId:string,month:string,
  observe:(scope:Scope)=>Promise<T>,selected?:{orderId:string}){
  check(typeof window==='undefined' && id(month) && /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month) &&
    (!selected || uuid(selected.orderId)),reason)
  const scope=await readStockDeal(db,dealId)
  const before=selected && await purchase(db,dealId,selected.orderId,scope)
  const stamp=stableSnapshot(await observe(scope))
  const latest=await observe(scope)
  check(stamp===stableSnapshot(latest),reason)
  if(selected)check(before===await purchase(db,dealId,selected.orderId,scope),reason)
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
