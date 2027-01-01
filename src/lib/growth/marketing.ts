import type { OrderRef } from '../contracts/operations'
import type { JobRequest, LeadRef, StaffScope } from '../contracts/work'
import { sameProduct } from '../contracts/catalog'
import { inOrder, receiptInOrder, stableRecord } from './archive'
import type { CampaignPosting } from './case-outcome'
import { adviseGrowth, type CampaignCosts } from './director'
import { draftInput, renderPlan, withinRights } from './editorial'
import { checkDraft, type PilotPolicy } from './engine'
import { canonicalId, type EditorialGuide, type Purpose } from './lead'
import { requireRecordedSale } from './outcome'
import { conditions, requireReview, type Review } from './review'
import { SalesFlow, type CampaignCheck, type SalesSource } from './sales'

// Server-side read only. Keep the job and day used to select the cost
// revision, and the GROWTH-003 expense evidence. Neither an unkeyed total
// nor a caller's baseline/trial figures identify the costs of a campaign.
type Measurement=ReturnType<CampaignCosts['read']>&Readonly<{
  job:JobRequest; day:string
  // The ledger's coverage, independent of the execution report. The
  // reviewer's business day alone does not identify an observation window.
  period?:Readonly<{executedAt:number;observedAt:number}>
  expenses:readonly {id:number;basis:'additional'|'inGross';jpy:number|null}[]|null
}>
export type CampaignReceipt=Readonly<{
  flow:SalesFlow;owner:StaffScope;requestId:string;ref:OrderRef
  costs:Pick<CampaignCosts,'revision'>&{read:()=>Measurement}
}>
// A stored adoption is read through inspectProduction. Do not construct a
// new draft generator or a mutable SalesFlow merely to observe its costs.
export type PostedReceipt=Omit<CampaignReceipt,'flow'>&Readonly<{origin:'adopted';flow:null}>
export type PostedCheck=Readonly<{job:JobRequest;lead:LeadRef;day:string;approval:CampaignCheck}>

const restricted={canContact:false,canOrder:false,proposalJpy:null} as const
function requireMatch(ok:unknown):asserts ok{
  if(!ok)throw Error('集客の受付・実績と費用の根拠を照合してください')
}

function checkExpenses(input:Measurement,acquisition:number,seen:Set<number>){
  const {expenses,facts}=input
  requireMatch(Array.isArray(expenses)&&facts.costJpy!==null)
  let extra=0,included=0
  for(const {id,basis,jpy} of expenses){
    requireMatch(Number.isSafeInteger(id)&&id>0&&!seen.has(id)&&Number.isSafeInteger(jpy)&&jpy!==null&&jpy>=0)
    seen.add(id)
    if(basis==='inGross')included+=jpy
    else{
      requireMatch(basis==='additional')
      extra+=jpy
    }
  }
  // The report has already deducted acquisition costs once. This read only
  // reconciles their evidence, never adding expenses already in gross profit.
  requireMatch(extra===acquisition&&included<=facts.costJpy)
}

function selected(receipt:CampaignReceipt|PostedReceipt){
  const {flow,owner,requestId,ref,costs}=receipt
  const key=stableRecord([owner,requestId,ref])
  return {flow,owner,requestId,ref,costs,unchanged:()=>flow===receipt.flow&&costs===receipt.costs&&
    key===stableRecord([receipt.owner,receipt.requestId,receipt.ref])}
}

