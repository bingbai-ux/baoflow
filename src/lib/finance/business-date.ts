import { todayInJapan } from '../process/stages'
import { amount, check, id, instantNs, isoDay, stableSnapshot } from './check'
import type { collectionInvoice } from './customer-receipts'

// Only the server handling the selected record may supply this observation.
// The record owner must read CURRENT_DATE and clock_timestamp() together.
// A QC date, browser value or a timezone preference cannot attest to a receipt.
export type BusinessClock<Key> = Readonly<{
  sample(key: Readonly<Key>): Promise<Readonly<{
    key: Readonly<Key>
    databaseDay: string
    observedAt: string
    invalidated: AbortSignal
  }> | null>
}>

// Read on the assigned employee's existing authenticated connection. The caller
// selects only the deal. Resolve the invoice, approval and issuer independently
// of the expected key, using the same current-price check as collectionInvoice.
export const invoiceDaySql=`select d.client_id as "clientId", d.id as "dealId", a.id as "agreementId", a.seq,
       p.id as "actorId", a.snapshot#>>'{issuer,id}' as "companyId", i.id as "invoiceId",
       a.snapshot->>'revision' as "agreementRevision", q.id as "approvalId",
       to_char(CURRENT_DATE,'YYYY-MM-DD') as "databaseDay",
       to_char(clock_timestamp() at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "observedAt"
from public.deals d
join public.profiles p on p.id=auth.uid() and p.id=d.sales_user_id and p.role in ('sales','admin')
join public.order_agreements a on a.deal_id=d.id and a.status='agreed'
join public.client_document_packets q on q.deal_id=d.id and q.client_id=d.client_id
  and q.document_type='quotation' and q.status='active' and q.approval_packet_id is null
join public.client_document_packets i on i.deal_id=d.id and i.client_id=d.client_id
  and i.document_type='invoice' and i.status='active' and i.approval_packet_id=q.id
where d.id=$1::uuid and d.archived_at is null and a.seq>0 and a.snapshot->>'settlement'='portal'
  and q.snapshot->>'agreement_id'=a.id::text and i.snapshot->>'agreement_id'=a.id::text
  and q.snapshot->>'revision'=a.snapshot->>'revision' and i.snapshot->>'revision'=a.snapshot->>'revision'
  and q.snapshot#>>'{company,id}'=a.snapshot#>>'{issuer,id}' and i.snapshot#>>'{company,id}'=a.snapshot#>>'{issuer,id}'
  and not exists (
    select 1 from (values (q.snapshot),(i.snapshot)) v(packet)
    where packet->>'replaces_packet_id' is not null or packet->>'reprices_invoice_id' is not null
      or packet->>'payment_carry_jpy' is not null or packet->>'reissue_kind' is not null
      or packet->'payment_origin_packet_ids' not in ('null'::jsonb,'[]'::jsonb)
  )
  and (
    select count(*)=2
      and count(*) filter (where doc->>'document_type'='quotation' and doc->>'packet_id'=q.id::text
        and doc->'current_price'='true'::jsonb and doc->>'decision'='approved')=1
      and count(*) filter (where doc->>'document_type'='invoice' and doc->>'packet_id'=i.id::text
        and doc->'current_price'='true'::jsonb)=1
    from jsonb_array_elements(public.staff_client_finance_summary(d.id)) as summary(doc)
    where doc->>'status'='active' and doc->>'document_type' in ('quotation','invoice')
  )`

type InvoiceKey=Awaited<ReturnType<typeof collectionInvoice>>['key']
export type InvoiceClockSession=Readonly<{
  query(sql:typeof invoiceDaySql,params:readonly [string]):Promise<{rows:readonly unknown[]}>
  invalidated:AbortSignal
}>

// This is an observation, not a reservation. The owner must invalidate its
// signal on loss of the session or assignment, including during a recheck.
export function bindInvoiceClock(session:InvoiceClockSession|null):BusinessClock<InvoiceKey>{
  const query=session?.query,invalidated=session?.invalidated
  return {async sample(expected){
    if(typeof window!=='undefined'||!session||typeof query!=='function'||
      !(invalidated instanceof AbortSignal)||!id(expected?.dealId))return null
    const current=()=>session.query===query&&session.invalidated===invalidated&&!invalidated.aborted
    try{
      if(!current())return null
      const stamp=stableSnapshot(expected)
      const {rows}=await query.call(session,invoiceDaySql,[expected.dealId])
      if(!current()||!Array.isArray(rows)||rows.length!==1)return null
      const {clientId,dealId,agreementId,seq,actorId,companyId,invoiceId,agreementRevision,approvalId,databaseDay,observedAt}=
        rows[0] as Partial<InvoiceKey & {databaseDay:string;observedAt:string}>
      if(!id(clientId)||!id(dealId)||!id(agreementId)||!amount(seq,1)||!id(actorId)||!id(companyId)||
        !id(invoiceId)||!id(agreementRevision)||!id(approvalId)||!id(databaseDay)||!isoDay(databaseDay)||!id(observedAt))return null
      const key={clientId,dealId,agreementId,seq,actorId,companyId,invoiceId,agreementRevision,approvalId}
      if(stableSnapshot(key)!==stamp||stableSnapshot(expected)!==stamp)return null
      return {key,databaseDay,observedAt,invalidated}
    }catch{return null}
  }}
}

const mismatch='取引の基準日と現在の日本日付が一致しません。原本を再確認してください'
const japan=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'})

// The owner must keep its record/version lock through the final comparison.
// This read-only check grants no write permission. Never gate a revocation,
// a lookup of an existing cancellation, or a retry of an unknown result on it.
export async function openBusinessDay<Key extends object>(clock:BusinessClock<Key>,key:Key,day:string){
  check(typeof window==='undefined'&&isoDay(day)&&day===todayInJapan(),mismatch)
  const snapshot=stableSnapshot(key),{sample}=clock
  const active=()=>clock.sample===sample&&day===todayInJapan()&&stableSnapshot(key)===snapshot
  async function read(){
    check(active(),mismatch)
    const row=await sample.call(clock,structuredClone(key))
    check(row&&active()&&stableSnapshot(row.key)===snapshot&&row.databaseDay===day&&
      row.invalidated instanceof AbortSignal&&!row.invalidated.aborted,mismatch)
    const instant=instantNs(row.observedAt,mismatch)
    check(japan.format(Date.parse(row.observedAt))===day,mismatch)
    return {instant,signal:row.invalidated}
  }
  const start=await read()
  let finish:AbortSignal|undefined
  let invalidated:AbortSignal|null=null
  const current=()=>active()&&!start.signal.aborted&&!finish?.aborted
  // A caller making further checks may retain both observations only
  // after a successful recheck. The owner still controls their lifetime.
  return {current,get invalidated(){return invalidated},async recheck(){
    if(!current()||finish)return false
    const end=await read()
    if(finish)return false
    finish=end.signal
    if(!current()||end.instant<start.instant)return false
    invalidated=AbortSignal.any([start.signal,finish])
    return true
  }}
}
