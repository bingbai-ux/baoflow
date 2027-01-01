import { requireAgreement, type ApprovedOrder, type LineSelection, type OfferRef, type OrderRef } from '../contracts/operations'
import { conditions } from '../process/contract-terms'
import { currentInvoice } from './delivered-source'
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

async function read(reader:InstalmentReader, owner:ClientScope, order:Order, since:number, prior?:Terms, issued?:Issued) {
  const { clientId, dealId, agreementId, seq } = order
  const ref = { clientId, dealId, agreementId, seq }
  // On recheck, finish the provider read before re-reading the agreement
  // and the assignment. Either may have changed while awaiting the offer.
  const loadAgreement = async () => requireAgreement(
    structuredClone(await reader.agreement({...owner},{...ref})),ref,issued?'record':'synthetic')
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
  if(issued&&(!currentLine(issued.visible,issued.grant,agreed)||!same(terms,issued.grant.terms)||
      choices.length!==1||cart.length!==1||!same(cart[0].selection,issued.grant.selection)))return null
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
      shop.nowMs === choices[0].nowMs && shop.offer.product.basis.kind === (issued?'approved':'synthetic'))) return null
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

  // The portal branch covers one fully outstanding invoiced line only.
  // Costs billed separately or an earlier receipt need a different offer.
  if(issued&&(bill.principal!==issued.grant.openJpy||bill.lines.length!==1||
      bill.lines[0].unitJpy!==issued.visible.pair.line.unitJpy||
      !bill.sources[0].offer.price?.tiers.some(t=>t.quantity===issued.grant.selection.quantity&&
        t.quoteId===issued.grant.quoteId)))return null

  // Only the lender's explicit buyer charge is compared. Never use a
  // merchant settlement fee, derive a missing fee or spread a rounding gap.
  const expiresAt = [offer.expiresAt, agreementUntil, ...bill.sources.map(s => s.offer.price!.expiresAt)]
    .reduce((a,b) => Date.parse(a) <= Date.parse(b) ? a : b)
  const view = { state:'read', source:'synthetic', canPay:false, count:offer.count, payments,
    principalJpy:bill.principal, customerFeeJpy:bill.fee, totalJpy:bill.total, expiresAt } as const
  return { now, view, terms, upfront:Number(invoice.payment_conditions.upfront_jpy),
    stamp:stableStamp([terms,agreementUntil,agreed,bill.stamp,view]) }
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

// Only the caller's current invoice ID is selected via the session. The
// assignment, remaining balance, item and fee terms come from their owners.
// These READS confer no right to enrol, finance, collect, or issue a receipt.
type Visible=Awaited<ReturnType<typeof currentInvoice>>
type Link=Readonly<{
  actorId:string;order:Order;invoiceId:string;approvalId:string;issuerId:string
  variantId:string;quoteId:string;selection:LineSelection
  openJpy:number;balanceRevision:number;terms:Terms;conditionsVersion:string
}>
type InvoiceBase=Readonly<{
  state:'read';order:ApprovedOrder;assignedId:string;issuerId:string;revision:string
  invoiceId:string;approvalId:string;quoteId:string;variantId:string
  specRevision:string;priceRevision:string;openJpy:number;canPay:false
}>
export interface InvoiceInstalments extends Omit<InstalmentReader,'agreement'> {
  // Independently assigned finance reader. The customer's login cannot
  // attest to payment reports or refunds made by other staff.
  balance(owner:ClientScope,dealId:string):Promise<InvoiceBase|{state:'held';canPay:false}>
  // Resolve one assigned order. Invalidate even on an interim payment,
  // change or reversal, including changes in the original lender terms.
  link(owner:ClientScope,dealId:string):Promise<{record:Link;invalidated:AbortSignal}|null>
}

