// Private server composition. Only a case number comes from the operator.
// The authenticated session, any AI check and reminder history stay server-side.
import { readHandoffDetails } from '../handoffs/load'
import { staffForLeads } from '../leads/repository'
import { parseFollowup } from '../operations/followup-review'
import { readPages } from '../supabase/read-pages'
import { stableRecord } from './archive'
import { requireTool, type AgentExercise } from './engine'
import { canonicalId } from './lead'
import { operationsHold, operationsNext, operationsPriority, type ReminderBasis } from './operations'
import { bindHandoff, type HandoffAuthority, type HandoffSource } from './operations-handoff'
import type { bindSalesOperation } from './operations-sales'
import { registeredOrigin } from './partner'

type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
// The server supplies the original consultation and the operator's explicit
// selection. Never infer independence from a task name or a missing review.
// Revoke on transfer, stop or any change of receipt, edition or selection.
export type PendingReviewSource=(actorId:string,dealId:string)=>Promise<Readonly<{
  actorId:string;dealId:string;clientId:string;leadId:string;leadVersion:number
  requestId:string;revision:number;state:'held'
  taskId:string;selectedBy:string;dependency:'independent'|'same-draft';invalidated:AbortSignal
}>|null>
type Services={
  handoff?:HandoffSource
  sales?:ReturnType<typeof bindSalesOperation>
  pendingReview?:PendingReviewSource
  timing?:(dealId:string,sourceId:string)=>Promise<ReminderBasis|null>
  // A human can inspect the operational record without involving an agent.
  // An agent may only review evidence, never inherit the owner's authority.
  agent?:{role:'reviewer';engine:Pick<AgentExercise,'stopped'>}
}

async function owner(session:Session,dealId:string,salesId=session.actor){
  const {db}=session
  const deal=await db.from('deals').select('id,client_id,sales_user_id,updated_at,archived_at')
    .eq('id',dealId).eq('sales_user_id',salesId).is('archived_at',null).maybeSingle()
  if(deal.error)throw Error('案件を確認できません')
  const current=deal.data
  if(current?.id!==dealId||current.sales_user_id!==salesId||current.archived_at!==null)return null
  return current
}

type Work={
  current:{id:string;client_id:string|null;sales_user_id:string;updated_at:string;archived_at:null}
  details:unknown;orderedCount:number|null
  followups:{id:string;item:unknown}[];count:number
}

// The transaction owner supplies the same #9 projections under its own lock.
// Never compare a browser version alone or a subset of the live follow-ups.
function snapshot(actor:string,{current,details:raw,orderedCount,followups,count}:Work){
  const details=readHandoffDetails(raw,'staff')
  if(!details||details.readonly||details.summary.criteriaClient!==current.client_id||
    !details.unresolvedParties||details.summary.signals?.length!==details.summary.signalCount||
    details.summary.openCount!==details.tasks.length+Number(!!details.summary.proposedOn))
    throw Error('担当範囲・便・作業件数を照合してください')
  if(!details.summary.signals&&(orderedCount!==0||'signalCount' in details.summary||'shippingUpdatedAt' in details.summary))
    throw Error('発注と配送記録を照合してください')
  if(followups.length!==count||new Set(followups.map(f=>f.id)).size!==count)throw Error('回答状況を確認できません')
  const rows=followups.map(item=>{
    const row=parseFollowup(item)
    if(!row||row.deal!==current.id)throw Error('送付先と依頼を確認してください')
    return row
  })
  // Exclude users, proof text, private notes and truncated history from the
  // comparison. Keep active task identities, assignments and date revisions.
  const {summary,dateId,tasks,unresolvedParties,proposalNotice,lastChat}=details
  const version=stableRecord({actor,current,summary,dateId,unresolvedParties,proposalNotice,lastChat,rows,
    tasks:tasks.map(t=>[t.id,t.ownerId,t.party,t.threadId,t.subject,t.subjectId,t.dependsOn,t.blocked,t.dueAt,
      t.noticeStatus,t.respondedAt,t.closedAt,t.priority])})
  return {version,details,rows,current}
}

async function read(session:Session,dealId:string,salesId=session.actor){
  const {db,actor}=session
  const current=await owner(session,dealId,salesId)
  if(!current)return null
  const result=await db.rpc('phase1_handoff_details',{p_deal_id:dealId,p_audience:'staff',p_before:null})
  if(result.error||!result.data)throw Error('担当作業を確認できません')
  // shipping_work omits both fields before an order with an issued specification.
  let orderedCount=null
  if(!result.data.summary?.signals){
    const orders=await db.from('factory_purchase_orders').select('id',{count:'exact',head:true})
      .eq('deal_id',dealId).eq('status','ordered').not('snapshot->>spec_revision','is',null)
    if(orders.error)throw Error('発注と配送記録を照合してください')
    orderedCount=orders.count
  }
  // Include unresolved results outside the last 20 notices in handoff_details.
  const page=await readPages<{id:string;item:unknown}>((from,to)=>db.rpc('phase1_followup_review',{}, {count:'exact'})
    .eq('item->>deal',dealId).order('id').range(from,to))
  if(page.error)throw Error('回答状況を確認できません')
  return snapshot(actor,{current,details:result.data,orderedCount,followups:page.rows,count:page.rows.length})
}

