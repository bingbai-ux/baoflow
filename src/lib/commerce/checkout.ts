import { reviewTier, sameProduct, type CatalogOffer, type DesignRef, type PriceBook } from '../contracts/catalog'
import { taxOnSubtotal, type CheckoutIntent, type Delivery, type LineSelection } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import type { StorageTariff } from './storage'
import { artworkId as referenceId } from '../process/artwork'
import { validQuantity, validTax } from '../process/offer-format'
import {
  amount, cartonTotals, coverage, deliveryEstimate, matchesDisplayedUnit, quantityFor, sum, usageRate,
  type Jpy, type Period, type Rates, type StoragePlan, type Usage,
} from './forecast'

export type Payment = 'transfer' | 'card' | 'split'
export type Comparison = Readonly<{ planId: string | null; payment: Payment }>
export type Financing = Readonly<{
  clientId: string; reference: string; expiresAt: string; selections: readonly LineSelection[]
  principal: number; fee: Jpy; instalments: readonly number[]; dueDates?: readonly string[]
}>
// Older exercise books quote individual quantities only. An explicit minimum
// belongs to this price revision and cannot be entered by the customer.
type ShopPrice = PriceBook & Readonly<{ minimumUnits?: number | null; factoryReviewId?: string }>
export type Shop = Readonly<{
  scope: ClientScope; nowMs: number; offer: CatalogOffer & { readonly price: ShopPrice | null }; design: DesignRef | null
  addressId: string; rates: Rates; plans: readonly StoragePlan[]; financing: Financing | null
  // Bound by the trusted reader to the price book eligible for these delivery rates.
  // A bundled enterprise price must stay on the separate contract review path.
  deliveryPriceRevision: string
  storage?: StorageTariff | null
  // Separate from delivery tax. Supplied by Operations, not inferred from the quote.
  invoiceTaxPercent?: number | null
}>
const quote = (reason: string, changeDelivery = false) => ({ state: 'quote', reason, changeDelivery } as const)

function standardTier(shop: Shop, quantity: number) {
  // The catalog checks all three bases against the same mode. The displayed
  // basis is never a substitute for the recipient's own assigned records.
  const mode=shop.offer.product.basis?.kind==='approved'?'approved':'exercise'
  const row = reviewTier(shop.offer, shop.scope.clientId, quantity, shop.nowMs, mode)
  if (row.state === 'review' && !matchesDisplayedUnit(quantity,row.tier.unitJpy,row.tier.netJpy))
    return quote('数量・単価と税抜小計を確認してください')
  if (row.state === 'review' && shop.deliveryPriceRevision !== shop.offer.price?.priceRevision)
    return quote('この商品価格に適用できる納品料金を確認してください')
  const price = shop.offer.price
  const minimum = price?.minimumUnits
  if (row.state === 'review' && price && 'factoryReviewId' in price &&
      (typeof price.factoryReviewId !== 'string' || !referenceId.test(price.factoryReviewId) || !validQuantity(minimum)))
    return quote('工場回答と最低数量を再確認してください')
  if (row.state === 'review' && minimum !== undefined && (!validQuantity(minimum) || quantity < minimum))
    return quote('この見積の最低数量を確認してください')
  return row
}

export function priceRows(shop: Shop) {
  const { scope, offer } = shop
  if (scope.role !== 'client' || !scope.actorId?.trim() || !scope.clientId?.trim() ||
      !offer.price || scope.clientId !== offer.price.clientId) return []
  const quantities = new Set(offer.price.tiers.map(t => t.quantity).filter(validQuantity))
  return Array.from(quantities).sort((a, b) => a - b).map(quantity => ({
    quantity, ...standardTier(shop, quantity),
  }))
}

// Only the agreed public fields enter the intent, even if a projection contains extra keys.
function copyLine(line: LineSelection): LineSelection {
  const { sku, specRevision, packingRevision, priceRevision, unit, quantity, design: d, delivery: v } = line
  const design = d && { sku: d.sku, specRevision: d.specRevision, clientId: d.clientId,
    id: d.id, revision: d.revision, rights: d.rights }
  const delivery: Delivery = v.kind === 'bulk' ? { kind: 'bulk', addressId: v.addressId } :
    { kind: 'store', addressId: v.addressId, planId: v.planId, planRevision: v.planRevision }
  return { sku, specRevision, packingRevision, priceRevision, unit, quantity, design, delivery }
}

