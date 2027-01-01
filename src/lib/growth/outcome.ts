import { canonicalId } from './lead'
import { stableRecord } from './archive'
import { commissionPreview, type LinkedDeal, type Term } from '../leads/lead'
import { requireAgreement, type ApprovedOrder, type OrderRef } from '../contracts/operations'
import type { LeadRef, OperationsPort, PartnerScope, StaffScope } from '../contracts/work'

type Allocation = Readonly<{
  partnerId:string; actorId:string; contractId:string; active:boolean
  term:Term; termRevision:number; eligibleJpy:number
  // Existing receipt and payable evidence, never a request to pay.
  confirmationId?:string; scheduleId?:string; receiptId?:string; recordedJpy?:number
}>
// Immutable projection of sales_lead_cases, its lead and the agreed order.
// A cancellation is a later event. Keep the original attribution for reconciliation.
type Attribution = Pick<LinkedDeal,'deal_id'|'term_revision'|'agreed'|'archived'|'mismatched'|'missing_evidence'|'referral_check'> &
  {lead_id:string; lead_version:number; client_id:string; agreement_id:string; seq:number}
// Cancelling a candidate also clears both columns of sales_lead_cases.
// A staff-side reconciliation is needed even when the final fee is zero.
// Keep the full reviewed terms. A rate and revision alone would also accept
// a substituted partner, repeat-order clause or cancellation rule.
type VerifiedShare = Readonly<Pick<Allocation,'partnerId'|'actorId'|'contractId'|'eligibleJpy'> &
  {term:Readonly<Term>; confirmationId:string}>
export type ReferralReview = Readonly<{evidenceId:string; lead:LeadRef; ref:OrderRef} &
  ({kind:'none'}|{kind:'allocated'; reviewerId?:string; wonOn:string; first:boolean; returnedNetJpy:number; freightNetJpy:number
    entries:readonly VerifiedShare[]})>

// Synthetic server adapter only. #9 records the originators, not an
// independent approval or its assignment. No production source is wired.
type Reviewers=Readonly<{
  assigned:()=>Readonly<Pick<ReferralReview,'evidenceId'|'ref'|'lead'> & {
    reviewerId:string; confirmationId:string; termRevision:number; active:boolean
  }>|null
  current:()=>StaffScope|null
}>

