import { assignmentReason, arrivalMessage } from '../handoffs/domain'
import { shippingPath, staffFocus } from '../handoffs/signals'
import { reminderCandidate, type ReviewPolicy } from '../handoffs/timing'
import type { HandoffDetails, Party } from '../handoffs/types'
import { followupReasons, followupTarget, type Followup } from '../operations/followup-review'

// Internal preparation only. A stage is a reason for a person to check the
// record. It grants no permission to contact, notify or update the case.
export type ReminderBasis=Readonly<{policy:ReviewPolicy;usedKeys:ReadonlySet<string>;revoked:AbortSignal}>
type Next=Readonly<{party:Party;action:string;reason:string;path:string;dueAt?:string;dueOn?:string;zone?:'Asia/Shanghai'|'Asia/Tokyo'}>
type Stage=NonNullable<ReturnType<typeof reminderCandidate>>['stage']
const restrictions={canContact:false,canSend:false,canOrder:false} as const
export function operationsHold(reason:'access'|'changed'|'unavailable'|'stopped',next:Next|null=null){
  return {...restrictions,status:'hold',reason,next,reminder:null} as const
}

function actions(dealId:string){
  const path='/deals/'+dealId+'#handoff-'+dealId
  const review=(next:Next,reminder:Stage|null=null)=>({...restrictions,status:'review',next,reminder} as const)
  const held=(action:string,reason:string)=>operationsHold('stopped',{party:'us',action,reason,path})
  return {path,review,held}
}

// A higher priority obligation also blocks the internal assignment action.
export function operationsPriority(dealId:string,d:HandoffDetails,rows:Followup[]){
  const s=d.summary,t=s.next
  const {path,review,held}=actions(dealId)
  const focus=staffFocus(s)
  if(d.unresolvedParties?.length||rows.some(row=>row.reason==='unresolved')||t?.noticeStatus==='unknown')
    return held(followupReasons.unresolved,'送信結果不明')
  const target=s.agreedOn??s.desiredOn
  if(!s.actualOn&&target&&s.etaOn&&s.etaOn>target&&!s.proposedOn&&!s.dateIssue&&
     (!focus||focus.priority>1)&&(!t||t.priority>1))
    return review({party:'us',action:'便の見込みを照合し納品日を再調整',
      reason:s.agreedOn?'合意日を超える見込み':'希望日を超える見込み',dueOn:target,zone:'Asia/Tokyo',path})
  if(focus?.shipping){
    const signal=focus.shipping
    if(signal.code==='mail_unknown'||signal.code==='mail_reserved'||signal.code==='mail_rejected'||
       signal.code==='reassign')return operationsHold('stopped',{action:focus.action,reason:focus.reason,
        party:'us',path:shippingPath(dealId,signal)})
    // A pickup in China is a calendar date there, not a Japanese instant.
    // An overdue leg does not change the customer's agreed delivery date.
    return review({party:signal.overdue?'us':focus.party,reason:focus.reason,
      action:signal.overdue?'担当区間の実績と次の到着見込みを再確認':focus.action,
      path:shippingPath(dealId,signal),...(signal.dueOn?{dueOn:signal.dueOn,
        zone:signal.segment==='factory'?'Asia/Shanghai':'Asia/Tokyo'}:{})})
  }
  if(focus?.origin==='date')return review({party:'us',action:focus.action,reason:focus.reason,path})
  return null
}

export function operationsNext(dealId:string,actor:string,d:HandoffDetails,rows:Followup[],now:number,
  timing:ReminderBasis|null){
  const priority=operationsPriority(dealId,d,rows)
  if(priority)return priority
  const s=d.summary,t=s.next
  const {path,review,held}=actions(dealId)
  if(t?.party==='us'){
    const task=d.tasks.find(item=>item.id===t.id)
    if(!task||task.closedAt!==null||task.ownerId!==t.ownerId||task.party!=='us')return operationsHold('changed')
    if(task.blocked)return held('前提作業の完了を確認',assignmentReason(task))
    if(!task.ownerId)return held('引き継ぎ先を確認','担当未定')
    if(task.ownerId!==actor)return held('現在の担当者に確認','別の担当者に割当済み')
    return review({party:'us',action:task.respondedAt?'回答後の残作業を確認':'引き継ぎ内容を確認',
      reason:assignmentReason(task),dueAt:t.dueAt,path})
  }
  if(s.signals?.some(signal=>signal.code==='mail_unknown'||signal.code==='mail_reserved'))
    return held('納品書の送付記録を照合','送付状況が未確定')
  if(t){
    const task=d.tasks.find(item=>item.id===t.id)
    if(task?.respondedAt)return review({party:'us',action:'回答を照合して引き継ぎを確認',reason:'回答済み・未完了',path})
    const row=rows.find(item=>item.id===t.id)
    if(!row||row.party!==t.party||row.dueAt!==t.dueAt||
      (task?row.kind!=='task'||task.blocked||task.closedAt!==null||task.noticeStatus!==t.noticeStatus:
        row.kind!=='propose'||d.dateId!==row.id||!s.proposedOn||d.proposalNotice!==t.noticeStatus))
      return operationsHold('changed')
    if(row.reason!=='waiting')return held(followupReasons[row.reason],'催促前の確認が必要')
    if(!row.acceptedAt||Date.parse(row.acceptedAt)>now||t.noticeStatus!=='accepted')return operationsHold('changed')
    if(row.kind==='propose'&&Date.parse(row.dueAt)<=now)
      return review({party:'us',action:followupReasons.expired,reason:'提案期限超過',path})
    if(!timing||timing.revoked.aborted)return held('営業時間と催促履歴を照合','催促条件が未確認')
    const candidate=reminderCandidate({id:t.id,dueAt:t.dueAt,respondedAt:null,closedAt:null,blocked:false},
      {status:'accepted',supersededAt:null,confirmedAt:null},{...timing,now,recipientVerified:true,
        lastSentAt:Date.parse(row.acceptedAt)})
    return review({party:'us',action:followupReasons.waiting,reason:candidate?'催促前に送付先と回答を再確認':'送付受付済み・回答待ち',
      path:followupTarget(row),dueAt:t.dueAt},candidate?.stage??null)
  }
  if(!s.actualOn&&(s.risk||s.awaitingPlan||s.partial||arrivalMessage(s,now).stale))
    return review({party:'us',action:'残りの便と到着見込みを再確認',reason:'納期の確認が必要',path})
  return {...restrictions,status:'clear',next:null,reminder:null} as const
}
