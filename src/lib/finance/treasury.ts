import type { Money, Payable, TransferEvidence } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import { admin, amount, check, id, isoDay, matches, money } from './check'

// Projections of an immutable source document and the assigned Operations records.
// Only opaque evidence IDs cross this boundary. No bank details or PDF contents.
export type Bill = Readonly<{
  companyId: string; supplierId: string; invoiceId: string; version: number; creatorId: string
  originalId: string; digest: string; receivedOn: string; accountId: string
  total: Money; lines: readonly BillLine[]
}>
type BillLine = Readonly<{
  payableId: string; revision: number; orderId: string; dealId: string; minor: number
  units: number; unit: string
}>
export type CheckedPayable = Readonly<{
  payable: Payable; companyId: string; termsId: string; units: number; unit: string
  match: {kind:'deposit'; termsApproved:boolean} |
    {kind:'goods'; inspected:boolean; receiptId:string; qualityApproved:boolean; qualityId:string} |
    {kind:'freight'; measured:boolean; chargeMinor:number}
}>

export type RouteQuote = Readonly<{
  kind: 'domestic' | 'overseas'; routeId: string; quoteId: string
  destination: Money; arrivalOn: string; quotedMs: number; expiresMs: number
  principalJpy: number; feeJpy: number; intermediaryJpy: number; recipientJpy: number
  fixedAllocationJpy: number; midpointJpy: number
}>

export function transferCost(q: RouteQuote) {
  const costs=[q.feeJpy,q.intermediaryJpy,q.recipientJpy,q.fixedAllocationJpy]
  const outlayJpy=costs.reduce((a,c)=>a+c,q.principalJpy)
  check(money(q.destination) && amount(q.principalJpy,1) && amount(q.midpointJpy,1) &&
    costs.every(c=>amount(c)) && amount(outlayJpy,1) && id(q.routeId) && id(q.quoteId) &&
    isoDay(q.arrivalOn) && amount(q.quotedMs) && amount(q.expiresMs,q.quotedMs+1) &&
    (q.kind==='domestic' ? q.destination.currency==='JPY' && q.principalJpy===q.destination.minor &&
      q.midpointJpy===q.principalJpy : q.kind==='overseas' && q.destination.currency!=='JPY'),
  '受取額、為替条件、費用の内訳を確認してください')
  // Allocated monthly overhead is a comparison cost, never today's bank debit.
  return {outlayJpy,debitJpy:outlayJpy-q.fixedAllocationJpy,costJpy:outlayJpy-q.midpointJpy}
}

export function compareRoutes(quotes: readonly RouteQuote[], nowMs: number) {
  const sample=quotes[0]
  check(sample && amount(nowMs),'比較条件がありません')
  return quotes.map(q=>{
    check(q.quotedMs===sample.quotedMs && q.quotedMs<=nowMs && q.expiresMs>nowMs &&
      q.arrivalOn===sample.arrivalOn && matches(sample.destination,q.destination) &&
      q.midpointJpy===sample.midpointJpy && q.kind===sample.kind,'同一時点、受取通貨・金額、着金日で比較してください')
    return {routeId:q.routeId,...transferCost(q)}
  }).sort((a,b)=>a.costJpy-b.costJpy)
}

export type TreasuryPolicy = Readonly<{
  companyId: string; supplierId: string; accountId: string; routeId: string; fundingId: string
  revision: number; accountChanged: boolean; independentlyVerified: boolean; stopped: boolean
  remainingDailyJpy: number; fundsJpy: number; maxOutlayJpy: number; dualFromJpy: number
  allowedApprovers: readonly string[]; nowMs: number
}>
export type Approval = Readonly<{
  actor: StaffScope; mfa: boolean; reviewKey: string; approvalId: string; approvedMs: number
}>

function allocation(line: BillLine,bill: Bill,record: CheckedPayable,arrivalOn: string) {
  const {payable:p,match}=record
  check(id(p.payableId) && id(p.dealId) && id(p.orderId) && id(record.termsId) &&
    record.companyId===bill.companyId && p.supplierId===bill.supplierId && p.invoiceId===bill.invoiceId &&
    p.state==='approved' && p.orderId===line.orderId && p.dealId===line.dealId &&
    amount(p.revision,1) && p.revision===line.revision && p.amount.currency===bill.total.currency &&
    p.amount.minor===line.minor && amount(line.minor,1) && id(line.unit) && line.unit===record.unit &&
    amount(line.units,1) && record.units===line.units && isoDay(p.dueOn) && arrivalOn<=p.dueOn,
  '発注、納期、債務の版と請求明細が一致しません')
  check((match.kind==='deposit' && match.termsApproved===true) ||
    (match.kind==='goods' && match.inspected===true && id(match.receiptId) &&
      match.qualityApproved===true && id(match.qualityId)) ||
    (match.kind==='freight' && match.measured===true && match.chargeMinor===line.minor),
  '前払条件、検収・品質承認または実測運賃を確認してください')
  return [p.payableId,p.revision,p.dealId,p.orderId,p.dueOn,record.termsId,line.minor,line.units,line.unit,
    match.kind,match.kind==='goods'?[match.receiptId,match.qualityId]:null]
}

