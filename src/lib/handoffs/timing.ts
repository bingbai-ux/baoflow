import { addDays, diffDays } from '../process/delivery'
import type { Notice, Task } from './types'

const day = (s: string) => /^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && addDays(s,0) === s
const later = (...dates: string[]) => dates.reduce((a,b) => a>b ? a : b)
const weekend = (date: string) => [0,6].includes(new Date(date+'T00:00:00Z').getUTCDay())
const lengthOk = (n: number) => Number.isInteger(n) && n >= 0 && n <= 365
const businessDay = (date: string, closures: Set<string>) => !weekend(date) && !closures.has(date)

interface Departure {
  cutoff: string
  leaves: string
  arrives: string
}

export interface DeliveryPlan {
  production: string
  quality: string
  papers: string
  food: 'unknown' | 'required' | 'not_required'
  precheck: string
  inspection: string
  departures: Departure[]
  clearance: number
  domestic: number
  closures: string[]
  calendarChecked: boolean
  target: string | null
}

export type Estimate = { error: string } | {
  ready: string; cutoff: string; arrives: string; release: string
  delivery: string; latestCutoff: string | null; evidence: string
}

// For this optional estimate the operator confirms the calendar and supplies
// the actual carrier cutoffs. Planned dates never attest release or inspection.
export function estimateDelivery(p: DeliveryPlan): Estimate {
  if (!p.calendarChecked || !p.closures.every(day) || p.closures.length > 366) return { error:'休業日と営業日の扱いを確認してください。' }
  if (![p.production,p.quality,p.papers].every(day)) return { error:'製造・品質確認・書類の予定日が必要です。' }
  if (!['required','not_required'].includes(p.food) || (p.food === 'required' && ![p.precheck,p.inspection].every(day))) {
    return { error:'食品関連の確認の要否と必要な日程を確認してください。' }
  }
  if (!lengthOk(p.clearance) || !lengthOk(p.domestic)) return { error:'通関と国内配送の日数を0〜365の整数で入力してください。' }
  if (p.target!==null && !day(p.target)) return {error:'納期の日付を確認してください。'}
  if (!p.departures.length || !p.departures.every(d=>[d.cutoff,d.leaves,d.arrives].every(day)
    && d.cutoff<=d.leaves && d.leaves<=d.arrives)) return { error:'集荷締切、出発日、日本到着日の順序を確認してください。' }

  const closures = new Set(p.closures)
  function offset(date: string, days: number) {
    // Zero means same business day. Positive day counts start the next day.
    while (days || !businessDay(date,closures)) {
      if(date==='9999-12-31') return null
      date = addDays(date,1)
      if (days && businessDay(date,closures)) days--
    }
    return date
  }
  const food = p.food === 'required'
  const ready = later(p.production, p.quality, food ? p.precheck : p.production)
  const candidates = p.departures.filter(d => ready <= d.cutoff).map(d => {
    const release = offset(later(d.arrives, p.papers, food ? p.inspection : d.arrives),p.clearance)
    const delivery=release && offset(release,p.domestic)
    return release&&delivery?{...d,release,delivery}:null
  })
  if(candidates.some(c=>!c))return {error:'試算できる日付の範囲を超えています。'}
  const options=candidates.filter(c=>c!==null).sort((a,b) => a.delivery.localeCompare(b.delivery) || a.cutoff.localeCompare(b.cutoff))
  if (!candidates.length) return { error:'準備完了後に間に合う便がありません。次の便を確認してください。' }
  const selected = options[0]
  const cutoffs = options.filter(c => p.target && c.delivery <= p.target).map(c => c.cutoff)
  const evidence = [
    '手動試算', '製造 '+p.production, '品質 '+p.quality, '書類 '+p.papers,
    food ? '食品事前 '+p.precheck+'・審査 '+p.inspection : '食品確認不要を確認',
    '集荷締切 '+selected.cutoff, '出発 '+selected.leaves, '日本着 '+selected.arrives,
    `通関 ${p.clearance}営業日・国内 ${p.domestic}営業日`,
    '土日除外・休業日 '+(p.closures.join(', ') || 'なし'), '到着見込み '+selected.delivery,
  ].join(' / ')
  return { ...selected, ready, latestCutoff: cutoffs.length ? later(...cutoffs) : null, evidence }
}

// The scheduling/dispatch service owns hours, holidays, endpoint validity,
// quiet periods, destination checks and delivery. No implicit 24/7 calendar.
export interface ReviewPolicy {
  opens: number // minutes from midnight in Japan
  closes: number
  closures: string[]
  warningMinutes: number
  minGapMinutes: number
}
const tokyoDay = (time: number) => new Date(time + 9*3600000).toISOString().slice(0,10)
const startOfDay = (date: string) => Date.parse(date+'T00:00:00+09:00')
const usable = (policy: ReviewPolicy | null): policy is ReviewPolicy => !!policy &&
  [policy.opens,policy.closes,policy.warningMinutes,policy.minGapMinutes].every(n=>Number.isSafeInteger(n) && n>=0) &&
  policy.opens < policy.closes && policy.closes<=1440 && policy.closures.every(day)

export function responseMillis(task: Pick<Task,'openedAt'|'respondedAt'>, now: number, policy: ReviewPolicy | null) {
  const begin = Date.parse(task.openedAt), end = task.respondedAt ? Date.parse(task.respondedAt) : now
  if (!usable(policy) || !Number.isFinite(end-begin) || end<begin) return null
  const first = tokyoDay(begin), last = tokyoDay(end)
  if (diffDays(first,last)>3660) return null
  const closed = new Set(policy.closures)
  let total = 0
  if(!day(first)||!day(last))return null
  const span=diffDays(first,last)
  for (let i=0;i<=span;i++) {
    const date=addDays(first,i)
    if (!businessDay(date,closed)) continue
    const base = startOfDay(date)
    total += Math.max(0, Math.min(end,base+policy.closes*60000) - Math.max(begin,base+policy.opens*60000))
  }
  return total
}

export function responseMinutes(task: Pick<Task,'openedAt'|'respondedAt'>, now: number, policy: ReviewPolicy | null) {
  const duration = responseMillis(task,now,policy)
  return duration === null ? null : Math.floor(duration/60000)
}

export function reminderCandidate(
  task: Pick<Task,'id'|'dueAt'|'respondedAt'|'closedAt'|'blocked'>,
  notice: Pick<Notice,'status'|'supersededAt'|'confirmedAt'>,
  context: { now: number; policy: ReviewPolicy | null; recipientVerified: boolean; lastSentAt: number; usedKeys: ReadonlySet<string> },
) {
  const {now,policy,lastSentAt} = context
  if (!usable(policy) || !context.recipientVerified || !Number.isFinite(now-lastSentAt) ||
    task.respondedAt || task.closedAt || task.blocked || notice.status !== 'accepted' || notice.supersededAt || notice.confirmedAt) return null
  const date = tokyoDay(now)
  const current = (now-startOfDay(date))/60000
  if (!businessDay(date,new Set(policy.closures)) || current<policy.opens || current>=policy.closes ||
      now-lastSentAt<policy.minGapMinutes*60000) return null
  const remaining = (Date.parse(task.dueAt)-now)/60000
  if (!Number.isFinite(remaining) || remaining>policy.warningMinutes) return null
  const stage = remaining<0 ? 'overdue' : tokyoDay(Date.parse(task.dueAt))===date ? 'today' : 'soon'
  const key = `handoff/${task.id}/${stage}`
  return context.usedKeys.has(key) ? null : { key, stage } as const
}
