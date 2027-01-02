import { createHash } from 'node:crypto'
import { requireAgreement, type ApprovedOrder, type OrderRef } from '../contracts/operations'
import type { OperationsPort, StaffScope } from '../contracts/work'
import { admin, amount, check, id } from './check'
import { accountingReview, type Mapping, type MoneyForward, type Source, type Synchronization } from './accounting'
import { authorizeTransfer, reconcileTransfer, reviewTransfer, type Approval, type PayoutAdapter,
  type PayoutReceipt, type PriorAttempt, type TransferDraft, type TransferFact, type TransferIntent,
  type TreasuryPolicy } from './treasury'

// The caller supplies an opaque request ID, never a price, a bank account, an
// approval or a role. These reads belong to the trusted, synthetic adapter.
// One supplier invoice for one BAO deal, possibly with several purchase orders.
export interface SettlementReader extends Pick<OperationsPort, 'agreement' | 'payable' | 'transfer'> {
  documents(actor: StaffScope, requestId: string): Promise<{
    draft: TransferDraft; ref: OrderRef; bytes: Uint8Array; prior: readonly PriorAttempt[]
  } | null>
  policy(actor: StaffScope, companyId: string, supplierId: string): Promise<TreasuryPolicy | null>
}

export type SettlementRecord = Readonly<{
  intent: TransferIntent; order: ApprovedOrder; bill: TransferDraft['bill']; quote: TransferDraft['quote']
  policyRevision: number; approvals: readonly Approval[]; operatorId: string
}>

async function inspect(actor: StaffScope, requestId: string, reader: SettlementReader) {
  admin(actor)
  check(id(requestId),'模擬受付番号を確認してください')
  const file=await reader.documents(actor,requestId)
  check(file && file.draft.requestId===requestId,'請求原本と対象の案件を読み直してください')
  const {draft,ref,bytes,prior}=structuredClone(file)
  const {bill}=draft
  check(bytes instanceof Uint8Array && bytes.length>0 &&
    createHash('sha256').update(bytes).digest('hex')===bill.digest,'請求原本が一致しません')
  const order=requireAgreement(await reader.agreement(actor,ref),ref,'synthetic')
  check(!await reader.transfer(actor,requestId),'既存の支払受付を照合してください')
  const payables=await Promise.all(draft.payables.map(async row=>{
    const {payableId,revision}=row.payable
    const live=await reader.payable(actor,payableId,revision)
    check(live && live.payableId===payableId && live.revision===revision && live.dealId===order.dealId,
      '案件、発注、債務の最新版を確認してください')
    return {...row,payable:live}
  }))
  const policy=await reader.policy(actor,bill.companyId,bill.supplierId)
  check(policy,'この法人と仕入先の承認規則を確認してください')
  const current={...draft,payables}
  const review=reviewTransfer(actor,current,policy)
  const binding=settlementBinding(review.reviewKey,order)
  return {current,order,policy,review,binding,bytes,prior}
}

// Compare archived decisions and current reads against the same order terms.
export function settlementBinding(reviewKey:string,order:ApprovedOrder){
  const i=order.invoice,t=i.payment_conditions
  return JSON.stringify([reviewKey,order.clientId,order.dealId,order.agreementId,order.seq,
    order.offerId,order.round,i.subtotal_jpy,i.tax_rate,i.tax_jpy,i.total_jpy,
    t.mode,t.balance_due,t.upfront_jpy,t.shipment_required_jpy])
}

// Apply the same signer, separation, MFA and timing rules to a retained
// decision as to a reservation. Reconstructing an intent never submits it.
export function checkedSettlementDecision(actor:StaffScope,current:TransferDraft,order:ApprovedOrder,
  policy:TreasuryPolicy,approvals:readonly Approval[],prior:readonly PriorAttempt[]){
  const {reviewKey,required}=reviewTransfer(actor,current,policy)
  const binding=settlementBinding(reviewKey,order)
  const checked=approvals.map(a=>{
    check(a.reviewKey===binding,'承認対象の契約または支払条件が変わりました。送金条件を再承認してください')
    return {...a,reviewKey}
  })
  return {required,intent:authorizeTransfer(actor,current,policy,checked,prior)}
}

