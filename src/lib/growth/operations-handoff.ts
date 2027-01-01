// Internal assignment only. A first response, delivery notice and even #9's
// closing of the previous task are not a receipt from the next person.
import { createHash } from 'node:crypto'
import { assignmentReason, elapsed } from '../handoffs/domain'
import { priorities, type HandoffDetails, type HandoffInput, type Task } from '../handoffs/types'
import type { staffForLeads } from '../leads/repository'
import type { Followup } from '../operations/followup-review'
import { stableRecord } from './archive'
import { canonicalId } from './lead'
import { operationsHold, operationsPriority } from './operations'

type Transfer=Extract<HandoffInput,{kind:'transfer'}> & {party:'us';ownerId:string;source?:never}
type Scope=Readonly<{
  dealId:string;clientId:string;salesId:string;ownerId:string;taskId:string;threadId:string;dueAt:string
}>
export type HandoffAuthority=Scope & Readonly<{revision:string;requestId:string}> & (
  | {state:'pending'}
  | {state:'taken';takenBy:string;takenAt:string}
  | {state:'absent';operatorId:string;transfer:Transfer}
)
type Authority=HandoffAuthority
type Replacement=Readonly<{
  absent:Extract<Authority,{state:'absent'}>
  recipient:Extract<Authority,{state:'pending'}>
}>
type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type Snapshot={version:string;details:HandoffDetails;rows:Followup[]}
type Read=(session:Session,deal:string,salesId:string)=>Promise<Snapshot|null>
type Decision={kind:'take'|'transfer';version:string}
export type HandoffSource={
  // Resolve one authorized assignment, not a fallback or a browser selection.
  // Invalidate on any change, including withdrawal followed by restoration.
  read(actor:string,deal:string):Promise<{record:Authority;revoked:AbortSignal}|'result-unknown'|null>
  // Independent history under the current reader's authority. The owner
  // must retain the original transfer and recipient appointment together,
  // even after the recipient takes the task. Never resolve by newest task.
  replacement?(actor:string,dealId:string):Promise<{
    link:Replacement;revoked:AbortSignal
  }|'result-unknown'|null>
  // The owning service must compare the active #9 task, login, authority and
  // receipt under the same transaction. Consume requestId just once. For
  // transfer use exactly #9's transfer input, preserving the task thread.
  // A take records personal receipt only, never respond/complete or a send.
  commit(actor:string,expected:Exclude<Authority,{state:'taken'}>,revoked:AbortSignal,
    matches:(snapshot:Snapshot)=>boolean):Promise<'saved'|'existing'|'changed'|'unavailable'>
}

const internal={canContact:false,canSend:false,canOrder:false} as const
const hold=(reason:'access'|'changed'|'unavailable'|'result-unknown')=>
  ({...internal,status:'hold',reason,next:null} as const)
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
function time(value:string){
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d{1,6})?)?(Z|[+-]\d\d:\d\d)$/.test(value))return NaN
  const day=value.slice(0,10),start=new Date(day+'T00:00:00Z')
  return Number.isFinite(start.getTime())&&start.toISOString().startsWith(day)?Date.parse(value):NaN
}
function previous(d:HandoffDetails,t:Task){
  // #9 projects only the last 20 closures. Never infer an earlier owner from
  // sort order or from an unrelated task closed at the same instant.
  const matches=d.recent.filter(r=>r.threadId===t.threadId&&r.closedAt===t.openedAt)
  const p=matches[0]
  return matches.length===1&&p.id!==t.id&&p.subject===t.subject&&p.subjectId===t.subjectId&&
    (p.outcome==='transfer'||p.outcome==='return')?p:null
}

