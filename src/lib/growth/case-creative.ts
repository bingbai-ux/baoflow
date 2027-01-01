import { sameProduct } from '../contracts/catalog'
import type { StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import type { CreativeStore } from './creative-handoff'
import { CrmReadError, readCrmFields, type CrmTarget } from './crm'
import { assignedCaseDraft, matchesIntake } from './desk'
import { draftInput } from './editorial'
import { requireActive } from './job-store'
import { requireConsent, type LeadEvent } from './lead'
import type { SalesSource } from './sales'

type Assignment=NonNullable<Awaited<ReturnType<CreativeStore['current']>>>
type Report=NonNullable<Awaited<ReturnType<NonNullable<CreativeStore['report']>>>>
type Scope=Readonly<{
  campaignId:string;target:CrmTarget;event:LeadEvent;source:SalesSource
  ownerDb:Parameters<typeof readCrmFields>[0];invalidated:AbortSignal
}>

// Resolve only the signed-in operator's one existing assignment. The owner
// connection is separately authenticated. Pin this link, consent and scope
// in the existing CreativeStore.commit transaction, including during waits.
export interface CaseCreativeStore extends CreativeStore{
  resolve(actor:StaffScope,dealId:string):Promise<Scope|null>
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
    (!production||(stableRecord(production.event)===stableRecord(event)&&
      production.source.authorizationStamp()===stamp&&production.owner.actorId===writerId)))
  const {record,product}=await source.current()
  check(record.reviewerId===reviewerId&&record.evidenceVersion===target.evidenceVersion)
  await requireConsent(event,record,owner,source,source.now())
  const input=draftInput(product,record,'marketing',(production??campaign.original).policy.knowledge,source.now())
  check(sameProduct(product,choice)&&input.purpose===choice.purpose&&record.guide.version===choice.brandVersion&&
    record.guide.validUntil===choice.validUntil&&record.guide.basis===choice.basis&&record.guide.rights===choice.use)

  async function read(){
    const crm=await readCrmFields(ownerDb,owner,target)
    const job=production&&await assignedCaseDraft(ownerDb,target.dealId,writerId)
    if(production)check(job&&matchesIntake(job,target)&&job.draft_id===event.eventId&&
      job.status==='done'&&job.result_id===event.eventId&&job.lease_until===null)
    return {crm,job}
  }
  const first=await read()
  const scopeVersion=stableRecord(first)
  let observation:Report|null=null
  let reportSignal:AbortSignal|undefined
  let reportVersion:string|undefined
  function current(){
    requireActive(invalidated,campaign.invalidated)
    check(scope.invalidated===invalidated&&scope.ownerDb===ownerDb&&scope.source===source&&
      stableRecord([scope.campaignId,scope.target,scope.event])===identity&&stamp===source.authorizationStamp())
    if(observation){
      requireActive(observation.invalidated)
      check(observation.invalidated===reportSignal&&stableRecord(observation)===reportVersion&&
        (production?.outcome?.costs.revision()??null)===observation.attribution?.costRevision)
    }
  }
  current()
  return {
    // An explicit correction may advance the draft and lead revision, but
    // cannot move a brief to another intake, contact, case or grant.
    series:[target.dealId,target.requestId,production?.previous??event.eventId,
      target.lead.leadId,target.lead.clientId,target.lead.contactId,
      target.evidenceVersion,record.authorizationRevision],
    version:[identity,scopeVersion,stamp],
    report(row:Report|null){
      if(!row)return null
      const link=row.attribution
      check(link&&link.adoptedVersion===assigned.version&&stableRecord(link.target)===stableRecord(target))
      const result=first.crm.observation.result
      const outcome=production?.outcome
      if(outcome)check(result!=='missing'&&outcome.ref.clientId===target.lead.clientId&&
        outcome.ref.dealId===target.dealId&&outcome.ref.agreementId===first.crm.source.agreementId&&
        outcome.ref.seq===first.crm.source.seq&&link.wonOn===result.wonOn)
      observation=row
      reportSignal=row.invalidated
      reportVersion=stableRecord(row)
      current()
      return row
    },
    async reread(copy?:{attempt:number;binding:{stamp:string}}|null){
      check(stableRecord(await read())===scopeVersion&&(!production||
        (copy&&first.job?.attempts===copy.attempt&&copy.binding.stamp===stableRecord([record,product]))))
      current()
    },
    current,
  }
}
