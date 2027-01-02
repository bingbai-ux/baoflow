// 表示は発行時の明細を使う。旧形式の明細に限り、単位なしは従来の「個」。
import { isQuantityUnit, QUANTITY_UNITS, quantityText, type QuantityUnit } from './package-spec'

export interface PriceDimensions {
  quantity_unit?: string | null
  variant_label?: string | null
  spec_revision?: string | null
  price_revision?: string | null
}
export interface OfferOption extends PriceDimensions { quote_id: string; quantity: number; unit_jpy: number; net_jpy: number; tax_jpy: number | null }
export interface OfferItem { product_id: string; name: string; production_days: number | null; shipping_mode?: string | null; options: OfferOption[] }
export interface OfferSnapshot { revision?: string; deal_name: string | null; deal_code: string | null; client_name: string | null; brand: string | null; tax_rate: number | null; round: number; items: OfferItem[] }

type Variant = Pick<PriceDimensions, 'quantity_unit'|'variant_label'|'spec_revision'> & {
  id: string; requested_quantities?: number[] | null
}
type Quote = PriceDimensions & {
  id: string; variant_id?: string | null; quantity: number | null; moq?: number | null
  factory_response?: { line?: Record<string, unknown> } | null
}

export function priceUnit(row: PriceDimensions): QuantityUnit | null {
  if (isQuantityUnit(row.quantity_unit)) return row.quantity_unit
  // A variant saved through the original piece-only editor gets a new
  // spec_revision too. Null candidates identify that editor, not a quote.
  // Never apply this exception to a frozen offer, a tagged row or a missing column.
  if (row.quantity_unit == null && 'requested_quantities' in row && row.requested_quantities === null &&
      !('quote_id' in row) && !('quantity' in row) && !('price_revision' in row)) return '個'
  return row.quantity_unit == null && row.spec_revision == null && !('quote_id' in row && row.price_revision) ? '個' : null
}

// 現行の仕様名を付ける前に、元の見積の版と単位を照合する。承認時はDBでも版を照合する。
export function quoteContext(q: Quote, variant?: Variant | null) {
  const quantityUnit = priceUnit(q)
  const sameSpec = (q.spec_revision ?? null) === (variant?.spec_revision ?? null) &&
    (q.variant_id ?? null) === (variant?.id ?? null) &&
    quantityUnit != null && quantityUnit === priceUnit(variant ?? {})
  const answer = q.factory_response?.line
  const current = sameSpec && validQuantity(q.quantity) &&
    (answer?.quantity_unit == null ? !answer || quantityUnit === '個' : answer.quantity_unit === quantityUnit) &&
    (answer?.spec_revision == null || answer.spec_revision === q.spec_revision) &&
    (answer?.quantity == null || Number(answer.quantity) === q.quantity) &&
    (variant?.requested_quantities == null || variant.requested_quantities.includes(q.quantity)) &&
    (q.moq == null || q.quantity >= q.moq)
  return {
    quantityUnit,
    variantName: (sameSpec ? variant?.variant_label : q.variant_label) ?? null,
    specRevision: q.spec_revision ?? (sameSpec ? variant?.id : null) ?? null,
    priceRevision: q.price_revision ?? q.id,
    current,
  }
}
export type QuoteContext = ReturnType<typeof quoteContext>

export function groupPricesByUnit<T>(rows: T[], unitOf: (row: T) => QuantityUnit | null) {
  return QUANTITY_UNITS.flatMap(unit => {
    const members = rows.filter(row => unitOf(row) === unit)
    return members.length ? [{ unit, rows: members }] : []
  })
}

type SavedQuote = Partial<QuoteContext> & {
  quoteId: string; productId: string; quantity: number; sellJpy: number | null
  netJpy: number | null; taxJpy: number | null; status: string | null
}

// 再提示の要否。過去の発行時の価格・名称は上書きしない。
export function offerIsOutdated(snapshot: OfferSnapshot, lines: SavedQuote[], chosen?: string[] | null) {
  if (!snapshot.revision) return false
  const byId = new Map(lines.map(line => [line.quoteId, line]))
  return snapshot.items.some(item => {
    const options = chosen == null ? item.options : item.options.filter(o => chosen.includes(o.quote_id))
    return !options.length || options.some(o => {
      const line = byId.get(o.quote_id)
      return !line?.current || line.productId !== item.product_id || line.status === 'rejected' ||
        line.specRevision !== o.spec_revision || line.priceRevision !== o.price_revision ||
        line.quantityUnit !== priceUnit(o) || line.quantity !== o.quantity ||
        line.sellJpy !== o.unit_jpy || line.netJpy !== o.net_jpy || line.taxJpy !== (o.tax_jpy ?? null)
    })
  })
}

export const validQuantity = (n: number | null | undefined): n is number => n != null && Number.isSafeInteger(n) && n > 0
export const positiveAmount = (n: number | null | undefined): n is number => n != null && Number.isFinite(n) && n > 0
export const validTax = (rate: number | null): rate is number => rate != null && Number.isFinite(rate) && rate >= 0 && rate <= 100
export const yen = (n: number | null | undefined) => n != null && Number.isFinite(n)
  ? `¥${n.toLocaleString('ja-JP', { maximumFractionDigits: 2 })}` : '未確認'
export const taxLabel = (n: number | null) => validTax(n) ? `${n}%` : '未確認'
export const offerNumber = (s: Pick<OfferSnapshot,'deal_code'|'round'>) => `${s.deal_code || 'BAO'}-Q${s.round}`
export const quantityLabel = (n: number | null, unit: QuantityUnit | null = '個') =>
  !validQuantity(n) ? '数量未確認' : unit == null ? n.toLocaleString('ja-JP') + '（単位未確認）' : quantityText(n, unit)
export const unitPrice = (n: number | null, unit: QuantityUnit | null = '個') =>
  n == null || !Number.isFinite(n) ? '未確認' : `${yen(n)}/${unit ?? '単位未確認'}`
export const optionCaption = (o: OfferOption) => [o.variant_label, quantityLabel(o.quantity, priceUnit(o))].filter(Boolean).join(' ・ ')
export const optionLine = (o: OfferOption) => `${optionCaption(o)}　単価 ${unitPrice(o.unit_jpy, priceUnit(o))}　小計 ${yen(o.net_jpy)}（税込 ${yen(o.tax_jpy)}）`

// 小計の合計に1回だけ課税する。各商品の選択が終わるまで、部分合計を請求額に見せない。
export function selectedOfferGross(items: OfferItem[], choices: Record<string, string>, taxRate: number | null) {
  if (!items.length || !validTax(taxRate)) return null
  const selected = new Set<string>()
  let net = 0
  for (const item of items) {
    const choicesForItem = item.options.filter(o => o.quote_id === choices[item.product_id])
    const [o] = choicesForItem
    if (choicesForItem.length !== 1 || !o.quote_id || selected.has(o.quote_id) || !priceUnit(o) ||
      !validQuantity(o.quantity) || !positiveAmount(o.unit_jpy) || !positiveAmount(o.net_jpy)) return null
    selected.add(o.quote_id)
    net += o.net_jpy
  }
  return Math.ceil(net * (1 + taxRate / 100) - 1e-9)
}
