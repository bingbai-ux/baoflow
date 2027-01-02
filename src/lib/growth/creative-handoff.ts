// Server-only handoff on the original G05 request. No generator, publisher,
// separate approval ledger or authority to dispatch a job.
import { createHash } from 'node:crypto'
import type { StaffScope } from '../contracts/work'
import { staffForLeads } from '../leads/repository'
import { bindingRecord, stableRecord, validTime, type Assessment, type Binding } from './archive'
import { inspectProduction, readCampaignTask, type Campaign, type CampaignReader } from './campaign'
import { campaignRecords, type CampaignRecords } from './campaign-records'
import { checkCreativeCase, type CaseCreativeStore } from './case-creative'
import type { CampaignPosting } from './case-outcome'
import { checkCreativeApproval, type CreativeApprovalReader, type PlacementCheck } from './creative-approval'
import { checkCreativeAssets, type CreativeAssetReader } from './creative-assets'
import type { CreativePlanReader } from './creative-plan'
import { databaseTime } from './clock'
import { checkCreativeCommit } from './creative-transaction'
import type { Database, Transaction } from './crm-save'
import { readCreativeTask } from './marketing'
import { withinRights } from './editorial'
import { canonicalId } from './lead'
import { axes, conditions, requireReview, type Review } from './review'

type Edition=Readonly<{requestId:string;revision:number;series:string;seal:string}>
type Step=Readonly<(
  {stage:'briefed'}|{stage:'submitted';edition:Edition}|
  {stage:'returned'|'adopted'|'held';edition:Edition;assessment:string}
)>
// Part of the original case request, saved by the same commit as its latest
// link. Only references to the existing archive, never copy or reviewer notes.
type Entry=Readonly<{actorId:string;at:number;fromVersion:number;step:Step}>
type Link=Readonly<{selection:string;history?:readonly Entry[]} & Step>
type Assignment=Readonly<{
  campaign:Campaign;writerId:string;reviewerId:string;version:number;link:Link|null
  reviewEvidence?:Readonly<{version:string;current(at:number):void}>
}>
type Change=Readonly<{link:Link;review:null|{binding:Binding;attempt:number;assessment:Assessment}}>
export interface CreativeStore extends Pick<CampaignReader,'report'> {
  // Return only this actor's assignment. Invalidate on a change to either
  // source, consent, assignment, review, archive or revision, including undo.
  current(actor:StaffScope,id:string):Promise<Assignment|null>
  // Pin this same assignment, selection, actor grant and pending draft.
  // Execute decide once with the storage clock. Commit the original archive
  // assessment and the entire G05 link (including history) together, advancing
  // version. Roll back both on conflict. A recommendation alone is not adoption.
  commit(actor:StaffScope,expected:Assignment,decide:(at:number)=>Change,
    opened?:Readonly<{dealId:string;token:string}>):Promise<Link>
}

type Command={action:'brief'|'submit'|'resubmit'}|{action:'return'|'adopt'|'hold';review:Review}
const limits={canPublish:false,canContact:false,canOrder:false,canSpend:false} as const
const held={...limits,state:'hold',action:null} as const
const blocked={state:'blocked'} as const
const digest=(data:unknown)=>createHash('sha256').update(stableRecord(data)).digest('hex')
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('制作の依頼・担当・審査版を確認してください')
}

export function creativeSelection({campaign:c,writerId,reviewerId}:Assignment){
  const origin=c.original.source.authorizationStamp()
  check(origin?.trim()&&c.choice.action==='brief'&&c.baseline.requestId===c.choice.baseline&&
    c.trial.requestId===c.choice.trial&&c.original.policy.disabled===false)
  return digest([c.id,c.revision,c.directorId,writerId,reviewerId,c.choice,c.original.policy,origin,
    ...[c.baseline,c.trial].map(row=>[row.owner,row.ref,row.requestId,row.flow.reviews.at(-1)])])
}

// Never store caller-supplied reviewer IDs, timestamps or extra fields.
function reviewInput(command:Extract<Command,{review:Review}>,corrected:boolean){
  const review=command.review
  requireReview(review)
  check((command.action==='adopt'&&review.decision==='recommend')||
    (command.action==='return'&&review.decision==='revise'&&!corrected)||
    (command.action==='hold'&&review.decision==='hold'))
  return {decision:review.decision,note:review.note.trim(),
    checks:Object.fromEntries(conditions.map(([key])=>[key,review.checks[key]])) as Review['checks'],
    scores:Object.fromEntries(axes.map(([key])=>[key,review.scores[key]])) as Review['scores']}
}

