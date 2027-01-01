// Internal server composition, not a public route or a callable Server Action.
// Only execute() accepts a client message. The host owns every dependency.
import { createHash } from 'node:crypto'
import { staffForLeads } from '../leads/repository'
import type { StaffScope } from '../contracts/work'
import { stableRecord, type GrowthArchive } from './archive'
import { crmDraftReader, CrmReadError, type CrmTarget, type readCrmFields } from './crm'
import { salesClock } from './clock'
import { AgentExercise, type DraftLease, type ExerciseModel, type PilotPolicy } from './engine'
import { canonicalId, type LeadEvent } from './lead'
import { axes, conditions, requireReview, type Review } from './review'
import { SalesFlow, type DraftInput, type SalesSource } from './sales'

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
  async function attach(requestId:string,expected?:string){
    const staff=await identify()
    if(!staff||!canonicalId(staff.actor)||(expected&&staff.actor!==expected))throw new Unassigned()
    const actorId=staff.actor
    const task=await services.resolve(requestId,actorId)
    if(!task||task.event.eventId!==requestId)throw new Unassigned()
    const {target,ownerDb,archive}=task
    const dealId=target.dealId
    if(!archive?.forCrm)throw new CrmReadError('unavailable')
    const event=structuredClone(task.event)
    const {record}=await task.current()
    const {ownerId,reviewerId}=record
    const role=actorId===ownerId?'sales':actorId===reviewerId?'admin':null
    if(!role)throw new Unassigned()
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
    const source:SalesSource={...reader,archive,...salesClock(ownerDb),current:()=>task.current(),
      research:task.research?.bind(task),authorizationStamp:()=>task.authorizationStamp(),
      async lookup(job){
        const {rows}=await ownerDb.query<DraftLease>(`select owner_id,request_id,source_id,revision,kind,
            status,attempts,lease_until::text,result_id from bao_jobs.work
          where kind='draft' and owner_id=$1 and request_id=$2 and source_id=$3 and revision=$4`,
          [job.owner_id,job.request_id,job.source_id,job.revision])
        const lease=rows.length===1?rows[0]:null
        if(lease?.status==='running')running=true
        if(lease?.status==='done')attempt=lease.attempts
        return lease
      },
    }
    const flow=new SalesFlow(new AgentExercise(services.policy),source,services.planner)
    return {flow,scope,event,sawRunning:()=>running,attempt:()=>attempt,key:stableRecord([event,reader.crmTarget,ownerId,reviewerId])}
  }

  async function run(command:Command|{action:'prepare';requestId:string}){
    try{
      const initial=await attach(command.requestId)
      const {event,scope}=initial
      if((command.action==='review'&&scope.role!=='admin')||
         ((command.action==='handoff'||command.action==='prepare')&&scope.role!=='sales'))return hold('access')
      if('revision' in command && command.revision!==event.revision)return hold('verification')
      // Identity refresh may overlap a transfer, opt-out, or withdrawal.
      // Resolve again *after* it, then read only the still-bound receipt.
      async function resume(){
        const current=await attach(command.requestId,scope.actorId)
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
  return {
    execute,
    // Host only. The existing #11 lease and archive govern execution and cost.
    async prepareAssigned(requestId:string):Promise<DeskReceipt>{
      return canonicalId(requestId)?receiptOnly(await run({action:'prepare',requestId})):hold('input')
    },
  }
}
