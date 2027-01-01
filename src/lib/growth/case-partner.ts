import type { StaffScope } from '../contracts/work'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import type { CrmTarget } from './crm'
import { requireActive } from './job-store'
import { canonicalId } from './lead'
import { createPartnerDesk, type PartnerEvidence, type PartnerReader } from './partner'

type Entry=PartnerEvidence['entries'][number]
type Allocation=Omit<Entry['allocation'],'scheduleId'|'receiptId'|'recordedJpy'>
type Current=Readonly<{ownerId:string;revision:number;invalidated:AbortSignal}>
type Review=Current & Omit<PartnerEvidence,'entries'> & Readonly<{
  entries:readonly Readonly<Pick<Entry,'service'|'amountJpy'> & {allocation:Allocation}>[]
}>
type Schedule=Readonly<Pick<Allocation,'contractId'|'termRevision'|'actorId'|'partnerId'> & {
  confirmationId:string;scheduleId:string;scheduledJpy:number
  result:null|Readonly<{state:'pending'|'failed'|'cancelled'|'unknown'}|
    {state:'settled';receiptId:string;recordedJpy:number}>
}>
type Statement=Current & Pick<PartnerEvidence,'ref'|'evidenceId'> &
  Readonly<{complete:boolean;schedules:readonly Schedule[]}>

// Private, separately maintained sources. history carries the recorded claims,
// active contracts and original purchase links. Neither the signed review nor
// the payment statement may be reconstructed from those claims. Each source
// invalidates its read on a correction or withdrawal, even if later restored.
export type CasePartnerSource=Pick<PartnerReader,'ownerDb'|'agreement'|'history'> & {
  review(actor:StaffScope,target:CrmTarget):Promise<Review|null>
  payments(actor:StaffScope,target:CrmTarget):Promise<Statement|null>
}

// Match payment evidence to an independently reviewed distribution. The desk
// rechecks the CRM candidate, terms, returns, entitlement and exact amounts.
export function joinCompensation(review:Review,statement:Statement):PartnerEvidence|null{
  if(statement.complete!==true||statement.evidenceId!==review.evidenceId||
    stableRecord(statement.ref)!==stableRecord(review.ref)||!Array.isArray(statement.schedules)||
    !Array.isArray(review.entries))return null
  const remaining=new Map(statement.schedules.map(row=>[row.contractId,row]))
  if(remaining.size!==statement.schedules.length)return null
  const entries:Entry[]=[]
  for(const {allocation,service,amountJpy} of review.entries){
    if(!allocation||'scheduleId' in allocation||'receiptId' in allocation||'recordedJpy' in allocation)return null
    const row=remaining.get(allocation.contractId)
    if(!row){
      entries.push({allocation,service,amountJpy,stage:allocation.confirmationId===undefined?'candidate':'confirmed'})
      continue
    }
    remaining.delete(allocation.contractId)
    if(!canonicalId(row.scheduleId)||!canonicalId(row.confirmationId)||row.confirmationId!==allocation.confirmationId||
      row.termRevision!==allocation.termRevision||row.actorId!==allocation.actorId||row.partnerId!==allocation.partnerId||
      row.scheduledJpy!==amountJpy)return null
    const {scheduleId,result}=row
    if(result===null)entries.push({service,amountJpy,stage:'scheduled',allocation:{...allocation,scheduleId}})
    else if(result?.state==='settled'&&canonicalId(result.receiptId))
      entries.push({service,amountJpy,stage:'paid',allocation:{...allocation,scheduleId,
        receiptId:result.receiptId,recordedJpy:result.recordedJpy}})
    else return null
  }
  if(remaining.size)return null
  const {target,ref,acquisition,first,wonOn,returnedNetJpy,freightNetJpy,bookedJpy,
    evidenceId,candidateId,primaryContractId,reviewerId,assignment}=review
  return {target,ref,acquisition,first,wonOn,returnedNetJpy,freightNetJpy,bookedJpy,
    evidenceId,candidateId,primaryContractId,reviewerId,assignment,entries}
}

// Bind on the server. Only the selected deal ID is supplied by the caller.
export function createCasePartner(source:CasePartnerSource,identify=staffForLeads){
  return async function read(dealId:string){
    const changes:AbortSignal[]=[]
    const versions=new Map<string,string>()
    function current(row:Current|null,owner:string,key:string){
      if(!row||row.ownerId!==owner||!Number.isSafeInteger(row.revision)||row.revision<1)return false
      requireActive(row.invalidated)
      changes.push(row.invalidated)
      const stamp=stableRecord(row)
      if(versions.has(key)&&versions.get(key)!==stamp)return false
      versions.set(key,stamp)
      return true
    }
    const desk=createPartnerDesk({
      ownerDb:id=>source.ownerDb(id),
      agreement:(scope,ref)=>source.agreement(scope,ref),
      history:(actor,target)=>source.history(actor,target),
      async compensation(actor,target){
        const {actorId}=actor
        const review=await source.review({...actor},structuredClone(target))
        if(!review||!current(review,actorId,'review:'+target.dealId)||
          stableRecord(review.target)!==stableRecord(target)||review.ref.dealId!==target.dealId||
          review.ref.clientId!==target.lead.clientId)return null
        const statement=await source.payments({...actor},structuredClone(target))
        if(!statement||!current(statement,actorId,'payments:'+target.dealId))return null
        return joinCompensation(review,statement)
      },
    },identify)
    const result=await desk(dealId)
    // An earlier order may have changed while later contracts were read.
    if(changes.some(signal=>signal.aborted))
      return {status:'hold',canPay:false,canContact:false,canOrder:false,next:'報酬と支払記録の変更を確認'} as const
    return result
  }
}