// #9 uses the transfer request ID for the new task. It is distinct from
// the recipient's personal receipt. Check the actual closed predecessor,
// not a delivery notice, response time or the latest task in the deal.
function transferred({absent:a,recipient:r}:Replacement,current:Authority,details:HandoffDetails){
  const p=a.transfer
  const active=details.tasks.filter(t=>t.threadId===a.threadId)
  const t=active[0],prior=t&&previous(details,t)
  const appointment=current.state==='taken'?
    {...r,state:'taken',takenBy:r.ownerId,takenAt:current.takenAt}:r
  return a.state==='absent'&&r.state==='pending'&&same(current,appointment)&&
    a.dealId===r.dealId&&a.clientId===r.clientId&&a.salesId===r.salesId&&a.threadId===r.threadId&&
    !!a.revision?.trim()&&[a.taskId,a.ownerId,a.operatorId].every(canonicalId)&&
    a.ownerId!==a.operatorId&&a.ownerId!==r.ownerId&&a.taskId!==r.taskId&&a.requestId===r.taskId&&
    p.kind==='transfer'&&p.party==='us'&&!('source' in p)&&p.taskId===a.taskId&&p.ownerId===r.ownerId&&
    active.length===1&&t.id===r.taskId&&t.ownerId===p.ownerId&&t.party==='us'&&
    t.action===p.action.trim()&&t.importance===p.importance&&time(t.dueAt)===time(p.dueAt)&&
    prior?.id===a.taskId&&prior.outcome==='transfer'&&prior.party==='us'&&prior.ownerId===a.ownerId&&
    prior.dueAt===a.dueAt&&time(prior.openedAt)<=time(t.openedAt)&&
    !!p.evidence?.trim()&&p.evidence.trim()===prior.evidence
}

function inspect(actor:string,a:Authority,s:Snapshot,now:number,link?:Replacement){
  const {details:d,rows}=s
  const head=d.summary.next
  const active=d.tasks.filter(t=>t.threadId===a.threadId)
  const t=active[0]
  if(d.summary.criteriaClient!==a.clientId||active.length!==1||t.id!==a.taskId||t.ownerId!==a.ownerId||
    t.closedAt!==null||t.outcome!==null||t.dueAt!==a.dueAt||t.party!=='us'||t.blocked!==false||
    head?.id!==t.id||head.ownerId!==t.ownerId||head.dueAt!==t.dueAt||head.party!=='us'||head.action!==t.action||
    !(time(t.openedAt)<=now&&time(t.dueAt)>time(t.openedAt))||!t.action?.trim()||
    (t.respondedAt!==null&&!(time(t.respondedAt)>=time(t.openedAt)&&time(t.respondedAt)<=now))||
    operationsPriority(a.dealId,d,rows))return null
  const staff=(id:string)=>{
    const people=d.staff.filter(p=>p.id===id)
    return people.length===1?people[0].name?.trim():null
  }
  const owner=staff(a.ownerId)
  if(!owner||!staff(actor))return null
  const prior=t.id===t.threadId?null:previous(d,t)
  if(t.id!==t.threadId&&!prior)return null
  const duration=elapsed(t,now)
  const task={owner,dueAt:t.dueAt,overdue:time(t.dueAt)<=now,heldMinutes:duration.held,
    firstResponseMinutes:duration.first,reassigned:prior?.outcome==='transfer'&&prior.party==='us'&&
      !!prior.ownerId&&prior.ownerId!==t.ownerId,takenAt:null,
    path:'/deals/'+a.dealId+'#handoff-'+a.dealId}
  const version=createHash('sha256').update(stableRecord([actor,a,s.version,t.openedAt,t.action,t.importance,
    owner,prior?.id,...(link?[link.absent]:[])])).digest('hex')
  if(a.state==='absent'){
    const p=a.transfer
    const substitute=staff(p.ownerId)
    if(actor!==a.operatorId||actor===a.ownerId||p.taskId!==t.id||p.kind!=='transfer'||p.party!=='us'||
      !canonicalId(p.ownerId)||p.ownerId===a.ownerId||!substitute||'source' in p||
      !p.evidence?.trim()||p.evidence.length>500||!p.action?.trim()||p.action.length>160||
      !Object.hasOwn(priorities,p.importance)||!(time(p.dueAt)>now))return null
    return {...internal,status:'transfer',version,next:{...task,substitute,newDueAt:p.dueAt,
      reason:'担当者不在',action:'交替先と新しい期限を確認して引き継ぐ'}} as const
  }
  if(actor!==a.ownerId&&actor!==a.salesId)return null
  if(a.state==='taken'){
    if(a.takenBy!==a.ownerId||!(time(a.takenAt)>=time(t.openedAt)&&time(a.takenAt)<=now))return null
    return {...internal,status:'taken',next:{...task,takenAt:a.takenAt,
      reason:assignmentReason(t),action:actor===a.ownerId?t.action:'現在の担当者に進捗を確認'}} as const
  }
  if(a.state!=='pending')return null
  if(actor!==a.ownerId)return {...internal,status:'pending',next:{...task,reason:'新担当の引取待ち',
    action:'引取記録を確認'}} as const
  return {...internal,status:'take',version,next:{...task,reason:t.respondedAt?'一次応答済み・引取未確認':'引取未確認',
    action:'担当作業を確認して引き取る',work:t.action}} as const
}

