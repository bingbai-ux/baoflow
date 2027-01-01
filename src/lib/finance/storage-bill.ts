import type { SupabaseClient } from '@supabase/supabase-js'
import { storageInvoiceAmounts, validateStorageInvoice, type StorageInvoiceInput, type StorageInvoiceSnapshot } from '../utils/storage-invoice'
import { stockId } from '../warehouse/stock-ledger'
import { check, id, instantNs, stableSnapshot } from './check'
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

// Server only. Assigned sales already have company billing access in #9.
// The case identifies the company, never an allocation, payment or verified
// warehouse statement. Keep the private invoice snapshot inside this reader.
export async function readCompanyStorageBill(db:SupabaseClient,dealId:string,month:string){
  const held={state:'held'} as const
  if(typeof window!=='undefined' || !id(month) || !/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/.test(month))return held
  try{
    const scope=await readStockDeal(db,dealId)
    const first=await issued(db,scope.client,month)
    const stamp=stableSnapshot(first)
    const latest=await issued(db,scope.client,month)
    if(stamp!==stableSnapshot(latest) || (await readStockDeal(db,dealId,scope.client)).actor!==scope.actor)return held
    return {state:'read',scope:'company',month,method:latest.snapshot.input.method,cartons:latest.snapshot.input.cartons,
      storageJpy:latest.storage_fee,inboundJpy:latest.handling_fee_in,outboundJpy:latest.handling_fee_out,
      taxJpy:latest.snapshot.tax,totalJpy:latest.total_amount} as const
  }catch{return held}
}
