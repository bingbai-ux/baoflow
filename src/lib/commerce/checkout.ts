import { reviewTier, sameProduct, type CatalogOffer, type DesignRef } from '../contracts/catalog'
import type { CheckoutIntent, Delivery, LineSelection } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { validQuantity } from '../process/offer-format'
import { amount, cartonTotals, deliveryEstimate, sum, type Jpy, type Rates, type StoragePlan } from './forecast'

export type Payment = 'transfer' | 'card' | 'split'
export type Comparison = Readonly<{ planId: string | null; payment: Payment }>
export type Financing = Readonly<{
  clientId: string; reference: string; expiresAt: string; selections: readonly LineSelection[]
  principal: number; fee: Jpy; instalments: readonly number[]
}>
export type Shop = Readonly<{
  scope: ClientScope; nowMs: number; offer: CatalogOffer; design: DesignRef | null
  addressId: string; rates: Rates; plans: readonly StoragePlan[]; financing: Financing | null
}>
const quote = (reason: string, changeDelivery = false) => ({ state: 'quote', reason, changeDelivery } as const)

export function priceRows(shop: Shop) {
  const { scope, offer, nowMs } = shop
  if (scope.role !== 'client' || !scope.actorId?.trim() || !scope.clientId?.trim() ||
      !offer.price || scope.clientId !== offer.price.clientId) return []
  const quantities = new Set(offer.price.tiers.map(t => t.quantity).filter(validQuantity))
  return Array.from(quantities).sort((a, b) => a - b).map(quantity => ({
    quantity, ...reviewTier(offer, scope.clientId, quantity, nowMs, 'exercise'),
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
  const { scope, nowMs, offer, design, plans, addressId, rates } = shop
  const { product, packing, price } = offer
  if (scope.role !== 'client' || !scope.actorId?.trim()) return quote('お客様情報の確認が必要です')
  const row = reviewTier(offer, scope.clientId, quantity, nowMs, 'exercise')
  if (row.state === 'quote') return quote(row.reason)
  if (!packing || !price || row.tier.grossJpy == null) return quote('見積を確認してください')
  if (!addressId?.trim()) return quote('納品先の確認が必要です')
  const totals = cartonTotals(product, packing, quantity)
  if (!totals) return quote('梱包の確認が必要です')
  const matches = plans.filter(plan => plan.planId === planId)
  if (planId !== null && matches.length !== 1) return quote('保管条件を選び直してください', true)
  const plan = planId === null ? null : matches[0]
  const fees = deliveryEstimate(totals.cartons, plan, rates)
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
  const stamp = JSON.stringify([lineKey(selection), product.catalogId, product.material, product.specification,
    product.basis.reference, packing.basis.reference, price.basis.reference,
    packing.outerMm, packing.unitsPerCarton, packing.grossGrams, price.expiresAt,
    quoteId, unitJpy, netJpy, grossJpy, fees, rates.taxPercent])
  return { state: 'line', selection, stamp, unitJpy, netJpy, grossJpy, totals, fees, plan } as const
}

export type CartLine = Extract<ReturnType<typeof selectLine>, { state: 'line' }>

export function putLine(cart: readonly CartLine[], line: CartLine, editing?: number) {
  if (editing !== undefined && !cart[editing]) return quote('カートを開き直してください')
  if (cart.some((other, i) => i !== editing && lineKey(other.selection) === lineKey(line.selection)))
    return quote('同じ内容がすでにカートにあります')
  return { state: 'cart', lines: editing === undefined ? [...cart, line] :
    cart.map((other, i) => i === editing ? line : other) } as const
}

function selectionKey(lines: readonly LineSelection[]) {
  return JSON.stringify(lines.map(lineKey).sort())
}

function customerFee(shop: Shop, selections: readonly LineSelection[], principal: Jpy, payment: Payment): Jpy {
  // No merchant processing fee is passed through. Only a lender's matching schedule is shown.
  if (payment === 'transfer' || payment === 'card') return 0
  const f = shop.financing
  if (payment !== 'split' || !f || !f.reference?.trim() || f.clientId !== shop.scope.clientId ||
      !/(Z|[+-]\d\d:\d\d)$/.test(f.expiresAt) || !(Date.parse(f.expiresAt) > shop.nowMs) ||
      !validQuantity(principal) || f.principal !== principal || !amount(f.fee) ||
      selectionKey(f.selections) !== selectionKey(selections) ||
      f.instalments.length < 2 || !f.instalments.every(validQuantity) ||
      sum(...f.instalments) !== sum(principal, f.fee)) return null
  return f.fee
}

export function reviewCart(shop: Shop, cart: readonly CartLine[], payment: Payment) {
  if (!cart.length) return quote('数量を選んでカートに入れてください')
  const lines: CartLine[] = []
  for (const saved of cart) {
    const { delivery, quantity } = saved.selection
    const current = selectLine(shop, quantity, delivery.kind === 'store' ? delivery.planId : null)
    if (current.state === 'quote') return current
    if (current.stamp !== saved.stamp || lineKey(current.selection) !== lineKey(saved.selection))
      return quote('仕様・デザイン・価格・受け取り条件が変わりました。数量と条件を選び直してください')
    if (lines.some(line => lineKey(line.selection) === lineKey(current.selection)))
      return quote('同じ内容が重複しています')
    lines.push(current)
  }
  const selections = lines.map(l => l.selection)
  const goods = sum(...lines.map(l => l.grossJpy))
  const goodsTax = sum(...lines.map(l => l.grossJpy - l.netJpy))
  const services = sum(...lines.map(l => l.fees.gross))
  const serviceTax = sum(...lines.map(l => l.fees.tax))
  const principal = sum(goods, services)
  const fee = customerFee(shop, selections, principal, payment)
  const total = sum(principal, fee)
  const reason = principal == null ? '納品・保管費を含む合計の確認が必要です' :
    fee == null ? '金融会社の分割条件を確認してください' :
    total == null ? '合計金額の確認が必要です' : null
  // The payment choice binds the local review only. It is not part of CheckoutIntent.
  const stamp = JSON.stringify([shop.scope.clientId, shop.scope.actorId, lines.map(l => l.stamp).sort(),
    payment, fee, payment === 'split' && [shop.financing?.reference, shop.financing?.expiresAt, shop.financing?.instalments], total])
  return { state: 'summary', lines, selections, goods, goodsTax, services, serviceTax, principal,
    payment, fee, total, reason, stamp } as const
}

export type Summary = Extract<ReturnType<typeof reviewCart>, { state: 'summary' }>

// Each tier stands alone. The cart must re-price its full set of lines, especially for financing.
export function compareTier(shop: Shop, quantity: number, { planId, payment }: Comparison) {
  const line = selectLine(shop, quantity, planId)
  if (line.state === 'quote') return {
    totals: cartonTotals(shop.offer.product, shop.offer.packing, quantity),
    storage: null, fee: null, total: null, changeDelivery: line.changeDelivery,
  }
  const review = reviewCart(shop, [line], payment)
  return {
    totals: line.totals, storage: line.fees.storage, changeDelivery: false,
    fee: review.state === 'summary' ? review.fee : null, total: review.state === 'summary' ? review.total : null,
  }
}

// Session-local exercise. No network, persisted cart, order, reservation, or payment.
// A changed review needs a new request, and an identical confirmed selection cannot be re-submitted.
export function reviewSession() {
  const requests = new Set<string>()
  const accepted = new Set<string>()
  return (shop: Shop, cart: readonly CartLine[], payment: Payment, reviewed: string, requestId: string) => {
    const fresh = reviewCart(shop, cart, payment)
    if (fresh.state === 'quote') return fresh
    if (fresh.reason) return quote(fresh.reason)
    if (!reviewed || reviewed !== fresh.stamp) return quote('条件を変更したため、もう一度確認してください')
    const key = JSON.stringify([shop.scope.clientId, selectionKey(fresh.selections)])
    if (!requestId.trim() || requests.has(requestId) || accepted.has(key)) return quote('この内容は確認済みです')
    requests.add(requestId)
    accepted.add(key)
    const intent: CheckoutIntent = { clientId: shop.scope.clientId, requestId, dealId: null, lines: fresh.selections }
    return { state: 'review', intent } as const
  }
}
