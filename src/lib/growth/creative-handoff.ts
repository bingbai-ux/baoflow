// Server-only handoff on the original G05 request. No generator, publisher,
// separate approval ledger or authority to dispatch a job.
import { createHash } from 'node:crypto'
import type { StaffScope } from '../contracts/work'
import { staffForLeads } from '../leads/repository'
import { bindingRecord, stableRecord, validTime, type Assessment, type Binding } from './archive'
import { inspectProduction, readCampaignTask, type Campaign, type CampaignReader } from './campaign'
import { checkCreativeCase, type CaseCreativeStore } from './case-creative'
import { withinRights } from './editorial'
import { canonicalId } from './lead'
import { axes, conditions, requireReview, type Review } from './review'

type Edition=Readonly<{requestId:string;revision:number;series:string;seal:string}>
type Link=Readonly<{selection:string} & (
  {stage:'briefed'}|{stage:'submitted';edition:Edition}|
  {stage:'returned'|'adopted'|'held';edition:Edition;assessment:string}
)>
type Assignment=Readonly<{
  campaign:Campaign;writerId:string;reviewerId:string;version:number;link:Link|null
}>
type Change=Readonly<{link:Link;review:null|{binding:Binding;attempt:number;assessment:Assessment}}>
export interface CreativeStore extends Pick<CampaignReader,'report'> {
  // Return only this actor's assignment. Invalidate on a change to either
  // source, consent, assignment, review, archive or revision, including undo.
  current(actor:StaffScope,id:string):Promise<Assignment|null>
  // Pin this same assignment, selection, actor grant and pending draft.
  // Execute decide once with the storage clock. Commit the original archive
  // assessment and the G05 link together, advancing version. On any conflict
  // roll back both. Never mark a recommendation alone as an adoption.
  commit(actor:StaffScope,expected:Assignment,decide:(at:number)=>Change):Promise<Link>
}

type Command={action:'brief'|'submit'|'resubmit'}|{action:'return'|'adopt'|'hold';review:Review}
const limits={canPublish:false,canContact:false,canOrder:false,canSpend:false} as const
const held={...limits,state:'hold',action:null} as const
const digest=(data:unknown)=>createHash('sha256').update(stableRecord(data)).digest('hex')
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('制作の依頼・担当・審査版を確認してください')
}

function selection({campaign:c,writerId,reviewerId}:Assignment){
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

export function createCreativeHandoff(store:CreativeStore|null=null,identify=staffForLeads){
  return handoff(store,identify,null)
}

// Only the case number is supplied by the caller. A missing resolver never
// makes it a campaign number or enables the standalone exercise path.
export function createCaseCreativeHandoff(store:CaseCreativeStore|null=null,identify=staffForLeads){
  return handoff(store,identify,store)
}

function handoff(store:CreativeStore|null,identify:typeof staffForLeads,byCase:CaseCreativeStore|null){
  async function login(){
    const staff=await identify()
    check(staff&&canonicalId(staff.actor))
    const row=await staff.db.from('profiles').select('role').eq('id',staff.actor).single()
    const role=row.data?.role
    check(!row.error&&(role==='sales'||role==='admin'))
    return Object.freeze({actorId:staff.actor,role} satisfies StaffScope)
  }

  async function openRequest(input:string){
    check(typeof window==='undefined'&&store&&canonicalId(input))
    const actor=await login()
    const scope=byCase&&await byCase.resolve(actor,input)
    check(!byCase||(scope&&scope.target.dealId===input&&canonicalId(scope.campaignId)))
    const id=scope?scope.campaignId:input
    const assigned=await store.current(actor,id)
    check(assigned)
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
    const selected=()=>project?digest([selection(assigned),project.series]):selection(assigned)
    const key=selected()
    const previous=digest(link)
    check(link?link.selection===key:director&&!work)
    const stage=link?.stage??'selected'
    // Only the director loads measured examples or post-execution costs.
    const report=director?await readCampaignTask(id,{
      assigned:async principal=>principal.actorId===directorId?c:null,
      report:stage==='adopted'&&store.report?async(id,revision)=>{
        const row=await store.report!(id,revision)
        return project?project.report(row):row
      }:undefined,
    },identify):null
    if(report)check(report.state===(work?'production':'brief'))
    const copy=work&&await inspectProduction(work,c,reviewer?actor:undefined)
    const edition=work&&copy?{
      requestId:copy.job.request_id,revision:copy.job.revision,
      series:digest([work.event.sourceId,work.event.lead.clientId,work.event.lead.contactId,work.policy]),
      seal:digest([bindingRecord(copy.binding),copy.attempt,copy.draft,copy.prior,copy.finishedAt]),
    }:null
    if(copy)check(copy.job.owner_id===writerId&&copy.binding.reviewerId===reviewerId)
    const unchanged=link&&'edition' in link&&digest(link.edition)===digest(edition)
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

    const token=digest([actor,version,key,previous,edition,...(project?[project.version]:[])])
    await project?.reread(copy)
    const current=await login()
    check(current.actorId===actor.actorId&&current.role===actor.role)
    const verified=await copy?.recheck()
    function validate(at:number){
      verified?.()
      project?.current()
      check(validTime(at)&&withinRights(choice.validUntil,at)&&(!copy||at>=copy.finishedAt)&&
        assigned!.version===version&&assigned!.campaign===c&&c.production===work&&
        selected()===key&&digest(assigned!.link)===previous&&
        c.invalidated===invalidated&&!invalidated.aborted)
    }
    validate(work?work.source.now():c.original.source.now())
    const view={...limits,state:stage,action,version:action?token:null,option:choice.option,
      purpose:choice.purpose,brandVersion:choice.brandVersion,specRevision:choice.specRevision,
      rightsUntil:choice.validUntil,use:choice.use,selectedRevision:choice.revision,
      submittedRevision:edition?.revision??null,adoptedRevision:stage==='adopted'?edition?.revision:null,
      observation:stage==='adopted'&&report?.state==='production'?report.observation:null,
      ...(action==='review'&&copy?{text:copy.draft.text}:{})} as const
    return {actor,assigned,view,decide(command:Command,at:number):Change{
      validate(at)
      if(action==='brief'&&command.action==='brief')return {link:{stage:'briefed',selection:key},review:null}
      check(edition&&copy)
      if((action==='submit'||action==='resubmit')&&command.action===action)
        return {link:{stage:'submitted',selection:key,edition},review:null}
      check(action==='review'&&'review' in command&&actor.actorId===reviewerId)
      const assessment={...reviewInput(command,!!copy.prior),at,reviewerId,requestId:edition.requestId}
      const stage=command.action==='adopt'?'adopted':command.action==='return'?'returned':'held'
      return {link:{stage,selection:key,edition,assessment:digest(assessment)},
        review:{binding:copy.binding,assessment,attempt:copy.attempt}}
    }}
  }

  return {
    async open(id:string){
      try{return (await openRequest(id)).view}catch{return held}
    },
    async save(id:string,version:string,command:Command){
      let writing=false
      try{
        check(store&&typeof version==='string'&&version.length===64)
        const input=structuredClone(command)
        const current=await openRequest(id)
        check(current.view.version===version)
        let expected:string|undefined
        const saved=await store.commit(current.actor,current.assigned,at=>{
          check(!expected)
          const change=current.decide(input,at)
          expected=digest(change.link)
          writing=true
          return change
        })
        check(expected&&expected===digest(saved))
        return {...limits,state:'saved',action:'open'} as const
      }catch{
        return writing?{...limits,state:'unconfirmed',action:'open'} as const:held
      }
    },
  }
}
