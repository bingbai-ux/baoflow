// Private server composition. Only a case number comes from the operator.
// The authenticated session, any AI check and reminder history stay server-side.
import { readHandoffDetails } from '../handoffs/load'
import { staffForLeads } from '../leads/repository'
import { parseFollowup } from '../operations/followup-review'
import { readPages } from '../supabase/read-pages'
import { stableRecord } from './archive'
import { requireTool, type AgentExercise } from './engine'
import { canonicalId } from './lead'
import { operationsHold, operationsNext, type ReminderBasis } from './operations'
import { bindHandoff, type HandoffSource } from './operations-handoff'

type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type Services={
  handoff?:HandoffSource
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

async function read(session:Session,dealId:string,salesId=session.actor){
  const {db,actor}=session
  const current=await owner(session,dealId,salesId)
  if(!current)return null
  const result=await db.rpc('phase1_handoff_details',{p_deal_id:dealId,p_audience:'staff',p_before:null})
  const details=!result.error&&readHandoffDetails(result.data,'staff')
  if(!details||details.readonly||details.summary.criteriaClient!==current.client_id||
    !details.unresolvedParties||details.summary.signals?.length!==details.summary.signalCount||
    details.summary.openCount!==details.tasks.length+Number(!!details.summary.proposedOn))
    throw Error('担当範囲・便・作業件数を照合してください')
  // shipping_work deliberately omits both fields before an order with an
  // issued specification exists. Confirm that fact under this same login.
  if(!details.summary.signals){
    const orders=await db.from('factory_purchase_orders').select('id',{count:'exact',head:true})
      .eq('deal_id',dealId).eq('status','ordered').not('snapshot->>spec_revision','is',null)
    if(orders.error||orders.count!==0||'signalCount' in details.summary||'shippingUpdatedAt' in details.summary)
      throw Error('発注と配送記録を照合してください')
  }
  // This projection checks all active notices and chat, including older
  // unresolved results outside the last 20 notices in handoff_details.
  const page=await readPages<{id:string;item:unknown}>((from,to)=>db.rpc('phase1_followup_review',{}, {count:'exact'})
    .eq('item->>deal',dealId).order('id').range(from,to))
  if(page.error)throw Error('回答状況を確認できません')
  const rows=page.rows.map(item=>{
    const row=parseFollowup(item)
    if(!row||row.deal!==dealId)throw Error('送付先と依頼を確認してください')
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

export function createOperationsInbox(services:Services={},identify:typeof staffForLeads=staffForLeads){
  if(typeof window!=='undefined')throw Error('運営の照合はサーバー専用です')
  const agent=services.agent
  function enabled(){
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
      const task=initial.details.summary.next
      const basis=task&&initial.rows.some(row=>row.id===task.id&&row.reason==='waiting')&&services.timing
        ?await services.timing(dealId,task.id):null
      const latest=await identify()
      if(latest?.actor!==first.actor)return operationsHold('access')
      const current=await read(latest,dealId)
      if(!current||current.version!==initial.version)return operationsHold('changed')
      // The follow-up projection can span pages. A transfer during that
      // wait must not return an old owner's instruction.
      const end=await identify()
      if(end?.actor!==first.actor||stableRecord(await owner(end,dealId))!==stableRecord(current.current))
        return operationsHold('access')
      if(!enabled()||(basis&&(!(basis.revoked instanceof AbortSignal)||basis.revoked.aborted)))
        return operationsHold('stopped')
      return operationsNext(dealId,latest.actor,current.details,current.rows,Date.now(),basis)
    }catch{return operationsHold('unavailable')}
  }
  // Only a human with a separate, current handoff assignment may use this
  // path. next() above remains restricted to the logged-in case owner.
  const handoff=bindHandoff(services.handoff,async()=>agent||services.agent?null:identify(),read)
  return {next,...handoff}
}
