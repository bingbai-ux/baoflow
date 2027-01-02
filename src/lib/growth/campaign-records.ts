// Server only. A report is an observation of an adopted edition, never
// an instruction to contact a prospect, post an advert or buy media.
import type { OrderRef } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import type { CaseCreativeStore } from './case-creative'
import type { CaseOutcomeReader } from './case-outcome'
import type { Placement, PlacementCheck } from './creative-approval'
import type { CrmTarget } from './crm'
import { requireActive } from './job-store'
import type { CampaignReceipt } from './marketing'
import type { SalesQuota } from './sales-quota'

type Assignment=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
type Adoption=Readonly<{
  directorId:string;ownerId:string;dealId:string;medium:string;campaignId:string;revision:number
  requestId:string;draftRevision:number;adoptedVersion:number;adoptedSeal:string
}>
type Execution=Adoption&Readonly<{
  evidenceId:string;mediaRevision:number;executedAt:number;observedAt:number
  // Legacy observations do not establish which grant governed a placement.
  placement?:Placement
}>
type Usage=Readonly<{
  adoption:Adoption;invalidated:AbortSignal;entries:readonly Pick<SalesQuota,'expense'|'appliedTo'>[]
  allocation:Readonly<{execution:Execution;ref:OrderRef;costRevision:number}>|null
}>
type Entry=Readonly<{execution:Execution;invalidated:AbortSignal}>
type Metrics=Pick<CaseCreativeStore,'report'|'measurement'|'accounting'>

// Each reader resolves its own unique CURRENT record, including the
// execution it covers. Do not populate a missing link from a search key.
// Revoke on a correction, replacement or permission change, including undo.
// The accounting reader separately verifies signedConversion and its revisions.
export interface CampaignRecords {
  media(actor:StaffScope,dealId:string,campaignId:string):Promise<Entry&Readonly<{
    impressions:number|null;clicks:number|null
  }>|null>
  attribution(actor:StaffScope,dealId:string,evidenceId:string):Promise<Entry&Readonly<{
    target:CrmTarget;visits:number|null;discussions:number|null;wonOn:string|null
    ref:OrderRef|null;costRevision:number|null
  }>|null>
  expenses(actor:StaffScope,dealId:string,evidenceId:string):Promise<Entry&Readonly<{
    ref:OrderRef;costs:CampaignReceipt['costs']
  }>|null>
  // Independent final usage per original request, including returned copy.
  // No current budget, reservation or price estimate is a historical charge.
  // A final charge may be confirmed before a sale or allocation exists.
  drafts?(actor:StaffScope,dealId:string,campaignId:string):Promise<Usage|null>
  accounting:CaseOutcomeReader
  // The enclosing case read can only recheck the same observation.
  keepChecks?(confirm:()=>void):void
}
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('採用版・媒体実績・費用の現行記録を確認してください')
}

export function campaignRecordCheck(row:{readonly invalidated:AbortSignal}){
  const {invalidated}=row,version=stableRecord(row)
  return ()=>{
    requireActive(invalidated)
    check(row.invalidated===invalidated&&stableRecord(row)===version)
  }
}

// One scope per open. Neither a client-supplied seal nor a previous user's
// execution can select a report. No fee read before the case checks its CRM.
export function campaignRecords(source:CampaignRecords,actor:StaffScope,target:CrmTarget,
  medium:string,assigned:Assignment,checkPlacement?:PlacementCheck):Metrics&{confirm():void;draftCosts():Promise<Usage['entries']>}{
  const {link,campaign,version:adoptedVersion,writerId:ownerId}=assigned
  const {directorId,id:campaignId,revision}=campaign
  const {dealId}=target
  check(typeof window==='undefined'&&actor.role==='admin'&&actor.actorId===directorId&&
    link?.stage==='adopted'&&medium&&source)
  const {requestId,revision:draftRevision,seal:adoptedSeal}=link.edition
  const expected={directorId,ownerId,dealId,medium,campaignId,revision,
    requestId,draftRevision,adoptedVersion,adoptedSeal}
  const checks:Array<()=>void>=[]
  function pin(row:Entry|Usage){
    checks.push(campaignRecordCheck(row))
    return row.invalidated
  }
  const {invalidated}=campaign
  function confirm(){
    requireActive(invalidated)
    check(campaign.invalidated===invalidated&&assigned.version===adoptedVersion&&assigned.link===link)
    for(const verify of checks)verify()
  }
  if(checkPlacement)source.keepChecks?.(confirm)
  async function readUsage(){
    confirm()
    const usage=await source.drafts?.(actor,dealId,campaignId)
    check(usage)
    pin(usage)
    confirm()
    check(stableRecord(usage.adoption)===stableRecord(expected))
    return usage
  }
  let linked:Awaited<ReturnType<CampaignRecords['attribution']>>=null
  return {
    confirm,
    async draftCosts(){return (await readUsage()).entries},
    get accounting(){return source.accounting},
    async report(id,v){
      check(id===campaignId&&v===revision&&!checks.length)
      const media=await source.media(actor,dealId,id)
      if(!media)return null
      const signal=pin(media)
      const {evidenceId,mediaRevision,executedAt,observedAt,placement,...subject}=media.execution
      check(stableRecord(subject)===stableRecord(expected)&&evidenceId.trim()&&
        Number.isSafeInteger(mediaRevision)&&mediaRevision>0)
      if(checkPlacement)checks.push(()=>checkPlacement(media.execution))
      confirm()
      const use=await source.attribution(actor,dealId,evidenceId)
      confirm()
      if(!use)return null
      const invalidated=AbortSignal.any([signal,pin(use)])
      confirm()
      check(stableRecord(use.execution)===stableRecord(media.execution)&&
        stableRecord(use.target)===stableRecord(target))
      linked=use
      const {visits,discussions,wonOn,costRevision}=use
      return {campaignId,revision,requestId,draftRevision,evidenceId,executedAt,observedAt,
        impressions:media.impressions,clicks:media.clicks,invalidated,
        attribution:{target:use.target,adoptedVersion,adoptedSeal,visits,discussions,wonOn,costRevision,
          ...(placement?{placement:{...placement,mediaRevision}}:{})}}
    },
    async measurement(principal,deal,evidenceId){
      confirm()
      const use=linked
      check(principal.role==='admin'&&principal.actorId===directorId&&deal===dealId&&
        use?.execution.evidenceId===evidenceId&&use.ref&&use.ref.clientId===target.lead.clientId&&
        use.ref.dealId===dealId&&use.costRevision!==null)
      const row=await source.expenses(actor,dealId,evidenceId)
      check(row)
      const invalidated=pin(row)
      const {costs,ref}=row
      check(stableRecord(row.execution)===stableRecord(use.execution)&&stableRecord(ref)===stableRecord(use.ref))
      // Revision and amount checks are already in the case and posting readers.
      // Keep the same costs object through the final CRM and identity reread.
      checks.push(()=>check(row.costs===costs&&costs.revision()===use.costRevision))
      confirm()
      return {campaignId,revision,evidenceId,adoptedVersion,adoptedSeal,invalidated,
        async draftCosts(){
          const usage=await readUsage()
          const {allocation}=usage
          check(allocation&&stableRecord(allocation.execution)===stableRecord(use.execution)&&
            stableRecord(allocation.ref)===stableRecord(ref)&&allocation.costRevision===use.costRevision)
          return usage.entries
        },
        receipt:{origin:'adopted',flow:null,ref,requestId,costs,owner:{actorId:ownerId,role:'sales'}}}
    },
  }
}