async function observe(scope:StaffScope,receipt:ReturnType<typeof selected>,expenses:Set<number>,proofs:Set<string>,
  posting?:CampaignPosting,posted?:PostedCheck){
  const {flow,owner,requestId,ref,costs}=receipt
  requireMatch(receipt.unchanged())
  let approval=posted?.approval
  const measure=(lead:LeadRef,day:string)=>{
    const revision=costs.revision()
    requireMatch(revision!==null&&Number.isSafeInteger(revision)&&revision>0)
    const input=costs.read()
    const {job,facts,conditions,invalidated}=input
    requireMatch(input.revision===revision&&invalidated instanceof AbortSignal&&!invalidated.aborted&&
      job.kind==='draft'&&job.request_id===requestId&&job.owner_id===owner.actorId&&
      (posted?stableRecord(job)===stableRecord(posted.job):job.source_id===(flow?.campaignId??lead.leadId))&&
      job.revision===lead.version&&input.day===day&&
      stableRecord(facts.ref)===stableRecord(ref)&&facts.state==='recognized'&&(facts.returnedNetJpy===0||posting))
    requireRecordedSale(facts,day)
    const stamp=stableRecord(input),authority=facts.referralAuthority
    // Only observed figures for the exact approval. Never read a claimed
    // uplift or use a proposal as evidence of a measured effect.
    // Only the independently posted execution can include a return. The
    // comparison examples retain their no-returns requirement.
    const order=posting?.match(facts,input.expenses)
    const usage=posting?.usageCosts
    if(usage)requireMatch(conditions.modelJpy===usage.model.total&&conditions.paidMediaJpy===usage.media.total)
    const additional=usage?{...conditions,modelJpy:usage.model.additional,paidMediaJpy:usage.media.additional}:conditions
    const {grossProfitJpy,acquisitionJpy,contributionJpy}=posting?.partner
      ?posting.partner.measured(scope,lead,additional)
      :adviseGrowth(scope,lead,facts,{...additional,comparison:null},order)
    requireMatch(grossProfitJpy!==null&&acquisitionJpy!==null&&contributionJpy!==null)
    checkExpenses(input,acquisitionJpy,expenses)
    for(const id of [...(usage?.evidence()??[]),posting?.partner?.evidence()??facts.referralReview?.evidenceId,
      ...facts.allocations.flatMap(
      row=>[row.confirmationId,row.scheduleId,row.receiptId])]){
      if(id===undefined)continue
      requireMatch(!proofs.has(id))
      proofs.add(id)
    }
    return {day,wonOn:facts.wonOn,lead,job:structuredClone(job),revision,period:input.period,
      values:{grossProfitJpy,acquisitionJpy,contributionJpy},
      verify(){
        if(posting?.partner)posting.confirm()
        else requireMatch(authority?.confirms(facts.referralReview))
        requireMatch(costs.revision()===revision)
      },
      unchanged(){
        return !invalidated.aborted&&invalidated===input.invalidated&&authority===input.facts.referralAuthority&&
          stableRecord(input)===stamp&&receipt.unchanged()
      }}
  }
  const observation=flow?await flow.campaign(owner,requestId,measure,undefined,check=>{approval=check}):
    posted&&posting?measure(posted.lead,posted.day):null
  requireMatch(approval&&observation&&observation.unchanged())
  return {...observation,approval}
}