export type TransferDraft = Readonly<{
  requestId: string; bill: Bill; quote: RouteQuote; payables: readonly CheckedPayable[]
}>

// Re-evaluate from the current trusted policy and documents immediately before a
// decision. The review key is an equality check, never an authorization token.
export function reviewTransfer(actor: StaffScope, draft: TransferDraft, policy: TreasuryPolicy) {
  admin(actor)
  const {bill:b,quote:q,payables}=draft
  const {outlayJpy,debitJpy,costJpy}=transferCost(q)
  check([draft.requestId,b.companyId,b.supplierId,b.invoiceId,b.creatorId,b.originalId,b.digest,b.accountId,
    policy.fundingId].every(id) && /^[a-f0-9]{64}$/.test(b.digest) && amount(b.version,1) && isoDay(b.receivedOn) && money(b.total) &&
    b.companyId===policy.companyId && b.supplierId===policy.supplierId &&
    b.accountId===policy.accountId && policy.independentlyVerified===true &&
    matches(b.total,q.destination) && q.routeId===policy.routeId,'法人・請求原本と確認済み送金先を照合してください')
  check(amount(policy.nowMs) && Number.isFinite(new Date(policy.nowMs).getTime()),'判定日を確認してください')
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'})
    .format(policy.nowMs)
  check(q.quotedMs<=policy.nowMs && q.expiresMs>policy.nowMs &&
    b.receivedOn<=today && today<=q.arrivalOn,'見積期限と受領・着金日を確認してください')
  check(amount(policy.revision,1) && policy.stopped===false && typeof policy.accountChanged==='boolean' && amount(policy.dualFromJpy,1) &&
    [policy.remainingDailyJpy,policy.fundsJpy,policy.maxOutlayJpy].every(n=>amount(n,outlayJpy)),
  '送金停止、残高、日次上限または為替許容額を確認してください')
  const records=new Map(payables.map(p=>[p.payable.payableId,p]))
  check(payables.length>0 && records.size===payables.length && b.lines.length===records.size,
    '債務の重複または配賦漏れがあります')
  let sum=0
  const lines=b.lines.map(line=>{
    const row=records.get(line.payableId)
    check(row,'該当する債務がないか、同じ明細が重複しています')
    records.delete(line.payableId)
    sum+=line.minor
    return allocation(line,b,row,q.arrivalOn)
  })
  check(sum===b.total.minor,'請求合計と配賦額が一致しません')
  const required=policy.accountChanged || outlayJpy>=policy.dualFromJpy ? 2 : 1
  const reviewKey=JSON.stringify([draft.requestId,b.companyId,b.supplierId,b.invoiceId,b.version,b.originalId,b.digest,
    b.receivedOn,b.accountId,b.creatorId,b.total.currency,b.total.minor,lines,policy.fundingId,policy.maxOutlayJpy,
    policy.revision,policy.dualFromJpy,policy.accountChanged,required,q.kind,q.routeId,q.quoteId,q.arrivalOn,q.quotedMs,q.expiresMs,q.principalJpy,
    q.feeJpy,q.intermediaryJpy,q.recipientJpy,q.fixedAllocationJpy,q.midpointJpy])
  return {reviewKey,required,outlayJpy,debitJpy,costJpy,reviewedOn:today}
}

export type TransferIntent = Readonly<{
  requestId: string; companyId: string; supplierId: string; invoiceId: string; payableIds: readonly string[]
  reviewKey: string; destination: Money; routeId: string; accountId: string; kind: RouteQuote['kind']
  fundingId: string; outlayJpy: number; debitJpy: number; originalDigest: string; approvedOn: string; arrivalOn: string
}>
export type PriorAttempt = Readonly<{
  instruction: TransferIntent; evidence: TransferEvidence
}>

