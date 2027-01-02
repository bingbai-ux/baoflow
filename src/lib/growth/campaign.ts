import { sameProduct } from '../contracts/catalog'
import type { StaffScope } from '../contracts/work'
import { dateInJapan } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import type { Placement } from './creative-approval'
import { inOrder, receiptInOrder, stableRecord, validTime, type Saved } from './archive'
import type { CampaignPosting } from './case-outcome'
import type { CrmTarget } from './crm'
import { draftInput, renderPlan, withinRights } from './editorial'
import { checkDraft } from './engine'
import { canonicalId, requireConsent, type LeadEvent } from './lead'
import { readCreativeTask, type CampaignReceipt, type CampaignValues, type CreativeChoice, type Original,
  type PostedReceipt, type PostedCheck } from './marketing'
import { axes, conditions, requireReview } from './review'
import { creativeTicket } from './creative-receipt'

// The director selects a prior example, not the finished work. Resolve the
// actual writer's job and its archived independent review separately.
export type Production=Original&Readonly<{
  basedOn:CreativeChoice; event:LeadEvent; owner:StaffScope; previous:string|null
  outcome:CampaignReceipt|null
}>
export type Campaign=Readonly<{
  id:string; revision:number; directorId:string; invalidated:AbortSignal
  baseline:CampaignReceipt; trial:CampaignReceipt; choice:CreativeChoice; original:Original
  production:Production|null
}>
type Report=Readonly<{
  campaignId:string; revision:number; requestId:string; draftRevision:number
  evidenceId:string; executedAt:number; observedAt:number; impressions:number|null; clicks:number|null
  invalidated:AbortSignal
  // Present on the case-bound path only. Never infer recorded visits from
  // clicks, or count the pre-existing project as an additional opportunity.
  attribution?:Readonly<{target:CrmTarget;adoptedVersion:number;adoptedSeal:string;costRevision:number|null
    placement?:Placement&Readonly<{mediaRevision:number}>
    visits:number|null;discussions:number|null;wonOn:string|null}>
}>
export interface CampaignReader {
  // The trusted server invalidates the assignment on ANY change, including a
  // withdrawal followed by a regrant. Null and missing sources never confer rights.
  assigned(actor:StaffScope,id:string):Promise<Campaign|null>
  // Supplied observations only. No contacts, copy, order data or posting tool.
  report?(id:string,revision:number):Promise<Report|null>
  // For a case, resolve the independent expense source only after matching
  // the report to the reviewed job. Do not substitute a preloaded outcome.
  receipt?(actor:StaffScope,report:Report):Promise<{receipt:CampaignReceipt|PostedReceipt;posting:CampaignPosting}|null>
}

function check(value:unknown):asserts value{
  if(!value)throw Error('施策の担当・採用版と制作記録を確認してください')
}
function active(signal:AbortSignal){return signal instanceof AbortSignal&&!signal.aborted}
function version(row:Saved){
  return stableRecord({...row,times:{...row.times,read:undefined}})
}

