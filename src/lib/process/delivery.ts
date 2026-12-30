/** 日付は日本の営業画面で入力した暦日。経過時間や閲覧端末の時差では動かさない。 */
const stamp = (day: string) => Date.parse(day + 'T00:00:00Z')
export const addDays = (day: string, n: number) => new Date(stamp(day) + n * 86400000).toISOString().slice(0,10)
export const diffDays = (from: string, to: string) => Math.round((stamp(to) - stamp(from)) / 86400000)
export const dateText = (day: string) => day.replaceAll('-', '/')
const validDate = (day?: string | null): day is string => !!day && /^\d{4}-\d\d-\d\d$/.test(day)
  && Number.isFinite(stamp(day)) && addDays(day,0) === day
const validDays = (value: number | null | undefined): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 365

// 発送後の見込みと同じ日数で逆算する。日数未登録と0日を区別する。
export function shipBy(desired:string | null, transit:number | null, inspection:number | null) {
  if (!validDate(desired) || !validDays(transit) || !validDays(inspection)) return null
  return addDays(desired, -transit - inspection)
}

export interface DeliveryFacts {
  dueOn?: string | null
  transitDays?: number | null
  shippedOn?: string | null
  inspectionDays?: number | null
  inspectionRequired?: boolean
  arrivedOn?: string | null
  arrived?: boolean
  receiptConfirmed?: boolean
  shipped?: boolean
  complete?: boolean
}

export interface DeliveryOutlook {
  source: 'production' | 'shipment' | 'receipt'
  kind: 'actual' | 'estimate' | 'stale' | 'missing'
  date: string | null
  title: string
  basis: string
  difference: number | null
  comparison: string
  excludesInspection?: boolean
}

export function deliveryOutlook(f: DeliveryFacts, desired: string | null, today: string): DeliveryOutlook {
  const source = f.arrived || f.arrivedOn || f.complete ? 'receipt'
    : f.shippedOn || f.shipped ? 'shipment' : 'production'
  const missing = (basis: string):DeliveryOutlook => ({
    kind:'missing', source, title:source === 'receipt' ? '到着日' : '到着見込み',
    date:null, basis, difference:null, comparison:'',
  })
  const result = (kind: 'actual'|'estimate'|'stale', date:string, basis:string):DeliveryOutlook => {
    const difference = validDate(desired) ? diffDays(date,desired) : null
    const comparison = kind === 'stale' ? '日程を再確認' : difference == null ? '' :
      difference > 0 ? `希望より${difference}日早い` : difference < 0 ? `希望より${-difference}日遅い` : '希望日どおり'
    const title = kind === 'actual' ? '到着日' : kind === 'stale' ? '前回の目安' : '到着見込み'
    return {kind,source,date,title,basis,difference,comparison,
      excludesInspection: source === 'production' && !!f.inspectionRequired,
    }
  }
  if (source === 'receipt') {
    return validDate(f.arrivedOn) ? result('actual',f.arrivedOn, f.complete ? '検収で記録した到着日・受領済み' : '検収で記録した到着日・受領確認中')
      : missing('到着日の記録がありません。納品記録を確認してください。')
  }
  const shipped = source === 'shipment'
  const baseDate = shipped ? f.shippedOn : f.dueOn
  if (!validDate(baseDate)) return missing(shipped ? '発送記録で発送日を確認してください。'
    : !baseDate && f.transitDays == null ? '工程7で完成予定日と輸送日数が決まると表示します。'
    : '製造で完成予定日を確認してください。')
  if (!validDays(f.transitDays)) return missing('製造で到着までの日数を確認してください。')
  if (shipped && (f.inspectionRequired || f.inspectionDays != null) && !validDays(f.inspectionDays)) {
    return missing('発送記録で食品検査の日数を確認してください。')
  }
  const inspection = shipped ? f.inspectionDays ?? 0 : 0
  const arrival = addDays(baseDate, f.transitDays + inspection)
  const basis = `${shipped ? '発送日' : '完成予定日'} ${dateText(baseDate)} ＋ 輸送 ${f.transitDays}日`
    + (shipped && f.inspectionDays != null ? ` ＋ 食品検査 ${inspection}日` : '')
    + (!shipped && f.inspectionRequired ? '（検査日数は発送後に反映）' : '')
  if (arrival < today || (!shipped && baseDate < today)) {
    return result('stale',arrival,basis + (shipped ? '。目安を過ぎています。配送状況を確認してください。' : '。完成予定日を過ぎています。工場の完成・発送状況を確認してください。'))
  }
  return result('estimate',arrival,basis)
}

// 希望納期を既に過ぎたかどうかとは別に、到着前に手を打つべき日程を拾う。
export function needsScheduleReview(outlook: DeliveryOutlook) {
  return outlook.kind === 'stale' ||
    (outlook.kind === 'estimate' && outlook.difference != null && outlook.difference < 0)
}
