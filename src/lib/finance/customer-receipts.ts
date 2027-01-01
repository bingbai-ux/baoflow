import type { SupabaseClient } from '@supabase/supabase-js'
import type { OrderRef } from '../contracts/operations'
import { readPages } from '../supabase/read-pages'
import { amount, check, id, isoDay, stableSnapshot } from './check'
import { readReceiptScope, readInvoicePackets } from './factory-receipts'

// Assigned staff, read only. The existing staff summary sees refunds across
// authors. A staff member's own request history cannot certify the refund total.
// Do not fetch the payment reference, bank fields or customer correspondence.
type Scope = Awaited<ReturnType<typeof readReceiptScope>>
type Report = {id:string;packet_id:string;paid_on:string;amount_jpy:number;status:string}
type Receipt = {id:string;packet_id:string;report_id:string;received_on:string;amount_jpy:number}
type Summary = {
  packet_id:string;document_type:string;status:string;current_price:boolean;decision:string|null
  payment_totals:{gross_jpy:string;refund_jpy:string;net_jpy:string}
}
const reason='請求の合意版・顧客の申告・着金確認と返金履歴を照合できません'
const held=()=>({state:'held',reason} as const)
function yen(raw:string){
  check(typeof raw==='string' && /^(0|[1-9]\d{0,15})(?:\.0+)?$/.test(raw) && amount(Number(raw)),reason)
  return Number(raw)
}
const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)

async function invoice(db:SupabaseClient,ref:OrderRef,scope:Scope){
  const [doc,summary]=await Promise.all([
    readInvoicePackets(db,ref,scope),
    // Includes the approval decision. Do not load that response again.
    db.rpc('staff_client_finance_summary',{p_deal_id:ref.dealId}),
  ])
  check(!summary.error && Array.isArray(summary.data),reason)
  const active=(summary.data as Summary[]).filter(p=>p.status==='active' &&
    (p.document_type==='invoice' || p.document_type==='quotation'))
  check(active.length===2,reason)
  const quote=active.find(p=>p.document_type==='quotation'),bill=active.find(p=>p.document_type==='invoice')
  check(quote?.packet_id===doc.approvalId && quote.current_price===true && quote.decision==='approved' &&
    bill?.packet_id===doc.id && bill.current_price===true,reason)
  const totals=bill.payment_totals
  const grossJpy=yen(totals.gross_jpy),refundJpy=yen(totals.refund_jpy),netJpy=yen(totals.net_jpy)
  check(grossJpy-refundJpy===netJpy && netJpy<=scope.totalJpy,reason)
  return {quoteId:doc.approvalId,invoiceId:doc.id,lines:doc.lines,totalJpy:scope.totalJpy,grossJpy,refundJpy,netJpy}
}

async function records(db:SupabaseClient,packet:string){
  const [reports,receipts]=await Promise.all([
    readPages<Report>((from,to)=>db.from('client_payment_reports')
      .select('id,packet_id,amount_jpy,paid_on,status',{count:'exact'}).eq('packet_id',packet)
      .order('paid_on').order('id').range(from,to)),
    readPages<Receipt>((from,to)=>db.from('client_payment_receipts')
      .select('id,packet_id,report_id,amount_jpy,received_on',{count:'exact'}).eq('packet_id',packet)
      .order('received_on').order('id').range(from,to)),
  ])
  check(!reports.error && !receipts.error,reason)
  return {reports:reports.rows,receipts:receipts.rows}
}

function reconcile(bill:Awaited<ReturnType<typeof invoice>>,data:Awaited<ReturnType<typeof records>>,today:string){
  const byReport=new Map<string,Receipt[]>()
  let gross=0
  for(const r of data.receipts){
    check(id(r.id) && id(r.report_id) && r.packet_id===bill.invoiceId &&
      isoDay(r.received_on) && r.received_on<=today && amount(r.amount_jpy,1),reason)
    gross+=r.amount_jpy
    const group=byReport.get(r.report_id)??[]
    group.push(r)
    byReport.set(r.report_id,group)
  }
  check(amount(gross) && gross===bill.grossJpy,reason)
  const reports=data.reports.map(r=>{
    check(id(r.id) && r.packet_id===bill.invoiceId && isoDay(r.paid_on) && r.paid_on<=today &&
      amount(r.amount_jpy,1) && r.amount_jpy<=bill.totalJpy,reason)
    const parts=byReport.get(r.id)??[]
    byReport.delete(r.id)
    const received=parts.reduce((total,p)=>total+p.amount_jpy,0)
    check(parts.every(p=>p.received_on>=r.paid_on),reason)
    check((r.status==='confirmed' && received===r.amount_jpy) ||
      (r.status==='pending' && received<r.amount_jpy) || (r.status==='rejected' && parts.length===0),reason)
    return {paidOn:r.paid_on,reportedJpy:r.amount_jpy,status:r.status,
      receipts:parts.map(p=>({receivedOn:p.received_on,amountJpy:p.amount_jpy}))}
  })
  check(!byReport.size,reason)
  return {state:'read',currency:'JPY',invoiceJpy:bill.totalJpy,reports,receivedJpy:gross,
    recordedRefundJpy:bill.refundJpy,netReceivedJpy:bill.netJpy,invoiceDifferenceJpy:bill.totalJpy-bill.netJpy} as const
}

// One current Phase 1 invoice, not a historical balance as of a past date.
// This result is neither authority to release goods nor an accounting posting.
export async function readCustomerReceipts(db:SupabaseClient,reference:OrderRef,today:string){
  try{
    const ref=structuredClone(reference)
    if(!isoDay(today))return held()
    const first=await readReceiptScope(db,ref)
    const bill=await invoice(db,ref,first)
    const data=await records(db,bill.invoiceId)
    const result=reconcile(bill,data,today)
    // Report status can change even when the amount and signed edition do not.
    if(!same(data,await records(db,bill.invoiceId)) || !same(bill,await invoice(db,ref,first)) ||
      !same(first,await readReceiptScope(db,ref)) || !same(ref,reference))return held()
    return result
  }catch{return held()}
}
