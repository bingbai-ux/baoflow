import { addDays, diffDays } from '../process/delivery'
import { estimateDelivery, type DeliveryPlan } from './timing'
import type { HandoffSummary } from './types'

/** Calendar dates in Japan. Each departure is an alternative for the same
 * final consignment, never an additional lot. Blank durations are unknown. */
export type ForecastPlan = Omit<DeliveryPlan, 'calendarChecked' | 'clearance' | 'domestic'> & {
  filing: DeliveryPlan['food']
  filed: string
  clearance: string
  domestic: string
  factoryDays: string
  factoryClosures: string[]
  verifiedOn: string | null
}

type Option = DeliveryPlan['departures'][number] & {
  number: number
  gate: string
  waitingFor: string[]
  releaseFrom: string
  release: string
  from: string
  day: string
}
export type Trial = { error: string } | {
  asOf: string
  ready: string
  choices: Option[]
  selected: Option
  excluded: string[]
  target: string | null
  latestCutoff: string | null
  latestStart: string | null
  daysToStart: number | null
  evidence: string
}

const valid = (date: string) => /^(?!0000)\d{4}-\d\d-\d\d$/.test(date)
  && Number.isFinite(Date.parse(date)) && addDays(date, 0) === date
const validCalendar = (closures: string[]) => closures.length <= 366 && closures.every(valid)
const later = (...dates: string[]) => dates.reduce((a,b) => a > b ? a : b)
const confirmed = (value: string) => value === 'required' || value === 'not_required'

function duration(text: string) {
  const match = /^(\d{1,3})(?:\s*[-〜～]\s*(\d{1,3}))?$/.exec(text.trim())
  if (!match) return null
  const min = Number(match[1]), max = Number(match[2] ?? match[1])
  return min <= max && max <= 365 ? { min, max } : null
}

// A closed cutoff date first rolls BACK to the last factory work day.
// Positive lead times count from the following business day, matching timing.ts.
function startBy(cutoff: string, days: number, closures: string[]) {
  const closed = new Set(closures)
  let date = cutoff
  for (;;) {
    if (!valid(date)) return null
    const day = new Date(date + 'T00:00:00Z').getUTCDay()
    if (day !== 0 && day !== 6 && !closed.has(date)) {
      if (days === 0) return date
      days--
    }
    date = addDays(date,-1)
  }
}

