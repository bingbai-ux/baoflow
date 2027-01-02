import { SPEC_TEMPLATES, type QuantityUnit, type SpecKind } from './package-spec'

export const REVIEW_SCOPE = { ...SPEC_TEMPLATES, all: '工場全体' } as const
export const REVIEW_STATUS = {
  approved: '承認', checking: '要確認', hold: '発注停止', cleared: '全体停止を解除', expired: '期限切れ',
} as const
export type Category = keyof typeof REVIEW_SCOPE
type Decision = Exclude<keyof typeof REVIEW_STATUS, 'expired'>
type Mark = { revision: number; decision: Decision | 'expired'; through: string | null; capacity: number | null; unit: QuantityUnit | null }
export type FactoryMarks = Partial<Record<Category, Mark>>
export type ReviewDraft = {
  kind: Category; decision: Decision; reviewed_on: string; valid_through: string; equipment: string
  checks: string; capacity: string; unit: string; evidence: string; action: string
}
export type ReviewHistory = {
  revision: number; current: FactoryMarks; from: string; through: string
  history: Array<Omit<ReviewDraft, 'valid_through' | 'equipment' | 'checks' | 'capacity' | 'unit'> & {
    revision: number; reviewer: string | null; created_at: string; orders: number; capacity: number | null
    valid_through: string | null; equipment: string | null; checks: string | null; unit: QuantityUnit | null
  }>
  units: Array<{ unit: QuantityUnit | '不明'; shipments: number; inspected: number; defective: number }>
  qc: { approved: number; rejected: number }
}
export type ChoosingFactory = { id: string; factory_name: string; marks: FactoryMarks }

export function reviewForOrder(marks: FactoryMarks, kind?: SpecKind, unit?: QuantityUnit) {
  if (marks.all?.decision === 'hold') return { blocked: true, text: '工場全体で新規発注を停止中' }
  if (!kind) return null // A previous-format item has no recorded template.
  const mark = marks[kind]
  const product = SPEC_TEMPLATES[kind]
  if (!mark || mark.decision !== 'approved') {
    return { blocked: true, text: product + 'の工場評価は' + (mark ? REVIEW_STATUS[mark.decision] : '未確認') }
  }
  if (!mark.capacity || !mark.unit || !mark.through || (unit && mark.unit !== unit)) {
    return { blocked: true, text: product + 'の生産能力を' + (unit ? '「' + unit + '」で' : '') + '再確認' }
  }
  return { blocked: false, text: product + 'の設備・品質を承認済み（日産 ' + mark.capacity.toLocaleString('ja-JP') + mark.unit + '、' + mark.through + 'まで）' }
}

export function reviewSummary(marks: FactoryMarks, lines: Array<{ specification?: { template: SpecKind } | null; quantity_unit: QuantityUnit }>) {
  if (marks.all?.decision === 'hold') return '工場全体で新規発注を停止中'
  const notes = lines.map(line => reviewForOrder(marks, line.specification?.template, line.quantity_unit)?.text)
  return [...new Set(notes.filter(Boolean))].join(' ／ ')
}

export function inspectionRate(inspected: number, defective: number) {
  if (!Number.isSafeInteger(inspected) || !Number.isSafeInteger(defective) || inspected <= 0 || defective < 0 || defective > inspected) return '算出不可'
  const percent = 100 * defective / inspected
  return percent > 0 && percent < 0.01 ? '0.01%未満' : percent.toLocaleString('ja-JP', { maximumFractionDigits: 2 }) + '%'
}
