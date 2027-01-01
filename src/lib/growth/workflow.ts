import { staffForLeads } from '../leads/repository'
import { stableRecord, type GrowthArchive } from './archive'
import { bindBrandLibrary, type BrandReader } from './brand-library'
import { createCaseInbox, type CaseDrafts } from './case-inbox'
import { createCommunicationInbox, type CommunicationGuard, type CommunicationReader } from './communication'
import { readCrmFields, type CrmTarget } from './crm'
import { assignedCrmTarget } from './crm-account'
import { createCrmArchive, type CrmArchiveStore } from './crm-archive'
import { createSalesDesk, hold, type DeskServices } from './desk'
import type { DraftLease } from './engine'
import { readSalesIntake } from './intake'
import { createDraftJobs, type DraftAssignment } from './job-store'
import { canonicalId } from './lead'
import { bindSalesFollow, type FollowAuthority } from './sales-follow'

type Database=Parameters<typeof createDraftJobs>[0] & Parameters<typeof createCrmArchive>[0] &
  Parameters<typeof readCrmFields>[0]
type Materials=Pick<NonNullable<Awaited<ReturnType<DeskServices['resolve']>>>,
  'current'|'research'|'authorizationStamp'> & {assignment:DraftAssignment;occurredAt:string}

// Provided once per server request. The caller of a case operation supplies
// only the deal and, when applicable, the version they saw and their decision.
// Neither the actor nor a claim, a reviewer or a model comes from a form.
export type SalesRuntime=Pick<DeskServices,'planner'|'policy'> & Pick<CaseDrafts,'companyEvidence'|'partnerEvidence'> & {
  ownerDb:(owner:string)=>Promise<Database|null>
  storage:CrmArchiveStore
  reviewRequest:NonNullable<DeskServices['reviewRequest']>
  // Return the same private assignment and receipt on a retry. This lookup
  // must not reserve usage or generate a draft.
  proposed:(owner:string,target:CrmTarget)=>Promise<DraftAssignment|null>
  materials:(actor:string,requestId:string)=>Promise<Materials|null>
  // Optional only for the existing fixed-template route. Once provided,
  // an unavailable/withdrawn library must never fall back to that route.
  brandLibrary?:BrandReader
  communication?:CommunicationReader['original']
}

const limits={canContact:false,canOrder:false} as const
const unknown={...limits,state:'hold',reason:'result-unknown',action:'lookup'} as const
const same=(left:unknown,right:unknown)=>stableRecord(left)===stableRecord(right)