export function trialDelivery(plan: ForecastPlan, today: string, chosen?: number): Trial {
  const p = plan
  if (!valid(today) || (p.target !== null && !valid(p.target))) return { error:'基準日または比較する日付を確認してください。' }
  if (![p.production,p.quality,p.papers].every(valid)) return { error:'製造・品質確認・輸入書類の完了日を確認してください。' }
  if (p.quality < p.production) return { error:'出荷前の品質確認は製造完了日以降で指定してください。' }
  if (!confirmed(p.food) || !confirmed(p.filing)) return { error:'出荷前の食品確認と、輸入時の食品届の要否を別々に確認してください。' }
  const food = p.food === 'required', filing = p.filing === 'required'
  if (food && !valid(p.precheck)) return { error:'出荷前の食品確認が終わる日を確認してください。' }
  if (filing && (![p.filed,p.inspection].every(valid) || p.filed > p.inspection)) {
    return { error:'食品届の提出日と、提出日以降の審査完了日を確認してください。' }
  }
  if (!p.departures.length || !p.departures.every(d => [d.cutoff,d.leaves,d.arrives].every(valid)
    && d.cutoff <= d.leaves && d.leaves <= d.arrives)) {
    return { error:'便ごとに、集荷締切 → 出発日 → 日本到着日の順に入力してください。' }
  }
  const clearance = duration(p.clearance), domestic = duration(p.domestic)
  if (!clearance || !domestic) return { error:'通関・国内配送はそれぞれ0〜365の営業日で、日数または短い順の幅を入力してください。' }
  if (!validCalendar(p.closures)) return { error:'通関・国内配送の休業日は年-月-日で366日以内にしてください。' }
  const lead = p.factoryDays.trim() ? duration(p.factoryDays) : null
  if (p.factoryDays.trim() && (!lead || !validCalendar(p.factoryClosures))) {
    return { error:'製造から品質確認までの日数と工場の休業日を確認してください。' }
  }
  if (p.verifiedOn !== today) return { error:'本日時点の完了実績、便の締切時刻と営業日を確認してください。' }

  const ready = food ? later(p.quality,p.precheck) : p.quality
  // The shared date helper works with four-digit years. Do not step into
  // year 10000: its ISO string would truncate and stop advancing. Work back
  // to the last possible first customs work day, inclusive only for day 0.
  const lastFirstDay = startBy('9999-12-31',Math.max(0,clearance.max-1)+domestic.max,p.closures)
  const choices: Option[] = []
  const excluded: string[] = []
  for (const [index,trip] of p.departures.entries()) {
    const number = index+1
    if (trip.cutoff < today || trip.cutoff < ready) {
      excluded.push(`候補${number}は${trip.cutoff < today ? '締切済み' : '出荷準備が締切に間に合いません'}`)
      continue
    }
    // Documents and filing may progress during transit. Import clearance
    // waits for BOTH gates, even if no pre-dispatch food check was necessary.
    const gates = [['日本着',trip.arrives], ['輸入書類',p.papers]]
    if (filing) gates.push(['食品届の審査',p.inspection])
    const gate = later(...gates.map(g => g[1]))
    if (!lastFirstDay || gate > lastFirstDay || (gate === lastFirstDay && clearance.max > 0)) {
      return { error:'到着日が扱える日付の範囲を超えます。年と日数を確認してください。' }
    }
    const run = (clearance: number, domestic: number) => estimateDelivery({
      ...p, departures:[trip], calendarChecked:true, clearance, domestic,
      papers:filing ? later(p.papers,p.inspection) : p.papers,
      inspection:filing ? p.inspection : p.papers,
    })
    const early = run(clearance.min,domestic.min)
    const late = run(clearance.max,domestic.max)
    if ('error' in early) return early
    if ('error' in late) return late
    choices.push({ ...trip, number, gate, waitingFor:gates.filter(g => g[1] === gate).map(g => g[0]),
      releaseFrom:early.release, release:late.release, from:early.delivery, day:late.delivery })
  }
  if (!choices.length) return { error:excluded.join('。')+'。今から利用できる便を確認してください。' }
  // Both ends describe a single option. Recommend the earliest upper
  // bound by default. An explicit choice is never silently replaced.
  const selected = chosen === undefined
    ? [...choices].sort((a,b) => a.day.localeCompare(b.day)
      || a.from.localeCompare(b.from) || a.cutoff.localeCompare(b.cutoff))[0]
    : choices.find(c => c.number === chosen)
  if (!selected) return { error:'選んだ便は利用できません。準備日と締切を確認してください。' }
  const cutoffs = choices.filter(c => p.target && c.day <= p.target).map(c => c.cutoff)
  const latestCutoff = cutoffs.length ? later(...cutoffs) : null
  const latestStart = lead && latestCutoff ? startBy(latestCutoff,lead.max,p.factoryClosures) : null
  if (lead && latestCutoff && !latestStart) return { error:'製造開始日の年と日数を確認してください。' }
  const evidence = [
    '手動試算 '+today+'（日本時間）', '製造 '+p.production, '品質 '+p.quality, '書類 '+p.papers,
    food ? '出荷前の食品確認 '+p.precheck : '出荷前の食品確認不要',
    filing ? '食品届 '+p.filed+' 審査 '+p.inspection : '食品届不要',
    '締切 '+selected.cutoff+' 出発 '+selected.leaves+' 日本着 '+selected.arrives,
    '通関 '+p.clearance.trim()+'・国内 '+p.domestic.trim()+'営業日',
    '土日除外・追加休業 '+(p.closures.join(',') || 'なし'),
    '到着 '+(selected.from === selected.day ? selected.day : selected.from+'〜'+selected.day),
    latestStart && '全候補で逆算 '+p.target+'まで・最終締切 '+latestCutoff+'・製造開始期限 '+latestStart
      +'（製造と品質 '+p.factoryDays.trim()+'営業日・工場は土日除外・追加休業 '+(p.factoryClosures.join(',') || 'なし')+'）',
  ].filter(Boolean).join(' / ')
  return { asOf:today, ready, choices, selected, excluded, target:p.target, latestCutoff, latestStart,
    daysToStart:latestStart ? diffDays(today,latestStart) : null, evidence }
}

/** Actual receipt is measured against the interval, not only its last day. */
export function receiptVariance({ actualOn, etaFrom, etaOn }: Pick<HandoffSummary,'actualOn'|'etaFrom'|'etaOn'>) {
  if (!actualOn || !etaOn || !valid(actualOn) || !valid(etaOn) || (etaFrom !== null && (!valid(etaFrom) || etaFrom > etaOn))) return null
  const start = etaFrom ?? etaOn
  if (actualOn < start) return diffDays(start,actualOn)
  return actualOn > etaOn ? diffDays(etaOn,actualOn) : 0
}