export const lineKey = (line: LineSelection) => JSON.stringify(copyLine(line))

export function designIssue({offer:{product},scope,design}:Shop) {
  if (!product.specification.drawing) return 'デザインの基準になる図面が未確認です'
  if (!design || !design.id?.trim() || !design.revision?.trim() || design.rights !== 'cleared' ||
      design.clientId !== scope.clientId || !sameProduct(product, design))
    return 'デザインの版・利用権の確認が必要です'
  return null
}

export function selectLine(shop: Shop, quantity: number, planId: string | null) {
  const { scope, offer, design, plans, addressId, rates } = shop
  const { product, packing, price } = offer
  if (scope.role !== 'client' || !scope.actorId?.trim()) return quote('お客様情報の確認が必要です')
  const row = standardTier(shop, quantity)
  if (row.state === 'quote') return quote(row.reason)
  if (!packing || !price || row.tier.grossJpy == null) return quote('見積を確認してください')
  if (!addressId?.trim()) return quote('納品先の確認が必要です')
  const totals = cartonTotals(product, packing, quantity)
  if (!totals) return quote('梱包の確認が必要です')
  const matches = plans.filter(plan => plan.planId === planId)
  if (planId !== null && matches.length !== 1) return quote('保管条件を選び直してください', true)
  const plan = planId === null ? null : matches[0]
  const capacity = plan && ('storage' in plan || 'storage' in shop)
  const fees = deliveryEstimate(totals.cartons, plan, rates, capacity ? {
    tariff:shop.storage, packing, clientId:scope.clientId, priceRevision:price.priceRevision, nowMs:shop.nowMs,
  } : undefined)
  if (!fees && capacity) return quote('保管場所・空き枠と有効な保管料金を確認してください', true)
  if (!fees) return quote(plan?.dispatch === 'monthly' && totals.cartons < plan.months
    ? `${totals.cartons}箱は${plan.months}回に分けられません。一括納品か保管後の一括配送を選んでください。`
    : 'この箱数で利用できる受け取り方を選んでください', true)
  const issue = designIssue(shop)
  if (issue) return quote(issue)
  const delivery: Delivery = plan ? { kind: 'store', addressId, planId: plan.planId, planRevision: plan.planRevision }
    : { kind: 'bulk', addressId }
  const selection = copyLine({ sku: product.sku, specRevision: product.specRevision, unit: product.unit,
    packingRevision: packing.packingRevision, priceRevision: price.priceRevision, design, quantity, delivery })
  const { quoteId, unitJpy, netJpy, grossJpy } = row.tier
  // Keep the allocation and capacity behind the confirmation fingerprint.
  // A new contract may produce an identical amount after monthly rounding.
  const contract = fees.estimate && shop.storage
  const stamp = stableStamp([lineKey(selection), product.catalogId, product.name, product.material, product.specification,
    ...(product.basis.kind==='approved' ? ['approved'] : []),
    product.basis.reference, packing.basis.reference, price.basis.reference,
    packing.outerMm, packing.unitsPerCarton, packing.grossGrams, price.expiresAt,
    quoteId, unitJpy, netJpy, grossJpy, fees, rates.taxPercent,
    ...(contract ? [contract.revision,contract.locationId,contract.allocationId,contract.dispatch,
      contract.validFromMs,contract.validUntilMs,contract.maxLayers,contract.lengthMm,contract.widthMm,
      contract.usableHeightMm,contract.payloadGrams,contract.allocatedPositions] : []),
    ...(price.minimumUnits === undefined ? [] : [price.minimumUnits]),
    ...(price.factoryReviewId === undefined ? [] : [price.factoryReviewId])])
  return { state: 'line', selection, stamp, unitJpy, netJpy, grossJpy, totals, fees, plan } as const
}

export type CartLine = Extract<ReturnType<typeof selectLine>, { state: 'line' }>