// Read just the selected #9 task. A first response, a transfer or a task
// no longer present in the limited history cannot establish completion.
async function selectedWork(source:PendingReviewSource,session:Session,work:NonNullable<Awaited<ReturnType<typeof read>>>){
  const {id:dealId,sales_user_id:actor,client_id:client}=work.current
  const row=await source(actor,dealId)
  if(!row||row.actorId!==actor||row.dealId!==dealId||row.clientId!==client||row.state!=='held'||
    ![row.clientId,row.leadId,row.requestId,row.taskId,row.selectedBy].every(canonicalId)||
    row.requestId===row.taskId||!Number.isSafeInteger(row.revision)||row.revision<1||
    (row.dependency!=='independent'&&row.dependency!=='same-draft'))return null
  const {invalidated,leadId,taskId,dependency}=row
  if(!(invalidated instanceof AbortSignal)||invalidated.aborted)return null
  const {tasks,recent,summary}=work.details
  const open=tasks.filter(t=>t.id===taskId),closed=recent.filter(t=>t.id===taskId)
  const task=open[0]??closed[0]
  if(open.length+closed.length!==1||task.party!=='us'||task.ownerId!==row.selectedBy||
    !canonicalId(task.threadId)||!(Date.parse(task.openedAt)<=Date.now()))return null
  const complete=closed.length===1
  if(complete){
    if(task.outcome!=='complete'||!task.closedAt||!(Date.parse(task.closedAt)>=Date.parse(task.openedAt)&&
      Date.parse(task.closedAt)<=Date.now())||tasks.some(t=>t.threadId===task.threadId))return null
  }else{
    const next=summary.next
    if(task.ownerId!==actor||task.closedAt!==null||task.outcome!==null||next?.id!==taskId||
      next.party!=='us'||next.ownerId!==actor||next.dueAt!==task.dueAt||
      !(Date.parse(task.dueAt)>Date.parse(task.openedAt)))return null
  }
  const stamp=stableRecord(row)
  // The CRM edition is independent of the specialist's appointment. Read
  // the case's actual lead under this login, never query a supplied lead ID.
  // An urgent #9 action has its own route and must not wait on the CRM.
  if(!operationsPriority(dealId,work.details,work.rows)){
    const origin=await registeredOrigin(session,dealId)
    if(!origin||origin.clientId!==client||origin.leadId!==leadId||origin.version!==row.leadVersion)return null
  }
  return {leadId,dependency,complete,
    version:stableRecord([stamp,task.threadId,task.ownerId,task.openedAt,task.closedAt,task.outcome,task.subject,task.subjectId]),
    current:()=>row.invalidated===invalidated&&!invalidated.aborted&&stableRecord(row)===stamp}
}

type Pending=Extract<HandoffAuthority,{state:'pending'}>
type Assignment=Readonly<{
  assignment:Exclude<HandoffAuthority,{state:'taken'}>
  receipt:Extract<HandoffAuthority,{state:'taken'}>|'none'|'unknown'
  revoked:AbortSignal
}>
type Result='changed'|'saved'|'existing'
export interface OperationsHandoffOwner {
  // The current personnel assignment and its one personal receipt come from
  // the owning service. Never infer non-receipt from a missing reply.
  current(actor:string,dealId:string):Promise<Assignment|null>
  // A server-owned absence record linked to the exact new appointment.
  // Its lookup grant is independent of the retired operator's authority.
  replacement?:HandoffSource['replacement']
  // Same authenticated transaction, pin #9's case, work, permissions and
  // assignment until commit. Save once by requestId using the owner's clock.
  // Hold the supplied invalidation signal through commit. It also covers
  // the independent predecessor when this is an absence replacement.
  // Roll back on error, invalidation or a different login. No transfer here.
  transaction?(actor:string,dealId:string,run:(pin:Readonly<{
    actor:string;original:Assignment;work:Work;receive(expected:Pending):Promise<Result>
  }>)=>Promise<Result>,revoked:AbortSignal):Promise<Result>
}