// Two distinct, independently reviewed receipts, not two groups or a
// counterfactual. Observed differences cannot authorize spending or contact.
type Candidate=Readonly<{job:JobRequest;lead:LeadRef}>
type Observation=Awaited<ReturnType<typeof observe>>
export type CampaignValues=Observation['values']
// Optional continuation inside the same consent and expense checks. Only a
// separate execution can add an observation. Never recycle either example.
type FollowUp=()=>Promise<{
  receipt:CampaignReceipt|PostedReceipt|null;posting?:CampaignPosting;posted?:PostedCheck
  recheck:(result:Pick<Observation,'job'|'lead'|'day'|'wonOn'|'values'|'revision'|'period'>|null)=>Promise<()=>void>
}>
async function compare(actor:StaffScope,baseline:CampaignReceipt,trial:CampaignReceipt,
  inspect?:(left:Candidate,right:Candidate)=>Promise<()=>void>,follow?:FollowUp){
  try{
    const scope=structuredClone(actor)
    requireMatch(typeof window==='undefined'&&scope.role==='admin'&&canonicalId(scope.actorId))
    for(const entry of [baseline,trial])
      requireMatch(entry.flow instanceof SalesFlow&&entry.owner.role==='sales'&&canonicalId(entry.requestId))
    requireMatch(baseline.flow!==trial.flow&&baseline.costs!==trial.costs&&baseline.requestId!==trial.requestId&&
      baseline.ref.dealId!==trial.ref.dealId&&baseline.ref.agreementId!==trial.ref.agreementId)
    const expenses=new Set<number>(),proofs=new Set<string>()
    const left=selected(baseline),right=selected(trial)
    const previous=await observe(scope,left,expenses,proofs)
    const next=await observe(scope,right,expenses,proofs)
    requireMatch(previous.day===next.day)
    const gross=next.values.grossProfitJpy-previous.values.grossProfitJpy
    const net=next.values.contributionJpy-previous.values.contributionJpy
    requireMatch(Number.isSafeInteger(gross)&&Number.isSafeInteger(net))
    // Inspect the selected source only after both director checks, before
    // the final recheck of BOTH campaigns. A new price is never fetched.
    const finish=inspect?await inspect(previous,next):undefined
    const work=follow?await follow():undefined
    const execution=work?.receipt
    const observations=[previous,next]
    if(execution){
      requireMatch((work.posted?execution.flow===null&&execution.origin==='adopted'&&work.posting:
        execution.flow instanceof SalesFlow)&&execution.owner.role==='sales'&&canonicalId(execution.requestId)&&
        [left,right].every(r=>r.flow!==execution.flow&&r.costs!==execution.costs&&r.requestId!==execution.requestId&&
          r.ref.dealId!==execution.ref.dealId&&r.ref.agreementId!==execution.ref.agreementId))
      const actual=await observe(scope,selected(execution),expenses,proofs,work.posting,work.posted)
      requireMatch(actual.day===previous.day)
      observations.push(actual)
    }
    const actual=observations[2]
    const complete=work?await work.recheck(actual?{day:actual.day,wonOn:actual.wonOn,job:actual.job,
      revision:actual.revision,period:actual.period,
      lead:actual.lead,values:actual.values}:null):undefined
    // A stop, revised cost or withdrawn review can arrive while reading
    // the other campaign. Do not fetch a second, potentially different price.
    const checks=await Promise.allSettled(observations.map(row=>row.approval.reread()))
    requireMatch(checks.every(check=>check.status==='fulfilled'))
    for(const row of observations)row.verify()
    finish?.()
    complete?.()
    for(const row of observations)row.approval.current()
    requireMatch(observations.every(row=>row.unchanged())&&actor.role===scope.role&&actor.actorId===scope.actorId)
    return {...restricted,state:'observed',day:previous.day,baseline:previous.values,trial:next.values,
      grossDifferenceJpy:gross,contributionDifferenceJpy:net} as const
  }catch{
    return {...restricted,state:'hold'} as const
  }
}

export function compareCampaignResults(actor:StaffScope,baseline:CampaignReceipt,trial:CampaignReceipt){
  return compare(actor,baseline,trial)
}

// Explicit director choice, independent of the sign of the observed difference.
// Receipt IDs, source and policy are resolved by the server. A return flags
// one item for the marketing owner, not a new assessment or a revision grant.
export type CreativeChoice=Readonly<Pick<EditorialGuide,'sku'|'specRevision'|'basis'|'validUntil'> & {
  option:'baseline'|'trial';baseline:string;trial:string;revision:number
  purpose:Purpose;brandVersion:string;use:'internal-text'
} & ({action:'brief'}|{action:'return';reason:keyof Review['checks']})>
export type Original=Readonly<{source:SalesSource;policy:PilotPolicy}>