export type CartEntry = Pick<CartLine, 'selection' | 'stamp'>

// Object key order can change after a round trip through JSONB. Array order is meaningful.
export function stableStamp(fields: unknown[]) {
  return JSON.stringify(fields, (_, value) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
}

export function sameBuyer(a: ClientScope, b: ClientScope) {
  return a.role === 'client' && b.role === 'client' && !!a.actorId?.trim() && !!a.clientId?.trim() &&
    a.actorId === b.actorId && a.clientId === b.clientId
}

// Designs and destinations can differ. A single SKU and specification revision
// must always resolve to the same product, including after a fresh catalog read.
export function consistentProducts(shops: readonly Shop[]) {
  const kind=shops[0]?.offer.product.basis?.kind
  const originals = new Map<string,Shop['offer']['product']>()
  for (const {offer:{product}} of shops) {
    if (product.basis?.kind!==kind) return false
    const key = JSON.stringify([product.sku,product.specRevision])
    const original = originals.get(key)
    if (!original) originals.set(key,product)
    else if (original !== product && stableStamp([original]) !== stableStamp([product])) return false
  }
  return true
}

// Only one current projection may resolve this SKU, specification and artwork.
// Packing, delivery, rights and price revisions are checked again by reselect().
export function shopFor(root: Shop, selection: LineSelection, choices: readonly Shop[]) {
  const found = choices.filter(s => sameBuyer(root.scope, s.scope) && root.nowMs === s.nowMs &&
    sameProduct(s.offer.product, selection) && s.design?.id === selection.design?.id &&
    s.design?.revision === selection.design?.revision && s.addressId === selection.delivery.addressId)
  return found.length === 1 ? found[0] : null
}

export function reselect(root: Shop, selection: LineSelection, choices: readonly Shop[]) {
  if (!consistentProducts([root,...choices])) return quote('同じ商品の仕様が一致しません。規格を確認してください')
  const shop = shopFor(root, selection, choices)
  if (!shop) return quote('商品・デザイン・納品先を選び直してください')
  const { delivery, quantity } = selection
  const current = selectLine(shop, quantity, delivery.kind === 'store' ? delivery.planId : null)
  if (current.state === 'quote') return current
  if (lineKey(current.selection) !== lineKey(selection)) return quote('仕様・価格・受け取り条件を確認してください')
  return { ...current, shop }
}

export function putLine<T extends CartEntry>(cart: readonly T[], line: CartLine, editing?: number) {
  if (editing !== undefined && !cart[editing]) return quote('カートを開き直してください')
  if (cart.some((other, i) => i !== editing && lineKey(other.selection) === lineKey(line.selection)))
    return quote('同じ内容がすでにカートにあります')
  return { state: 'cart', lines: editing === undefined ? [...cart, line] :
    cart.map((other, i) => i === editing ? line : other) } as const
}

export function selectionKey(lines: readonly LineSelection[]) {
  return JSON.stringify(lines.map(lineKey).sort())
}

export function validInstalmentSchedule(f: Financing, now: number) {
  // The exercise uses the last instant of the stated Japanese calendar day.
  const dates = f.dueDates
  return !!dates && dates.length === f.instalments.length && dates.every((date, i) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
    const ms = Date.parse(date + 'T23:59:59.999+09:00')
    return ms > now && new Date(ms).toISOString().slice(0,10) === date && (!i || date > dates[i-1])
  })
}

function activeFinancing(expiresAt:string, now:number) {
  // Date.parse can roll a nonexistent February date into March. Validate
  // the stated local day before applying the lender's time zone offset.
  const match = /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.exec(expiresAt)
  if (!match || !(Date.parse(expiresAt) > now)) return false
  return new Date(match[1]+'T00:00:00Z').toISOString().slice(0,10) === match[1]
}

