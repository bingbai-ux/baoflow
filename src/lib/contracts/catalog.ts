import { isQuantityUnit, specIssues, type PackageSpec, type QuantityUnit } from '../process/package-spec'
import { positiveAmount, validQuantity, type OfferOption } from '../process/offer-format'

// Projections made by Supply Network. No manufacturing cost, factory ID or storage URL
// in the buyer projection. Each packing revision resolves to ONE factory internally.
export type Basis = Readonly<{ kind: 'synthetic' | 'approved' | 'pending'; reference: string }>
export type ProductKey = Readonly<{ sku: string; specRevision: string }>
export type Product = ProductKey & Readonly<{
  catalogId: string
  name: string
  material: string
  unit: QuantityUnit
  specification: PackageSpec
  basis: Basis
  standard: boolean
}>
export type PackingKey = ProductKey & Readonly<{ packingRevision: string }>
export type Packing = PackingKey & Readonly<{
  unit: QuantityUnit
  unitsPerCarton: number
  outerMm: Readonly<{ length: number; width: number; height: number }>
  grossGrams: number
  basis: Basis
}>
export type FactoryPacking = Readonly<{ factoryId: string; packing: Packing }>
export type DesignRef = ProductKey & Readonly<{
  clientId: string; id: string; revision: string; rights: 'pending' | 'cleared'
}>

// One approved goods amount per quantity. Do not recompute it from a rounded unit price.
export type Tier = Readonly<{
  specRevision: string | null; priceRevision: string | null; unit: string | null
  quoteId: string; quantity: number; unitJpy: number; netJpy: number; grossJpy: number | null
}>
export function tierFromOption(row: OfferOption): Tier {
  // In price_offers tax_jpy means the tax-INCLUSIVE total. In order_agreements
  // the same spelling means only the tax amount. Keep the two snapshots distinct.
  return {specRevision:row.spec_revision ?? null,priceRevision:row.price_revision ?? null,
    unit:row.quantity_unit ?? null,quoteId: row.quote_id, quantity: row.quantity, unitJpy: row.unit_jpy,
    netJpy: row.net_jpy, grossJpy: row.tax_jpy}
}
export type PriceBook = PackingKey & Readonly<{
  clientId: string
  unit: QuantityUnit
  priceRevision: string
  expiresAt: string
  currency: 'JPY'
  basis: Basis
  tiers: readonly Tier[]
}>
export type CatalogOffer = Readonly<{ product: Product; packing: Packing | null; price: PriceBook | null }>

export function sameProduct(a: ProductKey, b: ProductKey) {
  return !!a.sku?.trim() && !!a.specRevision?.trim() && a.sku === b.sku && a.specRevision === b.specRevision
}
export function fitsProduct(product: Product, packing: Packing) {
  return sameProduct(product, packing) && !!packing.packingRevision?.trim() &&
    isQuantityUnit(product.unit) && product.unit === packing.unit && validQuantity(packing.unitsPerCarton) &&
    [packing.outerMm?.length, packing.outerMm?.width, packing.outerMm?.height, packing.grossGrams].every(positiveAmount)
}

// Date.parse normalizes February 30 and 24:00. A buyer must not be
// offered a later deadline than the supplier or sales record actually set.
function priceDeadline(value:string) {
  if (typeof value!=='string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return NaN
  const day=value.slice(0,10)
  const ms=Date.parse(day)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10)===day ? Date.parse(value) : NaN
}

// This gate is for comparison / review only. A client must never submit a basis or a price
// as authority to purchase. A real order requires a fresh read and an agreed snapshot.
export function reviewTier(offer: CatalogOffer, clientId: string, quantity: number, nowMs: number,
  mode: 'exercise' | 'approved'): { state: 'review'; tier: Tier } | { state: 'quote'; reason: string } {
  const {product, packing, price} = offer
  const quote = (reason: string) => ({state: 'quote',reason} as const)
  if (!validQuantity(quantity)) return quote('数量を確認してください')
  if (product.standard !== true || !product.catalogId?.trim() || !product.material?.trim() ||
      product.specification?.schema_version !== 1 || specIssues(product.specification).length) return quote('商品仕様の確認が必要です')
  if (!packing || !fitsProduct(product, packing)) return quote('梱包条件の確認が必要です')
  if (!price || !clientId?.trim() || price.clientId !== clientId || !sameProduct(product, price) ||
      price.packingRevision !== packing.packingRevision || !price.priceRevision?.trim() ||
      price.unit !== product.unit || price.currency !== 'JPY') return quote('この条件で価格の確認が必要です')
  const expected = mode === 'exercise' ? 'synthetic' : 'approved'
  if (!['exercise','approved'].includes(mode) || [product,packing,price].some(v =>
    v.basis?.kind !== expected || !v.basis.reference?.trim())) return quote('仕様・梱包・価格の根拠を確認してください')
  const until = priceDeadline(price.expiresAt)
  if (!Number.isFinite(nowMs) || !Number.isFinite(until) || until <= nowMs)
    return quote('有効な価格を再確認してください')
  const rows = price.tiers.filter(t => t.quantity === quantity)
  const row = rows[0]
  if (rows.length !== 1 || row.unit !== product.unit || row.specRevision !== product.specRevision ||
      row.priceRevision !== price.priceRevision || !row.quoteId?.trim() || !positiveAmount(row.unitJpy) ||
      !validQuantity(row.netJpy) || !validQuantity(row.grossJpy) || row.grossJpy < row.netJpy ||
      price.tiers.some(other => other !== row && other.quoteId === row.quoteId))
    return quote('この数量の見積が必要です')
  return {state:'review',tier:row}
}
