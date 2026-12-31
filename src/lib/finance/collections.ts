import { requireAgreement, type ApprovedOrder, type OrderRef } from '../contracts/operations'
import type { ClientScope, StaffScope, OperationsPort } from '../contracts/work'
import { amount, check, id } from './check'

export type Method = 'checkout' | 'bank'
export type Collection = Readonly<{
  order: ApprovedOrder; requestId: string; method: Method; expectedJpy: number
  openedMs: number; expiresMs: number
}>
export type Payment = Readonly<OrderRef & {
  method: Method; requestId: string; providerId: string; version: number
  capturedMs: number; currency: 'JPY'
  // Current cumulative amounts for ONE payment, never per-event deltas.
  paidJpy: number; refundJpy: number; disputedJpy: number
  merchantFeeJpy: number; bankNetJpy: number | null
}>
export type CheckoutNotice = Readonly<{ eventId: string; verified: boolean; fact: Payment }>
export type BankMatch = Readonly<{ statementId: string; reportId: string; reviewer: StaffScope; fact: Payment }>

export interface StripeCheckout {
  // Session per approved order + instalment. No Payment Link, raw card data or browser return.
  lookup(request: Collection): Payment | null
  notifications(request: Collection): readonly CheckoutNotice[]
}
export interface BankInbox {
  match(request: Collection): BankMatch | null
}
export type Sources = Readonly<{ checkout: StripeCheckout; bank: BankInbox }>

export function mockSources(notices: readonly CheckoutNotice[] = [], verified: readonly Payment[] = [],
  bank: readonly BankMatch[] = []): Sources {
  return {
    checkout:{
      notifications: req=>notices.filter(e=>e.fact.requestId === req.requestId),
      lookup: req=>{
        const rows=verified.filter(f=>f.requestId===req.requestId)
        check(rows.length<=1,'決済先の最新記録が複数あります')
        return rows[0] ?? null
      },
    },
    bank:{match:req=>{
      const rows=bank.filter(b=>b.fact.requestId===req.requestId)
      check(rows.length<=1,'銀行明細が複数あります。重複と過不足を照合してください')
      return rows[0] ?? null
    }},
  }
}

function termsKey(o: ApprovedOrder) {
  const i=o.invoice, t=i.payment_conditions
  return JSON.stringify([o.clientId,o.dealId,o.agreementId,o.seq,o.offerId,o.round,o.currency,
    i.total_jpy,i.subtotal_jpy,i.tax_jpy,i.tax_rate,t.mode,t.balance_due,t.upfront_jpy,t.shipment_required_jpy])
}
function sameOrder(a: OrderRef,b: OrderRef) {
  return a.clientId===b.clientId && a.dealId===b.dealId && a.agreementId===b.agreementId && a.seq===b.seq
}
function paymentKey(f: Payment) {
  return JSON.stringify([f.providerId,f.version,f.capturedMs,f.paidJpy,f.refundJpy,f.disputedJpy,
    f.merchantFeeJpy,f.bankNetJpy])
}
function validFact(f: Payment, r: Collection) {
  return sameOrder(f,r.order) && f.method===r.method && f.requestId===r.requestId && id(f.providerId) &&
    amount(f.version,1) && f.currency==='JPY' && amount(f.capturedMs) &&
    f.capturedMs>=r.openedMs && f.capturedMs<r.expiresMs && amount(f.paidJpy,1) &&
    amount(f.refundJpy) && amount(f.disputedJpy) && amount(f.merchantFeeJpy) &&
    (f.bankNetJpy===null || Number.isSafeInteger(f.bankNetJpy)) &&
    f.paidJpy-f.refundJpy-f.disputedJpy>=0 && f.merchantFeeJpy<=f.paidJpy
}

