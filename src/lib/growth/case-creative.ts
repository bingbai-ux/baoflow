import { sameProduct } from '../contracts/catalog'
import type { StaffScope } from '../contracts/work'
import { stableRecord, type Binding } from './archive'
import { readCampaignPosting, type CaseOutcomeReader } from './case-outcome'
import { checkCreativePlan, type CreativePlanReader } from './creative-plan'
import type { CreativeStore } from './creative-handoff'
import { CrmReadError, readCrmFields, type CrmTarget } from './crm'
import { readCreativeReceipt } from './creative-receipt'
import { draftInput } from './editorial'
import { requireActive } from './job-store'
import { requireConsent, type LeadEvent } from './lead'
import type { CampaignReceipt, PostedReceipt } from './marketing'
import type { SalesSource } from './sales'

type Assignment=NonNullable<Awaited<ReturnType<CreativeStore['current']>>>
type Report=NonNullable<Awaited<ReturnType<NonNullable<CreativeStore['report']>>>>
type Scope=Readonly<{
  campaignId:string;target:CrmTarget;event:LeadEvent;source:SalesSource
  ownerDb:Parameters<typeof readCrmFields>[0];invalidated:AbortSignal
  planning?:Readonly<{actor:StaffScope;reader:CreativePlanReader}>
}>

// Resolve only the signed-in operator's one existing assignment. The owner
// connection is separately authenticated. Pin this link, consent and scope
// in the existing CreativeStore.commit transaction, including during waits.
export interface CaseCreativeStore extends CreativeStore{
  resolve(actor:StaffScope,dealId:string):Promise<Scope|null>
  accounting?:CaseOutcomeReader
  // Resolve one current record by the supplied media reference, never by
  // matching dates or amounts alone. The campaign, edition and seal come
  // from the expense source itself. Revoke on corrections, including undo.
  measurement?(actor:StaffScope,dealId:string,evidenceId:string):Promise<Readonly<{
    campaignId:string;revision:number;evidenceId:string;adoptedVersion:number;adoptedSeal:string
    receipt:CampaignReceipt|PostedReceipt;invalidated:AbortSignal
  }>|null>
}
function check(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}