function currentLine(visible:Visible,grant:Link,order:ApprovedOrder){
  const {line,invoiceId,quoteId}=visible.pair
  const i=order.invoice
  const terms=conditions[line.choice]
  return grant.actorId===visible.owner.actorId&&grant.order.clientId===visible.owner.clientId&&
    grant.order.dealId===visible.dealId&&grant.order.agreementId===line.agreement&&
    grant.order.orderRevision===line.revision&&grant.invoiceId===invoiceId&&grant.approvalId===quoteId&&
    grant.issuerId===line.issuer&&grant.variantId===line.variant&&grant.quoteId===line.quote&&
    grant.selection.quantity===line.quantity&&grant.selection.unit===line.unit&&
    grant.openJpy===line.total&&validQuantity(grant.balanceRevision)&&named(grant.conditionsVersion)&&
    line.total===i.total_jpy&&line.net===i.subtotal_jpy&&line.tax===i.tax_jpy&&
    terms.mode===i.payment_conditions.mode&&terms.balance===i.payment_conditions.balance_due
}

type Issued={visible:Visible;grant:Link}
function orderKey({clientId,dealId,agreementId,seq,offerId,round,orderRevision}:Order){
  return {clientId,dealId,agreementId,seq,offerId,round,orderRevision}
}

export async function readCustomerInstalments(db:Parameters<typeof currentInvoice>[0],dealId:string,
  source:InvoiceInstalments|null,displayed?:string){
  try{
    if(!source)return held
    const visible=await currentInvoice(db,dealId)
    const owner=Object.freeze(visible.owner)
    const entry=await source.link(owner,dealId)
    if(!entry||!(entry.invalidated instanceof AbortSignal)||entry.invalidated.aborted)return held
    const {invalidated}=entry
    const grant=structuredClone(entry.record)
    if(!same(grant.order,orderKey(grant.terms))||grant.actorId!==owner.actorId||
       grant.order.clientId!==owner.clientId||grant.order.dealId!==dealId||
       grant.order.agreementId!==visible.pair.line.agreement||!validQuantity(grant.order.seq)||
       !validQuantity(grant.order.round)||!named(grant.order.offerId))return held
    const base=structuredClone(await source.balance(owner,dealId))
    if(base.state!=='read'||base.canPay!==false||!named(base.assignedId)||base.order.source!=='record'||
      !same(orderKey({...base.order,orderRevision:base.revision}),grant.order)||
      base.issuerId!==grant.issuerId||base.invoiceId!==grant.invoiceId||base.approvalId!==grant.approvalId||
      base.quoteId!==grant.quoteId||base.variantId!==grant.variantId||base.openJpy!==grant.openJpy||
      base.specRevision!==grant.selection.specRevision||base.priceRevision!==grant.selection.priceRevision||
      invalidated.aborted)return held
    const reader:InstalmentReader={
      current:key=>source.current(key),offer:key=>source.offer(key),nowMs:()=>source.nowMs(),
      agreement:async()=>base.order,
    }
    const start=source.nowMs()
    if(!Number.isSafeInteger(start)||start<0)return held
    const issued={visible,grant}
    const first=await read(reader,owner,grant.order,start,undefined,issued)
    if(!first||invalidated.aborted)return held
    const tag=await reviewFingerprint({stamp:stableStamp([first.stamp,visible,grant,base])})
    const last=await read(reader,owner,grant.order,first.now,first.terms,issued)
    if(!last||first.stamp!==last.stamp||invalidated.aborted)return held
    const current=await source.link(owner,dealId)
    if(!current||!(current.invalidated instanceof AbortSignal)||current.invalidated.aborted||
      !same(base,await source.balance(owner,dealId))||!same(await currentInvoice(db,dealId),visible))return held
    const now=source.nowMs()
    if(!Number.isSafeInteger(now)||now<last.now||now>=Date.parse(first.view.expiresAt)||
      invalidated.aborted||entry.invalidated!==invalidated||current.invalidated.aborted||
      !same(current.record,grant)||!same(entry.record,grant))return held
    if(displayed!==undefined&&displayed!==tag)return {state:'changed',canPay:false} as const
    return {...last.view,tag,conditionsVersion:grant.conditionsVersion,
      orderUpfrontJpy:last.upfront,canPay:false} as const
  }catch{return held}
}
