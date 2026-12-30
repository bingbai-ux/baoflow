import { responseMillis, type ReviewPolicy } from '../handoffs/timing'
import type { Party } from '../handoffs/types'

export const CATEGORIES = {
  regular:'通常対応', quality:'品質の問題', documents:'書類の不備', funds:'入金・費用の問題', schedule:'納期の問題', other:'その他の例外',
} as const
export const MONEY = {
  estimated:'見積時の着地原価',actual:'実際の着地原価',additional:'うち追加費用',storage:'うち書類不備による保管料',
} as const
export const CLASS = {yes:'定型案件',no:'定型外',unknown:'区分未確認'} as const
export const REPLY = {
  matched:'応答を確認',unneeded:'返信不要',pending:'確認待ちに戻す',open:'未照合',changed:'元の記録を再確認',
} as const
export type ReplyState = keyof typeof REPLY
export type Work = {
  kind:'work'; day:string; category:keyof typeof CATEGORIES; minutes:string; replaces?:string|null; evidence:string
}
export type Reconcile = {
  kind:'reconcile'; standard:keyof typeof CLASS; complete:'yes'|'no'; evidence:string
} & Record<keyof typeof MONEY,string|null>
export type Reply = {
  kind:'reply'; state:'matched'|'unneeded'|'pending'; evidence:string
  incoming:string; incomingVersion:string; outgoing?:string|null; outgoingVersion?:string|null
}
export type Operation = Work | Reconcile | Reply
export type Message = {
  id:string; party:'staff'|'client'|'factory'; happened:string; medium:string; excerpt:string; stamp:string; canTranslate?:boolean
  assessment: { state:ReplyState; replyId?:string; replyAt?:string } | null
}
export type HistoryRow = {
  id:string; revision:number; day:string; at:string; minutes:number|null; kind:Operation['kind']; operator:string|null; own:boolean
  evidence:string; replaced:number|null; prior:number|null; fields: Omit<Work,'evidence'> | Omit<Reconcile,'evidence'> |
    Pick<Reply,'kind'|'state'|'incoming'|'outgoing'>
}
export type Ledger = {
  revision:number; history:HistoryRow[]; minutes:number|null; readOnly:boolean; legacy:boolean; firstDay:string; day:string
  costs:Reconcile|null; complete:boolean
}
export type Deadline = {due:number; onTime:number; pending:number}
export type ForecastAccuracy = {
  measured:number; within:number; absoluteDays:number|null
  late:number; early:number; leadDays:number|null; sameDay:number; after:number
}

const nonnegative=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
export function validAccuracy(f:ForecastAccuracy|null|undefined,arrived:number,withoutPromise:number):f is ForecastAccuracy {
  if(!f||![arrived,withoutPromise,f.measured,f.within,f.late,f.early,f.sameDay,f.after].every(nonnegative))return false
  const warned=f.early+f.sameDay+f.after
  return f.within<=f.measured&&f.measured<=arrived&&f.late<=arrived-withoutPromise&&warned<=Math.min(f.late,f.measured)&&
    (f.measured?nonnegative(f.absoluteDays)&&f.absoluteDays>=f.measured-f.within:f.absoluteDays===null)&&
    (f.early?nonnegative(f.leadDays)&&f.leadDays>=f.early:f.leadDays===null)
}

export function averageDays(total:number|null,n:number) {
  if(!nonnegative(total)||!nonnegative(n)||n===0)return '未集計'
  if(total>0&&total*10<n)return '0.1日未満'
  return (total/n).toLocaleString('ja-JP',{maximumFractionDigits:1})+'日'
}
export type Incoming = {
  id:string; deal:string; code:string; archived:boolean; party:'client'|'factory'; at:string
  review:{state:ReplyState; replyAt?:string; replyId?:string}
}
export type OpsReport = {
  from:string; through:string; asOf:string; periodEnd:string
  capacity:{ id:string|null; owner:string|null; active:number }[]
  work:{day:string; actor:string; operator:string|null; actions:number; cases:number; minutes:number; exceptions:number}[]
  transfers:{party:Party; started:number; pending:number; critical:number; overdue:number; seconds:number}[]
  incoming:Incoming[]; missingSources:number
  sales:{total:number; unknown:number; referrals:number}
  delivery:{ original:Deadline; latest:Deadline; arrived:number; withoutPromise:number; changed:number }
  forecast:ForecastAccuracy
  costs:{ received:number; standard:number; unclassified:number; complete:number; withinTarget:number; standardMinutes:number|null
    verifiedCosts:number; difference:string|null; absoluteError:string|null; legacy:number
    storage:string|null; storageCount:number; extras:string|null; extrasCount:number }
  freight:{orders:number; contract:number; unknown:number; compared:number; varianceUsd:string|null}
}