export async function checkCreativeCase(scope:Scope,assigned:Assignment){
  const {target,event,ownerDb,source,invalidated}=scope
  const {campaign,writerId,reviewerId}=assigned
  const {production,choice}=campaign
  const owner={role:'sales',actorId:writerId} as const
  const stamp=source.authorizationStamp()
  const identity=stableRecord([scope.campaignId,target,event])
  requireActive(invalidated)
  check(stamp?.trim()&&scope.campaignId===campaign.id&&target.requestId!==event.eventId&&
    stableRecord(event.lead)===stableRecord(target.lead)&&
    target.lead.clientId===campaign[choice.option].ref.clientId&&
    (!production||(source.campaignId===campaign.id&&production.source.campaignId===campaign.id&&
      stableRecord(production.event)===stableRecord(event)&&
      production.source.authorizationStamp()===stamp&&production.owner.actorId===writerId)))
  const {record,product}=await source.current()
  check(record.reviewerId===reviewerId&&record.evidenceVersion===target.evidenceVersion)
  await requireConsent(event,record,owner,source,source.now())
  const input=draftInput(product,record,'marketing',(production??campaign.original).policy.knowledge,source.now())
  check(sameProduct(product,choice)&&input.purpose===choice.purpose&&record.guide.version===choice.brandVersion&&
    record.guide.validUntil===choice.validUntil&&record.guide.basis===choice.basis&&record.guide.rights===choice.use)

  async function read(){
    const crm=await readCrmFields(ownerDb,owner,target)
    const job=production&&await readCreativeReceipt(ownerDb,target,event,{
      campaignId:campaign.id,campaignRevision:campaign.revision,writerId,reviewerId,directorId:campaign.directorId})
    return {crm,job}
  }
  const first=await read()
  const scopeVersion=stableRecord(first)
  const media=scope.planning&&await checkCreativePlan(scope.planning.reader,ownerDb,scope.planning.actor,
    target,campaign,record.authorizationRevision)
  let verifyMeasurement:(()=>void)|undefined
  function current(at=source.now()){
    media?.verify(at)
    requireActive(invalidated,campaign.invalidated)
    check(scope.invalidated===invalidated&&scope.ownerDb===ownerDb&&scope.source===source&&
      (!production||source.campaignId===campaign.id)&&
      stableRecord([scope.campaignId,scope.target,scope.event])===identity&&stamp===source.authorizationStamp())
    verifyMeasurement?.()
  }
  current()
  return {
    // An explicit correction may advance the draft and lead revision, but
    // cannot move a brief to another intake, contact, case or grant.
    media,
    series:[target.dealId,target.requestId,production?.previous??event.eventId,
      target.lead.leadId,target.lead.clientId,target.lead.contactId,
      target.evidenceVersion,record.authorizationRevision,...(media?[media.stamp]:[])],
    version:[identity,scopeVersion,stamp],
    async receipt(store:Pick<CaseCreativeStore,'measurement'|'accounting'>,actor:StaffScope,row:Report,
      identify:Parameters<typeof readCampaignPosting>[1]){
      current()
      const {link}=assigned
      const use=row.attribution
      check(actor.role==='admin'&&actor.actorId===campaign.directorId&&link?.stage==='adopted'&&
        use&&use.adoptedVersion===assigned.version&&use.adoptedSeal===link.edition.seal&&
        stableRecord(use.target)===stableRecord(target))
      const signal=row.invalidated,version=stableRecord(row)
      const verifyReport=()=>{
        requireActive(signal)
        check(row.invalidated===signal&&stableRecord(row)===version)
      }
      verifyMeasurement=verifyReport
      verifyReport()
      if(use.costRevision===null)return null
      const result=first.crm.observation.result
      check(row.impressions!==null&&row.clicks!==null&&use.visits!==null&&use.discussions!==null&&use.discussions>0&&
        store.measurement&&store.accounting&&result!=='missing'&&use.wonOn===result.wonOn&&
        Number.isSafeInteger(use.costRevision)&&use.costRevision>0)
      const measured=await store.measurement(actor,target.dealId,row.evidenceId)
      check(measured)
      const {receipt,invalidated:costSignal}=measured
      const {ref,costs}=receipt
      verifyMeasurement=()=>{
        check(measured.receipt===receipt&&receipt.costs===costs&&costs.revision()===use.costRevision&&
          measured.campaignId===campaign.id&&measured.revision===campaign.revision&&
          measured.evidenceId===row.evidenceId&&measured.adoptedVersion===use.adoptedVersion&&
          measured.adoptedSeal===use.adoptedSeal&&measured.invalidated===costSignal&&
          receipt.ref===ref&&ref.clientId===target.lead.clientId&&ref.dealId===target.dealId&&
          ref.agreementId===first.crm.source.agreementId&&ref.seq===first.crm.source.seq)
        requireActive(costSignal)
        verifyReport()
      }
      current()
      const {campaignId,revision,evidenceId,requestId,draftRevision,executedAt,observedAt}=row
      const {adoptedVersion,adoptedSeal,costRevision}=use
      const posting=await readCampaignPosting(store.accounting,identify,{directorId:actor.actorId,
        ownerId:writerId,target,ref,media:{campaignId,revision,evidenceId,requestId,draftRevision,
          adoptedVersion,adoptedSeal,costRevision,executedAt,observedAt}})
      const verify=verifyMeasurement
      verifyMeasurement=()=>{verify();posting.confirm()}
      current()
      return {receipt,posting}
    },
    async reread(copy?:{attempt:number;binding:Pick<Binding,'job'|'stamp'>}|null){
      check(stableRecord(await read())===scopeVersion&&(!production||
        (copy&&first.job?.attempts===copy.attempt&&stableRecord(first.job.job)===stableRecord(copy.binding.job)&&
          copy.binding.stamp===stableRecord([record,product]))))
      current()
    },
    current,
  }
}