export function authorizeTransfer(actor: StaffScope, draft: TransferDraft, policy: TreasuryPolicy,
  approvals: readonly Approval[], prior: readonly PriorAttempt[]): TransferIntent {
  const {reviewKey,required,outlayJpy,debitJpy,reviewedOn}=reviewTransfer(actor,draft,policy)
  const {requestId,bill,quote}=draft
  const payableIds=bill.lines.map(l=>l.payableId)
  const evidenceIds=new Set<string>()
  for(const a of approvals) {
    admin(a.actor)
    check(id(a.approvalId) && !evidenceIds.has(a.approvalId) &&
      amount(a.approvedMs,quote.quotedMs) && a.approvedMs<=policy.nowMs &&
      a.mfa===true && a.actor.actorId!==bill.creatorId &&
      policy.allowedApprovers.includes(a.actor.actorId) && a.reviewKey===reviewKey,
    '対象・担当・承認日時・確認方法が変更されています。再承認してください')
    evidenceIds.add(a.approvalId)
  }
  check(new Set(approvals.map(a=>a.actor.actorId)).size>=required,'独立した支払承認が不足しています')
  // This is a pure decision over authoritative history. Even an apparent failure
  // requires review. A different bank, request ID or revision cannot unlock it.
  for (const {instruction:i,evidence} of prior) {
    check(i.requestId===evidence.requestId && matches(i.destination,evidence.amount),'処理履歴の依頼番号と金額を照合してください')
    check(i.requestId!==requestId && evidence.requestId!==requestId &&
      !(i.companyId===bill.companyId && (i.originalDigest===bill.digest || (i.invoiceId===bill.invoiceId && i.supplierId===bill.supplierId) ||
        i.payableIds.some(p=>payableIds.includes(p)))),'処理履歴があります。別経路に切り替えず結果を照合してください')
  }
  return {requestId,companyId:bill.companyId,supplierId:bill.supplierId,invoiceId:bill.invoiceId,
    fundingId:policy.fundingId,outlayJpy,debitJpy,originalDigest:bill.digest,approvedOn:reviewedOn,arrivalOn:quote.arrivalOn,
    payableIds,reviewKey,destination:{...quote.destination},routeId:quote.routeId,accountId:bill.accountId,kind:quote.kind}
}

export type TransferFact = TransferEvidence & Readonly<{
  companyId: string; accountId: string; routeId: string; verified: boolean; revision: number
  returnedMinor: number
}>
export type PayoutReceipt = Readonly<{
  reference: string; statementId: string; recipientReceiptId: string; reviewer: StaffScope
  fundingId: string; bankDebitJpy: number; companyId: string; accountId: string; received: Money; receivedOn: string
}>
export interface PayoutAdapter {
  kind: RouteQuote['kind']
  // Read-back only. No method here may submit payments.
  current(requestId: string): TransferFact | null
}
export function mockPayout(kind: RouteQuote['kind'], fact: TransferFact | null): PayoutAdapter {
  return {kind,current:requestId=>fact?.requestId===requestId ? fact : null}
}

export function reconcileTransfer(intent: TransferIntent, adapter: PayoutAdapter,
  notices: readonly TransferFact[], proof: PayoutReceipt | null, previous?: TransferFact):
  'review'|'accepted'|'pending'|'awaiting-receipt'|'reconciled' {
  const current=adapter.current(intent.requestId)
  const aligned=(f: TransferFact)=>f.verified===true && amount(f.revision,1) &&
    f.companyId===intent.companyId && f.routeId===intent.routeId && f.requestId===intent.requestId &&
    f.accountId===intent.accountId && f.returnedMinor===0 && matches(f.amount,intent.destination) && id(f.reference)
  if(!current || !aligned(current) || adapter.kind!==intent.kind ||
    (current.state!=='accepted' && current.state!=='pending' && current.state!=='settled')) return 'review'
  const seen=new Map<number,string>()
  for(const fact of notices) {
    if(!aligned(fact) || fact.reference!==current.reference || fact.revision>current.revision ||
      !['accepted','pending','settled'].includes(fact.state) ||
      (fact.state==='settled' && current.state!=='settled') ||
      (seen.has(fact.revision) && seen.get(fact.revision)!==fact.state)) return 'review'
    seen.set(fact.revision,fact.state)
  }
  // Require a fresh matching notice before considering any durable observation.
  if(seen.get(current.revision)!==current.state) return 'review'
  if(previous){
    if(!aligned(previous) || previous.reference!==current.reference || previous.revision>current.revision ||
      (seen.has(previous.revision) && seen.get(previous.revision)!==previous.state)) return 'review'
    seen.set(previous.revision,previous.state)
  }
  const stages=['accepted','pending','settled']
  let highest=0
  for(const [,state] of [...seen].sort(([a],[b])=>a-b)){
    const rank=stages.indexOf(state)
    if(rank<highest)return 'review'
    highest=rank
  }
  if(current.state!=='settled') return proof ? 'review' : current.state
  if(!proof) return 'awaiting-receipt'
  return proof.reference===current.reference && id(proof.statementId) && id(proof.recipientReceiptId) &&
    proof.reviewer?.role==='admin' && id(proof.reviewer.actorId) && proof.companyId===intent.companyId &&
    proof.fundingId===intent.fundingId && proof.accountId===intent.accountId &&
    proof.bankDebitJpy===intent.debitJpy && matches(proof.received,intent.destination) &&
    isoDay(proof.receivedOn) && intent.approvedOn<=proof.receivedOn && proof.receivedOn<=intent.arrivalOn ? 'reconciled' : 'review'
}
