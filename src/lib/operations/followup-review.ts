import { reminderCandidate, type ReviewPolicy } from '../handoffs/timing'
import { readPages } from '../supabase/read-pages'
import type { createClient } from '../supabase/server'
import { reviewCalendar } from './records'

export const followupRoute='/analytics/operations/follow-up'
export const followupReasons={
  scope:'担当者と依頼先を再確認',
  dependent:'先に必要な作業を確認',
  unresolved:'送付結果が不明です。再送せず照合',
  rejected:'送付できなかった理由を確認',
  expired:'納品日を再調整',
  activity:'トークや個別チャットで回答を照合',
  manual:'連絡手段と担当者を確認',
  initial:'初回の連絡を確認',
  waiting:'回答の有無を確認',
} as const

export type Followup={
  id:string
  deal:string
  code:string|null
  task:string|null
  kind:'task'|'propose'
  party:'client'|'factory'|'warehouse'|'carrier'
  dueAt:string
  critical:boolean
  acceptedAt:string|null
  reason:keyof typeof followupReasons
}

type Projection={id:string;item:unknown}
const idPattern=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
function instant(value:unknown):value is string {
  return typeof value==='string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/.test(value)
    && Number.isFinite(Date.parse(value)) && Number.isFinite(Date.parse(value.slice(0,10)))
    && new Date(value.slice(0,10)).toISOString().slice(0,10)===value.slice(0,10)
}

export function parseFollowup({id,item}:Projection):Followup|null {
  if(typeof id!=='string'||!idPattern.test(id)||!item||typeof item!=='object'||Array.isArray(item))return null
  const {deal,code,task,kind,party,dueAt,critical,acceptedAt,reason}=item as Partial<Followup>
  if(typeof deal!=='string'||!idPattern.test(deal)||!(code===null||typeof code==='string')||
    typeof critical!=='boolean'||!instant(dueAt)||typeof reason!=='string'||!Object.hasOwn(followupReasons,reason)||
    (kind!=='task'&&kind!=='propose')||!party||!['client','factory','warehouse','carrier'].includes(party)||
    (kind==='propose'&&party!=='client')||task===undefined||acceptedAt===undefined)return null
  if(reason==='scope'?task!==null:typeof task!=='string'||!task.trim())return null
  if(reason==='waiting'?!instant(acceptedAt)||!['client','factory'].includes(party):acceptedAt!==null)return null
  // Drop unexpected fields even on a privileged read. No raw recipient,
  // chat messages, provider evidence or draft text in the browser model.
  return {id,deal,code,task,kind,party,dueAt,critical,acceptedAt,reason}
}

type DB=Pick<Awaited<ReturnType<typeof createClient>>,'rpc'>
export async function followupReview(db:DB):Promise<Followup[]|null>{
  try{
    const result=await readPages<Projection>((from,to)=>db.rpc('phase1_followup_review',{}, {count:'exact'})
      .order('id').range(from,to))
    if(result.error)return null
    const rows:Followup[]=[]
    for(const raw of result.rows){
      const row=parseFollowup(raw)
      if(!row)return null
      rows.push(row)
    }
    return rows.sort((a,b)=>Number(b.critical)-Number(a.critical)||Date.parse(a.dueAt)-Date.parse(b.dueAt)||a.id.localeCompare(b.id))
  }catch{return null}
}

export function followupTarget(row:Followup){
  const detail=['scope','dependent','expired'].includes(row.reason)?'':'?replyTask='+row.id
  return '/deals/'+row.deal+detail+'#handoff-'+row.deal
}

export function trialPolicy(start:string,end:string,closed:string,checked:boolean,warning:string,gap:string):ReviewPolicy|null{
  const calendar=reviewCalendar(start,end,closed,checked)
  if(!calendar||![warning,gap].every(x=>/^\d+$/.test(x)&&Number.isSafeInteger(Number(x)*60000)))return null
  return {...calendar,warningMinutes:Number(warning),minGapMinutes:Number(gap)}
}

// A point-in-time, read-only exercise. No reminder is registered and no
// authority to send is inferred. An actual worker must re-read both the
// destination and the stage ledger, never take these results as dispatch input.
export function trialStage(row:Followup,now:number,policy:ReviewPolicy|null){
  if(row.reason!=='waiting'||!row.acceptedAt||!Number.isFinite(now)||
     (row.kind==='propose'&&Date.parse(row.dueAt)<=now))return null
  return reminderCandidate({id:row.id,dueAt:row.dueAt,respondedAt:null,closedAt:null,blocked:false},
    {status:'accepted',supersededAt:null,confirmedAt:null},{
      policy,now,lastSentAt:Date.parse(row.acceptedAt),recipientVerified:true,usedKeys:new Set(),
    })?.stage??null
}
