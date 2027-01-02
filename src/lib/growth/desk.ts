// Internal server composition, not a public route or a callable Server Action.
// Only execute() accepts a client message. The host owns every dependency.
import { createHash } from 'node:crypto'
import { staffForLeads } from '../leads/repository'
import type { StaffScope } from '../contracts/work'
import { stableRecord, type GrowthArchive, type Reservation, type ReviewerCheck } from './archive'
import { assignedProjectFrom, crmDraftReader, CrmReadError, type CrmTarget, readCrmFields } from './crm'
import { salesClock } from './clock'
import { AgentExercise, remainingLease, type DraftLease, type ExerciseModel, type PilotPolicy } from './engine'
import { canonicalId, requireConsent, type LeadEvent } from './lead'
import { companyBrief } from './account'
import { draftInput } from './editorial'
import { axes, conditions, requireReview, type Review } from './review'
import { jobFor, SalesFlow, type DraftInput, type SalesSource } from './sales'

type Principal={actor:string;db:{
  rpc(name:'phase1_lead_growth',args:{p_lead_id:string;p_client_id:string;p_contact_id:string}):
    PromiseLike<{data:unknown;error:unknown}>
}}
type Assigned=Pick<SalesSource,'current'|'authorizationStamp'|'research'> & {
  event:LeadEvent; target:CrmTarget; ownerDb:Parameters<typeof readCrmFields>[0]; archive:GrowthArchive
}
export type DeskServices={
  resolve:(requestId:string,actor:string)=>Promise<Assigned|null>
  policy:PilotPolicy; planner:ExerciseModel<DraftInput>
  // The server resolves an ID on entry. Inside a receipt transaction it
  // pins that assignment until commit and exposes a local revocation signal.
  reviewRequest?:(actor:string,dealId:string,tx?:Assigned['ownerDb'])=>
    Promise<string|null|Readonly<{requestId:string;revoked:AbortSignal}>>
  // The worker pins the existing claim and its server-side assignment.
  // A #11 lease alone does not designate a project or a reviewer.
  claimed?:Readonly<{lease:DraftLease;target:CrmTarget;reviewerId:string}>
}

type Receipt=Pick<DraftLease,'status'|'attempts'|'lease_until'|'result_id'> & {
  lead_id:string;client_id:string;contact_id:string;version:number
  intake_id:string;draft_id:string
}

// Both creation and reopening must resolve the same single consultation
// job. Never use the initial consultation receipt as a draft request.
export async function assignedCaseDraft(db:Assigned['ownerDb'],dealId:string,actor:string,lease?:DraftLease){
  // Check the claim in the projection. Filtering on it would hide a second
  // job for the same consultation and revision.
  const {rows}=await db.query<Receipt & {claimed:boolean}>(`
    select l.id as lead_id,l.client_id,d.contact_id,l.version,
           o.request_id as intake_id,j.request_id as draft_id,j.status,j.attempts,j.lease_until::text,j.result_id,
           ${lease?`j.attempts=$3 and ((j.status='done' and j.result_id=j.request_id) or
             (j.status='running' and j.lease_until=$4::timestamptz and j.lease_until>clock_timestamp()))`:'true'} as claimed
    ${assignedProjectFrom}
      join bao_jobs.work j on j.kind='draft' and j.owner_id=p.id and j.source_id=l.id and j.revision=l.version
    limit 2`,[dealId,actor,...(lease?[lease.attempts,lease.lease_until!]:[])])
  const row=rows[0]
  if(rows.length!==1||!row.claimed||![row.lead_id,row.client_id,row.contact_id,row.intake_id,row.draft_id].every(canonicalId)||
    row.intake_id===row.draft_id||!Number.isSafeInteger(row.version)||row.version<1)return null
  return row
}

export function matchesIntake(row:Receipt,target:CrmTarget){
  const {lead}=target
  return target.requestId===row.intake_id&&lead.leadId===row.lead_id&&lead.clientId===row.client_id&&
    lead.contactId===row.contact_id&&lead.version===row.version
}

type Command={requestId:string}&(
  {action:'open'}|{action:'review';revision:number;review:Review}|{action:'handoff';revision:number}
)