export function bindHandoff(source:HandoffSource|undefined,identify:typeof staffForLeads,read:Read){
  async function run(dealId:string,decision?:Decision|'lookup'|'case'){
    const summary=decision==='case'
    if(!source||!canonicalId(dealId)||(decision==='lookup'&&!source.replacement))return hold('unavailable')
    let writing=false
    try{
      const session=await identify()
      if(!session||!canonicalId(session.actor))return hold('access')
      const {actor}=session
      const grant=await source.read(actor,dealId)
      if(grant==='result-unknown')return hold('result-unknown')
      if(!grant||!(grant.revoked instanceof AbortSignal)||grant.revoked.aborted)return hold('access')
      const a=structuredClone(grant.record)
      if(a.dealId!==dealId||!a.revision?.trim()||a.taskId===a.requestId||
        ![a.clientId,a.salesId,a.taskId,a.threadId,a.ownerId,a.requestId].every(canonicalId)||
        (actor!==a.ownerId&&actor!==a.salesId&&!(a.state==='absent'&&actor===a.operatorId)))return hold('access')
      if(decision==='lookup'&&a.state==='absent')return hold('access')
      const verified=summary?await identify():session
      if(verified?.actor!==actor||grant.revoked.aborted)return hold('access')
      // A connected absence roster governs the inbox and receipt as well
      // as the case page. A direct #9 assignment has no absence record.
      const checkThread=summary||(decision!=='lookup'&&!!source.replacement&&a.state!=='absent'&&a.taskId!==a.threadId)
      const before=checkThread?await read(verified,dealId,a.salesId):null
      if(checkThread&&(!before||before.details.summary.criteriaClient!==a.clientId))return hold('access')
      const transferredTask=before&&a.state!=='absent'&&inspect(actor,a,before,Date.now())?.next.reassigned
      const lookup=decision==='lookup'||!!transferredTask
      if(lookup&&!source.replacement)return hold('unavailable')
      const origin=lookup&&await source.replacement?.(actor,dealId)
      if(origin==='result-unknown')return hold('result-unknown')
      if(lookup&&(!origin||!(origin.revoked instanceof AbortSignal)||
        origin.revoked.aborted||origin.link.absent.ownerId===actor))return hold('access')
      const link=origin?structuredClone(origin.link):undefined
      const initial=before??await read(session,dealId,a.salesId)
      if(!initial||initial.details.summary.criteriaClient!==a.clientId)return hold('access')
      const confirmed=summary?await source.read(actor,dealId):null
      if(confirmed==='result-unknown')return hold('result-unknown')
      if(summary&&(!confirmed||!same(confirmed.record,a)))return hold('changed')
      const latest=await identify()
      if(latest?.actor!==actor)return hold('access')
      const current=await read(latest,dealId,a.salesId)
      if(!current||initial.version!==current.version||(await identify())?.actor!==actor||
          grant.revoked.aborted||!same(grant.record,a))return hold('changed')
      if(lookup||summary){
        const fresh=confirmed??await source.read(actor,dealId)
        if(fresh==='result-unknown')return hold('result-unknown')
        if(!fresh||!(fresh.revoked instanceof AbortSignal)||(await identify())?.actor!==actor||
          fresh.revoked.aborted||grant.revoked.aborted||!same(fresh.record,a)||!same(grant.record,a)||
          (origin&&(origin.revoked.aborted||!same(origin.link,link))))return hold('changed')
        // A worker's assignment never conveys the salesperson's permission
        // to see another obligation, a customer link or a follow-up.
        const priority=summary&&operationsPriority(dealId,current.details,current.rows)
        if(priority)return actor===a.salesId?{status:'priority' as const,priority}:hold('access')
      }
      const view=inspect(actor,a,current,Date.now(),link)
      if(!view)return hold('changed')
      if(lookup&&(!origin||!link||!view.next.reassigned||!transferred(link,a,initial.details)||
          !transferred(link,a,current.details)))return hold('changed')
      if(checkThread&&!lookup&&view.status!=='transfer'&&view.next.reassigned)return hold('changed')
      if(summary||decision==='lookup')return view
      if(!decision)return view
      if(a.state==='taken'||!('version' in view)||view.status!==decision.kind||view.version!==decision.version)return hold('changed')
      // The live predecessor is outside the ordinary task fingerprint.
      // Verify it under the owner's lock and retain both grants until commit.
      const revoked=origin?AbortSignal.any([grant.revoked,origin.revoked]):grant.revoked
      writing=true
      const result=await source.commit(actor,structuredClone(a),revoked,pinned=>{
        if(revoked.aborted||!same(grant.record,a)||
          (link&&(!origin||!same(origin.link,link)||!transferred(link,a,pinned.details))))return false
        const confirmed=inspect(actor,a,pinned,Date.now(),link)
        return !!confirmed&&'version' in confirmed&&confirmed.status===view.status&&confirmed.version===view.version
      })
      if(result==='unavailable')return hold('unavailable')
      if(result==='changed'||result==='existing')return hold('changed')
      if(result!=='saved')return hold('result-unknown')
      // Confirm against saved facts. A request acknowledgment is not proof
      // of a transfer or of the replacement's subsequent personal receipt.
      const end=await identify()
      if(end?.actor!==actor)return hold('result-unknown')
      const after=await read(end,dealId,a.salesId)
      if(!after||after.details.summary.criteriaClient!==a.clientId)return hold('result-unknown')
      if(a.state==='absent'){
        const open=after.details.tasks.filter(t=>t.threadId===a.threadId)
        const t=open[0],p=a.transfer,prior=t&&previous(after.details,t)
        if(open.length!==1||t.id!==a.requestId||t.ownerId!==p.ownerId||t.party!=='us'||t.closedAt!==null||
          t.action!==p.action.trim()||t.importance!==p.importance||time(t.dueAt)!==time(p.dueAt)||
          prior?.id!==a.taskId||prior.outcome!=='transfer'||prior.ownerId!==a.ownerId||prior.party!=='us')
          return hold('result-unknown')
      }else{
        const fresh=await source.read(actor,dealId)
        if(!fresh||fresh==='result-unknown'||!(fresh.revoked instanceof AbortSignal)||fresh.revoked.aborted)
          return hold('result-unknown')
        const retained=link?await source.replacement?.(actor,dealId):null
        if((await identify())?.actor!==actor||fresh.revoked.aborted||
          fresh.record.state!=='taken'||!same(fresh.record,{...a,state:'taken',takenBy:actor,takenAt:fresh.record.takenAt})||
          inspect(actor,fresh.record,after,Date.now())?.status!=='taken')return hold('result-unknown')
        if(link&&(!origin||origin.revoked.aborted||!retained||retained==='result-unknown'||
          !(retained.revoked instanceof AbortSignal)||retained.revoked.aborted||!same(retained.link,link)||
          !transferred(link,fresh.record,after.details)))return hold('result-unknown')
      }
      if(a.state==='absent'&&(await identify())?.actor!==actor)return hold('result-unknown')
      return {...internal,status:a.state==='absent'?'reassigned':'received',next:null} as const
    }catch{return hold(writing?'result-unknown':'unavailable')}
  }
  // The existing detail page gets one fixed, read-only instruction. No
  // assignment version, names, proof, private work text or proposed date.
  async function caseHandoff(dealId:string){
    const view=await run(dealId,'case')
    if(view.status==='priority')return view.priority
    if(view.status==='hold')return view.reason==='result-unknown'
      ?{...operationsHold('unavailable'),reason:'result-unknown' as const}:operationsHold(view.reason)
    if(!view.next)return operationsHold('changed')
    const {path,dueAt,overdue,reassigned}=view.next
    const action={transfer:'交替先と期限を確認',pending:'引取記録を確認',
      take:'担当作業と引取記録を確認',taken:'引取後の進捗を確認'}[view.status]
    const status=view.status==='taken'?(reassigned?'移管先が引取済み':'担当者が引取済み'):view.next.reason
    return {...internal,status:'review' as const,reminder:null,
      next:{party:'us' as const,action,reason:status+(overdue?'・期限超過':''),path,dueAt}}
  }
  async function task(dealId:string,decision?:Decision|'lookup'){
    const result=await run(dealId,decision)
    return result.status==='priority'?hold('unavailable'):result
  }
  return {caseHandoff,handoff:(dealId:string)=>task(dealId),lookupReplacement:(dealId:string)=>task(dealId,'lookup'),
    confirmHandoff:(dealId:string,decision:Decision)=>task(dealId,decision)}
}
