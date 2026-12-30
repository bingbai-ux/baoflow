import type { CaseListRow } from '../process/cases'
import { dateText, deliveryOutlook, diffDays, needsScheduleReview, type DeliveryOutlook, type DeliveryFacts } from '../process/delivery'
import { PARTY } from '../process/work'
import { daysLeft } from '../process/stages'
import { arrivalMessage, compareDay, japanTime } from './domain'
import type { HandoffSummary } from './types'
import { compareImpact, schedulePriority, spareLabel, tradeoffs } from './priority'
import { staffFocus, workCount } from './signals'

export const columnLabels = {
  stage:'工程', next:'担当・次の対応', reply:'回答期限', desired:'希望納期',
  agreement:'合意納期', eta:'到着見込み', updated:'最終更新', owner:'運営担当',
  products:'商品数', client:'取引先', change:'当初との差',
}
export type Column = keyof typeof columnLabels
export const allColumns = Object.keys(columnLabels) as Column[]
export const defaultColumns = allColumns.slice(0,7)
export const homeColumns:Column[] = ['stage','next','reply','desired','eta']
export const required: Column[] = ['next','eta']

// Only known keys cross into grid definitions. Keep both navigation anchors
// and the minimum action and arrival information available after bad links.
export function readColumns(raw: string | null) {
  const ids = [...new Set((raw || '').split('.'))].filter((k):k is Column => Object.hasOwn(columnLabels,k))
  return required.every(key => ids.includes(key)) ? ids : [...defaultColumns]
}

export function moveColumn(keys: Column[], key: Column, delta: -1 | 1) {
  const at = keys.indexOf(key)
  if (at < 0 || at+delta < 0 || at+delta >= keys.length) return keys
  const changed = [...keys]
  changed.splice(at,1)
  changed.splice(at+delta,0,key)
  return changed
}

export function compactTime(time: string | null, today: string) {
  if (!time || !Number.isFinite(Date.parse(time))) return '未記録'
  const display = japanTime(time)
  return display.slice(0,4) === today.slice(0,4) ? display.slice(5) : display
}

export function workspaceOutlook(r: {delivery:DeliveryFacts;desired_delivery_date:string|null}, s: HandoffSummary | undefined, today: string, asOf: number): DeliveryOutlook {
  const reference = s?.agreedOn || r.desired_delivery_date
  const legacy = deliveryOutlook(r.delivery,reference,today)
  if (!s) return legacy
  const previous = s.agreedOn && legacy.date && legacy.kind !== 'stale'
    ? { ...legacy, comparison:compareDay(legacy.date,s.agreedOn,'合意日') } : legacy
  if (!s.actualOn && !s.planCount && !s.awaitingPlan && previous.kind === 'actual' && !r.delivery.receiptConfirmed) return previous
  if (!s.actualOn && !s.etaOn) {
    // A dated legacy shipment is not an estimate for a different outstanding leg.
    if (!s.planCount && !s.awaitingPlan && previous.kind !== 'actual') return previous
    return { source:'shipment',kind:'missing',date:null,title:'到着見込み',
      basis:'未受領分を含む最終の到着見込みを確認してください。',difference:null,comparison:'' }
  }
  const info = arrivalMessage(s,asOf)
  const date = s.actualOn || s.etaOn!
  const basis = s.actualOn ? (s.planCount ? '全便の受領を確認した日です。' : '受領確認済みの納品記録にある到着日です。')
    : 'お客様と共有した見込みです。' + (s.partial ? '一部を受領済みです。' : '') +
      (s.nextUpdateAt ? ' 次の更新予定　'+japanTime(s.nextUpdateAt) : '')
  return {
    source:s.actualOn ? 'receipt' : 'shipment',kind:s.actualOn ? 'actual' : info.stale ? 'stale' : 'estimate',
    date,title:info.title,basis,difference:reference ? diffDays(date,reference) : null,
    comparison:compareDay(date,reference,s.agreedOn ? '合意日' : '希望日'),
  }
}

/** 受領・請求・担当者に関する判断は一覧と詳細で共有する。 */
export function workspaceAgenda(s:HandoffSummary|undefined,asOf:number,financialHold:boolean,finished:boolean) {
  const task = s?.next
  const suggested = s && staffFocus(s)
  const focus = suggested && (suggested.priority<=1 || !financialHold) ? suggested : null
  const signal = focus?.shipping
  const overdue = signal ? signal.overdue : !!task && Date.parse(task.dueAt) <= asOf
  const critical = focus?.priority === 0 || task?.priority === 0
  // A handoff is an additional obligation, never an approval or an order.
  // Keep mandatory finance work ahead of routine coordination.
  const primary = !focus && task && (critical || overdue || !financialHold) ? task : null
  // The old single-delivery status cannot confirm receipt of outstanding
  // split shipments. Keep the case visible without changing stored status.
  const outstanding = !!s && (s.partial || ((s.planCount > 0 || !!s.awaitingPlan) && !s.actualOn))
  const reviewReceipts = finished && outstanding && !primary && !focus && !financialHold
  const open = s ? workCount(s) : 0
  const complete = finished && !open && !outstanding && !financialHold
  return {task,focus,signal,overdue,critical,primary,reviewReceipts,open,complete}
}

