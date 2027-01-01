import { requireAgreement, type OfferRef, type OrderRef } from '../contracts/operations'
import type { ClientScope, OperationsPort } from '../contracts/work'
import { validQuantity } from '../process/offer-format'
import { reviewCart, sameBuyer, selectionKey, stableStamp, type CartEntry, type Financing, type Shop } from './checkout'
import { reviewFingerprint, validSelection, type DraftContext } from './draft'
import { checkoutEntry } from './entry'
import { validDeadline } from './period'

type Order = OrderRef & OfferRef & Readonly<{ orderRevision: string }>
type Terms = Order & Readonly<{ actorId: string; contractId: string; reference: string; revision: number }>

// The server resolves the current login, assignment and the cart actually
// attached to this order. An old reorder, a browser cart or a payment return
// page cannot supply these records. Missing or ambiguous reads return null.
type AssignedCart = Readonly<{
  scope: ClientScope; assignment: DraftContext['assignment']; active: boolean
  terms: Terms; agreementUntil: string; cart: readonly CartEntry[]; choices: readonly Shop[]
}>
export type InstalmentOffer = Readonly<{
  source: 'synthetic'; terms: Terms; status: 'confirmed' | 'pending' | 'withdrawn'
  selections: Financing['selections']
  currency: 'JPY'; expiresAt: string; principalJpy: number; customerFeeJpy: number | null
  count: number; totalJpy: number | null; payments: readonly { dueOn: string; amountJpy: number }[]
}>
// Read-only, isolated provider. Keep the order, access and the current
// contract version fixed for the read. There is no charge or save operation.
export interface InstalmentReader extends Pick<OperationsPort,'agreement'> {
  current(ref: OrderRef): Promise<AssignedCart | null>
  offer(terms: Terms): Promise<InstalmentOffer | null>
  nowMs(): number
}

const held = Object.freeze({ state:'held', canPay:false } as const)
const named = (s:string) => typeof s === 'string' && !!s.trim() && s === s.trim()
const same = (a:unknown,b:unknown) => stableStamp([a]) === stableStamp([b])

