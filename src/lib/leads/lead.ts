export const sources = {
  sales: '自社営業', web: 'ウェブ', referral: '紹介', agency: '営業代行',
  repeat: '既存顧客', other: 'その他', unknown: '未確認',
}
export const channels = { self: 'セルフ受注', assisted: '営業支援あり', unknown: '未確認' }
export const phases = {
  new: '新規', opportunity: '商談', deal: '案件', quote: '見積提示', contract: '成約',
  repeat: '継続受注', lost: '失注', review: '要確認',
}
export const actions = {
  open: 'リードを登録', profile: '相談内容を更新', start: '商談を開始', follow: '対応・引継ぎを記録',
  reopen: '対応を再開', lose: '失注を記録', terms: '紹介条件を記録', retire: '紹介条件の利用を停止',
  project: '案件を作成', link: '既存案件を関連付け', candidate: '報酬候補に追加',
  cancel_candidate: '報酬候補を取り消し', channel: '受注経路を変更',
}
export type LeadAction = keyof typeof actions
export type Phase = keyof typeof phases
export type Source = keyof typeof sources
export type Channel = keyof typeof channels
export type Staff = { id: string; display_name: string | null }
export type Company = { id: string; company_name: string; address: string | null }
export type Summary = {
  id: string; version: number; phase: Phase; owner_id: string; owner_name: string | null
  title: string; company_name: string; client_id: string | null; brand: string | null
  source: Source; partner: string | null; due_on: string | null; next_action: string | null
  case_count: number; won: number; updated_at: string
}
export type Lead = Summary & {
  industry: string | null; contact_name: string | null; challenge: string | null
  potential_sen: number | null; acquisition_sen: number | null; introduced_on: string | null
  qualified_at: string | null; lost_reason: string | null; last_term: number; retired: boolean
}
export const referralCheck = {
  waiting:'受注前の候補です。契約後に対象期間を照合します。',
  verify:'契約日と対象期間を照合済み。発生条件と金額を確認してください。',
  conflict:'会社・案件・契約日時を照合できません。報酬の確認を保留してください。',
  outside:'対象期間外です。候補を取り消し、適用する条件を確認してください。',
  first:'初回限定です。先行または同日の受注を確認してください。',
} as const
export type LinkedDeal = {
  referral_check: keyof typeof referralCheck | null
  deal_id: string; deal_code: string | null; deal_name: string | null; channel: Channel
  term_revision: number | null; mismatched: boolean; missing_evidence: boolean; archived: boolean; quoted: boolean; agreed: boolean
}
export type Term = {
  revision: number; partner: string; coverage: 'first' | 'including_repeats'
  starts_on: string; ends_on: string; rate_bps: number; tax_basis: 'including' | 'excluding'
  freight_basis: 'including' | 'excluding'; exclusions: string; earned_when: string
  cancelled_when: string; payment_terms: string; evidence: string; created_at: string
}
export type LeadEvent = {
  version: number; action: LeadAction; actor_id: string; owner_id: string; note: string | null
  next_action: string | null; due_on: string | null; channel: Channel | null
  deal_id: string | null; term_revision: number | null; created_at: string
}
export type Lookup = {
  contacts: { id: string; name: string }[]; brands: { id: string; name: string }[]
  deals: { id: string; deal_name: string | null; deal_code: string }[]
}
export type LeadFilters = { search: string; phase: Phase | 'active' | 'all'; mine: boolean; offset: number }
export const initialFilters: LeadFilters = { search: '', phase: 'active', mine: false, offset: 0 }
export const pageSize = 30
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const isPartner = (source: string) => source === 'referral' || source === 'agency'
export const staffLabel = (s: Staff) => s.display_name || `社内担当 ${s.id.slice(0, 8)}`
export const normalizedCompany = (name: string) => name.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
export const dateInJapan = (d = new Date()) => d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' })

export function nextLeadTask(lead: Pick<Summary,'phase'|'next_action'>) {
  if (lead.phase === 'review') return '担当者・取引先・契約履歴を照合'
  if (lead.phase === 'lost') return '失注理由を確認'
  if (lead.next_action) return lead.next_action
  switch (lead.phase) {
    case 'new': return '初回の商談を記録'
    case 'opportunity': return '案件とつなぐ'
    case 'quote': return '見積への回答を確認'
    default: return '案件で次の工程を確認'
  }
}

export function validateFilters(value: LeadFilters): boolean {
  return !!value && typeof value.search === 'string' && value.search.length <= 120
    && typeof value.phase === 'string' && (value.phase === 'active' || value.phase === 'all' || Object.hasOwn(phases, value.phase))
    && typeof value.mine === 'boolean' && Number.isSafeInteger(value.offset) && value.offset >= 0
    && value.offset <= 1_000_000
}