// Internal projection for the existing campaign reader and its assigned
// handoff. The binding, draft and prior decision stay on the server.
export async function inspectProduction(work:Production,campaign:Campaign,reviewer?:StaffScope){
  const {event,source,owner,policy,previous}=work
  const {choice}=campaign
  const job=creativeTicket(event,owner.actorId,campaign.id)
  const archive=source.archive,stamp=source.authorizationStamp()
  const key=stableRecord([event,owner,policy,previous,work.basedOn])
  check(source.campaignId===job.source_id&&archive&&stamp?.trim()&&policy.disabled===false&&policy.evaluation.trim()&&
    stableRecord(work.basedOn)===stableRecord(choice)&&
    event.eventId!==choice.baseline&&event.eventId!==choice.trial&&
    event.lead.clientId===campaign[choice.option].ref.clientId)
  const {record,product}=structuredClone(await source.current())
  const consent=async()=>{
    await requireConsent(event,record,owner,source,source.now())
    if(reviewer)await requireConsent(event,record,reviewer,source,source.now(),true)
  }
  await consent()
  const input=draftInput(product,record,'marketing',policy.knowledge,source.now())
  const {guide,reviewerId}=record
  check(sameProduct(product,choice)&&input.purpose===choice.purpose&&guide.version===choice.brandVersion&&
    guide.validUntil===choice.validUntil&&guide.basis===choice.basis&&guide.rights===choice.use)
  const binding={job,policy,reviewerId,assignment:'marketing',stamp:stableRecord([record,product])} as const
  const saved=await archive.read(binding)
  check(saved?.times&&receiptInOrder(saved))
  const {draft,assessment,prior,times}=saved
  checkDraft(await source.lookup(job),job,saved.attempt)
  check(draft.writerId===owner.actorId&&draft.requestId===event.eventId&&draft.revision===event.revision&&
    draft.assignment==='marketing'&&draft.text===renderPlan(input,{topic:choice.purpose},!!prior)&&
    previous===saved.previous&&previous===(prior?.requestId??null)&&withinRights(guide.validUntil,times.read))
  if(prior){
    requireReview(prior)
    check(canonicalId(prior.requestId)&&![draft.requestId,choice.baseline,choice.trial].includes(prior.requestId)&&
      prior.reviewerId===reviewerId&&
      prior.decision==='revise'&&validTime(prior.at)&&prior.at<=draft.at&&assessment?.decision!=='revise')
  }
  if(assessment){
    requireReview(assessment)
    check(assessment.requestId===draft.requestId&&assessment.reviewerId===reviewerId)
  }
  const initial=version(saved)
  const decision=assessment?.decision??'pending'
  const quality={decision,revision:draft.revision,corrected:!!prior,
    unconfirmed:conditions.filter(([key])=>!assessment?.checks[key]).map(([key])=>key),
    scores:decision==='recommend'?Object.fromEntries(axes.map(([key])=>[key,assessment!.scores[key]])):null}
  const next:'writer'|'marketing'|'reviewer'|'director'=decision==='revise'?'writer':
    decision==='hold'?'marketing':decision==='pending'?'reviewer':'director'
  return {job,quality,next,assessment,recorded:times.recorded,binding,draft,prior,attempt:saved.attempt,
    finishedAt:times.finished,async recheck(){
    await consent()
    checkDraft(await source.lookup(job),job,saved.attempt)
    const current=await archive.read(binding)
    check(current?.times&&current.times.read>=times.read&&receiptInOrder(current)&&version(current)===initial&&
      withinRights(guide.validUntil,current.times.read))
    return ()=>{
      const now=source.now()
      check(campaign.id===job.source_id&&source.campaignId===job.source_id&&work.source===source&&source.archive===archive&&stamp===source.authorizationStamp()&&
        key===stableRecord([work.event,work.owner,work.policy,work.previous,work.basedOn])&&
        inOrder(draft,assessment,now)&&withinRights(guide.validUntil,now))
    }
  }}
}

const limits={canContact:false,canOrder:false,canPublish:false,canSpend:false,effectJpy:null,proposalJpy:null} as const
const held={...limits,state:'hold',next:null} as const
type Copy=Awaited<ReturnType<typeof inspectProduction>>
// The case has already verified its adoption history and accounting link.
// Reopen precisely this assessment before reading costs and again after
// all other approvals. Keep the same JST decision day as the comparisons.
async function postedCheck(work:Production,current:Copy):Promise<PostedCheck>{
  const {source,event}=work
  const {job,assessment}=current
  check(assessment?.decision==='recommend'&&assessment.requestId===job.request_id)
  const start=source.now(),day=dateInJapan(new Date(start))
  let verify=await current.recheck()
  const active=()=>{
    verify()
    const at=source.now()
    check(at>=start&&dateInJapan(new Date(at))===day)
  }
  active()
  return {job,lead:event.lead,day,approval:{
    async reread(){verify=await current.recheck();active()},current:active,
  }}
}
type Progress={read?:()=>{quality:Copy['quality'];next:Copy['next']|null
  observation:(Pick<Report,'impressions'|'clicks'>&{observedOn:string;values:CampaignValues|null
    executedOn?:string;visits?:number|null;discussions?:number|null;accounting?:CampaignPosting['values']})|null}}