function customerFee(shop: Shop, selections: readonly LineSelection[], principal: Jpy, payment: Payment): Jpy {
  // No merchant processing fee is passed through. Only a lender's matching schedule is shown.
  if (payment === 'transfer' || payment === 'card') return 0
  const f = shop.financing
  if (payment !== 'split' || !f || !f.reference?.trim() || f.clientId !== shop.scope.clientId ||
      !activeFinancing(f.expiresAt,shop.nowMs) ||
      !validQuantity(principal) || f.principal !== principal || !amount(f.fee) ||
      selectionKey(f.selections) !== selectionKey(selections) ||
      f.instalments.length < 2 || !f.instalments.every(validQuantity) || !validInstalmentSchedule(f, shop.nowMs) ||
      sum(...f.instalments) !== sum(principal, f.fee)) return null
  return f.fee
}

export function reviewCart(shop: Shop, cart: readonly CartEntry[], payment: Payment, choices: readonly Shop[] = [shop]) {
  if (!cart.length) return quote('数量を選んでカートに入れてください')
  const lines: CartLine[] = []
  const sources: Shop[] = []
  const seen = new Set<string>()
  const allocations = new Set<string>()
  for (const saved of cart) {
    const current = reselect(shop, saved.selection, choices)
    if (current.state === 'quote') return current
    if (current.stamp !== saved.stamp)
      return quote('仕様・デザイン・価格・受け取り条件が変わりました。数量と条件を選び直してください')
    const key = lineKey(current.selection)
    if (seen.has(key)) return quote('同じ内容が重複しています')
    seen.add(key)
    const allocation = current.fees.estimate && current.shop.storage?.allocationId
    if (allocation && allocations.has(allocation)) return quote('同じ保管枠を複数の明細に使えません')
    if (allocation) allocations.add(allocation)
    const { shop: source, ...line } = current
    sources.push(source)
    lines.push(line)
  }
  const selections = lines.map(l => l.selection)
  const goods = sum(...lines.map(l => l.grossJpy))
  const goodsTax = sum(...lines.map(l => l.grossJpy - l.netJpy))
  const services = sum(...lines.map(l => l.fees.gross))
  const serviceTax = sum(...lines.map(l => l.fees.tax))
  const principal = sum(goods, services)
  // Keep each quoted gross amount. The invoice comparison uses the same
  // exact, single rounding of the combined goods tax as agreement review.
  const rate = shop.invoiceTaxPercent ?? null
  const subtotal = sum(...lines.map(l => l.netJpy))
  const tax = subtotal != null && validTax(rate) && sources.every(s => s.invoiceTaxPercent === rate)
    ? taxOnSubtotal(subtotal, rate) : null
  const invoiceTotal = sum(subtotal, tax)
  const comparison = subtotal != null && tax != null && rate != null && invoiceTotal != null && goods != null
    ? { subtotal, total: invoiceTotal, tax, rate, difference: invoiceTotal - goods } : null
  const unavailable = !comparison
  const fee = unavailable || (payment === 'split' && comparison.difference !== 0)
    ? null : customerFee(shop, selections, principal, payment)
  const total = sum(principal, fee)
  const reason = principal == null ? '納品・保管費を含む合計の確認が必要です' :
    unavailable ? '請求前に商品に適用する税率と合計金額を確認してください' :
    fee == null ? '金融会社の分割条件を確認してください' :
    total == null ? '合計金額の確認が必要です' : null
  // The payment choice binds the local review only. It is not part of CheckoutIntent.
  const stamp = JSON.stringify([shop.scope.clientId, shop.scope.actorId, lines.map(l => l.stamp).sort(), comparison,
    payment, fee, payment === 'split' && [shop.financing?.reference, shop.financing?.expiresAt, shop.financing?.instalments, shop.financing?.dueDates], total])
  return { state: 'summary', lines, sources, selections, goods, goodsTax, comparison, services, serviceTax, principal,
    payment, fee, total, reason, stamp } as const
}

export type Summary = Extract<ReturnType<typeof reviewCart>, { state: 'summary' }>