function exact(value:unknown,keys:readonly string[]){
  return !!value&&typeof value==='object'&&Object.getPrototypeOf(value)===Object.prototype&&
    Reflect.ownKeys(value).length===keys.length&&keys.every(key=>Object.hasOwn(value,key))
}

type ProductionCopy=Awaited<ReturnType<typeof inspectProduction>>
function caseHistory(assigned:Assignment,copy:ProductionCopy|null){
  const {campaign,link,version,writerId,reviewerId}=assigned
  if(!link)return []
  const {selection:key,history,...last}=link
  // A current link alone cannot prove a previous submission or correction.
  check(key&&Array.isArray(history)&&history.length>0&&history.length<=5&&
    stableRecord(last)===stableRecord(history.at(-1)?.step))
  const result=[]
  let previous:Entry|undefined
  for(const entry of history as readonly Entry[]){
    const {step,actorId,at,fromVersion}=entry
    const prior=previous?.step
    check(validTime(at)&&Number.isSafeInteger(fromVersion)&&fromVersion>0&&fromVersion<version&&
      (!previous||(at>=previous.at&&fromVersion>previous.fromVersion)))
    const role=step.stage==='briefed'?'director':step.stage==='submitted'?'writer':'reviewer'
    if(step.stage==='briefed'){
      check(!previous&&actorId===campaign.directorId)
    }else if(step.stage==='submitted'){
      check(actorId===writerId&&(prior?.stage==='briefed'||prior?.stage==='returned')&&
        canonicalId(step.edition.requestId)&&Number.isSafeInteger(step.edition.revision)&&step.edition.revision>0)
      if(copy?.job.request_id===step.edition.requestId)check(copy.finishedAt<=at)
      if(prior.stage==='returned')check(step.edition.series===prior.edition.series&&
        step.edition.requestId!==prior.edition.requestId&&step.edition.revision>prior.edition.revision)
    }else{
      check(prior?.stage==='submitted'&&actorId===reviewerId&&sameEdition(prior.edition,step.edition)&&
        (step.stage!=='returned'||result.length===2))
      const assessment=step.stage==='returned'&&copy?.prior?copy.prior:copy?.assessment
      check(assessment&&assessment.reviewerId===actorId&&assessment.requestId===step.edition.requestId&&
        assessment.at===at&&digest(assessment)===step.assessment&&
        assessment.decision===({adopted:'recommend',returned:'revise',held:'hold'} as const)[step.stage])
    }
    result.push({role,stage:prior?.stage==='returned'?'resubmitted':step.stage,at,
      revision:step.stage==='briefed'?null:step.edition.revision} as const)
    previous=entry
  }
  check(!copy?.prior||history[2]?.step.stage==='returned')
  return result
}

function sameEdition(left:Edition|null,right:Edition|null){
  return stableRecord(left)===stableRecord(right)
}

type Scope=NonNullable<Awaited<ReturnType<CaseCreativeStore['resolve']>>>

