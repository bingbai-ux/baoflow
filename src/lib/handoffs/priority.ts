import { diffDays, type DeliveryOutlook } from '../process/delivery'
import type { HandoffSummary } from './types'

/** No implicit zero-day reserve, zero cost or contract. Compare calendar
 * days at the latest stated arrival, never the first leg of a split order. */
export function schedulePriority(summary: HandoffSummary | undefined, arrival: DeliveryOutlook,
  desired: string | null, today: string) {
  const target = summary?.agreedOn || desired
  const confirmed = arrival.kind === 'estimate' && !!arrival.date && !arrival.excludesInspection &&
    summary?.dateIssue !== 'stale' && arrival.date >= today
  const days = target && confirmed && arrival.date ? diffDays(arrival.date,target) : null
  const reserve = summary?.criteria?.reserveDays
  // A legacy transport estimate alone does not have an agreed update
  // cycle. Only apply a recorded reserve to a live, shared whole-case ETA.
  const spare = reserve == null || days == null || summary?.etaOn !== arrival.date ? null : days-reserve
  const promised = summary?.agreedOn
  const breach = !!promised && arrival.kind !== 'actual' && (promised < today || (days != null && days < 0))
  const uncertain = !!summary && arrival.kind !== 'actual' && !confirmed
  // A late reply can make work urgent without making the shipment late.
  // Only compare against the current promise (or request), never the original one.
  const indicator = arrivalIndicator(arrival,spare)
  return { target, confirmed, days, spare, breach, uncertain, indicator }
}

export function spareLabel(spare: number) {
  return spare < 0 ? `予備日を含め${-spare}日不足` : spare === 0 ? '予備日を引くと余裕なし' : `余裕${spare}日`
}

export type ArrivalIndicator = { tone: 'normal' | 'review' | 'late' | 'tight'; note: string | null }

function arrivalIndicator(arrival: DeliveryOutlook, spare: number | null): ArrivalIndicator {
  if (arrival.kind === 'stale' || arrival.kind === 'missing')
    return {tone:'review',note:null}
  if (arrival.difference !== null && arrival.difference < 0) return {tone:'late',note:null}
  if (arrival.excludesInspection) return {tone:'review',note:null}
  if (spare !== null && spare <= 0) return {tone:'tight',note:spareLabel(spare)}
  return {tone:'normal',note:null}
}

export function tradeoffs(s: HandoffSummary, spare: number | null, waiting: number) {
  const c = s.criteria
  return [
    spare === null ? null : spareLabel(spare),
    c?.exposureYen == null ? null : '追加費用の見込み '+c.exposureYen.toLocaleString('ja-JP')+'円',
    waiting > 0 ? `後続${waiting}件が停止中` : null,
    c?.contracted ? '契約上の優先対応あり' : null,
  ].filter(Boolean).join(' ・ ')
}

export function compareImpact(a: {spare:number|null; waiting:number; handoff?:HandoffSummary},
                              b: {spare:number|null; waiting:number; handoff?:HandoffSummary}) {
  const x=a.handoff?.criteria, y=b.handoff?.criteria
  // Unmeasured spare time is also surfaced in its own filter. Do not
  // sort an unknown delivery as if an on-time arrival were recorded.
  return Number(a.spare==null) - Number(b.spare==null) ||
    (a.spare!=null && b.spare!=null ? a.spare-b.spare : 0) ||
    (y?.exposureYen ?? -1) - (x?.exposureYen ?? -1) ||
    b.waiting - a.waiting || Number(y?.contracted===true) - Number(x?.contracted===true)
}