export function percentage(ok:number,n:number) {
  if (!Number.isSafeInteger(ok) || !Number.isSafeInteger(n) || n<1 || ok<0 || ok>n) return '未集計'
  if (ok>0 && ok*10000<n) return '0.01%未満'
  if (ok<n && ok*10000>=9999.5*n) return '99.99%超'
  return (ok*100/n).toLocaleString('ja-JP',{maximumFractionDigits:2})+'%'
}
export function yen(value:string|null) {
  return value !== null && /^-?\d+$/.test(value) ? BigInt(value).toLocaleString('ja-JP')+'円' : '未確認'
}
export function answerChoices(messages:Message[],incoming:Message) {
  return messages.filter(m=>m.party==='staff' && incoming.party!=='staff' && m.medium!=='memo' &&
    Number.isFinite(Date.parse(m.happened)) && Date.parse(m.happened)>=Date.parse(incoming.happened))
    .sort((a,b)=>Date.parse(a.happened)-Date.parse(b.happened))
}

export type Calendar = Pick<ReviewPolicy,'opens'|'closes'|'closures'>
export function reviewCalendar(start:string,end:string,closed:string,checked:boolean):Calendar|null {
  const minutes=(s:string)=>/^([01]\d|2[0-3]):[0-5]\d$/.test(s)?Number(s.slice(0,2))*60+Number(s.slice(3)):NaN
  const opens=minutes(start),closes=minutes(end)
  const closures=[...new Set(closed.trim().split(/[\s,、]+/).filter(Boolean))]
  if (!checked || !(opens<closes) || closures.length>93 || closures.some(d=>!/^\d{4}-\d\d-\d\d$/.test(d) ||
    !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0,10)!==d)) return null
  return {opens,closes,closures}
}

// Performance measurement only. This calendar cannot enable dispatch.
// Compare millisecond precision before rounding the displayed minutes.
export function firstResponses(report: Pick<OpsReport,'incoming'|'periodEnd'>, calendar:Calendar|null) {
  const policy = calendar ? {...calendar,warningMinutes:0,minGapMinutes:0} : null
  const end = Date.parse(report.periodEnd)
  const rows=report.incoming.map(r=>{
    const time=r.review.replyAt
    const verified=r.review.state==='matched' && !!time && Date.parse(time)>=Date.parse(r.at)
    const state:ReplyState=r.review.state!=='matched'?r.review.state:!verified?'changed':Date.parse(time!)<=end?'matched':'pending'
    const exclude=state==='unneeded'||state==='changed'
    const replied=state==='matched'
    const elapsed=exclude?null:responseMillis({openedAt:r.at,respondedAt:replied?time!:null},end,policy)
    return {...r,state,replied,elapsed,breach:elapsed!==null && elapsed>2*60*60*1000,exclude}
  })
  const valid=rows.filter(r=>!r.exclude)
  const measured=valid.filter(r=>r.elapsed!==null && (r.replied||r.breach))
  const waiting=valid.filter(r=>!r.replied)
  return { rows, waiting, eligible:valid.length, excluded:rows.length-valid.length,
    answered:valid.filter(r=>r.replied).length, overdue:waiting.filter(r=>r.breach).length,
    needsReview:rows.filter(r=>r.state==='changed'), measured:measured.length, timely:measured.filter(r=>!r.breach).length }
}