// Scope the archive to this request and its current server connection. A
// reused request number must never acquire another person's stored decision.
function connect(runtime:SalesRuntime){
  const reader=runtime.brandLibrary
  const archives=new Map<string,{db:Database;stamp:string;archive:GrowthArchive
    assignment:DraftAssignment;guard?:Awaited<ReturnType<typeof bindBrandLibrary>>['guard']}>()
  function brandFor(a:DraftAssignment){
    const row=archives.get(a.requestId)
    return row&&runtime.brandLibrary===reader&&same(row.assignment,a)?row.guard:null
  }
  return {
    brandFor,policy:runtime.policy,planner:runtime.planner,ownerDb:actor=>runtime.ownerDb(actor),
    ...('companyEvidence' in runtime?{companyEvidence:runtime.companyEvidence}:{}),
    get partnerEvidence(){return runtime.partnerEvidence},
    reviewRequest:(...args)=>runtime.reviewRequest(...args),
    async resolve(request,actor){
      if(!canonicalId(request)||!canonicalId(actor))return null
      const material=await runtime.materials(actor,request)
      if(!material)return null
      const saved=structuredClone(material.assignment)
      const {target,ownerId,reviewerId,requestId}=saved
      if(requestId!==request||ownerId===reviewerId||(actor!==ownerId&&actor!==reviewerId)||
        !Number.isFinite(Date.parse(material.occurredAt)))return null
      const db=await runtime.ownerDb(ownerId)
      if(!db)return null
      const jobs=createDraftJobs(db,runtime.storage.registry,{actorId:ownerId,role:'sales'})
      const active=await jobs.status(target.dealId)
      if(!active||!same(active.assignment,saved)||
        await runtime.reviewRequest(reviewerId,target.dealId)!==request)return null
      const lead=target.lead
      const event={kind:'lead.review',eventId:request,sourceId:lead.leadId,revision:lead.version,
        occurredAt:material.occurredAt,lead} as const
      if(runtime.brandLibrary!==reader)return null
      const library=reader===undefined?null:
        await bindBrandLibrary(reader,actor,saved,db,material,event,runtime.policy.knowledge)
      if(runtime.brandLibrary!==reader)return null
      const stamp=stableRecord([saved,material.occurredAt,library?.stamp])
      const existing=archives.get(request)
      if(existing&&(existing.db!==db||existing.stamp!==stamp))return null
      const archive=existing?.archive??createCrmArchive(db,runtime.storage,saved,library?.invalidated,library?.guard.pin)
      archives.set(request,{db,stamp,archive,assignment:saved,guard:library?.guard})
      return {
        target,ownerDb:db,archive,event,references:library?.references,
        current:library?.current??(()=>material.current()),
        authorizationStamp:library?.authorizationStamp??(()=>material.authorizationStamp()),
        research:material.research?.bind(material),
      }
    },
  } satisfies CaseDrafts & {brandFor:typeof brandFor}
}