// Opening and saving use the same authority, rights, source, edition and
// transition checks. Rebuild this selection under the writer's transaction.
async function inspectAssignment(actor:StaffScope,id:string,assigned:Assignment,scope:Scope|null){
  const {campaign:c,writerId,reviewerId,version,link}=assigned
  const {directorId,choice,production:work,invalidated}=c
  const people=[directorId,writerId,reviewerId]
  check(c.id===id&&people.every(canonicalId)&&new Set(people).size===3&&
    Number.isSafeInteger(version)&&version>0&&Number.isSafeInteger(c.revision)&&c.revision>0&&
    invalidated instanceof AbortSignal&&!invalidated.aborted)
  const director=actor.role==='admin'&&actor.actorId===directorId
  const writer=actor.role==='sales'&&actor.actorId===writerId
  const reviewer=actor.role==='admin'&&actor.actorId===reviewerId
  check(director||writer||reviewer)
  const project=scope&&await checkCreativeCase(scope,assigned)
  const selected=()=>project?digest([creativeSelection(assigned),project.series]):creativeSelection(assigned)
  const key=selected()
  const previous=digest(link)
  check(link?link.selection===key:director&&!work)
  const stage=link?.stage??'selected'
  const copy=work&&await inspectProduction(work,c,reviewer?actor:undefined)
  const edition=work&&copy?{
    requestId:copy.job.request_id,revision:copy.job.revision,
    series:digest([work.event.sourceId,work.event.lead.clientId,work.event.lead.contactId,work.policy]),
    seal:digest([bindingRecord(copy.binding),copy.attempt,copy.draft,copy.prior,copy.finishedAt,
        ...(project?.media?[key]:[])]),
  }:null
  if(copy)check(copy.job.owner_id===writerId&&copy.binding.reviewerId===reviewerId)
  const unchanged=link&&'edition' in link&&sameEdition(link.edition,edition)
  const history=project?caseHistory(assigned,copy):null
  let action:'brief'|'submit'|'resubmit'|'review'|null=null
  if(!link)action='brief'
  else if(link.stage==='briefed'){
    check(!copy||(!copy.assessment&&!copy.prior))
    if(writer&&copy)action='submit'
  }else if(link.stage==='submitted'){
    check(unchanged&&copy&&!copy.assessment)
    if(reviewer)action='review'
  }else if(link.stage==='returned'&&!unchanged){
    check(edition&&copy?.prior&&!copy.assessment&&copy.prior.decision==='revise'&&
      copy.prior.requestId===link.edition.requestId&&digest(copy.prior)===link.assessment&&
      edition.series===link.edition.series&&edition.revision>link.edition.revision)
    if(writer)action='resubmit'
  }else{
    check(unchanged&&copy?.assessment&&digest(copy.assessment)===link.assessment&&
      copy.assessment.decision===({adopted:'recommend',returned:'revise',held:'hold'} as const)[link.stage])
  }

  const {reviewEvidence}=assigned
  const token=digest([actor,version,key,previous,edition,...(project?[project.version]:[]),
    ...(reviewEvidence?[reviewEvidence.version]:[])])
  async function confirm(recheckActor?:()=>Promise<void>){
    await project?.reread(copy)
    if(recheckActor)await recheckActor()
    const verified=await copy?.recheck()
    function validate(at:number){
      verified?.()
      reviewEvidence?.current(at)
      project?.current(at)
      const latest=history?.at(-1)
      if(latest)check(latest.at<=at)
      check(validTime(at)&&withinRights(choice.validUntil,at)&&(!copy||at>=copy.finishedAt)&&
        assigned.version===version&&assigned.campaign===c&&c.production===work&&
        selected()===key&&digest(assigned.link)===previous&&
        c.invalidated===invalidated&&!invalidated.aborted)
    }
    validate(work?work.source.now():c.original.source.now())
    return {validate,decide(command:Command,at:number):Change{
      validate(at)
      function change(step:Step,review:Change['review']=null):Change{
        const entry={actorId:actor.actorId,fromVersion:version,at,step}
        return {link:{...step,selection:key,...(project?{history:[...(link?.history??[]),entry]}:{})},review}
      }
      if(action==='brief'&&command.action==='brief')return change({stage:'briefed'})
      check(edition&&copy)
      if((action==='submit'||action==='resubmit')&&command.action===action)
        return change({stage:'submitted',edition})
      check(action==='review'&&'review' in command&&actor.actorId===reviewerId)
      const assessment={...reviewInput(command,!!copy.prior),at,reviewerId,requestId:edition.requestId}
      const stage=command.action==='adopt'?'adopted':command.action==='return'?'returned':'held'
      return change({stage,edition,assessment:digest(assessment)},
        {binding:copy.binding,assessment,attempt:copy.attempt})
    }}
  }
  return {director,project,stage,history,edition,action,token,copy,link,key,confirm}
}

