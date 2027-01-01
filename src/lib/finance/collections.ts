import { requireAgreement, type ApprovedOrder, type OrderRef } from '../contracts/operations'
import type { ClientScope, StaffScope, OperationsPort } from '../contracts/work'
import { admin, amount, check, id, isoDay, stableSnapshot } from './check'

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
  const notices=sources.checkout.notifications(r)
  for (const {eventId,verified,fact} of notices) {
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
  return notices.length ? {latest,notices,confirmed} : null
}
function bankPayment(r: Collection,match: BankMatch|null,reports: Set<string>,statements: Set<string>) {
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
export type Hold = 'unverified' | 'payout' | 'dispute' | 'overpaid' | 'reversed'
export function reconcileCollections(current: ApprovedOrder, requests: readonly Collection[], sources: Sources,
  checks?: ProductionChecks) {
  return reconcile(current,requests,sources,checks)
}

function validateRequest(current:ApprovedOrder,r:Collection,source:ApprovedOrder['source']='synthetic'){
  requireAgreement(current,r.order,source)
  requireAgreement(r.order,current,source)
  check(termsKey(current)===termsKey(r.order),'承認条件が変更されました')
  check(id(r.requestId) && ['checkout','bank'].includes(r.method) && amount(r.expectedJpy,1) &&
    r.expectedJpy<=current.invoice.total_jpy && amount(r.openedMs) && amount(r.expiresMs,r.openedMs+1),'入金依頼を確認してください')
}
type Original={requestId:string;latest:Payment;facts:Payment[];statementId?:string;reportId?:string}
function reconcile(current: ApprovedOrder, requests: readonly Collection[], sources: Sources,
  checks?: ProductionChecks, originals?:Original[],cash?:{source:ApprovedOrder['source'];statements:BankMatch[]}) {
  const source=cash?.source??'synthetic'
  requireAgreement(current,current,source)
  const receipts=new Set<string>(), requestsSeen=new Map<string,string>()
  const events=new Map<string,string>(), reports=new Set<string>(), statements=new Set<string>(), holds=new Set<Hold>()
  const adjustments:{expectedJpy:number;paidJpy:number;refundJpy:number;disputedJpy:number}[]=[]
  let collectedJpy=0, merchantFeeJpy=0, bankNetJpy=0, creditedJpy=0
  for (const r of requests) {
    validateRequest(current,r,source)
    const fingerprint=JSON.stringify([r.method,r.expectedJpy,r.openedMs,r.expiresMs])
    if(requestsSeen.has(r.requestId)) {
      check(requestsSeen.get(r.requestId)===fingerprint,'同一依頼の内容が違います')
      continue
    }
    requestsSeen.set(r.requestId,fingerprint)
    const match=sources.bank.match(r)
    const statement=bankPayment(r,match,reports,statements)
    const checkout=r.method==='checkout'?checkoutPayment(r,sources,events):null
    const latest=r.method==='checkout'?checkout?.latest:statement
    if(originals){
      // Keep valid but not yet matching reports distinct from a missing or
      // unrelated original. A pending payout has no statement yet.
      check(latest && (statement || (!match && latest.bankNetJpy===null)) &&
        !originals.some(o=>o.latest.providerId===latest.providerId),'入金原本と依頼の対応を確認してください')
      originals.push({requestId:r.requestId,latest,statementId:match?.statementId,reportId:match?.reportId,
        facts:[latest,...(checkout?.notices.map(n=>n.fact)??[]),...(checkout && statement?[statement]:[])]})
    }
    const f=r.method==='checkout' ? checkout?.confirmed?latest:null : statement
    if (!f || receipts.has(f.providerId)) { holds.add('unverified'); continue }
    receipts.add(f.providerId)
    const net=f.paidJpy-f.refundJpy-f.disputedJpy
    if(f.disputedJpy>0) holds.add('dispute')
    if(f.refundJpy>0) holds.add('reversed')
    if(f.paidJpy>r.expectedJpy) holds.add('overpaid')
    if(f.paidJpy>r.expectedJpy || f.disputedJpy || f.refundJpy)
      adjustments.push({expectedJpy:r.expectedJpy,paidJpy:f.paidJpy,refundJpy:f.refundJpy,disputedJpy:f.disputedJpy})
    collectedJpy+=net
    merchantFeeJpy+=f.merchantFeeJpy
    if(!statement || paymentKey(statement)!==paymentKey(f) || f.bankNetJpy===null ||
      f.bankNetJpy!==net-f.merchantFeeJpy) holds.add('payout')
    else {
      if(match)cash?.statements.push(structuredClone(match))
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
  return {collectedJpy,merchantFeeJpy,bankNetJpy,creditedJpy,upfrontJpy,shipmentJpy,adjustments,
    remainingJpy:total-creditedJpy, holds:[...holds],funded,manufacture,
    ship:manufacture && checks?.productionComplete===true && checks.factoryShipmentPayment===true &&
      checks.quality===true && creditedJpy>=shipmentJpy}
}

// The complete order history comes from the source, never from a staff session.
// It includes the current revision so a stale head cannot masquerade as a fresh read.
export type CollectionRevision={revision:number;requests:readonly Collection[];sources:Sources}
export type CashCollections=CollectionRevision & {prior?:readonly CollectionRevision[]}

// Materialize the source inventory once at certification. During read-back
// only the already captured bank, provider and notice values are projected.
export function receiptInventory(row:CollectionRevision){
  const {bank,checkout}=row.sources
  return {revision:row.revision,entries:row.requests.map(request=>({
    request,bank:bank.match(request),
    payment:request.method==='checkout'?checkout.lookup(request):null,
    notices:request.method==='checkout'?checkout.notifications(request):[],
  }))}
}
type CashRead={
  source:ApprovedOrder['source']; statements:BankMatch[]
  inventory:ReturnType<typeof receiptInventory>[]
}

// No production/shipping decisions leave this read. The existing collection
// history and unresolved exceptions apply to both synthetic and record reads.
export function cashReceipts(actor:StaffScope,current:ApprovedOrder,row:CashCollections,asOf:string,
  observations:CollectionObservations){
  admin(actor)
  check(isoDay(asOf),'入金の照合日を確認してください')
  const cash:CashRead={source:current.source,statements:[],inventory:[]}
  const {review}=reviewHistory(current,row,()=>[...(row.prior??[]),row],observations,()=>admin(actor),undefined,cash)
  const end=Date.parse(asOf+'T00:00:00+09:00')+86400000
  check(cash.inventory.every(version=>version.entries.every(({request,bank,payment,notices})=>
    request.openedMs<end && (!bank || bank.fact.capturedMs<end) && (!payment || payment.capturedMs<end) &&
    notices.every(n=>n.fact.capturedMs<end))),'照合日より後の入金があります')
  return {remainingJpy:review.remainingJpy,holds:review.holds,statements:cash.statements,
    inventory:cash.inventory.sort((a,b)=>a.revision-b.revision)}
}
export type CollectionReader = {
  access():{actor:StaffScope|null;assignment:(OrderRef & {actorId:string;revision:number})|null}
  read():Promise<CollectionRevision>
  history():readonly CollectionRevision[]
  observations:CollectionObservations
}
export function collectionAccess(order:ApprovedOrder,reader:CollectionReader) {
  try{
    const {actor,assignment}=reader.access()
    if(actor?.role!=='admin'||!id(actor.actorId))return {state:'denied'} as const
    if(!assignment||assignment.actorId!==actor.actorId||!sameOrder(assignment,order)||
        !amount(assignment.revision,1)||![order.clientId,order.dealId,order.agreementId].every(id))
      return {state:'unassigned'} as const
    requireAgreement(order,order,'synthetic')
    return {state:'ready',key:JSON.stringify([termsKey(order),actor.actorId,assignment.revision])} as const
  }catch{return {state:'denied'} as const}
}

export class UnresolvedCollection extends Error {
  constructor(readonly holds:Hold[]){super('異議・返金・過入金の確認記録が必要です')}
}
type Snapshot={revision:number;requests:readonly Collection[];review:ReturnType<typeof reconcileCollections>}
function preserved(before:readonly Collection[],after:readonly Collection[]) {
  return before.every(r=>after.some(f=>f.requestId===r.requestId && f.method===r.method &&
    f.expectedJpy===r.expectedJpy && f.openedMs===r.openedMs && f.expiresMs===r.expiresMs))
}
const missing='受付の履歴と最新版を照合してください'
const changed='同じ版の照合結果が一致しません'
// Read each source once. A failed sibling must not erase a verified fact.
// Only the complete set is eligible for reconciliation or display.
function collect(order:ApprovedOrder,row:CollectionRevision,observations:CollectionObservations,authorized:()=>void,
  source:ApprovedOrder['source']='synthetic'):Sources {
  const receipts=new Map<string,BankMatch|null>(),payments=new Map<string,Payment|null>()
  const notices=new Map<string,readonly CheckoutNotice[]>(),seen=new Map<string,string>(),errors:unknown[]=[]
  const attempt=(read:()=>void)=>{
    authorized()
    try{read()}catch(error){errors.push(error)}
    authorized()
  }
  for(const r of row.requests){
    try{validateRequest(order,r,source)}catch(error){errors.push(error);continue}
    if(receipts.has(r.requestId))continue
    const note=(origin:string,fact:Payment)=>{
      if(!validFact(fact,r))return
      const key=JSON.stringify([r.requestId,origin])
      const stamp=observations.fact(r,fact)
      check(!seen.has(key)||seen.get(key)===stamp,changed)
      seen.set(key,stamp)
    }
    attempt(()=>{
      const match=structuredClone(row.sources.bank.match(r))
      receipts.set(r.requestId,match)
      const payment=bankPayment(r,match,new Set(),new Set())
      if(payment)note('statement',payment)
    })
    if(r.method!=='checkout')continue
    attempt(()=>{
      const payment=structuredClone(row.sources.checkout.lookup(r))
      payments.set(r.requestId,payment)
      if(payment)note('provider',payment)
    })
    attempt(()=>{
      const batch=structuredClone(row.sources.checkout.notifications(r))
      notices.set(r.requestId,batch)
      for(const n of batch)if(n.verified===true && id(n.eventId))note('notice:'+n.eventId,n.fact)
    })
  }
  observations.rememberFacts(row.revision,seen)
  if(errors.length)throw errors[0]
  return {bank:{match:r=>receipts.get(r.requestId)!},checkout:{
    lookup:r=>payments.get(r.requestId)!,notifications:r=>notices.get(r.requestId)!,
  }}
}

function inspect(order:ApprovedOrder,row:CollectionRevision,cash?:Pick<CashRead,'source'|'statements'>){
  const originals:Original[]=[]
  const review=reconcile(order,row.requests,row.sources,undefined,originals,cash)
  const stamp=JSON.stringify([row.requests.map(r=>[r.requestId,r.method,r.expectedJpy,r.openedMs,r.expiresMs]),
    originals.map(o=>[o.requestId,o.statementId,o.reportId,o.facts.map(paymentKey)]),review])
  return {review,stamp,originals}
}

// One instance belongs to the order source, not the screen or signed-in actor.
// A failed audit cannot undo an already observed newer version or exception.
export class CollectionObservations {
  readonly #order:string
  #latest=0
  readonly #versions=new Map<number,string>()
  readonly #facts=new Map<number,Map<string,string>>()
  #open=new Set<Hold>()
  constructor(order:ApprovedOrder){this.#order=termsKey(order)}
  // A partial cash page must not pin unconfirmed amounts as the baseline.
  // Exceptions are shared immediately, even if a sibling read fails.
  pendingCashRead(order:ApprovedOrder){
    const next=new CollectionObservations(order)
    check(next.#order===this.#order,missing)
    next.#latest=this.#latest
    next.#open=this.#open
    for(const [version,stamp] of this.#versions)next.#versions.set(version,stamp)
    for(const [version,facts] of this.#facts)next.#facts.set(version,facts)
    return next
  }
  begin(order:ApprovedOrder,revision:number){
    check(this.#order===termsKey(order) && amount(revision,1),missing)
    this.#latest=Math.max(this.#latest,revision)
  }
  fact(request:Collection,fact:Payment){
    if(fact.disputedJpy)this.#open.add('dispute')
    if(fact.refundJpy)this.#open.add('reversed')
    if(fact.paidJpy>request.expectedJpy)this.#open.add('overpaid')
    return JSON.stringify([request.method,request.expectedJpy,request.openedMs,request.expiresMs,paymentKey(fact)])
  }
  rememberFacts(revision:number,seen:ReadonlyMap<string,string>){
    // A rejected replacement cannot add details to a prior observation.
    const prior=this.#facts.get(revision)
    if(prior){
      for(const [key,stamp] of prior)if(seen.has(key))check(seen.get(key)===stamp,changed)
      if(this.#versions.has(revision))for(const key of seen.keys())check(prior.has(key),changed)
    }
    this.#facts.set(revision,new Map([...(prior??[]),...seen]))
    if(prior)for(const key of prior.keys())check(seen.has(key),missing)
  }
  remember(revision:number,record:ReturnType<typeof inspect>){
    if(record.review.holds.includes('overpaid'))this.#open.add('overpaid')
    check(!this.#versions.has(revision)||this.#versions.get(revision)===record.stamp,changed)
    this.#versions.set(revision,record.stamp)
  }
  requireResolution(revision:number,holds:Hold[]){
    check(this.#latest===revision,missing)
    if([...this.#open].some(h=>!holds.includes(h)))throw new UnresolvedCollection([...new Set([...this.#open,...holds])])
  }
}

export async function readCollections(order:ApprovedOrder,reader:CollectionReader,key:string,
  previous?:Snapshot):Promise<Snapshot>{
  const authorized=()=>{
    const now=collectionAccess(order,reader)
    check(now.state==='ready' && now.key===key,'担当の権限と注文版を再確認してください')
  }
  authorized()
  const {observations}=reader
  const head=await reader.read()
  return reviewHistory(order,head,()=>reader.history(),observations,authorized,previous)
}

function reviewHistory(order:ApprovedOrder,head:CollectionRevision,historyFor:()=>readonly CollectionRevision[],
  observations:CollectionObservations,authorized:()=>void,previous?:Snapshot,cash?:CashRead):Snapshot{
  const {revision,requests}=head
  authorized()
  // A missing middle entry invalidates the read. Still bind every independently
  // readable version before testing continuity, even after a failed entry.
  function capture(row:CollectionRevision) {
    try{
      if(row!==head)check(row.requests.length>0 && row.requests.every(r=>sameOrder(order,r.order)),missing)
      observations.begin(order,row.revision)
      check(row.requests.length>0,missing)
      const sources=collect(order,row,observations,authorized,cash?.source)
      const captured={...row,sources}
      if(cash)cash.inventory.push(receiptInventory(captured))
      const value=inspect(order,captured,cash && {source:cash.source,statements:row===head?cash.statements:[]})
      observations.remember(row.revision,value)
      return {ok:true,value} as const
    }catch(error){return {ok:false,error} as const}
  }
  const current=capture(head)
  authorized()
  const history=historyFor()
  authorized()
  const captured=history.map(row=>{
    authorized()
    if(row.revision!==revision || row.sources!==head.sources)return capture(row)
    // Query the same original only once. Reject different requests below.
    return current
  })
  authorized()
  if(!current.ok)throw current.error
  check(!previous || revision>=previous.revision && preserved(previous.requests,requests),missing)
  const {review}=current.value
  check(previous?.revision!==revision || JSON.stringify(previous.review)===JSON.stringify(review),changed)
  const payments=new Map<string,Original>(),versions=new Map<string,string>()
  const final=new Map(current.value.originals.map(o=>[o.requestId,o.latest]))
  const unresolved=new Set<Hold>()
  let prior:readonly Collection[]=[]
  for(const [index,row] of history.entries()){
    check(row.revision===index+1 && row.requests.length>0 && preserved(prior,row.requests),missing)
    const result=captured[index]
    if(!result.ok)throw result.error
    if(result===current)check(stableSnapshot(row.requests)===stableSnapshot(requests),changed)
    const original=result.value
    for(const item of original.originals){
      const {latest,requestId}=item, before=payments.get(requestId)
      check(!before || (before.latest.providerId===latest.providerId && before.latest.capturedMs===latest.capturedMs &&
        before.latest.version<=latest.version && (!before.statementId ||
          (before.statementId===item.statementId && before.reportId===item.reportId))),missing)
      const headFact=final.get(requestId)
      check(headFact,missing)
      for(const fact of item.facts){
        check(fact.providerId===latest.providerId && fact.capturedMs===latest.capturedMs && fact.version<=latest.version,missing)
        // A hold on the balance cannot resolve one on the advance. Amounts
        // are cumulative per payment and no release document is available.
        if(fact.refundJpy>headFact.refundJpy)unresolved.add('reversed')
        if(fact.disputedJpy>headFact.disputedJpy)unresolved.add('dispute')
        const id=JSON.stringify([requestId,fact.version]),value=paymentKey(fact)
        check(!versions.has(id)||versions.get(id)===value,changed)
        versions.set(id,value)
      }
      payments.set(requestId,item)
    }
    prior=row.requests
  }
  authorized()
  observations.requireResolution(revision,review.holds)
  check(history.length===revision,missing)
  if(unresolved.size)throw new UnresolvedCollection([...new Set([...unresolved,...review.holds])])
  return {revision,requests:structuredClone(requests),review}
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