// Without the assigned storage, the existing authenticated consultation and
// company checks remain available. An unavailable receipt is never a new job.
export function createSalesWorkflow(runtime:SalesRuntime|null=null,identify:typeof staffForLeads=staffForLeads,
  follow?:FollowAuthority){
  if(typeof window!=='undefined')throw Error('営業処理はサーバー専用です')
  const services=runtime?connect(runtime):null
  const inbox=createCaseInbox(services,identify)
  const original=runtime?.communication
  // Only the original handoff is read inside this inbox. It never invokes
  // the sales guidance or submits a contact, even when operations has work.
  const communication=createCommunicationInbox(services&&original?{
    ownerDb:services.ownerDb,salesResult:inbox.salesResult,
    original:key=>runtime?.communication===original?original.call(runtime,key):Promise.resolve(null),
  }:null,identify)
  async function context(dealId:string){
    if(!runtime||!canonicalId(dealId))return null
    const staff=await identify()
    if(!staff||!canonicalId(staff.actor))return null
    const actor={actorId:staff.actor,role:'sales'} as const
    const db=await runtime.ownerDb(actor.actorId)
    if(!db)return null
    const target=await assignedCrmTarget(db,actor.actorId,dealId)
    const intake=await readSalesIntake(target,async()=>{
      const current=await identify()
      return current?.actor===actor.actorId?current:null
    })
    if(intake.status!=='checked'||intake.permission!=='allowed')return null
    await readCrmFields(db,actor,target)
    return {actor,target,db,jobs:createDraftJobs(db,runtime.storage.registry,actor)}
  }
  const continuation=bindSalesFollow(runtime,follow,identify,context,inbox.salesResult,communication.review,services?.brandFor)

  async function request(dealId:string){
    let writing=false
    try{
      if(!runtime)return hold('unavailable')
      const contextNow=await context(dealId)
      if(!contextNow)return hold('access')
      const {actor,target,jobs}=contextNow
      const prior=await jobs.status(dealId)
      if(prior)return same(prior.assignment.target,target)?lookup(dealId):hold('verification')
      const proposal=await runtime.proposed(actor.actorId,structuredClone(target))
      if(!proposal)return hold('verification')
      const assignment=structuredClone(proposal)
      if(!same(target,assignment.target)||assignment.ownerId!==actor.actorId||
         assignment.ownerId===assignment.reviewerId||!canonicalId(assignment.reviewerId)||
         !canonicalId(assignment.requestId)||assignment.requestId===target.requestId||
         await runtime.reviewRequest(assignment.reviewerId,dealId)!==assignment.requestId||
         (await identify())?.actor!==actor.actorId)return hold('verification')
      writing=true
      await jobs.enqueue(assignment)
      return await lookup(dealId)
    }catch{return writing?unknown:hold('unavailable')}
  }

  async function lookup(dealId:string,limit?:'recovery'){
    try{
      const current=await context(dealId)
      if(!current)return hold(runtime?'access':'unavailable')
      const receipt=await current.jobs.inspect(current.target)
      if(!receipt)return hold('verification')
      if((await identify())?.actor!==current.actor.actorId)return hold('access')
      if(receipt.interrupted){
        if(receipt.assigned?.aborted!==false)return unknown
        const routed={...unknown,next:'recovery'} as const
        // Even if COMMIT replied late, the original #11 row can establish
        // that it is awaiting reconciliation. It cannot establish delivery.
        if(receipt.status==='review')return {...routed,recovery:'pending'} as const
        return receipt.version?{...routed,version:receipt.version}:routed
      }
      if(limit==='recovery')return hold('verification')
      if(receipt.status==='queued')return {...limits,state:'queued',action:'lookup'} as const
      return await inbox.draftTask(dealId)
    }catch{return unknown}
  }

  // Private worker entry only. The existing dispatcher may still supply
  // processClaim directly. Looking up a case never invokes either operation.
  async function claimDraft(dealId:string){
    try{
      if(!runtime?.storage.registry.targeted)return hold('unavailable')
      const current=await context(dealId)
      if(!current)return hold('access')
      const ticket=await current.jobs.status(dealId)
      if(!ticket||!same(ticket.assignment.target,current.target)||
        ticket.lease.status!=='queued'||ticket.lease.attempts!==0)return hold('verification')
      if((await identify())?.actor!==current.actor.actorId)return hold('access')
      const {lease}=await current.jobs.claim(ticket.assignment)
      if((await identify())?.actor!==current.actor.actorId)return unknown
      return {...limits,state:'claimed',lease} as const
    }catch{return unknown}
  }

  // A referral to #11 review is not an editorial verdict or a declaration
  // of completion. Re-open the existing ticket on uncertain commit, never
  // repeat the transition, charge again or re-run an expired attempt.
  async function recover(dealId:string,version:string){
    try{
      if(!runtime?.storage.registry.targeted||!runtime.storage.registry.recovery)return hold('unavailable')
      if(typeof version!=='string'||!(/^[a-f0-9]{64}$/).test(version))return hold('input')
      const current=await context(dealId)
      if(!current||(await identify())?.actor!==current.actor.actorId)return hold('access')
      await current.jobs.recover(current.target,version)
      if((await identify())?.actor!==current.actor.actorId)return unknown
      return {...limits,state:'referred',action:'lookup'} as const
    }catch{return unknown}
  }

  // For the existing worker only. The common dispatcher has already acquired
  // the lease. A browser request or a result lookup cannot claim or rerun it.
  async function processClaim(dealId:string,lease:DraftLease){
    try{
      if(!services||lease?.kind!=='draft'||lease.status!=='running')return hold('verification')
      const claimed=structuredClone(lease)
      const current=await context(dealId)
      if(!current||current.actor.actorId!==claimed.owner_id)return hold('access')
      const {jobs,target}=current
      const receipt=await jobs.status(dealId)
      if(!receipt||!same(receipt.assignment.target,target)||
        receipt.assignment.requestId!==claimed.request_id)return hold('verification')
      const assigned=await jobs.claim(receipt.assignment,claimed)
      const worker=createSalesDesk({...services,claimed:assigned},identify)
      return await worker.prepareAssigned(claimed.request_id)
    }catch{return unknown}
  }
  // This is the sales-side reading of the record. It cannot reserve, run or
  // confirm a draft. Never substitute the account task after a failed lookup.
  async function caseGuidance(dealId:string,retain?:(guard:CommunicationGuard)=>void){
    const item=(note:string,action:string,dueOn:string|null=null)=>({...limits,note,action,dueOn})
    if(!canonicalId(dealId))return null
    if(!runtime){
      const result=await inbox.accountTask(dealId)
      return result.next?item('相談記録',result.next):null
    }
    const state=await lookup(dealId)
    if(state.state==='queued'||state.state==='reserved')
      return item('原稿の準備中','同じ受付の状況を確認してください')
    if(state.state==='review')return item('審査担当が確認中','審査結果をお待ちください')
    if(state.state==='hold'&&'next' in state&&state.next==='recovery'){
      if('recovery' in state&&state.recovery==='pending')
        return item('復旧担当の照合待ち','元の受付で照合結果を確認してください')
      return item('原稿の処理が中断しています','再作成せず、復旧担当に元の受付の照合を依頼してください')
    }
    if(state.state==='hold'&&state.reason!=='review'&&state.reason!=='revise'){
      // A #9 follow advances the consultation. The preceding receipt is no
      // longer a current draft. Its exact follow event is the only recovery.
      if(follow&&(state.reason==='verification'||state.reason==='result-unknown')){
        const entry=await continuation.followUp(dealId)
        if(entry.state==='recorded')return item('次の対応を記録済み','元の相談で次の対応を確認してください',entry.dueOn)
      }
      return state.reason==='result-unknown'?'unknown' as const:null
    }
    const saved=await inbox.salesResult(dealId)
    if(saved.state!=='recorded')return null
    if(saved.decision!=='recommend')
      return item(saved.reason??'独立審査で保留','相談記録と未確認の条件を照合してください',saved.dueOn)
    if(saved.receivedAt===null)
      return item('審査済み・引取前','審査した原稿と申し送りを確認してください',saved.dueOn)
    if(!original){
      if(runtime.communication)return null
      retain?.({current:()=>!runtime.communication,reread:async()=>same(saved,await inbox.salesResult(dealId))})
      return item('社内引取済み。送信・到達は未確認','案件の連絡記録を確認してください')
    }
    const result=await communication.guidance(dealId,saved,retain)
    return result?item(result.note,result.action):'contact-hold' as const
  }
  async function caseTask(dealId:string){
    const result=await caseGuidance(dealId)
    if(result==='contact-hold')return {...limits,note:'送信・到達は未確認',
      action:'担当と利用許可、案件の連絡記録を確認してください',dueOn:null}
    if(result==='unknown')return {...limits,note:'結果が未確認です',action:'再作成せず元の受付を確認してください',dueOn:null}
    return result??{...limits,note:'受付内容を確認できません',action:'元の相談で担当と利用の許可を確認してください',dueOn:null}
  }
  // Owner-only references for an existing ticket. Never issue a job or
  // return a prior draft, a customer's contact, an approval or a free note.
  async function brandTask(dealId:string){
    const held={...limits,state:'hold',canReuse:false} as const
    try{
      if(!services||!runtime?.brandLibrary)return held
      const current=await context(dealId)
      if(!current)return held
      const {actor,target,jobs}=current
      const ticket=await jobs.status(dealId)
      if(!ticket||!same(ticket.assignment.target,target)||
        !['queued','running','done'].includes(ticket.lease.status))return held
      const task=await services.resolve(ticket.assignment.requestId,actor.actorId)
      if(!task?.references||!same(task.target,target)||(await identify())?.actor!==actor.actorId)return held
      const result=await task.references()
      if((await identify())?.actor!==actor.actorId||!services.brandFor(ticket.assignment)?.current())return held
      return result
    }catch{return held}
  }
  return {inbox,communication,request,lookup,claimDraft,recover,processClaim,caseTask,caseGuidance,brandTask,...continuation}
}