async function read(reader:InstalmentReader, owner:ClientScope, order:Order, since:number, prior?:Terms) {
  const { clientId, dealId, agreementId, seq } = order
  const ref = { clientId, dealId, agreementId, seq }
  // On recheck, finish the provider read before re-reading the agreement
  // and the assignment. Either may have changed while awaiting the offer.
  const loadAgreement = async () => requireAgreement(
    structuredClone(await reader.agreement({...owner},{...ref})),ref,'synthetic')
  const loadOffer = async (key:Terms) => structuredClone(await reader.offer({...key}))
  const replay = prior && { offer:await loadOffer(prior), agreed:await loadAgreement() }
  const source = structuredClone(await reader.current({...ref}))
  if (!source || source.active !== true || !sameBuyer(owner,source.scope) || owner.clientId !== clientId) return null
  const { assignment, terms, choices, cart, agreementUntil } = source
  const { actorId, contractId, reference, revision, ...linked } = terms
  if (assignment.actorId !== owner.actorId || assignment.clientId !== clientId || assignment.dealId !== dealId ||
      actorId !== owner.actorId || !same(linked,order) || !validQuantity(revision) ||
      ![contractId,reference,order.orderRevision].every(named) || !validDeadline(agreementUntil) ||
      !Array.isArray(cart) || !cart.length || !cart.every(row => validSelection(row.selection,clientId))) return null
  const agreed = replay ? replay.agreed : await loadAgreement()
  if (agreed.offerId !== order.offerId || agreed.round !== order.round) return null
  const booked = choices[0]?.financing
  if (!booked || booked.clientId !== clientId || booked.reference !== reference || !validDeadline(booked.expiresAt) ||
      since >= Date.parse(agreementUntil) || since >= Date.parse(booked.expiresAt) ||
      !Array.isArray(booked.instalments) || !Array.isArray(booked.dueDates) ||
      !Array.isArray(booked.selections) || !booked.selections.every(line => validSelection(line,clientId))) return null

  const offer = replay ? replay.offer : await loadOffer(terms)
  const now = reader.nowMs()
  if (!offer || offer.source !== 'synthetic' || offer.status !== 'confirmed' || offer.currency !== 'JPY' ||
      !same(offer.terms,terms) || offer.expiresAt !== booked.expiresAt ||
      !Array.isArray(offer.selections) || !offer.selections.every(line => validSelection(line,clientId)) ||
      selectionKey(offer.selections) !== selectionKey(booked.selections) ||
      !Number.isSafeInteger(now) || now < since || now >= Date.parse(agreementUntil) ||
      !validQuantity(offer.count) || offer.count !== booked.instalments.length ||
      !Array.isArray(offer.payments) || offer.payments.length !== offer.count) return null
  const payments = []
  for (const [index,row] of offer.payments.entries()) {
    if (typeof row.dueOn !== 'string' || row.dueOn !== booked.dueDates[index] ||
        row.amountJpy !== booked.instalments[index]) return null
    payments.push({ dueOn:row.dueOn, amountJpy:row.amountJpy })
  }

  // Reprice the entire assigned cart at the recipient clock, including
  // delivery, tax, due-date order and the exact sum of all instalments.
  if (!choices.every(shop => Number.isSafeInteger(shop.nowMs) && shop.nowMs <= now &&
      shop.nowMs === choices[0].nowMs && shop.offer.product.basis.kind === 'synthetic')) return null
  const fresh = choices.map(shop => ({...shop,nowMs:now}))
  const entry = checkoutEntry({ mode:'approved',viewer:owner,shop:fresh[0],choices:fresh })
  if (!entry) return null
  const bill = reviewCart(entry.shop,cart,'split',entry.choices)
  const invoice = agreed.invoice
  if (bill.state !== 'summary' || bill.reason || bill.comparison?.difference !== 0 ||
      bill.comparison.subtotal !== invoice.subtotal_jpy || bill.comparison.rate !== invoice.tax_rate ||
      bill.goodsTax !== invoice.tax_jpy || bill.goods !== invoice.total_jpy ||
      bill.sources.some(shop => !validDeadline(shop.offer.price?.expiresAt) || shop.offer.price?.factoryReviewId !== undefined) ||
      bill.lines.some(line => line.fees.estimate) || bill.principal === null || bill.fee === null || bill.total === null ||
      offer.principalJpy !== bill.principal || offer.customerFeeJpy !== bill.fee || offer.totalJpy !== bill.total) return null

  // Only the lender's explicit buyer charge is compared. Never use a
  // merchant settlement fee, derive a missing fee or spread a rounding gap.
  const expiresAt = [offer.expiresAt, agreementUntil, ...bill.sources.map(s => s.offer.price!.expiresAt)]
    .reduce((a,b) => Date.parse(a) <= Date.parse(b) ? a : b)
  const view = { state:'read', source:'synthetic', canPay:false, count:offer.count, payments,
    principalJpy:bill.principal, customerFeeJpy:bill.fee, totalJpy:bill.total, expiresAt } as const
  return { now, view, terms, stamp:stableStamp([terms,agreementUntil,agreed,bill.stamp,view]) }
}

// Server-only. Pass the previous view's tag when checking it again. A
// changed term, even at the same total, requires a fresh, separate display.
export async function readInstalments(reader:InstalmentReader, owner:ClientScope, order:Order, displayed?:string) {
  try {
    const buyer = structuredClone(owner), ref = structuredClone(order)
    if (buyer.role !== 'client' || buyer.clientId !== ref.clientId || !validQuantity(ref.seq) || !validQuantity(ref.round) ||
        ![buyer.actorId,ref.clientId,ref.dealId,ref.agreementId,ref.offerId,ref.orderRevision].every(named)) return held
    const start = reader.nowMs()
    if (!Number.isSafeInteger(start) || start < 0) return held
    const first = await read(reader,buyer,ref,start)
    if (!first) return held
    const tag = await reviewFingerprint(first)
    if (displayed !== undefined && displayed !== tag) return held
    const last = await read(reader,buyer,ref,first.now,first.terms)
    if (!last || first.stamp !== last.stamp) return held
    return { ...last.view, tag }
  } catch { return held }
}