// A verified notice alone is insufficient. Reconcile against the latest independent
// provider read so out-of-order refunds cannot be reversed by a late success event.
function checkoutPayment(r: Collection,sources: Sources,events: Map<string,string>) {
  const latest=sources.checkout.lookup(r)
  if (!latest || !validFact(latest,r) || latest.paidJpy!==r.expectedJpy) return null
  let confirmed=false
  const versions=new Map<number,string>()
  for (const {eventId,verified,fact} of sources.checkout.notifications(r)) {
    if (verified!==true || !id(eventId) || !validFact(fact,r) || fact.providerId!==latest.providerId ||
        fact.version>latest.version || fact.paidJpy!==latest.paidJpy || fact.capturedMs!==latest.capturedMs ||
        fact.refundJpy>latest.refundJpy) return null
    const key=paymentKey(fact)
    if ((versions.has(fact.version) && versions.get(fact.version)!==key) ||
        (events.has(eventId) && events.get(eventId)!==key)) return null
    versions.set(fact.version,key)
    events.set(eventId,key)
    if (fact.version===latest.version && key===paymentKey(latest)) confirmed=true
  }
  return confirmed ? latest : null
}
function bankPayment(r: Collection,sources: Sources,reports: Set<string>,statements: Set<string>) {
  const match=sources.bank.match(r)
  if (!match || !validFact(match.fact,r) || !id(match.reportId) || match.reviewer?.role!=='admin' ||
      !id(match.reviewer.actorId) || !id(match.statementId) || reports.has(match.reportId) ||
      statements.has(match.statementId) || match.fact.bankNetJpy==null ||
      (r.method==='bank' && (match.statementId!==match.fact.providerId || match.fact.merchantFeeJpy!==0))) return null
  reports.add(match.reportId)
  statements.add(match.statementId)
  return match.fact
}

export type DeliveryProof = Readonly<OrderRef & {receiptId: string; accepted: boolean; acceptedMs: number; allShipments: boolean}>
export type ProductionChecks = Readonly<OrderRef & {
  specification: boolean; proof: boolean; factoryAdvance: boolean; factoryShipmentPayment: boolean
  productionComplete: boolean; quality: boolean
}>
type Hold = 'unverified' | 'payout' | 'dispute' | 'overpaid' | 'reversed'
export function reconcileCollections(current: ApprovedOrder, requests: readonly Collection[], sources: Sources,
  checks?: ProductionChecks) {
  requireAgreement(current,current,'synthetic')
  const receipts=new Set<string>(), requestsSeen=new Map<string,string>()
  const events=new Map<string,string>(), reports=new Set<string>(), statements=new Set<string>(), holds=new Set<Hold>()
  let collectedJpy=0, merchantFeeJpy=0, bankNetJpy=0, creditedJpy=0
  for (const r of requests) {
    requireAgreement(current,r.order,'synthetic')
    requireAgreement(r.order,current,'synthetic')
    check(termsKey(current)===termsKey(r.order),'承認条件が変更されました')
    check(id(r.requestId) && ['checkout','bank'].includes(r.method) && amount(r.expectedJpy,1) &&
      r.expectedJpy<=current.invoice.total_jpy && amount(r.openedMs) && amount(r.expiresMs,r.openedMs+1),'入金依頼を確認してください')
    const fingerprint=JSON.stringify([r.method,r.expectedJpy,r.openedMs,r.expiresMs])
    if(requestsSeen.has(r.requestId)) {
      check(requestsSeen.get(r.requestId)===fingerprint,'同一依頼の内容が違います')
      continue
    }
    requestsSeen.set(r.requestId,fingerprint)
    const statement=bankPayment(r,sources,reports,statements)
    const f=r.method==='checkout' ? checkoutPayment(r,sources,events) : statement
    if (!f || receipts.has(f.providerId)) { holds.add('unverified'); continue }
    receipts.add(f.providerId)
    const net=f.paidJpy-f.refundJpy-f.disputedJpy
    if(f.disputedJpy>0) holds.add('dispute')
    if(f.refundJpy>0) holds.add('reversed')
    if(f.paidJpy>r.expectedJpy) holds.add('overpaid')
    collectedJpy+=net
    merchantFeeJpy+=f.merchantFeeJpy
    if(!statement || paymentKey(statement)!==paymentKey(f) || f.bankNetJpy===null ||
      f.bankNetJpy!==net-f.merchantFeeJpy) holds.add('payout')
    else {
      bankNetJpy+=f.bankNetJpy
      creditedJpy+=net
    }
    check([collectedJpy,merchantFeeJpy,bankNetJpy,creditedJpy].every(Number.isSafeInteger),'合計額を確認してください')
  }
  const {total_jpy:total,payment_conditions:terms}=current.invoice
  if(creditedJpy>total) holds.add('overpaid')
  const upfrontJpy=Number(terms.upfront_jpy), shipmentJpy=Number(terms.shipment_required_jpy)
  const funded=holds.size===0 && creditedJpy>=upfrontJpy
  const manufacture=funded && !!checks && sameOrder(checks,current) && checks.specification===true && checks.proof===true && checks.factoryAdvance===true
  return {collectedJpy,merchantFeeJpy,bankNetJpy,creditedJpy,upfrontJpy,shipmentJpy,
    remainingJpy:total-creditedJpy, holds:[...holds],funded,manufacture,
    ship:manufacture && checks?.productionComplete===true && checks.factoryShipmentPayment===true &&
      checks.quality===true && creditedJpy>=shipmentJpy}
}