export function checkedSettlementIntent(...args:Parameters<typeof checkedSettlementDecision>){
  return checkedSettlementDecision(...args).intent
}

export async function reviewSettlement(actor: StaffScope, requestId: string, reader: SettlementReader) {
  const {review,binding}=await inspect(actor,requestId,reader)
  return {...review,reviewKey:binding}
}

// No payout API. Reserve the entire immutable bundle in a single transaction
// before observing the result. A lost reply permits read-back only.
export interface ExerciseStore {
  reserve(record: SettlementRecord, original: Uint8Array): Promise<'new' | 'existing'>
}
export async function reserveSettlement(actor: StaffScope, requestId: string, reader: SettlementReader & {
  approvals(actor: StaffScope, requestId: string): Promise<readonly Approval[]>
}, store: ExerciseStore) {
  admin(actor)
  check(id(requestId),'受付番号を確認してください')
  const approvals=[...structuredClone(await reader.approvals(actor,requestId))]
    .sort((a,b)=>a.approvalId<b.approvalId?-1:a.approvalId>b.approvalId?1:0)
  const {current,order,policy,bytes,prior}=await inspect(actor,requestId,reader)
  const intent=checkedSettlementIntent(actor,current,order,policy,approvals,prior)
  const state=await store.reserve({intent,order,bill:current.bill,quote:current.quote,
    policyRevision:policy.revision,approvals,operatorId:actor.actorId},bytes)
  return {state,requestId,next:'reconcile' as const}
}

export type VerifiedPayout = Readonly<{fact:TransferFact; receipt:PayoutReceipt|null}>

type Evidence = Readonly<{
  route: PayoutAdapter; notices: readonly TransferFact[]; receipt: PayoutReceipt | null
}>

// Read the archived decision, never a newer supplier invoice. No monthly
// allocation is added to actual bank fees, no made-up carrying value for FX.
export function reviewSettlementResult(actor: StaffScope, record: SettlementRecord, evidence: Evidence,
  accounting: {mapping: Mapping; carryingJpy: number; mf: MoneyForward; prior: readonly Synchronization[]},
  previous?:VerifiedPayout) {
  admin(actor)
  const {intent,order,bill,quote}=record
  requireAgreement(order,order,'synthetic')
  // Read the provider once. Keep the last verified result across inconclusive
  // observations. A prior receipt cannot be silently replaced or withdrawn.
  const fact=structuredClone(evidence.route.current(intent.requestId))
  const {notices,receipt}=structuredClone({notices:evidence.notices,receipt:evidence.receipt})
  const route={kind:evidence.route.kind,current:()=>fact}
  const state=reconcileTransfer(intent,route,notices,receipt,previous?.fact)
  const saved=previous?.receipt
  if(!fact || state==='review' || (saved && (!receipt || state!=='reconciled' ||
    saved.receivedOn!==receipt.receivedOn || saved.statementId!==receipt.statementId ||
    saved.recipientReceiptId!==receipt.recipientReceiptId || saved.reviewer.actorId!==receipt.reviewer.actorId)))
    return {state:'review'} as const
  if(state!=='reconciled') return {state,fact,receipt:null} as const
  check(receipt,'出金明細と受取証跡を確認してください')
  const {mapping,carryingJpy,mf,prior}=accounting
  check(amount(carryingJpy,1),'請求時の円換算額を確認してください')
  const row:Source={
    companyId:intent.companyId,kind:'supplier-settlement',sourceId:intent.requestId,revision:1,
    partyId:intent.supplierId,dealId:order.dealId,originalId:bill.originalId,postedOn:receipt.receivedOn,
    bankReference:receipt.statementId,amount:intent.destination,carryingJpy,settledJpy:quote.principalJpy,
    feeJpy:intent.debitJpy-quote.principalJpy,state:'reconciled',action:'propose',replaces:null,
  }
  return {state,fact,receipt,journal:accountingReview(actor,row,mapping,mf,prior)} as const
}
