import { sameProduct } from '../contracts/catalog'
import type { StaffScope } from '../contracts/work'
import { stableRecord, type Binding } from './archive'
import { readCampaignPosting, type CaseOutcomeReader } from './case-outcome'
import { checkCreativePlan, type CreativePlanReader } from './creative-plan'
import type { CreativeStore } from './creative-handoff'
import { assignedProjectFrom, CrmReadError, readCrmFields, type CrmTarget } from './crm'
import { readCreativeReceipt } from './creative-receipt'
import { draftInput } from './editorial'
import { requireActive } from './job-store'
import { requireConsent, type LeadEvent } from './lead'
import type { CampaignReceipt, PostedReceipt } from './marketing'
import type { SalesSource } from './sales'
import type { SalesQuota } from './sales-quota'

type Assignment=NonNullable<Awaited<ReturnType<CreativeStore['current']>>>
type Report=NonNullable<Awaited<ReturnType<NonNullable<CreativeStore['report']>>>>
type DraftCosts=()=>Promise<readonly Pick<SalesQuota,'expense'|'appliedTo'>[]>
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
    draftCosts?:DraftCosts
  }>|null>
}
function check(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}

// The owner reads only receipt coordinates and units. The director's
// independent usage and accounting reads never run under the sales login.
async function draftJobs(scope:Scope,assigned:Assignment,currentId:string){
  const {campaign,writerId,reviewerId,link}=assigned
  const {target}=scope
  const submitted=link?.history?.flatMap(({step})=>step.stage==='submitted'?[step.edition]:[])
  check(campaign.production&&submitted?.length&&submitted.length<=2)
  type Job={id:string;request_id:string;revision:number;attempts:number;units:number;rootId:string}
  const {rows}=await scope.ownerDb.query<Job>(`
    select j.id::text,j.request_id,j.revision::int,j.attempts,
           j.creative_archive->'units' as units,j.creative_archive->>'rootId' as "rootId"
    ${assignedProjectFrom}
    join bao_jobs.work j on j.owner_id=p.id and j.kind='draft' and j.source_id=$3
    where j.status='done' and j.result_id=j.request_id and j.sales_archive is null
      and j.creative_archive->>'dealId'=d.id::text and j.creative_archive->>'intakeId'=o.request_id::text
      and j.creative_archive->>'leadId'=l.id::text and j.creative_archive->>'clientId'=l.client_id::text
      and j.creative_archive->>'contactId'=d.contact_id::text and j.creative_archive->>'writerId'=p.id::text
      and j.creative_archive->>'requestId'=j.request_id::text and j.creative_archive->>'revision'=j.revision::text
      and j.creative_archive->>'attempt'=j.attempts::text and j.creative_archive->>'campaignId'=j.source_id::text
      and j.creative_archive->>'campaignRevision'=$4::int::text and j.creative_archive->>'reviewerId'=$5::uuid::text
      and j.creative_archive->>'directorId'=$6::uuid::text and o.request_id=$7 and l.version=$8
      and l.id=$9 and l.client_id=$10 and d.contact_id=$11
    order by j.revision,j.id limit 3`,[target.dealId,writerId,campaign.id,campaign.revision,
    reviewerId,campaign.directorId,target.requestId,target.lead.version,
    target.lead.leadId,target.lead.clientId,target.lead.contactId])
  check(rows.length===submitted.length&&rows.at(-1)?.id===currentId)
  return rows.map((job,i)=>{
    check(job.request_id===submitted[i].requestId&&job.revision===submitted[i].revision&&
      job.rootId===submitted[0].requestId&&job.attempts===1&&/^[1-9]\d*$/.test(job.id)&&
      Number.isSafeInteger(job.units)&&job.units>=0)
    return job
  })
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
  let historyStamp:string|undefined
  // This reads confirmed production usage only. Attribution and the
  // accounting statement remain independent requirements for profit.
  async function draftCosts(actor:StaffScope,read:DraftCosts|undefined){
    current()
    check(first.job&&production&&read&&media&&assigned.link?.stage==='adopted'&&
      actor.role==='admin'&&actor.actorId===campaign.directorId&&scope.planning?.actor.actorId===actor.actorId)
    const jobs=await draftJobs(scope,assigned,first.job.id)
    historyStamp=stableRecord(jobs)
    current()
    const charges=await read()
    current()
    check(Array.isArray(charges)&&charges.length===jobs.length)
    const unique=new Set<string>()
    return jobs.map(job=>{
      const entry=charges.find(c=>c.appliedTo===job.request_id)
      const expense=entry?.expense
      check(expense&&expense.ownerId===writerId&&expense.jobId===job.id&&
        expense.requestId===job.request_id&&expense.attempt===job.attempts&&
        expense.model===production.policy.model&&expense.units===job.units&&
        expense.confirmed===true&&expense.evidenceId.trim()&&expense.evidenceId.trim()===expense.evidenceId&&
        !unique.has(expense.evidenceId)&&Number.isSafeInteger(expense.revision)&&expense.revision>0&&
        expense.amountJpy!==null&&Number.isSafeInteger(expense.amountJpy)&&expense.amountJpy>=0)
      unique.add(expense.evidenceId)
      return {...expense,amountJpy:expense.amountJpy}
    })
  }
  current()
  return {
    // An explicit correction may advance the draft and lead revision, but
    // cannot move a brief to another intake, contact, case or grant.
    media,
    async usage(actor:StaffScope,read:DraftCosts){
      const entries=await draftCosts(actor,read)
      const amountJpy=entries.reduce((sum,e)=>sum+e.amountJpy,0)
      check(Number.isSafeInteger(amountJpy))
      return {drafts:entries.length,amountJpy}
    },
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
          adoptedVersion,adoptedSeal,costRevision,executedAt,observedAt,
          ...(use.placement?{placement:use.placement}:{})}},
        receipt.flow===null?()=>draftCosts(actor,measured.draftCosts):undefined)
      const verify=verifyMeasurement
      verifyMeasurement=()=>{verify();posting.confirm()}
      current()
      return {receipt,posting}
    },
    async reread(copy?:{attempt:number;binding:Pick<Binding,'job'|'stamp'>}|null){
      if(historyStamp)check(first.job&&historyStamp===stableRecord(await draftJobs(scope,assigned,first.job.id)))
      check(stableRecord(await read())===scopeVersion&&(!production||
        (copy&&first.job?.attempts===copy.attempt&&stableRecord(first.job.job)===stableRecord(copy.binding.job)&&
          copy.binding.stamp===stableRecord([record,product]))))
      current()
    },
    current,
  }
}