// The host must already own the private CRM connection and the two
// existing records. All reads under pin (including source/archive) are local
// to tx. Pin the authenticated human separately from the CRM owner, and keep
// assignment, grant, rights and pending draft fixed through commit. A host
// without a shared transaction must not supply this writer.
export interface CreativePersistence extends Database {
  pin(tx:Transaction,dealId:string,campaignId:string):Promise<Readonly<{
    actor:StaffScope;scope:Omit<Scope,'ownerDb'>;assigned:Assignment
  }>|null>
  // Compare and set the matching unreviewed archive attempt and original
  // request version, respectively. Return affected rows. No nested commits.
  assess(tx:Transaction,review:NonNullable<Change['review']>):Promise<number>
  replace(tx:Transaction,campaignId:string,fromVersion:number,link:Link):Promise<number>
}

export function createCaseCreativeStore(reader:Omit<CaseCreativeStore,'commit'>,
  storage:CreativePersistence,planning:CreativePlanReader):CaseCreativeStore{
  check(typeof window==='undefined')
  return {
    async resolve(actor,id){
      const scope=await reader.resolve(actor,id)
      return scope&&{...scope,planning:{actor,reader:planning}}
    },
    current:reader.current.bind(reader),
    report:reader.report?.bind(reader),measurement:reader.measurement?.bind(reader),
    get accounting(){return reader.accounting},
    async commit(actor,expected,decide,opened){
      check(opened&&canonicalId(opened.dealId)&&canonicalId(expected.campaign.id))
      const {dealId,token}=opened
      const {id}=expected.campaign
      const from=expected.version
      return storage.transaction(async tx=>{
        async function read(version:number){
          const pinned=await storage.pin(tx,dealId,id)
          check(pinned&&pinned.actor.actorId===actor.actorId&&pinned.actor.role===actor.role&&
            pinned.scope.target.dealId===dealId&&pinned.assigned.version===version)
          const checked=await inspectAssignment(pinned.actor,id,pinned.assigned,
            {...pinned.scope,ownerDb:tx,planning:{actor:pinned.actor,reader:planning}})
          return {...checked,assigned:pinned.assigned}
        }
        const current=await read(from)
        check(current.action&&current.token===token)
        // The general desk can return the first draft. An internal hold or
        // adoption of a resubmission requires the appointed review store,
        // even if the caller used save() instead of decideRevision().
        if(current.action==='review'&&current.copy?.prior)check(current.assigned.reviewEvidence)
        if(current.action==='brief'){
          const {baseline,trial,choice,original}=current.assigned.campaign
          check((await readCreativeTask(actor,baseline,trial,choice,original)).state==='brief')
        }
        const {validate}=await current.confirm()
        const at=await databaseTime(tx)
        validate(at)
        const {review,link}=decide(at)
        const history=link.history
        const entry=history?.at(-1)
        check(entry&&entry.fromVersion===from&&entry.at===at&&entry.actorId===actor.actorId&&
          digest(history!.slice(0,-1))===digest(current.link?.history??[])&&link.selection===current.key)
        if(current.action==='review'){
          const {copy}=current
          check(copy&&review&&review.attempt===copy.attempt&&
            bindingRecord(review.binding)===bindingRecord(copy.binding)&&
            review.assessment.requestId===copy.job.request_id&&review.assessment.reviewerId===actor.actorId&&
            review.assessment.at===at)
          requireReview(review.assessment)
          check(await storage.assess(tx,structuredClone(review))===1)
        }else check(!review&&link.stage===(current.action==='brief'?'briefed':'submitted'))
        check(await storage.replace(tx,id,from,structuredClone(link))===1)
        // Read our own writes before allowing the host to commit. A missing
        // review, conflicting revision or changed consent rolls both back.
        const saved=await read(from+1)
        check(saved.link&&digest(saved.link)===digest(link)&&saved.key===current.key&&
          digest(saved.project?.version)===digest(current.project?.version)&&
          sameEdition(saved.edition,current.edition)&&
          saved.assigned.reviewEvidence?.version===current.assigned.reviewEvidence?.version&&
          digest(saved.copy?.assessment??null)===digest(review?.assessment??null))
        const final=await saved.confirm()
        // The opening and the writer can hold separate subscriptions to
        // the same two expenses. A new pin cannot undo a prior withdrawal.
        const verify=(at:number)=>{
          expected.reviewEvidence?.current(at)
          final.validate(at)
        }
        verify(await databaseTime(tx))
        checkCreativeCommit(tx,verify)
        return saved.link
      })
    },
  }
}