// One read per authenticated request. No approvals, editorial text or
// publication rights are carried over from the two historical examples.
export async function readCampaignTask(id:string,reader:CampaignReader,identify=staffForLeads){
  async function director(){
    const staff=await identify()
    check(staff&&canonicalId(staff.actor))
    const profile=await staff.db.from('profiles').select('role').eq('id',staff.actor).single()
    check(!profile.error&&profile.data?.role==='admin')
    return staff.actor
  }
  try{
    check(typeof window==='undefined'&&canonicalId(id))
    const actorId=await director(),actor=Object.freeze({actorId,role:'admin'} as const)
    const campaign=await reader.assigned(actor,id)
    check(campaign&&campaign.id===id&&campaign.directorId===actorId)
    const {baseline,trial,choice,original,production,revision,invalidated}=campaign
    check(active(invalidated)&&Number.isSafeInteger(revision)&&revision>0&&production!==undefined)
    const progress:Progress={}
    const result=await readCreativeTask(actor,baseline,trial,choice,original,async()=>{
      const work=choice.action==='brief'?production:null
      const current=work&&await inspectProduction(work,campaign)
      const report=current?.quality.decision==='recommend'&&reader.report?await reader.report(id,revision):null
      const resolve=reader.receipt
      let receipt:CampaignReceipt|PostedReceipt|null=null,posting:CampaignPosting|undefined,posted:PostedCheck|undefined
      const signal=report?.invalidated
      const stamp=stableRecord(report)
      if(report){
        check(current&&current.recorded!==null&&signal&&active(signal)&&report.evidenceId.trim()&&
          report.campaignId===id&&report.revision===revision&&report.requestId===current.job.request_id&&
          report.draftRevision===current.job.revision&&validTime(report.executedAt)&&validTime(report.observedAt)&&
          report.executedAt>=current.recorded&&report.observedAt>=report.executedAt&&
          [report.impressions,report.clicks].every(v=>v===null||Number.isSafeInteger(v)&&v>=0))
        check(work&&(!resolve||work.outcome===null))
        if(resolve){
          const converted=await resolve(actor,report)
          receipt=converted?.receipt??null
          posting=converted?.posting
          check(!receipt||posting)
        }else receipt=work.outcome
        check(active(signal)&&signal===report.invalidated&&stableRecord(report)===stamp)
        const link=report.attribution
        if(link)check([link.visits,link.discussions].every(v=>v===null||Number.isSafeInteger(v)&&v>=0)&&
          (receipt?link.discussions!==0&&link.costRevision===receipt.costs.revision():link.costRevision===null))
        if(receipt){
          check(receipt.requestId===current.job.request_id&&receipt.owner.actorId===current.job.owner_id)
          if(receipt.flow===null){
            check(receipt.origin==='adopted'&&posting&&link&&resolve)
            posted=await postedCheck(work,current)
          }else check(receipt.flow.campaignId===id&&stableRecord(receipt.flow.reviews.at(-1))===stableRecord(current.assessment))
        }
      }
      return {receipt,posting,posted,async recheck(measured){
        check(await director()===actorId)
        const finish=posted?undefined:await current?.recheck()
        if(measured)check(work&&current&&report&&stableRecord(measured.job)===stableRecord(current.job)&&
          stableRecord(measured.lead)===stableRecord(work.event.lead)&&
          measured.wonOn>=dateInJapan(new Date(report.executedAt))&&
          measured.wonOn<=dateInJapan(new Date(report.observedAt))&&
          (!report.attribution||(measured.wonOn===report.attribution.wonOn&&measured.revision===report.attribution.costRevision&&
            measured.period?.executedAt===report.executedAt&&measured.period.observedAt===report.observedAt)))
        if(current)progress.read=()=>{
          if(report)check(work&&signal&&report.invalidated===signal&&active(signal)&&stableRecord(report)===stamp&&
            reader.receipt===resolve&&work.outcome===(resolve?null:receipt))
          const link=report?.attribution
          const complete=report&&measured&&report.impressions!==null&&report.clicks!==null&&
            (!link||(link.visits!==null&&link.discussions!==null))
          return {quality:current.quality,next:complete?null:current.next,observation:report?{
            ...(link?{executedOn:dateInJapan(new Date(report.executedAt)),visits:link.visits,discussions:link.discussions}:{}),
            ...(posting?{accounting:posting.values}:{}),
            observedOn:dateInJapan(new Date(report.observedAt)),impressions:report.impressions,
            clicks:report.clicks,values:measured?.values??null}:null}
        }
        return ()=>{
          if(report)check(work&&report.observedAt<=work.source.now())
          finish?.()
        }
      }}
    })
    if(result.state==='hold'||!active(invalidated)||campaign.invalidated!==invalidated||campaign.directorId!==actorId||
      campaign.id!==id||campaign.revision!==revision||campaign.production!==production||campaign.choice!==choice||
      campaign.baseline!==baseline||campaign.trial!==trial||campaign.original!==original)return held
    if(result.state==='returned'||!progress.read)return {...result,...limits}
    const {quality,next,observation}=progress.read()
    return {...limits,state:'production',option:result.option,purpose:result.purpose,brandVersion:result.brandVersion,
      use:result.use,validUntil:result.validUntil,
      specRevision:result.specRevision,selectedRevision:result.revision,quality,next,observation} as const
  }catch{return held}
}