function exact(value:unknown,keys:readonly string[]):value is Record<string,unknown>{
  return !!value && typeof value==='object' && Object.getPrototypeOf(value)===Object.prototype &&
    Reflect.ownKeys(value).length===keys.length && keys.every(key=>Object.hasOwn(value,key))
}

function parse(message:unknown):Command|null{
  if(!message||typeof message!=='object')return null
  const data=structuredClone(message) as Record<string,unknown>
  const {action,requestId,revision,review}=data
  if(typeof requestId!=='string'||!canonicalId(requestId))return null
  const fields=['action','requestId']
  if(action==='open'&&exact(data,fields))return {action,requestId}
  if(typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<1)return null
  if(action==='handoff'&&exact(data,[...fields,'revision']))return {action,requestId,revision}
  if(action!=='review'||!exact(data,[...fields,'revision','review'])||
    !exact(review,['decision','note','checks','scores'])||
    !exact(review.checks,conditions.map(([k])=>k))||!exact(review.scores,axes.map(([k])=>k)))return null
  requireReview(review as Review)
  return {action,requestId,revision,review:review as Review}
}

const restrictions={canContact:false,canOrder:false} as const
export function hold(reason:'input'|'access'|'verification'|'unavailable'|'review'|'revise'|'existing'){
  return {...restrictions,state:'hold',reason,next:reason==='revise'||reason==='review'?'sales':null} as const
}
// This is a receipt only. A change can commit after our last read and
// before the caller receives it. Never return a usable draft on a write.
function saved(){
  return {...restrictions,state:'saved',next:null} as const
}
function opened(view:Awaited<ReturnType<SalesFlow['reopen']>>){
  if(view.decision==='hold'||view.decision==='revise')return hold(view.decision==='hold'?'review':'revise')
  if(view.handed)return {...restrictions,state:'handed',next:null} as const
  const ready=view.decision==='recommend'
  return {...restrictions,state:ready?'ready':'review',next:ready?'sales':'reviewer',
    text:view.text,revision:view.revision} as const
}

type Display=Extract<ReturnType<typeof opened>,{text:string}>
export type DeskStatus=Exclude<ReturnType<typeof opened>,Display>|Omit<Display,'text'|'revision'>
export type DeskView=DeskStatus|Display|(Display&{readonly draftVersion:string})
export type DeskReceipt=ReturnType<typeof hold>|ReturnType<typeof saved>

// Rebuild the public receipt from allowlisted fields even if the internal
// result grows additional metadata or content in a later change.
function receiptOnly(result:DeskReceipt|DeskView):DeskReceipt{
  if(result.state==='saved')return saved()
  return hold(result.state==='hold'?result.reason:'verification')
}

// Only the server case adapter sets this context. A digest is a version
// comparison, never permission to read, review or use a draft.
type CaseUse='status'|'open'|{expected:string}
class Unassigned extends Error {}