export function createCreativeHandoff(store:CreativeStore|null=null,identify=staffForLeads){
  return handoff(store,identify,null)
}

// Only the case number is supplied by the caller. A missing resolver never
// makes it a campaign number or enables the standalone exercise path.
export type KeepReviewCheck=(verify:()=>Promise<void>)=>void
export function createCaseCreativeHandoff(store:CaseCreativeStore|null=null,identify=staffForLeads,
  records?:CampaignRecords,assets?:CreativeAssetReader,approval?:CreativeApprovalReader,keepReview?:KeepReviewCheck){
  return handoff(store,identify,store,records,assets,approval,keepReview)
}

function handoff(store:CreativeStore|null,identify:typeof staffForLeads,byCase:CaseCreativeStore|null,
  records?:CampaignRecords,assets?:CreativeAssetReader,approval?:CreativeApprovalReader,keepReview?:KeepReviewCheck){
  async function login(){
    const staff=await identify()
    check(staff&&canonicalId(staff.actor))
    const row=await staff.db.from('profiles').select('role').eq('id',staff.actor).single()
    const role=row.data?.role
    check(!row.error&&(role==='sales'||role==='admin'))
    return Object.freeze({actorId:staff.actor,role} satisfies StaffScope)
  }

  async function inspect(input:string){
    check(typeof window==='undefined'&&store&&canonicalId(input))
    const actor=await login()
    const scope=byCase&&await byCase.resolve(actor,input)
    check(!byCase||(scope&&scope.target.dealId===input&&canonicalId(scope.campaignId)))
    const id=scope?scope.campaignId:input
    const assigned=await store.current(actor,id)
    check(assigned)
    const inspected=await inspectAssignment(actor,id,assigned,scope)
    const confirm=()=>inspected.confirm(async()=>{
      const current=await login()
      check(current.actorId===actor.actorId&&current.role===actor.role)
    })
    return {actor,scope,id,assigned,inspected,confirm,store}
  }

  type Request=Awaited<ReturnType<typeof inspect>>
  async function observe({actor,scope,id,assigned,inspected,store}:Request,checkPlacement?:PlacementCheck){
    const {campaign:c}=assigned
    const {directorId,production:work}=c
    const {director,project,stage}=inspected
    // Verify the adopted edition and its full review history before reading
    // the director's media and cost records. Neither writer nor reviewer
    // needs either source to inspect the handoff.
    let recordsForCase:ReturnType<typeof campaignRecords>|undefined
    if(director&&stage==='adopted'&&records!==undefined){
      check(project?.media&&scope)
      recordsForCase=campaignRecords(records,actor,scope.target,project.media.medium,assigned,checkPlacement)
    }
    const reports=recordsForCase??store
    const measurements=recordsForCase??byCase
    let costs:CampaignPosting['usageCosts']
    const report=director?await readCampaignTask(id,{
      assigned:async principal=>principal.actorId===directorId?c:null,
      report:stage==='adopted'&&reports.report?(id,revision)=>reports.report!(id,revision):undefined,
      receipt:project&&measurements?async(principal,row)=>{
        const conversion=await project.receipt(measurements,principal,row,identify)
        costs=conversion?.posting.usageCosts
        return conversion
      }:undefined,
    },identify):null
    if(report)check(report.state===(work?'production':'brief'))

    return {report,costs,verify:recordsForCase?.confirm}
  }

  async function openRequest(input:string,reviewerOnly=false){
    const current=await inspect(input)
    const {actor,scope,assigned,inspected,confirm}=current
    const {choice}=assigned.campaign
    const {director,project,stage,history,edition,action,token,copy,link}=inspected
    if(reviewerOnly)check(byCase&&project?.media&&actor.role==='admin'&&actor.actorId===assigned.reviewerId)
    const {report,verify}=await observe(current)
    const {decide,validate}=await confirm()
    // The case route still has to await the authenticated assignment. Retain
    // this exact text grant, brand edition and both costs through that read.
    if(reviewerOnly&&scope&&keepReview){
      const observed=scope.source.now()
      keepReview(async()=>{
        const at=await databaseTime(scope.ownerDb)
        check(at>=observed)
        validate(at)
      })
    }
    verify?.()
    // A returning reviewer can see their own reason while judging the
    // replacement. No previous copy, scores or note in the shared history.
    const returned=action==='review'&&project&&copy?.prior?history?.find(entry=>entry.stage==='returned'):null
    const correction=returned&&copy?.prior
    if(correction)check(correction.reviewerId===actor.actorId&&correction.decision==='revise'&&
      correction.note?.trim()&&correction.note.length<=300&&returned.revision!==null&&
      edition&&returned.revision<edition.revision)
    const view={...limits,state:stage,action,version:action?token:null,option:choice.option,
      purpose:choice.purpose,brandVersion:choice.brandVersion,specRevision:choice.specRevision,
      rightsUntil:choice.validUntil,use:choice.use,selectedRevision:choice.revision,
      ...(project?.media?{medium:project.media.medium,permissionUntil:project.media.validUntil}:{}),
      submittedRevision:project?(link&&'edition' in link?link.edition.revision:null):edition?.revision??null,
      adoptedRevision:stage==='adopted'?edition?.revision:null,
      observation:stage==='adopted'&&report?.state==='production'?report.observation:null,
      ...(project&&director&&stage==='adopted'?{measurement:
        report?.state==='production'&&report.observation?.values&&report.next===null?'observed':'hold'}:{}),
      ...(history?{history,draftRevision:edition?.revision??null}:{}),
      ...(correction?{correction:{revision:returned.revision,note:correction.note}}:{}),
      ...(action==='review'&&copy?{text:copy.draft.text}:{})} as const
    return {actor,assigned,view,decide}
  }

  async function revision(id:string){
    const current=await openRequest(id,true)
    const {actor,assigned,view}=current
    const {link,version,reviewEvidence}=assigned
    const history=link?.history
    check(reviewEvidence&&link&&history&&history.length===version-1&&history[2]?.step.stage==='returned'&&
      history[3]?.step.stage==='submitted')
    // The verified selection includes the case, customer, people and medium.
    // The fifth entry records the decision. A fresh connection must still
    // match both jobs and expense editions when reconciling a lost reply.
    const stamp=digest([id,actor,link.selection,history.slice(0,4),reviewEvidence.version])
    if(link.stage==='adopted'||link.stage==='held'){
      check(history.length===5)
      return {current,result:{state:link.stage,stamp} as const}
    }
    check(history.length===4&&link.stage==='submitted'&&view.action==='review'&&
      view.version&&typeof view.text==='string'&&view.text.trim()&&view.correction)
    return {current,result:{state:'review',stamp,version:view.version,text:view.text,previous:view.correction.note} as const}
  }

  async function commit(id:string,version:string,input:Command,current:Awaited<ReturnType<typeof openRequest>>){
    let writing=false
    try{
      check(store&&current.view.version===version)
      let expected:string|undefined
      const saved=await store.commit(current.actor,current.assigned,at=>{
        check(!expected)
        const change=current.decide(input,at)
        expected=digest(change.link)
        writing=true
        return change
      },byCase?{dealId:id,token:version}:undefined)
      check(expected&&expected===digest(saved))
      return {...limits,state:'saved',action:'open'} as const
    }catch{
      return writing?{...limits,state:'unconfirmed',action:'open'} as const:held
    }
  }

  return {
    // The authenticated director can reconcile production costs before
    // any placement or sale exists. No job keys or accounting data leave.
    async usage(id:string){
      try{
        const {actor,scope,assigned,inspected,confirm}=await inspect(id)
        const {director,stage,project,copy}=inspected
        check(director&&scope&&stage==='adopted'&&project?.media&&copy&&records)
        const costs=campaignRecords(records,actor,scope.target,project.media.medium,assigned)
        const amounts=await project.usage(actor,costs.draftCosts)
        const {validate}=await confirm()
        validate(await databaseTime(scope.ownerDb))
        costs.confirm()
        return {...limits,state:'confirmed',...amounts} as const
      }catch{return {...limits,state:'hold'} as const}
    },
    // A single director read. Existing observations and pre-publication
    // checks remain independent for cases without a signed placement.
    async reconcile(id:string){
      const restricted={...limits,canApprove:false} as const
      const missing={...restricted,state:'hold',observation:null,costs:null} as const
      try{
        const current=await inspect(id)
        const {actor,scope,assigned,inspected,confirm}=current
        const {director,stage,project,copy}=inspected
        check(director&&scope&&stage==='adopted'&&project?.media&&copy&&records&&approval)
        const start=await databaseTime(scope.ownerDb)
        const permission=await checkCreativeApproval(approval,actor,scope,assigned,
          copy.binding.stamp,project.media.medium,start,assets&&{reader:assets,validUntil:project.media.validUntil})
        // Asset access may advance the clock. Validate after the library
        // read, while retaining the original cutoff for the observation.
        const ready=await databaseTime(scope.ownerDb)
        check(permission(ready).state==='matched')
        const {report,costs,verify}=await observe(current,execution=>{
          check(execution.observedAt<=start&&permission(ready,execution).state==='matched')
        })
        check(verify&&costs&&report?.state==='production'&&report.next===null&&
          report.observation?.values&&report.observation.accounting)
        const {validate}=await confirm()
        const at=await databaseTime(scope.ownerDb)
        validate(at)
        verify()
        check(at>=ready&&permission(at).state==='matched')
        // Totals include costs already in gross profit. Only the additional
        // portion is in acquisitionJpy, calculated once by the posting reader.
        return {...restricted,state:'matched',observation:report.observation,costs:{
          productionJpy:costs.model.total,additionalProductionJpy:costs.model.additional,
          mediaJpy:costs.media.total,additionalMediaJpy:costs.media.additional,
        }} as const
      }catch{return missing}
    },
    async publication(id:string){
      const restricted={...limits,canApprove:false} as const
      try{
        const {actor,scope,assigned,inspected,confirm}=await inspect(id)
        const {director,stage,project,copy}=inspected
        check(director&&scope&&stage==='adopted'&&project?.media&&copy)
        const verify=approval&&await checkCreativeApproval(approval,actor,scope,assigned,
          copy.binding.stamp,project.media.medium,await databaseTime(scope.ownerDb),
          assets&&{reader:assets,validUntil:project.media.validUntil})
        const {validate}=await confirm()
        const at=await databaseTime(scope.ownerDb)
        validate(at)
        return {...restricted,...(verify?verify(at):{state:'unconfirmed'} as const)}
      }catch{return {...restricted,state:'hold'} as const}
    },
    async materials(id:string){
      const restricted={...limits,canPrint:false,canReuse:false} as const
      try{
        check(byCase&&assets)
        const {actor,scope,assigned,inspected,confirm}=await inspect(id)
        const {stage,project,copy}=inspected
        check(stage==='adopted'&&scope&&project?.media&&copy)
        const verify=await checkCreativeAssets(assets,actor,scope,assigned,copy.binding.stamp,project.media)
        const {validate}=await confirm()
        const at=await databaseTime(scope.ownerDb)
        validate(at)
        return {...restricted,...verify(at)}
      }catch{return {...restricted,state:'hold'} as const}
    },
    async open(id:string){
      try{return (await openRequest(id)).view}catch{return held}
    },
    async save(id:string,version:string,command:Command){
      try{
        check(store&&typeof version==='string'&&version.length===64)
        return commit(id,version,structuredClone(command),await openRequest(id))
      }catch{return held}
    },
    async recheck(id:string){
      try{
        check(arguments.length===1&&byCase)
        return (await revision(id)).result
      }catch{return blocked}
    },
    async decideRevision(id:string,stamp:string,version:string,review:Review){
      try{
        check(arguments.length===4&&byCase&&typeof stamp==='string'&&typeof version==='string'&&
          exact(review,['decision','note','checks','scores'])&&exact(review.checks,conditions.map(([k])=>k))&&
          exact(review.scores,axes.map(([k])=>k)))
        const input=structuredClone(review)
        requireReview(input)
        check(input.decision==='recommend'||input.decision==='hold')
        const {current,result}=await revision(id)
        check(result.state==='review'&&result.stamp===stamp&&result.version===version)
        const adopt=input.decision==='recommend'
        const saved=await commit(id,version,{action:adopt?'adopt':'hold',review:input},current)
        if(saved.state==='unconfirmed')return {state:'unknown'} as const
        if(saved.state!=='saved')return blocked
        return {state:adopt?'adopted':'held',stamp} as const
      }catch{return blocked}
    },
  }
}