async function inspectCreative(choice:CreativeChoice,original:Original,receipt:CampaignReceipt,selected:Candidate){
  const {job,lead}=selected
  const {source,policy}=original
  const {archive}=source
  const version=source.authorizationStamp()
  const edition=stableRecord(policy)
  requireMatch(archive&&typeof version==='string'&&version.trim()&&policy.disabled===false&&
    job.revision===choice.revision&&job.request_id===choice[choice.option]&&choice.use==='internal-text')
  const {record,product}=structuredClone(await source.current())
  const {guide,reviewerId}=record
  const input=draftInput(product,record,'marketing',policy.knowledge,source.now())
  requireMatch(stableRecord(record.ref)===stableRecord(lead)&&record.ownerId===job.owner_id&&
    sameProduct(product,choice)&&input.purpose===choice.purpose&&guide.version===choice.brandVersion&&
    guide.basis===choice.basis&&guide.validUntil===choice.validUntil&&
    record.rightsCleared===true&&record.approvedUse===true&&record.active===true&&record.doNotContact===false&&
    await source.growth(receipt.owner,lead)==='allowed')
  // Marketing's original SalesFlow binding includes the full guide, not
  // just its edition string. Never accept detached text or a copied review.
  const saved=await archive.read({job,policy,stamp:stableRecord([record,product]),assignment:'marketing',reviewerId})
  requireMatch(saved&&saved.assessment&&saved.times&&receiptInOrder(saved))
  const {draft,assessment,times}=saved
  checkDraft(await source.lookup(job),job,saved.attempt)
  requireReview(assessment)
  const latest=receipt.flow.reviews.at(-1)
  requireMatch(draft.assignment==='marketing'&&draft.writerId===job.owner_id&&draft.requestId===job.request_id&&
    draft.revision===job.revision&&draft.text===renderPlan(input,{topic:choice.purpose},!!saved.prior)&&
    assessment.decision==='recommend'&&assessment.reviewerId===reviewerId&&reviewerId!==draft.writerId&&
    assessment.requestId===draft.requestId&&stableRecord(assessment)===stableRecord(latest)&&
    withinRights(guide.validUntil,times.read))
  return ()=>{
    const now=source.now()
    requireMatch(source===original.source&&archive===source.archive&&policy===original.policy&&edition===stableRecord(policy)&&
      inOrder(draft,assessment,now)&&withinRights(guide.validUntil,now)&&version===source.authorizationStamp())
    return {option:choice.option,revision:job.revision,purpose:choice.purpose,capacityMl:input.capacityMl,
      brandVersion:guide.version,specRevision:product.specRevision,use:guide.rights,validUntil:guide.validUntil,
      rightsBasisMatched:true,review:'recommend'} as const
  }
}

export async function readCreativeTask(actor:StaffScope,baseline:CampaignReceipt,trial:CampaignReceipt,
  selection:CreativeChoice|null,original:Original|null,follow?:FollowUp){
  const limits={canPublish:false,canContact:false,canOrder:false} as const
  const held={...limits,state:'hold',next:null} as const
  try{
    if(!selection||!original)return held
    const choice=structuredClone(selection)
    if((choice.option!=='baseline'&&choice.option!=='trial')||choice.baseline!==baseline.requestId||
       choice.trial!==trial.requestId||(choice.action!=='brief'&&choice.action!=='return')||
       (choice.action==='return'&&!conditions.some(([key])=>key===choice.reason)))return held
    let brief:ReturnType<Awaited<ReturnType<typeof inspectCreative>>>|undefined
    const result=await compare(actor,baseline,trial,async(left,right)=>{
      const first=choice.option==='baseline'
      const confirm=await inspectCreative(choice,original,first?baseline:trial,first?left:right)
      return ()=>{brief=confirm()}
    },follow)
    if(result.state!=='observed'||!brief||stableRecord(choice)!==stableRecord(selection))return held
    return choice.action==='return'?
      {...limits,...brief,state:'returned',next:'marketing',reason:choice.reason} as const:
      {...limits,...brief,state:'brief',next:'writer'} as const
  }catch{return held}
}