export function connectOperationsHandoff(owner:OperationsHandoffOwner,identify:typeof staffForLeads=staffForLeads){
  const handoff:HandoffSource={
    replacement:owner.replacement?.bind(owner),
    async read(actor,dealId){
      const current=await owner.current(actor,dealId)
      if(!current)return null
      const {assignment,receipt,revoked}=current
      if(assignment.dealId!==dealId||![assignment.salesId,assignment.ownerId,
        assignment.state==='absent'?assignment.operatorId:null].includes(actor))return null
      if(receipt==='unknown')return 'result-unknown'
      if(receipt==='none')return {record:assignment,revoked}
      if(receipt?.state!=='taken'||assignment.state!=='pending')return null
      const expected={...assignment,state:'taken',takenBy:assignment.ownerId,takenAt:receipt.takenAt}
      return stableRecord(expected)===stableRecord(receipt)?{record:receipt,revoked}:null
    },
    async commit(actor,expected,revoked,matches){
      // #9's transfer closes a task and creates a new one. No such change
      // or notice is authorized here, even if the absence is well founded.
      if(expected.state!=='pending'||!owner.transaction)return 'unavailable'
      if(actor!==expected.ownerId||revoked.aborted)return 'changed'
      let entered=false,attempted=false
      const result=await owner.transaction(actor,expected.dealId,async pin=>{
        if(entered)throw Error('引取記録を再照会してください')
        entered=true
        const {work,original}=pin
        if(pin.actor!==actor||original.receipt!=='none'||stableRecord(original.assignment)!==stableRecord(expected)||
          !(original.revoked instanceof AbortSignal)||original.revoked.aborted||revoked.aborted||
          work.current.id!==expected.dealId||work.current.client_id!==expected.clientId||
          work.current.sales_user_id!==expected.salesId||work.current.archived_at!==null||
          !matches(snapshot(actor,work)))return 'changed'
        attempted=true
        const saved=await pin.receive(structuredClone(expected))
        if(revoked.aborted||original.revoked.aborted)throw Error('担当変更のため引取を保留しました')
        return saved
      },revoked)
      if(!attempted&&result==='saved')throw Error('引取記録を再照会してください')
      return result
    },
  }
  const inbox=createOperationsInbox({handoff},identify)
  return {caseHandoff:inbox.caseHandoff,handoff:inbox.handoff,lookupReplacement:inbox.lookupReplacement,confirmHandoff:inbox.confirmHandoff}
}

export function createOperationsInbox(services:Services={},identify:typeof staffForLeads=staffForLeads){
  if(typeof window!=='undefined')throw Error('運営の照合はサーバー専用です')
  const {agent,pendingReview}=services
  function enabled(){
    if(services.pendingReview!==pendingReview||('pendingReview' in services&&
      (typeof pendingReview!=='function'||agent||services.sales||services.handoff)))return false
    if(agent===undefined)return services.agent===undefined
    if(agent?.role!=='reviewer'||agent.engine.stopped!==false||agent!==services.agent)return false
    requireTool(agent.role,'check-evidence')
    return true
  }
  async function next(dealId:string){
    if(!canonicalId(dealId))return operationsHold('access')
    try{
      if(!enabled())return operationsHold('stopped')
      const first=await identify()
      if(!first||!canonicalId(first.actor))return operationsHold('access')
      const initial=await read(first,dealId)
      if(!initial)return operationsHold('access')
      const selected=pendingReview&&await selectedWork(pendingReview,first,initial)
      if(pendingReview&&!selected)return operationsHold('access')
      const task=initial.details.summary.next
      const basis=task&&initial.rows.some(row=>row.id===task.id&&row.reason==='waiting')&&services.timing
        ?await services.timing(dealId,task.id):null
      // Keep handoffs, date problems and unresolved notices ahead of an
      // internal sales reminder. No other operator or agent gets its text.
      const sales=!agent&&services.sales
      const follow=sales&&operationsNext(dealId,first.actor,initial.details,initial.rows,Date.now(),basis).status==='clear'
        ?await sales(first,initial.current,identify):null
      const latest=await identify()
      if(latest?.actor!==first.actor)return operationsHold('access')
      const current=await read(latest,dealId)
      if(!current||current.version!==initial.version)return operationsHold('changed')
      const confirmed=pendingReview&&await selectedWork(pendingReview,latest,current)
      // The follow-up projection can span pages. A transfer during that
      // wait must not return an old owner's instruction.
      const end=await identify()
      if(end?.actor!==first.actor||stableRecord(await owner(end,dealId))!==stableRecord(current.current))
        return operationsHold('access')
      if(!enabled()||(basis&&(!(basis.revoked instanceof AbortSignal)||basis.revoked.aborted)))
        return operationsHold('stopped')
      if(selected){
        if(!confirmed||confirmed.version!==selected.version||!selected.current()||!confirmed.current())
          return operationsHold('changed')
        const priority=operationsPriority(dealId,current.details,current.rows)
        if(priority)return priority
        if(selected.dependency==='same-draft'||selected.complete)
          return operationsHold('stopped',{party:'us',action:'元の受付を確認',
            reason:selected.complete?'通常作業は完了・専任審査は保留中':'同じ原稿の審査を保留中',
            path:'/leads/'+selected.leadId})
      }
      const next=operationsNext(dealId,latest.actor,current.details,current.rows,Date.now(),basis)
      if(next.status!=='clear'||!sales)return next
      if(services.sales!==sales||!follow)return operationsHold('changed')
      return await follow()
    }catch{return operationsHold('unavailable')}
  }
  // Only a human with a separate, current handoff assignment may use this
  // path. next() above remains restricted to the logged-in case owner.
  const handoff=bindHandoff(services.handoff,async()=>agent||services.agent?null:identify(),read)
  return {next,...handoff}
}