export function createSalesDesk(services:DeskServices,identify:()=>Promise<Principal|null>=staffForLeads,caseUse?:CaseUse){
  if(typeof window!=='undefined')throw Error('営業受付はサーバー専用です')
  const claimed=services.claimed && structuredClone(services.claimed)
  async function attach(requestId:string,expected?:string,preparing=false,history?:Receipt){
    const staff=await identify()
    if(!staff||!canonicalId(staff.actor)||(expected&&staff.actor!==expected))throw new Unassigned()
    const actorId=staff.actor
    const task=await services.resolve(requestId,actorId)
    if(!task||task.event.eventId!==requestId)throw new Unassigned()
    const {ownerDb,archive}=task
    const target=structuredClone(task.target)
    const dealId=target.dealId
    if(!archive?.forCrm)throw new CrmReadError('unavailable')
    const event=structuredClone(task.event)
    const {record,product}=await task.current()
    const {ownerId,reviewerId}=record
    const role=actorId===ownerId?'sales':actorId===reviewerId?'admin':null
    if(!role)throw new Unassigned()
    const lease=preparing?claimed?.lease:undefined
    if(preparing){
      if(role!=='sales')throw new Unassigned()
      if(!claimed||!lease||!services.reviewRequest)throw new CrmReadError('unavailable')
      if(lease.status!=='running'||lease.kind!=='draft'||lease.result_id!==null||
        !Number.isSafeInteger(lease.attempts)||lease.attempts<1||lease.attempts>3||
        !lease.lease_until||!Number.isFinite(Date.parse(lease.lease_until))||
        lease.request_id!==requestId||lease.owner_id!==ownerId||lease.source_id!==target.lead.leadId||
        lease.revision!==target.lead.version||claimed.reviewerId!==reviewerId||ownerId===reviewerId||
        stableRecord(claimed.target)!==stableRecord(target))throw new CrmReadError('mismatch')
    }
    const scope:StaffScope={actorId,role}
    const owner:StaffScope={actorId:ownerId,role:'sales'}
    const reader=crmDraftReader({db:ownerDb,actor:owner},target,record,{
      async growth(caller,ref){
        if(caller.actorId!==actorId||caller.role!==role)throw new CrmReadError('mismatch')
        const {rows}=await ownerDb.query(`select 1 from public.profiles writer
          join public.profiles reviewer on reviewer.id=$2 and reviewer.role='admin'
          join public.deals d on d.id=$3 and d.sales_user_id=writer.id
          where writer.id=auth.uid() and writer.id=$1 and writer.role='sales'`,[ownerId,reviewerId,dealId])
        if(rows.length!==1)throw new CrmReadError('mismatch')
        const {data,error}=await staff.db.rpc('phase1_lead_growth',{
          p_lead_id:ref.leadId,p_client_id:ref.clientId,p_contact_id:ref.contactId,
        })
        if(error||(data!=='allowed'&&data!=='stopped'&&data!=='unknown'))throw new CrmReadError('unavailable')
        return data
      },
    })
    // A new preparation validates a running lease. A replay reopens a
    // completed job instead. Observe the same lookup without polling again.
    let running=false,attempt:number|undefined
    let historyPin:AbortSignal|undefined
    const pinReviewer:ReviewerCheck=async tx=>{
      const pin=await services.reviewRequest?.(reviewerId,dealId,tx)
      if(!pin||typeof pin==='string'||pin.requestId!==requestId)throw new Unassigned()
      if(history){
        const latest=await assignedCaseDraft(tx,dealId,ownerId)
        if(!latest||stableRecord(latest)!==stableRecord(history)||!matchesIntake(latest,target))
          throw new Unassigned()
        historyPin=pin.revoked
      }
      return pin.revoked
    }
    // Keep SalesFlow's checks, including its final atomic CRM read. The
    // owner cannot borrow the reviewer's role or bypass a missing pin.
    const store:GrowthArchive=history?{
      ...archive,observe:archive.observe.bind(archive),read:archive.read.bind(archive),
      forCrm(target,actor){
        const access=archive.forCrm!(target,actor)
        const read=access.readAssigned?.bind(access)
        if(!read)throw new Unassigned()
        return {...access,read:binding=>read(binding,pinReviewer)}
      },
    }:archive
    const source:SalesSource={...reader,archive:store,...salesClock(ownerDb),
      initialAssignment:preparing?pinReviewer:undefined,
      reviewAssignment:caseUse&&role==='admin'?pinReviewer:undefined,
      async current(){
        if(!preparing)return task.current()
        // Resolve again at the flow's existing checks before/after generation.
        // A resolver can replace an entire assignment without mutating task.
        const active=await services.resolve(requestId,actorId)
        if(!active?.archive?.forCrm)throw new CrmReadError('unavailable')
        const data=await active.current()
        const request=await services.reviewRequest?.(reviewerId,dealId)
        const user=await identify()
        if(!user||user.actor!==ownerId||request!==requestId)throw new Unassigned()
        if(data.record.ownerId!==ownerId||data.record.reviewerId!==reviewerId||
          stableRecord(target)!==stableRecord(active.target)||stableRecord(event)!==stableRecord(active.event))
          throw new CrmReadError('mismatch')
        const row=await assignedCaseDraft(ownerDb,dealId,ownerId,lease)
        if(!row||row.draft_id!==requestId||!matchesIntake(row,target))throw new CrmReadError('mismatch')
        return data
      },
      research:task.research?.bind(task),authorizationStamp:()=>task.authorizationStamp(),
      async lookup(job){
        const {rows}=await ownerDb.query<DraftLease>(`select owner_id,request_id,source_id,revision,kind,
            status,attempts,lease_until::text,result_id from bao_jobs.work
          where kind='draft' and owner_id=$1 and request_id=$2 and source_id=$3 and revision=$4
          ${lease?"and attempts=$5 and (status='done' or (status='running' and lease_until=$6::timestamptz))":''}`,
          [job.owner_id,job.request_id,job.source_id,job.revision,...(lease?[lease.attempts,lease.lease_until!]:[])])
        const row=rows.length===1?rows[0]:null
        if(row?.status==='running')running=true
        if(row?.status==='done')attempt=row.attempts
        return row
      },
    }
    const engine=new AgentExercise(services.policy)
    const flow=new SalesFlow(engine,source,services.planner)
    async function reserved(row:Receipt){
      if(!archive.reserved||!services.reviewRequest||!source.clock||engine.stopped)throw new CrmReadError('unavailable')
      const version=source.authorizationStamp()
      if(typeof version!=='string'||!version.trim())return false
      const job=jobFor(event,scope)
      const ticket={...job,...row}
      // A #11 review with no result has no live lease. It can identify a
      // held charge for inquiry only, never a completed or resumable draft.
      const held=row.status==='review'
      if(held&&(row.lease_until!==null||row.result_id!==null||!Number.isSafeInteger(row.attempts)||
        row.attempts<1||row.attempts>3))return false
      const proof=held?'held':true
      await source.clock.read()
      if(!held)remainingLease(ticket,job,source.now())
      await requireConsent(event,record,scope,reader,source.now())
      const research=source.research?.(record.ref.clientId)
      const company=research&&companyBrief(record,product,research,source.now())
      if(record.signal==='new-product'&&!company)return false
      const stamp=stableRecord(company?[record,product,company]:[record,product])
      const expected:Reservation={job,assignment:'sales',crmTarget:target,policy:engine.policy,
        stamp,reviewerId,attempt:row.attempts,clientId:record.ref.clientId,contactTag:record.evidence.contact_tag!,prior:null}
      if(await archive.reserved(expected)!==proof||(await identify())?.actor!==ownerId||
        await services.reviewRequest(reviewerId,dealId)!==requestId)return false
      const active=await services.resolve(requestId,ownerId)
      if(!active?.archive?.reserved||stableRecord(active.target)!==stableRecord(target)||
          stableRecord(active.event)!==stableRecord(event))return false
      const latestSource=await active.current()
      if(stamp!==stableRecord(company?[latestSource.record,latestSource.product,company]:
        [latestSource.record,latestSource.product]))return false
      // A withdrawal, hold or completion can arrive during the login refresh.
      if(await active.archive.reserved(expected)!==proof)return false
      const latest=await assignedCaseDraft(active.ownerDb,dealId,ownerId,held?undefined:ticket)
      if(!latest||stableRecord(latest)!==stableRecord(row)||!matchesIntake(latest,target))return false
      await readCrmFields(active.ownerDb,owner,target)
      await source.clock.read()
      if(!held)remainingLease(ticket,job,source.now())
      draftInput(product,record,'sales',engine.policy.knowledge,source.now())
      return version===source.authorizationStamp()&&active.authorizationStamp()===version
    }
    return {flow,scope,event,reserved,archive,assigned:()=>historyPin?.aborted===false,
      sawRunning:()=>running,attempt:()=>attempt,key:stableRecord([event,reader.crmTarget,ownerId,reviewerId])}
  }

  async function run(command:Command|{action:'prepare';requestId:string}){
    try{
      const initial=await attach(command.requestId,undefined,command.action==='prepare')
      const {event,scope}=initial
      if((command.action==='review'&&scope.role!=='admin')||
         ((command.action==='handoff'||command.action==='prepare')&&scope.role!=='sales'))return hold('access')
      if('revision' in command && command.revision!==event.revision)return hold('verification')
      // Identity refresh may overlap a transfer, opt-out, or withdrawal.
      // Resolve again *after* it, then read only the still-bound receipt.
      async function resume(){
        const current=await attach(command.requestId,scope.actorId,command.action==='prepare')
        if(current.key!==initial.key)throw new CrmReadError('mismatch')
        const view=await current.flow.reopen(current.event,current.scope)
        const version=()=>{
          const attempt=current.attempt()
          if(!attempt)throw new CrmReadError('unavailable')
          return createHash('sha256').update(stableRecord([current.key,current.scope,attempt,view,current.flow.reviews])).digest('hex')
        }
        return {flow:current.flow,view,version}
      }
      if(command.action==='prepare'){
        const draft=await initial.flow.prepare(event,scope)
        if(!initial.sawRunning())return hold('existing')
        const {view}=await resume()
        return view.revision===draft.revision&&view.text===draft.text?saved():hold('verification')
      }
      const {flow,view,version}=await resume()
      if(command.action==='open'){
        const summary=opened(view)
        if(!caseUse||!('text' in summary))return summary
        const actionable=scope.role==='admin'?view.decision===null:view.decision==='recommend'
        if(caseUse==='status'||(scope.role==='admin'&&!actionable))
          return {...restrictions,state:summary.state,next:summary.next}
        return actionable?{...summary,draftVersion:version()}:summary
      }
      if(command.action==='review'?view.decision!==null:view.handed)return hold('existing')
      if(caseUse&&(typeof caseUse!=='object'||caseUse.expected!==version()))return hold('verification')
      if(command.action==='review'){
        const result=await flow.review(scope,command.requestId,command.review)
        return (await resume()).view.decision===result.decision?saved():hold('verification')
      }
      if(view.decision!=='recommend')return hold('verification')
      await flow.handoff(scope,command.requestId)
      return (await resume()).view.handed?saved():hold('verification')
    }catch(error){
      if(error instanceof Unassigned)return hold('access')
      // No connection, request contents, CRM identities or internal errors
      // escape to the client, including when the acknowledgement was lost.
      return hold(error instanceof CrmReadError && error.reason!=='unavailable'?'verification':'unavailable')
    }
  }
  function execute(message:{action:'open';requestId:string}):Promise<DeskView>
  function execute(message:{action:'review'|'handoff';requestId:string;revision:number;review?:Review}):Promise<DeskReceipt>
  function execute(message:unknown):Promise<DeskView|DeskReceipt>
  async function execute(message:unknown):Promise<DeskView|DeskReceipt>{
    let command
    try{command=parse(message)}catch{return hold('input')}
    if(!command)return hold('input')
    const result=await run(command)
    if(command.action!=='open')return receiptOnly(result)
    return result.state==='saved'?hold('verification'):result
  }
  // Only the owner can consult a completed review. Both history views
  // revalidate the receipt and the assignment together at the final read.
  async function reviewed(row:Receipt){
    if(caseUse!=='status'||row.status!=='done'||row.result_id!==row.draft_id||
      !services.reviewRequest)return null
    const first=await attach(row.draft_id)
    if(first.scope.role!=='sales')return null
    const current=await attach(row.draft_id,first.scope.actorId,false,row)
    if(current.key!==first.key||current.archive!==first.archive||current.scope.role!=='sales')return null
    return current
  }
  return {
    execute,
    // No browser command, draft opening or reviewer notes.
    async salesResult(row:Receipt){
      const current=await reviewed(row)
      if(!current)return null
      const result=await current.flow.salesResult(current.event,current.scope)
      return result&&current.assigned()?{...result,...restrictions,canReuse:false,state:'recorded'} as const:null
    },
    async brandReview(row:Receipt){
      const current=await reviewed(row)
      if(!current)return null
      const result=await current.flow.brandReview(current.event,current.scope)
      if(result.state!=='recorded'||!current.assigned())return null
      return {state:'recorded',decision:result.decision,...restrictions,canReuse:false} as const
    },
    // Internal case reader only. Never prepare or retry a job on lookup.
    async reserved(row:Receipt){
      if(caseUse!=='status'||(row.status!=='running'&&row.status!=='review'))return false
      const current=await attach(row.draft_id)
      return current.scope.role==='sales'&&current.reserved(row)
    },
    // Host only. The existing #11 lease and archive govern execution and cost.
    async prepareAssigned(requestId:string):Promise<DeskReceipt>{
      return canonicalId(requestId)?receiptOnly(await run({action:'prepare',requestId})):hold('input')
    },
  }
}