// An optional comparison of one listed quantity. Never skip a held tier
// to promote a larger purchase, or treat an expired book as a shortage.
export function comparePeriod(shop: Shop, usage: Usage, duration: { length: number; period: Period },
  { planId, payment }: Comparison) {
  const required = duration?.period === 'day' || duration?.period === 'month'
    ? quantityFor(usage, duration.length, duration.period) : null
  if (required == null) {
    const { state } = usageRate(usage)
    return { state:state === 'ready' ? 'invalid' : state } as const
  }
  const hold = (reason: string) => ({ state:'quote', required, reason } as const)
  const { product, packing, price } = shop.offer
  const rows = priceRows(shop)
  if (!packing || !price || !rows.length || rows.length !== price.tiers.length)
    return hold('梱包と数量別の見積を確認してください')
  const minimum = price.minimumUnits === undefined ? rows[0].quantity : price.minimumUnits
  if (!validQuantity(minimum)) return hold('この見積の最低数量を確認してください')
  const target = Math.max(required, minimum)
  const row = rows.find(r => r.quantity >= target) ?? rows[rows.length - 1]
  if (row.state === 'quote') return hold(row.reason)
  const boxes = cartonTotals(product, packing, target)
  if (!boxes || !validQuantity(boxes.cartons * packing.unitsPerCarton))
    return hold('必要な箱数を確認してください')
  const cartonQuantity = boxes.cartons * packing.unitsPerCarton
  const line = selectLine(shop, row.quantity, planId)
  if (line.state === 'quote') return hold(line.reason)
  const summary = reviewCart(shop, [line], payment)
  if (summary.state === 'quote') return hold(summary.reason)
  if (summary.reason || summary.total == null) return hold(summary.reason ?? '総費用を確認してください')
  if (row.quantity < required)
    return { state:'shortage', required, cartonQuantity, missing:required - row.quantity } as const
  if (row.quantity % packing.unitsPerCarton)
    return { ...hold('端数箱を含むため、箱単位の見積を確認してください'), cartonQuantity } as const
  return { state:'candidate', required, cartonQuantity, surplus:row.quantity - required,
    span:coverage(usage, row.quantity), line, total:summary.total } as const
}

// Each tier stands alone. The cart must re-price its full set of lines, especially for financing.
export function compareTier(shop: Shop, quantity: number, { planId, payment }: Comparison) {
  const line = selectLine(shop, quantity, planId)
  if (line.state === 'quote') return {
    totals: cartonTotals(shop.offer.product, shop.offer.packing, quantity),
    storage: null, fee: null, total: null, tax: null, shipping: null, changeDelivery: line.changeDelivery,
  }
  const review = reviewCart(shop, [line], payment)
  return {
    totals: line.totals, storage: line.fees.storage, changeDelivery: false, shipping: line.fees.shipping,
    tax: review.state === 'summary' && review.comparison ? sum(review.goodsTax, review.serviceTax) : null,
    fee: review.state === 'summary' ? review.fee : null, total: review.state === 'summary' ? review.total : null,
  }
}

// These are proposed lines only. A separate trusted recipient reloads the comparison and case.
export function confirmCheckout(shop: Shop, cart: readonly CartEntry[], payment: Payment, reviewed: string,
  requestId: string, choices: readonly Shop[] = [shop]) {
  const fresh = reviewCart(shop, cart, payment, choices)
  if (fresh.state === 'quote') return fresh
  if (fresh.reason) return quote(fresh.reason)
  if (!reviewed || reviewed !== fresh.stamp) return quote('条件を変更したため、もう一度確認してください')
  if (!requestId.trim()) return quote('受付番号が必要です')
  const intent: CheckoutIntent = { clientId: shop.scope.clientId, requestId, dealId: null, lines: fresh.selections }
  return { state: 'review', intent } as const
}

// Kept for the in-memory exercise. It is not the recipient's deduplication boundary.
export function reviewSession() {
  const requests = new Set<string>()
  const accepted = new Set<string>()
  return (shop: Shop, cart: readonly CartEntry[], payment: Payment, reviewed: string, requestId: string,
    choices: readonly Shop[] = [shop]) => {
    const checked = confirmCheckout(shop, cart, payment, reviewed, requestId, choices)
    if (checked.state === 'quote') return checked
    const key = JSON.stringify([shop.scope.clientId, selectionKey(checked.intent.lines)])
    if (requests.has(requestId) || accepted.has(key)) return quote('この内容は確認済みです')
    requests.add(requestId)
    accepted.add(key)
    return checked
  }
}