type CollectionRequest = Pick<Collection,'method'|'requestId'|'openedMs'|'expiresMs'>

// Adapter entry. Re-read through Operations even on retries, preserving the exact
// order version given by Commerce. A missing or superseded agreement stops here.
export async function reviewCollection(operations: Pick<OperationsPort,'agreement'> & { nowMs(): number }, buyer: ClientScope,
  ref: OrderRef, previous: readonly Collection[], sources: Sources, request: CollectionRequest, delivery?: DeliveryProof) {
  check(buyer?.role==='client' && id(buyer.actorId) && id(buyer.clientId) && buyer.clientId===ref.clientId &&
    id(ref.dealId) && id(ref.agreementId) && amount(ref.seq,1),'顧客の所属と承認番号を確認してください')
  const order=requireAgreement(await operations.agreement(buyer,ref),ref,'synthetic')
  // Check the trusted clock after the read. The order may have been valid
  // when the link was opened and expired while Operations was responding.
  const now=operations.nowMs()
  check(amount(now) && request.openedMs<=now && now<request.expiresMs,'入金依頼の有効期限を確認してください')
  return prepareCollection(buyer,order,ref,previous,sources,request,delivery)
}

// Synthetic order-specific request. The client cannot choose the sum or submit
// a checkout completion as a receipt. Held attempts block switching to another rail.
export function prepareCollection(buyer: ClientScope, current: ApprovedOrder, ref: OrderRef,
  previous: readonly Collection[], sources: Sources, request: CollectionRequest,
  delivery?: DeliveryProof): Collection {
  check(buyer?.role==='client' && buyer.clientId===ref.clientId && id(buyer.actorId),'顧客の所属を確認してください')
  const order=requireAgreement(current,ref,'synthetic')
  const {requestId,method,openedMs,expiresMs}=request
  check(id(requestId) && ['checkout','bank'].includes(method) && amount(openedMs) && amount(expiresMs,openedMs+1),
    '入金依頼の内容と期限を確認してください')
  const balance=reconcileCollections(order,previous,sources)
  const prior=previous.find(v=>v.requestId===requestId)
  if(prior){
    check(prior.method===method && prior.openedMs===openedMs && prior.expiresMs===expiresMs,'依頼の版が違います')
    return structuredClone(prior)
  }
  check(!balance.holds.length && balance.remainingJpy>0,'受付結果と残額を先に照合してください')
  if(balance.creditedJpy>=balance.upfrontJpy && order.invoice.payment_conditions.balance_due==='after_delivery')
    check(delivery && sameOrder(delivery,order) && delivery.accepted===true && delivery.allShipments===true &&
      amount(delivery.acceptedMs) && delivery.acceptedMs<=openedMs && id(delivery.receiptId),
      '納品後の残額には同じ注文版の納品確認が必要です')
  const expectedJpy=balance.creditedJpy<balance.upfrontJpy
    ? balance.upfrontJpy-balance.creditedJpy : balance.remainingJpy
  return {order:structuredClone(order),requestId,method,openedMs,expiresMs,expectedJpy}
}
