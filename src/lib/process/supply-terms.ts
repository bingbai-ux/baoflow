/** A quotation's supply terms belong to its factory line, never to a customer price. */
export interface SupplyTerms {
  incoterm: 'FCA' | 'EXW'
  named_place: string
  valid_until: string
}

export type SupplyDraft = Omit<SupplyTerms, 'incoterm'> & { incoterm: SupplyTerms['incoterm'] | '' }

export function supplyToday(now = new Date()) {
  return new Date(now.getTime() + 9 * 3600_000).toISOString().slice(0, 10)
}

export function readSupply(value: unknown): SupplyTerms | null {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 3) return null
  const { incoterm, named_place, valid_until } = value as Partial<SupplyDraft>
  if (incoterm !== 'FCA' && incoterm !== 'EXW') return null
  if (typeof named_place !== 'string' || !named_place.trim() || Array.from(named_place).length > 200 ||
      /[\p{Cc}<>]/u.test(named_place)) return null
  if (typeof valid_until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(valid_until) || valid_until.startsWith('0000')) return null
  const date = new Date(valid_until + 'T00:00:00.000Z')
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== valid_until) return null
  return { incoterm, named_place, valid_until }
}

/** The server enforces the same inclusive Japan calendar date again at each decision. */
export function supplyState(value: unknown, today = supplyToday()) {
  if (value == null) return 'unconfirmed'
  const terms = readSupply(value)
  if (!terms) return 'invalid'
  return terms.valid_until < today ? 'expired' : 'valid'
}

export function supplySummary(value: unknown, today = supplyToday()) {
  if (value == null) return '供給条件未確認'
  const terms = readSupply(value)
  if (!terms) return '供給条件に不備あり・再見積が必要です'
  const expiry = terms.valid_until < today ? '期限切れ・再見積が必要です' : 'まで有効'
  return `${terms.incoterm} ${terms.named_place} ・ ${terms.valid_until} ${expiry}（日本時間）`
}