// A server-side reader attached to the result, never a field accepted from a
// client. Capture the original once, and read the current approval separately
// on every projection. Retired evidence IDs cannot be reinstated.
export class ReferralAuthority {
  readonly #original:string
  readonly #current:()=>ReferralReview|null
  #retired=false
  #unassigned=false
  readonly #reviewers?:Reviewers
  constructor(original:ReferralReview,current:()=>ReferralReview|null,reviewers?:Reviewers){
    this.#original=stableRecord(original)
    this.#current=current
    if(reviewers)this.#reviewers={assigned:reviewers.assigned,current:reviewers.current}
    Object.freeze(this)
  }
  // An assignment change prevents disclosure under this approval, without
  // rewriting the historical outcome or granting a role to any participant.
  assignedReviewer(review:ReferralReview|undefined){
    if(this.#unassigned||this.#retired||!this.#reviewers||review?.kind!=='allocated'||
      !review.reviewerId||!canonicalId(review.reviewerId)||stableRecord(review)!==this.#original||
      !Array.isArray(review.entries)||review.entries.length!==1)return false
    const [entry]=review.entries
    if(!entry?.term||entry.actorId===review.reviewerId)return false
    const assignment=this.#reviewers.assigned()
    const staff=this.#reviewers.current()
    if(assignment?.active!==true||assignment.reviewerId!==review.reviewerId||
      assignment.evidenceId!==review.evidenceId||assignment.confirmationId!==entry.confirmationId||
      assignment.termRevision!==entry.term.revision||stableRecord(assignment.ref)!==stableRecord(review.ref)||
      stableRecord(assignment.lead)!==stableRecord(review.lead)||staff?.role!=='admin'||staff.actorId!==review.reviewerId)
      this.#unassigned=true
    return !this.#unassigned
  }
  // Matching the historical decision is sufficient for a terms comparison.
  // It cannot, by itself, authorize an assigned allocation or its reuse.
  matchesReview(review:ReferralReview|undefined){
    if(this.#retired)return false
    if(stableRecord(this.#current())!==this.#original)this.#retired=true
    return !this.#retired && !!review && stableRecord(review)===this.#original
  }
  confirms(review:ReferralReview|undefined){
    if(!this.matchesReview(review)||!review)return false
    // Standalone historical examples have neither an assignment reader nor
    // a named reviewer. A decision with either must recheck both after the
    // current decision read, including on redisplay and campaign accounting.
    if(!this.#reviewers&&!('reviewerId' in review))return true
    return this.assignedReviewer(review)
  }
}
export type Outcome = Readonly<{
  link:Readonly<Attribution>; referralReview?:ReferralReview; referralAuthority?:ReferralAuthority
  lead:LeadRef; ref:OrderRef; order:ApprovedOrder; wonOn:string; first:boolean
  state:'open'|'recognized'|'cancelled'; bookedJpy:number|null; costJpy:number|null
  returnedNetJpy:number; freightNetJpy:number; allocations:readonly Allocation[]
}>

function referralStatus({ref,lead,link,allocations,referralReview:review,referralAuthority,wonOn,first,state,returnedNetJpy,freightNetJpy}:Outcome){
  if(!(referralAuthority instanceof ReferralAuthority)||!referralAuthority.confirms(review)||
      !review||!canonicalId(review.evidenceId)||
      !(['clientId','dealId','agreementId','seq'] as const).every(k=>review.ref?.[k]===ref[k])||
      !(['clientId','leadId','contactId','version'] as const).every(k=>review.lead?.[k]===lead[k]))return 'unresolved'
  if(review.kind==='none' && !('entries' in review) && !allocations.length && link.term_revision===null && link.referral_check===null)
    return 'none'
  if(review.kind!=='allocated'||!allocations.length||link.referral_check!=='verify'||
      review.wonOn!==wonOn||review.first!==first||review.freightNetJpy!==freightNetJpy||
      (state!=='cancelled' && review.returnedNetJpy!==returnedNetJpy)||
      !Array.isArray(review.entries)||review.entries.length!==allocations.length)return 'unresolved'
  const complete=allocations.every(a=>review.entries.some(row=>row?.partnerId===a.partnerId&&
    row.actorId===a.actorId&&row.contractId===a.contractId&&row.confirmationId===a.confirmationId&&
    canonicalId(row.confirmationId)&&row.eligibleJpy===a.eligibleJpy&&stableRecord(row.term)===stableRecord(a.term)))
  return complete?'allocated':'unresolved'
}

function yen(n:number) {
  if (!Number.isSafeInteger(n) || n<0)throw Error('金額を確認してください')
  return n
}
function day(key:string) {
  if(typeof key!=='string' || key.startsWith('0000'))return false
  const at=new Date(key+'T00:00:00Z')
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0,10)===key
}

// Historical projections have no implicit clock. Current advice must use
// the reviewer's business day before returning any amount, even a held one.
export function requireRecordedSale(facts:Outcome,asOf:string) {
  if(!day(asOf) || !day(facts.wonOn) || facts.wonOn>asOf)
    throw Error('成約日と判定日を照合できません。集客の実績と提案を保留します')
}

function allocationState(entry:Allocation, cancelled:boolean) {
  const {eligibleJpy,term,recordedJpy}=entry
  const base=cancelled?0:yen(eligibleJpy)
  const amount=commissionPreview(String(base),term.rate_bps)
  if (amount===null || !term.partner?.trim() || !term.exclusions?.trim() || !Number.isFinite(Date.parse(term.created_at)) ||
      !term.evidence?.trim() || !term.earned_when?.trim() || !term.cancelled_when?.trim() ||
      !term.payment_terms?.trim() || !Number.isSafeInteger(term.revision) || term.revision<1 ||
      term.tax_basis!=='excluding' || term.freight_basis!=='excluding')
    throw Error('紹介条件と対象額を担当者が確認してください')
  const exact=BigInt(base)*BigInt(term.rate_bps)
  const whole=exact%BigInt(10000)===BigInt(0) ? Number(exact/BigInt(10000)) : null
  // No guessing the contractual rounding rule. Cancellation after payment
  // calls for a reconciliation, never a second transfer or silent deletion.
  if ((entry.scheduleId&&!entry.confirmationId) || (entry.receiptId&&!entry.scheduleId) ||
      (entry.receiptId!==undefined)!==(recordedJpy!==undefined))throw Error('報酬の証拠が不足しています')
  const state = recordedJpy!==undefined
    ? (yen(recordedJpy)!==whole || cancelled ? 'adjust' : 'paid')
    : cancelled ? 'cancelled' : whole===null ? 'review'
    : entry.scheduleId ? 'scheduled' : entry.confirmationId ? 'confirmed':'estimated'
  const identity={recordedJpy,partnerId:entry.partnerId,actorId:entry.actorId,contractId:entry.contractId,
    active:entry.active,revision:term.revision}
  if(entry.active!==true)
    return {...identity,state:recordedJpy===undefined?'review':'adjust',amount:'要確認',whole:null} as const
  return {...identity,state,amount,whole} as const
}

// Only the server's Operations reader can supply a recorded projection. A
// second copy of the same claim, including a deserialized one, is insufficient.
const recorded=new WeakMap<ApprovedOrder,{stamp:string;invalidated:AbortSignal}>()
export async function readRecordedOrder(reader:Pick<OperationsPort,'agreement'>,actor:StaffScope,ref:OrderRef,
  invalidated:AbortSignal){
  if(typeof window!=='undefined'||actor.role!=='sales'||!canonicalId(actor.actorId)||
     !(invalidated instanceof AbortSignal)||invalidated.aborted)
    throw Error('受注の担当者を確認してください')
  const key=structuredClone(ref)
  const source=await reader.agreement({...actor},structuredClone(key))
  const original=structuredClone(requireAgreement(source,key,'record'))
  recorded.set(original,{stamp:stableRecord(original),invalidated})
  return original
}

/** A single current projection over authoritative evidence. Never append a new
 * commission on a retry, count GMV as revenue, or treat missing cost as zero. */
function calculateOutcome(lead:LeadRef, facts:Outcome,original?:ApprovedOrder) {
  const {link,ref,order,state,bookedJpy,costJpy}=facts
  if (!link || ![lead.clientId,lead.leadId,lead.contactId,ref.dealId,ref.agreementId].every(id=>canonicalId(id)) ||
      !Number.isSafeInteger(lead.version) || lead.version<1 || link.lead_id!==lead.leadId || link.lead_version!==lead.version ||
      link.client_id!==lead.clientId || link.deal_id!==ref.dealId || link.agreement_id!==ref.agreementId ||
      link.seq!==ref.seq || link.agreed!==true || link.mismatched!==false || link.missing_evidence!==false ||
      link.archived!==false || (facts.allocations.length && link.referral_check!=='verify') ||
      ref.clientId!==lead.clientId || !(['leadId','clientId','contactId','version'] as const).every(k=>
      lead[k]===facts.lead[k]) ||
      !day(facts.wonOn) || typeof facts.first!=='boolean' || !['open','recognized','cancelled'].includes(state))
    throw Error('商談と受注の関連付けを確認してください')
  // Live channel reads supply an independently reloaded Operations order.
  // A record-shaped claim on its own cannot enter a synthetic projection.
  if(original!==undefined){
    const proof=recorded.get(original)
    if(!proof||proof.invalidated.aborted||proof.stamp!==stableRecord(original)||proof.stamp!==stableRecord(order))
      throw Error('受注と承認原本が一致しません')
  }
  const {invoice}=requireAgreement(order,ref,original===undefined?'synthetic':'record')
  const remaining=invoice.subtotal_jpy-yen(facts.returnedNetJpy)
  const eligible=(state==='cancelled'?invoice.subtotal_jpy:remaining)-yen(facts.freightNetJpy)
  if (costJpy!==null) yen(costJpy)
  if (remaining<0 || eligible<0 || (state==='recognized' && (bookedJpy===null || yen(bookedJpy)>remaining)) ||
      (state!=='recognized' && bookedJpy!==null))
    throw Error('会計上の売上・返品・対象額を照合してください')
  const shares=allocationStates(facts,eligible)
  const grossProfitJpy=bookedJpy===null||costJpy===null ? null : bookedJpy-costJpy
  const status=referralStatus(facts)
  return {agreementId:ref.agreementId,orderedGrossJpy:invoice.total_jpy,referralStatus:status,
    activeNetJpy:state==='cancelled'?0:remaining,bookedJpy,grossProfitJpy,shares:status==='allocated'?shares:[]}
}

// The CRM marker selects one term. Only an independent, order-specific
// split review may bind the other contracts to their own revisions.
function allocationStates(facts:Outcome,eligible:number,primary?:string){
  const {state}=facts
  const partners=new Set<string>(), proofs=new Set<string>()
  if(facts.referralReview)proofs.add(facts.referralReview.evidenceId)
  let unused=eligible
  // Visit every expected row. A missing allocation cannot count as a fully
  // verified split or reach the partner's restricted view.
  return Array.from(facts.allocations,row=>{
    if (!row?.term) throw Error('紹介の配分と条件に欠落があります')
    const {term}=row
    if (![row.partnerId,row.actorId,row.contractId].every(v=>canonicalId(v)) || partners.has(row.partnerId) ||
        proofs.has(row.contractId) || row.termRevision!==term.revision ||
        ((primary===undefined||primary===row.contractId)&&facts.link.term_revision!==row.termRevision) ||
        !day(term.starts_on)||!day(term.ends_on) ||
        term.starts_on>facts.wonOn || term.ends_on<facts.wonOn ||
        !(term.coverage==='including_repeats' || (term.coverage==='first' && facts.first===true)))
      throw Error('紹介の重複・対象期間・条件版を照合してください')
    partners.add(row.partnerId)
    for (const id of [row.contractId,row.confirmationId,row.scheduleId,row.receiptId]) {
      if (id===undefined) continue
      if (!canonicalId(id)||proofs.has(id))throw Error('紹介の証拠を二重に使用できません')
      proofs.add(id)
    }
    unused-=yen(row.eligibleJpy)
    if (unused<0)throw Error('帰属額が注文の対象額を超えています')
    return allocationState(row,state==='cancelled')
  })
}

// Staff comparison only. This does not create a partner-facing projection
// or override the single-term CRM path used by projectOutcome.
export function comparePartnerStages(facts:Outcome,original:ApprovedOrder,primary:string){
  if(!original||facts.state!=='recognized'||!canonicalId(primary)||
    facts.link.referral_check!=='verify'||facts.allocations.filter(a=>a.contractId===primary).length!==1)
    throw Error('配分の対象と契約版を照合してください')
  const sale=calculateOutcome(facts.lead,{...facts,allocations:[],referralReview:undefined,
    referralAuthority:undefined},original)
  return allocationStates(facts,sale.activeNetJpy-facts.freightNetJpy,primary)
    .map(({state,whole})=>({state,whole}))
}

// A copied report is not permission to disclose a fee. Retain only a private
// reader on live staff projections, and recheck the source on each disclosure.
const partnerReaders=new WeakMap<object,()=>ReturnType<typeof calculateOutcome>|null>()
export function projectOutcome(lead:LeadRef,facts:Outcome,original?:ApprovedOrder){
  // Different confirmations can yield the same amount and status. A
  // historical result is bound to its evidence, not to the visible amount.
  const authority=facts.referralAuthority
  const stamp=stableRecord([lead,facts,original])
  const result=calculateOutcome(lead,facts,original)
  if(result.referralStatus==='allocated'){
    const same=()=>authority===facts.referralAuthority&&stamp===stableRecord([lead,facts,original])
    partnerReaders.set(result,()=>{
      if(!same()||(original&&!authority?.assignedReviewer(facts.referralReview)))return null
      const current=calculateOutcome(lead,facts,original)
      return same()?current:null
    })
  }
  return result
}

// In an eventual adapter the server supplies both current assignment and scope.
// Only a partner's own approved projection may leave that boundary.
export function partnerShare(scope:PartnerScope, result:ReturnType<typeof projectOutcome>) {
  if(scope.role!=='partner'||result.referralStatus!=='allocated')return null
  let current
  try{current=partnerReaders.get(result)?.()}
  catch{partnerReaders.delete(result);return null}
  if(!current||stableRecord(current)!==stableRecord(result)){
    partnerReaders.delete(result)
    return null
  }
  const match=current.shares.find(row=>row.active===true && row.partnerId===scope.partnerId &&
    row.actorId===scope.actorId && row.contractId===scope.contractId)
  if(!match)return null
  return {revision:match.revision,state:match.state,amount:match.amount,recordedJpy:match.recordedJpy}
}