export function caseView(r: CaseListRow, s: HandoffSummary | undefined, selfId: string, today: string, asOf: number) {
  const arrival = workspaceOutlook(r,s,today,asOf)
  const {task,focus,signal,overdue,critical,primary,reviewReceipts,open,complete} = workspaceAgenda(s,asOf,r.financialHold,r.complete)
  const party = focus?.party ?? primary?.party ?? (reviewReceipts ? 'us' : r.action.party)
  const nextLabel = focus?.action ?? primary?.action ?? (reviewReceipts ? s?.awaitingPlan ? '残りの出荷予定を確認' : '残りの便の受領を確認' : r.action.label)
  const assigned = primary ? primary.ownerId : r.sales_user_id
  const mine = party === 'us' && !!assigned && assigned === selfId
  const missingOwner = party === 'us' && (primary ? !primary.owner : !r.owner)
  const owner = signal?.owner || primary?.owner || (party === 'us' ? primary ? '担当未定' : r.owner || '担当未定' : PARTY[party])
  const { target, spare, breach, uncertain, indicator } = schedulePriority(s,arrival,r.desired_delivery_date,today)
  const funds = r.financialHold && r.fundsAtRisk
  const waiting = primary || focus?.origin === 'notice' ? s?.dependentCount ?? 0 : 0
  const short = spare !== null && spare <= 0
  const scheduleRisk = !complete && (needsScheduleReview(arrival) || short || breach
    || (arrival.kind !== 'actual' && (!!s?.risk || !!s?.dateIssue)) || overdue)
  const deadline = daysLeft(target,today,complete || arrival.kind === 'actual')
  const late = deadline.tone === 'over'
  const priority = complete ? 9 : critical || funds || breach ? 0 : overdue || scheduleRisk || late ? 1 : r.financialHold ? 2
    : (focus?.priority ?? task?.priority) === 2 || waiting ? 3 : missingOwner ? 4
    : (focus?.priority ?? task?.priority) === 4 ? 5 : mine ? 6 : party === 'us' ? 7 : 8
  const reason = critical ? (focus?.reason || '重要な懸念') : funds ? '着金確認' : breach ? '合意日超過の懸念'
    : focus ? focus.reason : overdue ? '回答期限超過' : short ? spareLabel(spare) : scheduleRisk ? '日程を確認' :
    late ? '希望納期超過' : r.financialHold ? '金額・承認の確認' : primary?.noticeStatus === 'draft' ? '通知未送信' : waiting ? '後続'+waiting+'件待ち'
    : task?.priority === 2 ? '次工程に必要' : missingOwner ? '担当未定' : s?.criteria?.contracted ? '契約優先' : ''
  const updatedAt = s?.updatedAt && (!r.last_activity_at || Date.parse(s.updatedAt)>Date.parse(r.last_activity_at))
    ? s.updatedAt : r.last_activity_at
  const etaFrom = s?.etaFrom && arrival.kind !== 'actual' && s.etaOn === arrival.date ? s.etaFrom : null
  const originalDiff = arrival.date && s?.originalOn ? diffDays(s.originalOn,arrival.date) : null
  return {
    ...r, complete, arrival, target, deadline, spare, waiting, uncertain, indicator, priorityBasis:s && !complete ? tradeoffs(s,spare,waiting) : '', etaFrom, originalDiff, priority, reason, scheduleRisk, updatedAt, focus, signal, open,
    party, mine, missingOwner, nextOwner:owner, nextLabel, reviewReceipts, assignedTask:primary, handoff:s, overdue,
    replyAt:signal || focus?.origin==='date' ? null : task?.dueAt || null,
    arrivalText:arrival.date ? (etaFrom && etaFrom!==arrival.date ? dateText(etaFrom)+' 〜 ' : '') + dateText(arrival.date) : '未登録',
  }
}

export type CaseView = ReturnType<typeof caseView>

function timeOrder(a: string | null, b: string | null, desc = false) {
  if (!a || !b) return Number(!a)-Number(!b)
  return (Date.parse(a)-Date.parse(b))*(desc ? -1 : 1)
}

export function compareCases(a: CaseView, b: CaseView, sort: string) {
  const due = (a.target || '9999').localeCompare(b.target || '9999')
  const updated = timeOrder(a.updatedAt,b.updatedAt,true)
  // A calendar deadline is sorted at the end of its local day. Its label
  // stays date-only; do not imply the assignee agreed to a clock time.
  const deadline = timeOrder(replyOrder(a),replyOrder(b))
  switch (sort) {
    case 'priority': return a.priority-b.priority || (!a.complete && compareImpact(a,b)) || deadline || due || updated
    case 'reply': return deadline || a.priority-b.priority || due || updated
    case 'eta': return timeOrder(a.arrival.date,b.arrival.date) || due || updated
    case 'stage': return a.stage-b.stage || due || updated
    // Old explicit sort=due links refer to the desired column.
    case 'due': return (a.desired_delivery_date || '9999').localeCompare(b.desired_delivery_date || '9999') || updated
    case 'updated': return updated
    default: return due || updated
  }
}

function replyOrder(r: CaseView) {
  if (!r.signal?.dueOn) return r.replyAt
  return r.signal.dueOn+'T23:59:59.999'+(r.signal.segment==='factory'?'+08:00':'+09:00')
}
