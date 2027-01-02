import type { SupabaseClient } from '@supabase/supabase-js'
import type { ApprovedOrder, OrderRef } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { readPages } from '../supabase/read-pages'
import { amount, check, id, isoDay, stableSnapshot } from './check'
import { formatUsdUnits, usdUnits } from '../factory-workflow/types'
import { todayInJapan } from '../process/stages'
import { openBusinessDay, type BusinessClock } from './business-date'
import { readReceiptScope, readInvoicePackets, beginReceiptCheck, assignedAgreement, invoiceOffer } from './factory-receipts'
import { CashPositionReader, type CashFreshness, type InvoiceCredits } from './cash-position'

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
  return amounts({...doc,totalJpy:scope.totalJpy},summary)
}

type ReceiptCheck=Awaited<ReturnType<typeof beginReceiptCheck>>
type ApprovedInvoice=ReceiptCheck['invoice']
function amounts(doc:ApprovedInvoice,summary:{error:unknown;data:unknown}){
  check(!summary.error && Array.isArray(summary.data),reason)
  const active=(summary.data as Summary[]).filter(p=>p.status==='active' &&
    (p.document_type==='invoice' || p.document_type==='quotation'))
  check(active.length===2,reason)
  const quote=active.find(p=>p.document_type==='quotation'),bill=active.find(p=>p.document_type==='invoice')
  check(quote?.packet_id===doc.approvalId && quote.current_price===true && quote.decision==='approved' &&
    bill?.packet_id===doc.id && bill.current_price===true,reason)
  const totals=bill.payment_totals
  const grossJpy=yen(totals.gross_jpy),refundJpy=yen(totals.refund_jpy),netJpy=yen(totals.net_jpy)
  check(grossJpy-refundJpy===netJpy && netJpy<=doc.totalJpy,reason)
  return {quoteId:doc.approvalId,invoiceId:doc.id,lines:doc.lines,totalJpy:doc.totalJpy,grossJpy,refundJpy,netJpy}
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
  for(const rows of [data.receipts,data.reports])
    check(new Set(rows.map(r=>r.id)).size===rows.length,reason)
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

function invoiceOrder(ref:OrderRef,scope:Scope,offer:Pick<ApprovedOrder,'offerId'|'round'>):ApprovedOrder{
  return {...ref,offerId:offer.offerId,round:offer.round,source:'record',status:'agreed',
    currency:'JPY',invoice:{payment_conditions:scope.paymentConditions,total_jpy:scope.totalJpy,
      tax_rate:scope.taxRate,tax_jpy:scope.taxJpy,subtotal_jpy:scope.subtotalJpy}}
}

// Existing staff assignment, not a customer-supplied amount. Restrict this
// first offer to a single approved line without payment history. A refunded
// or partly paid invoice must not regain its original financing terms.
export async function readOpenInstalmentBase(db:SupabaseClient,dealId:string,asOf:string){
  try{
    check(typeof window==='undefined' && isoDay(asOf),reason)
    const {ref,scope}=await assignedAgreement(db,dealId,null)
    check(scope.lines.length===1,reason)
    const bill=await invoice(db,ref,scope)
    const offer=await invoiceOffer(db,ref,scope,bill.lines)
    const data=await records(db,bill.invoiceId)
    const observed=reconcile(bill,data,asOf)
    check(observed.reports.length===0 && !observed.receivedJpy && !observed.recordedRefundJpy &&
      observed.invoiceDifferenceJpy===bill.totalJpy && bill.lines.length===1,reason)
    const {quoteId,variantId}=bill.lines[0]
    const signed=scope.lines[0]
    const selected=await db.from('deal_quotes').select('id,variant_id,spec_revision,price_revision')
      .eq('id',quoteId).eq('deal_id',dealId).eq('status','approved').single()
    const q=selected.data
    check(!selected.error && q && q.id===quoteId && q.variant_id===variantId && id(q.spec_revision) &&
      signed.quote_id===quoteId && q.price_revision===signed.price_revision &&
      (signed.spec_revision===undefined || signed.spec_revision===q.spec_revision),reason)
    check(same(data,await records(db,bill.invoiceId)) && same(bill,await invoice(db,ref,scope)) &&
      same(offer,await invoiceOffer(db,ref,scope,bill.lines)) && same(scope,await readReceiptScope(db,ref)),reason)
    return {state:'read',order:invoiceOrder(ref,scope,offer),assignedId:scope.actorId,issuerId:scope.issuerId,
      revision:scope.revision,invoiceId:bill.invoiceId,approvalId:bill.quoteId,quoteId,variantId,
      specRevision:String(q.spec_revision),priceRevision:signed.price_revision,openJpy:bill.totalJpy,canPay:false} as const
  }catch{return {state:'held',canPay:false} as const}
}

type Unpaid=Extract<Awaited<ReturnType<typeof readOpenInstalmentBase>>,{state:'read'}>
type BalanceIssue=Readonly<{
  owner:ClientScope;asOf:string;balanceRevision:number;record:Unpaid;invalidated:AbortSignal
}>

// Existing invoice-side owner. Resolve the current publication independently
// of the lender and cart. Revoke on assignment, report, receipt, refund or
// correction, including a return to the previous outstanding amount.
export interface OpenBalanceIssuer {
  current(owner:ClientScope,dealId:string):Promise<BalanceIssue|null>
}

// Private input to the portal's comparison. The caller still checks the
// customer's current agreement, offer and permissions on each side of the
// read. No staff session or evidence of payments goes into the response.
export function bindOpenInstalmentBalance(client:SupabaseClient,staff:SupabaseClient,issuer:OpenBalanceIssuer|null,
  calendar:InvoiceCalendar|null=null){
  return async function balance(buyer:ClientScope,dealId:string){
    if(typeof window!=='undefined'||!issuer||!calendar||client===staff||!id(dealId))return null
    try{
      const {current}=issuer
      const asOf=todayInJapan()
      const owner=Object.freeze({...buyer})
      check(owner.role==='client'&&id(owner.actorId)&&id(owner.clientId),reason)
      async function assigned(){
        const login=await client.auth.getUser()
        check(!login.error&&login.data.user?.id===owner.actorId,reason)
        const {error,data}=await client.from('profiles').select('id,role,client_id').eq('id',owner.actorId).single()
        check(!error&&data?.id===owner.actorId&&data.role==='client'&&data.client_id===owner.clientId,reason)
      }
      await assigned()
      const first=await current.call(issuer,owner,dealId)
      check(first&&first.invalidated instanceof AbortSignal&&!first.invalidated.aborted,reason)
      const {invalidated,...entry}=first
      const publication=structuredClone(entry),{balanceRevision,record:issued}=publication
      check(same(owner,publication.owner)&&publication.asOf===asOf&&amount(balanceRevision,1)&&
        issued.state==='read'&&issued.order.clientId===owner.clientId&&issued.order.dealId===dealId&&
        issued.assignedId!==owner.actorId&&issued.canPay===false,reason)
      const {clientId,agreementId,seq}=issued.order
      const day=await openBusinessDay(calendar,{clientId,dealId,agreementId,seq,actorId:issued.assignedId,
        companyId:issued.issuerId,invoiceId:issued.invoiceId,agreementRevision:issued.revision,approvalId:issued.approvalId},asOf)
      check(day.current()&&!invalidated.aborted&&issuer.current===current,reason)
      const record=await readOpenInstalmentBase(staff,dealId,asOf)
      check(record.state==='read'&&same(record,issued)&&!invalidated.aborted&&day.current(),reason)
      await assigned()
      const final=await current.call(issuer,owner,dealId)
      check(final&&final.invalidated instanceof AbortSignal&&!final.invalidated.aborted&&issuer.current===current,reason)
      const {invalidated:confirmed,...latest}=final
      check(same(publication,latest)&&await day.recheck()&&day.invalidated,reason)
      // The portal keeps this signal through its own terms and amount checks.
      const live=AbortSignal.any([invalidated,confirmed,day.invalidated])
      check(!live.aborted&&day.current()&&issuer.current===current&&same(owner,buyer)&&
        first.invalidated===invalidated&&same(first,{...publication,invalidated})&&
        final.invalidated===confirmed&&same(final,{...publication,invalidated:confirmed}),reason)
      return {record,balanceRevision,invalidated:live}
    }catch{return null}
  }
}

// Private source for the assigned administrator's collection review. The
// caller must repeat this projection after the payment-side read.
export async function collectionInvoice(db:SupabaseClient,dealId:string,asOf:string,selectedOrder?:string){
  check(isoDay(asOf),reason)
  const {ref,scope}=await assignedAgreement(db,dealId,null)
  check(scope.role==='admin',reason)
  const bill=await invoice(db,ref,scope)
  const offer=await invoiceOffer(db,ref,scope,bill.lines,selectedOrder)
  const data=await records(db,bill.invoiceId)
  const observed=reconcile(bill,data,asOf)
  // The offer and receipt reads can span several pages. Revalidate the
  // assignment before asking an adapter for payment evidence or returning it.
  check(same(scope,await readReceiptScope(db,ref)),reason)
  const order=invoiceOrder(ref,scope,offer)
  const key={...ref,actorId:scope.actorId,companyId:scope.issuerId,invoiceId:bill.invoiceId,
    agreementRevision:scope.revision,approvalId:bill.quoteId}
  return {key,order,observed,data,offer:offer.snapshot,lines:bill.lines,
    ...('purchaseStamp' in offer?{purchaseStamp:offer.purchaseStamp}:{})}
}

function completeTotal(values:(string|null)[]){
  if(!values.length || values.some(v=>v===null))return null
  return formatUsdUnits(values.reduce((n,v)=>n+usdUnits(v!),BigInt(0)))
}

function difference(total:string|null,observed:string|null){
  if(total===null || observed===null)return null
  const balance=usdUnits(total)-usdUnits(observed)
  check(balance>=BigInt(0),reason)
  return formatUsdUnits(balance)
}

function supplierSummary(orders:Awaited<ReturnType<ReceiptCheck['finish']>>){
  const reports=orders.flatMap(o=>o.reports)
  const unconfirmed=reports.filter(r=>!r.receipts.length ||
    r.receipts.reduce((n,p)=>n+usdUnits(p.amountUsd),BigInt(0))<usdUnits(r.amountUsd))
  const agreedUsd=completeTotal(orders.map(o=>o.agreedUsd))
  const reportedUsd=completeTotal(orders.map(o=>o.reportedUsd))
  // One confirmed report cannot fill a missing receipt on a second report
  // for the same order. Keep the count visible even if the sum is unknown.
  const receivedUsd=reports.some(r=>!r.receipts.length)?null:completeTotal(orders.map(o=>o.receivedUsd))
  return {
    currency:'USD',orders:orders.length,unreportedOrders:orders.filter(o=>!o.reports.length).length,
    agreedUsd,reportedUsd,unreportedUsd:difference(agreedUsd,reportedUsd),
    receivedUsd,unconfirmedUsd:difference(reportedUsd,receivedUsd),unconfirmedReports:unconfirmed.length,
  } as const
}

// The staff member opens one case. Both payment streams must still refer to
// the same accepted revision. Reuse its assignment and packet reads instead
// of performing a complete lookup independently for each currency.
export async function readCaseReceipts(db:SupabaseClient,dealId:string,today:string){
  return (await readCaseFunding(db,dealId,today,null)).receipts
}

// Use the displayed order including the page's resolved default. The string
// form remains the existing case total, never a fallback for a missing order.
export type FundingSelection=Readonly<{id:string;order:string}>

// Staff can inspect one supplier payment even when the customer pays for
// several purchases together. Verify the whole invoice twice before selecting.
export async function readPurchaseReceipts(db:SupabaseClient,target:FundingSelection,today:string){
  const issue='担当・合意版と選択した発注、工場の送金・受取記録を確認してください'
  try{
    const selected={...target}
    check(Object.keys(selected).length===2 && id(selected.id) && id(selected.order),issue)
    const joined=await beginReceiptCheck(db,selected.id,today)
    check(same(target,selected),issue)
    const purchase=(await joined.finish()).filter(o=>o.orderId===selected.order)
    check(same(target,selected) && purchase.length===1,issue)
    return {state:'read',supplier:supplierSummary(purchase),customer:null,
      bankDebitJpy:null,peakAdvanceJpy:null,canPay:false} as const
  }catch{return {state:'held',reason:issue,canPay:false} as const}
}

// Server only. The source owns one reader per agreement across requests.
// A missing or incomplete bank source must not erase valid #9 observations.
export async function readCaseFunding(db:SupabaseClient,target:string|FundingSelection,today:string,reader:CashPositionReader|null){
  const {receipts,funding}=await inspectCase(db,target,today,reader,false)
  return {receipts,funding}
}

// Server only. Supply the session-bound #9 client, the accounting day and
// the retained per-agreement CashReader adapter. The page selects a deal only.
// No payment, journal, amount, operator or approval can be supplied by it.
export async function readCaseFinance(db:SupabaseClient,dealId:string,today:string,reader:CashPositionReader|null){
  const review=await inspectCase(db,typeof dealId==='string'?dealId:'',today,reader,true)
  return {...review,canPay:false,canPost:false} as const
}

type Binding=ReturnType<ReceiptCheck['binding']>
type FundingKey=Readonly<OrderRef & Binding['invoiceKey'] & Pick<Binding,'actorId'|'companyId'|'asOf'>>
// Server-owned registry. Retain the reader across revisions of the agreement.
// Return the independently published scope and revoke the whole selection
// on replacement. Bank, journal and monthly approvals keep their own guards.
export type CaseFundingResolver=(key:FundingKey)=>Promise<Readonly<{
  key:FundingKey;reader:CashPositionReader;freshness:CashFreshness;invalidated:AbortSignal
}>|null>

type InvoiceCalendar=BusinessClock<Awaited<ReturnType<typeof collectionInvoice>>['key']>
async function fundingSource(db:SupabaseClient,b:Binding,resolve:CaseFundingResolver,calendar?:InvoiceCalendar){
  // The first receipt read can span several pages. Check assignment again
  // before looking up a company's independent financial records.
  const scope=await readReceiptScope(db,b.ref)
  check(scope.role==='admin' && scope.actorId===b.actorId && scope.issuerId===b.companyId &&
    scope.revision===b.invoiceKey.agreementRevision,reason)
  const invoice={...b.ref,...b.invoiceKey,actorId:b.actorId,companyId:b.companyId}
  const key={...invoice,asOf:b.asOf}
  try{
    // The joined collection already pins this invoice day. A standalone
    // case review must obtain its own observation from the same owner.
    const day=calendar&&await openBusinessDay(calendar,invoice,b.asOf)
    const selection=await resolve({...key})
    if(!selection || !same(selection.key,key))return null
    const {reader,freshness,invalidated}=selection
    if(!(reader instanceof CashPositionReader) || !freshness?.closing || !(invalidated instanceof AbortSignal))return null
    const active=()=>!invalidated.aborted && (!day||day.current()) && selection.invalidated===invalidated &&
      selection.reader===reader && selection.freshness===freshness && same(selection.key,key)
    if(!active())return null
    const current:CashFreshness={
      get closing(){return freshness.closing},
      get supplierClosings(){return freshness.supplierClosings},
      get storage(){return freshness.storage},
      nowMs:()=>freshness.nowMs(),
      async current(...args){
        const close=active() && await freshness.current(...args)
        return close && active()?{...close,invalidated:AbortSignal.any([invalidated,close.invalidated])}:null
      },
    }
    return {reader,current,active,day,async recheckAssignment(){
      check(same(scope,await readReceiptScope(db,b.ref)),reason)
    }}
  }catch{return null}
}

// Only the assigned invoice reader supplies this corroborating evidence.
// Keep the independent closing guards live through its last invoice read.
type InvoiceCheck=Readonly<{
  key:FundingKey;received:InvoiceCredits & {revision:number};watch(active:()=>boolean):void
}>
type CashCheck=InvoiceCheck|Readonly<{calendar:InvoiceCalendar;watch:InvoiceCheck['watch']}>

// The current position needs a separate, live source even on a first read
// after restart. Never downgrade to the historical reconciliation when absent.
export async function readCurrentCaseFinance(db:SupabaseClient,target:string|FundingSelection,today:string,
  reader:CashPositionReader|CaseFundingResolver|null,freshness?:CashFreshness|null,proof?:CashCheck){
  const resolve=typeof reader==='function' && freshness===undefined?reader:undefined
  const result=await inspectCase(db,target,today,
    freshness && reader instanceof CashPositionReader?reader:null,true,freshness??undefined,resolve,proof)
  return {...result,statement:'statement' in result?result.statement??null:null,canPay:false,canPost:false} as const
}

// The case chooses only a deal. The authenticated administrator, agreement,
// issuer and book come from the current case check. Never project individual
// orders, posting dates, company expenses or the invoice reader's details.
export function bindCaseCashReview(db:SupabaseClient,resolve:CaseFundingResolver|null,calendar:InvoiceCalendar|null=null){
  return async (dealId:string)=>{
    const held={state:'held',close:null,actual:null,outlook:null,canPay:false,canPost:false} as const
    if(typeof window!=='undefined'||!id(dealId)||typeof resolve!=='function'||!calendar)return held
    const asOf=todayInJapan()
    let active=()=>false
    const {statement,review,funding}=await readCurrentCaseFinance(db,dealId,asOf,resolve,undefined,{
      calendar,watch(guard){active=guard},
    })
    const bank=review?.bank
    if(!statement||!bank||funding.state!=='matched'||funding.asOf!==asOf||!active())return held
    const {closedThrough,through,outlook}=statement
    const {creditedJpy,debitedJpy,matchedJournals,corrections}=bank
    const {differenceJpy,maximumTiedJpy,negativeDays}=funding.position
    // A missing schedule is unknown. It never means zero future costs.
    return {state:'read',close:{asOf,closedThrough,through},
      actual:{creditedJpy,debitedJpy,differenceJpy,maximumTiedJpy,negativeDays,matchedJournals,corrections},
      outlook:outlook?{through:outlook.through,openingDifferenceJpy:outlook.openingDifferenceJpy,
        receiptsJpy:outlook.receiptsJpy,paymentsJpy:outlook.paymentsJpy,differenceJpy:outlook.differenceJpy,
        maximumTiedJpy:outlook.maximumTiedJpy}:null,
      canPay:false,canPost:false} as const
  }
}

// Only CashPositionReader's matched bank movements have full settlement and
// journal chains. Count a corrected entry once. Neither storage invoices nor
// scheduled movements are bank events, even for this same agreement.
function bankReview(cash:Awaited<ReturnType<CashPositionReader['read']>>){
  check(cash.state==='confirmed' && cash.position && cash.actual.length,reason)
  let creditedJpy=0,debitedJpy=0,corrections=0
  for(const {changeJpy,versions} of cash.actual){
    if(changeJpy<0)debitedJpy-=changeJpy
    else creditedJpy+=changeJpy
    corrections+=versions.length-1
  }
  check(amount(creditedJpy)&&amount(debitedJpy)&&creditedJpy-debitedJpy===cash.position.differenceJpy,reason)
  return {creditedJpy,debitedJpy,matchedJournals:cash.actual.length,corrections}
}

function financeReview(terms:NonNullable<ReceiptCheck['paymentConditions']>,
  customer:ReturnType<typeof reconcile>,orders:Awaited<ReturnType<ReceiptCheck['finish']>>,
  bank:ReturnType<typeof bankReview>|null){
  const upfrontJpy=yen(terms.upfront_jpy)
  const schedule=orders.map(({orderId,schedule,reportedUsd,receivedUsd})=>{
    check(schedule,reason)
    return {orderId,...schedule,reportedUsd,receivedUsd}
  })
  const waiting=schedule.some(p=>p.reportedUsd!==null&&p.reportedUsd!==p.receivedUsd)
  const next=customer.recordedRefundJpy || customer.reports.some(r=>r.status==='pending')?
    '顧客の申告と着金・返金記録を照合する':
    waiting?'同じ送金報告で工場の受取を確認する':
    customer.netReceivedJpy<upfrontJpy?'顧客の前払条件と差引着金を照合する':
    orders.some(o=>o.reportedUsd!==o.agreedUsd)?'発注ごとの支払条件と既存の送金履歴を確認する':
    customer.invoiceDifferenceJpy?'顧客の残金条件と差引着金を照合する':
    !bank?'同じ受付の銀行明細と仕訳・訂正履歴を再照合する':null
  return {customer:{upfrontJpy,balanceJpy:customer.invoiceJpy-upfrontJpy,
    balanceDue:upfrontJpy===customer.invoiceJpy?null:terms.balance_due},schedule,bank,next}
}

async function inspectCase(db:SupabaseClient,target:string|FundingSelection,today:string,
  reader:CashPositionReader|null,finance:boolean,freshness?:CashFreshness,resolve?:CaseFundingResolver,proof?:CashCheck){
  const unknown={state:'unverified',position:null} as const
  try{
    const selected=typeof target==='string'?{id:target,order:null}:{...target}
    const {id:dealId,order}=selected
    if(typeof target!=='string')check(Object.keys(selected).length===2 && id(dealId) && id(order),reason)
    // Only a live close must match the application's Japanese day. The
    // retained ledger can still report yesterday on both reads. Its clock
    // does not certify the database date or replace the receipt check.
    const invoice=proof&&'received' in proof?proof:undefined
    const calendar=proof&&'calendar' in proof?proof.calendar:undefined
    const openingDay=freshness||resolve?todayInJapan():null
    const onDay=()=>openingDay===null||(openingDay===today&&todayInJapan()===today)
    const withFunding=reader instanceof CashPositionReader || !!resolve
    const joined=await beginReceiptCheck(db,dealId,today,null,withFunding,order,finance)
    if(typeof target!=='string')check(same(target,selected),reason)
    const current=async()=>{
      const [summary,entries]=await Promise.all([
        db.rpc('staff_client_finance_summary',{p_deal_id:dealId}),
        records(db,joined.invoice.id),
      ])
      return {bill:amounts(joined.invoice,summary),entries}
    }
    const first=await current()
    const customer=reconcile(first.bill,first.entries,today)
    const finish=async(offerSnapshot?:string)=>{
      check(same(first,await current()),reason)
      return joined.finish(offerSnapshot)
    }
    let final:ReturnType<typeof finish>|undefined
    let bank:ReturnType<typeof bankReview>|null=null
    let closing
    let funding:typeof unknown|{state:'matched';revision:number;asOf:string;
      position:{differenceJpy:number;maximumTiedJpy:number;negativeDays:number}}=unknown
    const binding=withFunding?joined.binding(first.entries.receipts):null
    let selectedSource:Awaited<ReturnType<typeof fundingSource>>=null
    if(binding?.role==='admin' && !customer.recordedRefundJpy && !customer.invoiceDifferenceJpy &&
      !customer.reports.some(r=>r.status==='pending') && binding.fullyReceived && onDay()){
      if(resolve && typeof window==='undefined'){
        selectedSource=await fundingSource(db,binding,key=>
          !invoice||same(invoice.key,key)?resolve(key):Promise.resolve(null),calendar)
        reader=selectedSource?.reader??null
        freshness=selectedSource?.current
      }
      const reports=first.entries.reports.filter(r=>r.status==='confirmed')
        .map(r=>({reportId:r.id,amountJpy:r.amount_jpy}))
      const result=await reader?.read({actorId:binding.actorId,role:binding.role},{...binding,reports,freshness,received:invoice?.received,
        async recheck(offerSnapshot){await (final??=finish(offerSnapshot))},
      }).catch(()=>null)
      // A #9 recheck failure must hold the entire response, including the
      // receipt side. Never retry the failed read to hide a changed snapshot.
      if(final && result?.state==='confirmed' && result.position && result.position.negativeDays!==null &&
        (!freshness || result.current)){
        closing=result.current
        const {differenceJpy,maximumTiedJpy,negativeDays}=result.position
        if(finance)bank=bankReview(result)
        funding={state:'matched',revision:result.revision,asOf:today,position:{differenceJpy,maximumTiedJpy,negativeDays}}
      }
    }
    const orders=await (final??finish())
    // The last independent close can finish after #9's own recheck.
    if(final && selectedSource)await selectedSource.recheckAssignment()
    const changedDay=closing&&selectedSource?.day&&!(await selectedSource.day.recheck().catch(()=>false))
    if(closing && (changedDay || !closing.active() || (selectedSource && !selectedSource.active()) || !onDay())){
      bank=null
      funding=unknown
      closing=null
    }
    if(proof&&closing&&selectedSource){
      const source=selectedSource,close=closing
      proof.watch(()=>close.active()&&source.active()&&onDay())
    }
    // The final independent bank read can finish after the case recheck.
    if(typeof target!=='string')check(same(target,selected),reason)
    const receipts={
      state:'read',
      customer:{
        currency:customer.currency,invoiceJpy:customer.invoiceJpy,receivedJpy:customer.receivedJpy,
        refundedJpy:customer.recordedRefundJpy,netJpy:customer.netReceivedJpy,
        differenceJpy:customer.invoiceDifferenceJpy,pendingReports:customer.reports.filter(r=>r.status==='pending').length,
      },
      supplier:supplierSummary(orders),
      // Source records show the counterparty's observations only. There is
      // no bank posting, FX rate, freight invoice or independently closed book.
      bankDebitJpy:null,peakAdvanceJpy:null,canPay:false,
    } as const
    const review=joined.paymentConditions?financeReview(joined.paymentConditions,customer,orders,bank):null
    return {receipts,funding,review,...(closing?{statement:closing.statement}:{})}
  }catch{
    const receipts={state:'held',reason:'担当・合意版と顧客および工場の入出金記録を確認してください',canPay:false} as const
    return {receipts,funding:unknown,review:null}
  }
}