const profile = ['company_name','title','brand','contact_name','industry','challenge','potential_yen','acquisition_yen','source','partner','introduced_on']
const follow = ['owner_id','next_action','due_on']
const term = ['coverage','starts_on','ends_on','rate','tax_basis','freight_basis','exclusions','earned_when','cancelled_when','payment_terms','evidence']
const fields: Record<LeadAction, string[]> = {
  open: [...profile, 'client_id', ...follow], profile,
  start: [...follow,'note'], follow: [...follow,'note'], reopen: [...follow,'note'], lose: ['note'],
  terms: term, retire: ['note'],
  project: ['client_id','channel','deal_name','desired_delivery_date','contact_id','brand_id'],
  link: ['client_id','channel','deal_id'], channel: ['deal_id','channel','note'],
  candidate: ['deal_id','revision','note'], cancel_candidate: ['deal_id','revision','note'],
}
const limits: Record<string, number> = {
  title: 120, company_name: 160, brand: 120, contact_name: 120, industry: 120,
  next_action: 200, partner: 160, deal_name: 160, challenge: 1000, note: 1000,
}
const yenPattern = /^(0|[1-9][0-9]{0,11})$/
const validDate = (value: string) => /^\d{4}-\d\d-\d\d$/.test(value) && !value.startsWith('0000')
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value

export type LeadCommand = Record<string,string> & { action: LeadAction }

export function validateLeadCommand(raw: unknown, today = dateInJapan()): LeadCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('入力を確認してください')
  const action = (raw as { action?: unknown }).action
  if (typeof action !== 'string' || !Object.hasOwn(fields, action)) throw Error('操作を選び直してください')
  const command: LeadCommand = { action: action as LeadAction }
  const allowed = new Set([...fields[command.action], ...(action !== 'open' ? ['lead_id','version'] : [])])
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'action') continue
    if (!allowed.has(key) || typeof value !== 'string') throw Error('送信内容に未対応の項目があります')
    const clean = value.trim()
    if (clean === '') continue
    if (clean.length > (limits[key] ?? 500)) throw Error('文字数が上限を超えています')
    if (key.endsWith('_id') && !uuid.test(clean)) throw Error('担当者・取引先・案件を選び直してください')
    if ((key === 'version' || key === 'revision') && !/^[1-9]\d{0,8}$/.test(clean)) throw Error('対象の版を確認してください')
    if (key.endsWith('_yen') && !yenPattern.test(clean)) throw Error('金額は12桁以内の円単位で入力してください')
    if ((key.endsWith('_on') || key === 'desired_delivery_date') && !validDate(clean)) throw Error('実在する日付を入力してください')
    command[key] = clean
  }
  function requireFields(list: string[]) {
    if (list.some(key => !command[key])) throw Error('必須項目を入力してください')
  }
  if (action !== 'open') requireFields(['lead_id','version'])
  if (action === 'open' || action === 'profile') {
    requireFields(['title','company_name','source'])
    if (!Object.hasOwn(sources, command.source)) throw Error('流入元を選んでください')
    if (isPartner(command.source)) {
      requireFields(['partner','introduced_on'])
      if (command.introduced_on > today) throw Error('紹介日は今日までの日付にしてください')
    } else if (command.partner || command.introduced_on) throw Error('紹介情報と流入元が一致しません')
  }
  if (action === 'open') requireFields(follow)
  else if (action === 'project') requireFields(['client_id','channel','deal_name'])
  else if (action !== 'profile') requireFields(fields[command.action])
  if ('channel' in command && !Object.hasOwn(channels, command.channel)) throw Error('受注経路を選んでください')
  if (action === 'terms') {
    if (!['first','including_repeats'].includes(command.coverage)) throw Error('対象受注を選んでください')
    if (![command.tax_basis, command.freight_basis].every(v => ['including','excluding'].includes(v))) {
      throw Error('税・送料の扱いを確認してください')
    }
    if (command.ends_on < command.starts_on) throw Error('適用終了日が開始日より前です')
    if (!/^(0|[1-9]\d{0,2})(\.\d{1,2})?$/.test(command.rate) || Number(command.rate) > 100) {
      throw Error('報酬率は0〜100%の範囲で小数2桁までです')
    }
  }
  return command
}

/** Manual what-if only. Never rounds or uses a quote instead of an explicit eligible amount. */
export function commissionPreview(baseYen: string, bps: number): string | null {
  if (!yenPattern.test(baseYen) || !Number.isInteger(bps) || bps < 0 || bps > 10000) return null
  const exact = BigInt(baseYen) * BigInt(bps)
  const fraction = (exact % BigInt(10000)).toString().padStart(4, '0').replace(/0+$/, '')
  return (exact / BigInt(10000)).toLocaleString('ja-JP') + (fraction ? '.' + fraction : '') + '円'
}
