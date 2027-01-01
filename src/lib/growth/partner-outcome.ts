// Private reconciliation for a single signed conversion. No partner details
// or instruction to pay are part of the manager's campaign result.
import type { ApprovedOrder,OrderRef } from '../contracts/operations'
import type { LeadRef,StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import { joinCompensation } from './case-partner'
import type { Conditions } from './director'
import { requireActive } from './job-store'
import { canonicalId } from './lead'
import { compareRewards,consistentContracts,type PartnerEvidence,type PartnerReader } from './partner'
import type { SalesPartnerSource } from './partner-orders'

type Case=NonNullable<Awaited<ReturnType<PartnerReader['history']>>>['cases'][number]
type Db=NonNullable<Awaited<ReturnType<PartnerReader['ownerDb']>>>
export type PartnerRecords=Pick<SalesPartnerSource,'review'|'payments'>
// Existing expense rows may already be inside the posted cost of goods.
// The accounting statement and the signed attribution must both identify
// the same allocation. Never infer that link from an amount or row order.
type PaymentOrigin=Pick<PartnerEvidence['entries'][number]['allocation'],
  'contractId'|'confirmationId'|'scheduleId'|'receiptId'>
export type PartnerPosting=Readonly<{
  saleRevision:number;reviewRevision:number;paymentRevision:number;evidenceId:string
  entries:readonly Readonly<PaymentOrigin & {expenseId:number;basis:'inGross'|'additional'}>[]
}>

const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
const amount=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('紹介・営業支援の審査版と計上内訳を確認してください')
}

export async function readPartnerPosting(records:PartnerRecords,db:Db,owner:StaffScope,
  cases:readonly Case[],selected:Case,order:ApprovedOrder,acquisition:OrderRef,
  posted:PartnerPosting,invoiceRevision:string){
  const {outcome:sale,expenses,target}=selected
  check(sale&&expenses&&owner.role==='sales'&&sale.costJpy!==null&&sale.bookedJpy!==null&&
    consistentContracts(cases)(selected)&&canonicalId(posted.evidenceId)&&
    [posted.saleRevision,posted.reviewRevision,posted.paymentRevision].every(n=>amount(n)&&n>0))
  const pins:(()=>void)[]=[]
  const used=new Set<string>()
  const lines=new Map(expenses.map(e=>[e.id,e]))
  check(lines.size===expenses.length)
  for(const row of cases){
    if(row===selected)continue
    // A repeat may reuse the contract, never the original order's expense.
    check(!row.expenses?.some(e=>lines.has(e.id)))
    const other=row.outcome
    if(other?.referralReview)used.add(other.referralReview.evidenceId)
    for(const a of other?.allocations??[])for(const id of [a.confirmationId,a.scheduleId,a.receiptId])if(id)used.add(id)
  }
  // compareRewards reads twice, separated by the current #9 term and
  // reviewer lookup. Keep both reads live through the final observation.
  const confirm=()=>{
    for(const pin of pins)pin()
    if(sale.referralReview)check(sale.referralAuthority?.confirms(sale.referralReview))
  }
  let verified:PartnerEvidence|undefined
  const matched=await compareRewards({async compensation(actor,key){
    check(same(actor,owner)&&same(key,target))
    const review=await records.review(actor,key)
    check(review&&review.ownerId===owner.actorId&&review.revision===posted.reviewRevision&&
      review.evidenceId===posted.evidenceId&&same(review.target,target)&&
      same(review.edition,{invoiceRevision,saleRevision:posted.saleRevision}))
    const pin=(row:typeof review|NonNullable<Awaited<ReturnType<PartnerRecords['payments']>>>)=>{
      const signal=row.invalidated,stamp=stableRecord(row)
      requireActive(signal)
      pins.push(()=>{requireActive(signal);check(row.invalidated===signal&&stableRecord(row)===stamp)})
    }
    pin(review)
    const payments=await records.payments({...owner},structuredClone(target))
    check(payments&&payments.ownerId===owner.actorId&&payments.reviewRevision===posted.reviewRevision&&
      payments.revision===posted.paymentRevision)
    pin(payments)
    const data=joinCompensation(review,payments)
    check(data)
    verified=data
    return data
  }},db,owner,selected,order,acquisition,used)
  check(matched&&verified&&posted.entries.length===verified.entries.length)
  let additional=0
  for(const entry of verified.entries){
    const {contractId,confirmationId,scheduleId,receiptId}=entry.allocation
    const row=posted.entries.find(e=>e.contractId===contractId)
    check(row&&amount(row.expenseId)&&row.expenseId>0&&amount(entry.amountJpy)&&entry.stage!=='candidate')
    // A revised payment can keep its amount and ledger line. Require both
    // signed sources to name the current issued IDs, including any settlement.
    check(confirmationId!==undefined&&row.confirmationId===confirmationId&&
      row.scheduleId===scheduleId&&row.receiptId===receiptId)
    const line=lines.get(row.expenseId)
    check(line&&line.jpy===entry.amountJpy&&line.basis===row.basis&&
      (line.basis==='inGross'||line.basis==='additional'))
    lines.delete(row.expenseId)
    if(line.basis==='additional')additional+=line.jpy
  }
  const grossProfitJpy=sale.bookedJpy-sale.costJpy
  confirm()
  return {confirm,evidenceId:posted.evidenceId,
    // Only the extra portion reduces gross profit. Scheduled and settled
    // are alternative states of the same confirmed cost, never two costs.
    measured(actor:StaffScope,lead:LeadRef,c:Conditions){
      confirm()
      check(actor.role==='admin'&&actor.actorId===c.directorId&&same(lead,target.lead)&&
        c.agreementId===order.agreementId&&c.version?.trim()&&c.basis?.trim()&&
        amount(c.modelJpy)&&amount(c.paidMediaJpy))
      const acquisitionJpy=additional+c.modelJpy+c.paidMediaJpy
      const contributionJpy=grossProfitJpy-acquisitionJpy
      check(amount(acquisitionJpy)&&Number.isSafeInteger(contributionJpy))
      return {grossProfitJpy,acquisitionJpy,contributionJpy}
    }}
}
