import { requireAgreement, type ApprovedOrder, type LineSelection, type OfferRef, type OrderRef } from '../contracts/operations'
import { conditions } from '../process/contract-terms'
import { currentInvoice } from './delivered-source'
import type { ClientScope, OperationsPort } from '../contracts/work'
import { validQuantity } from '../process/offer-format'
import { reviewCart, sameBuyer, selectionKey, stableStamp, validInstalmentSchedule, type CartEntry, type Financing, type Shop } from './checkout'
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

type Reader=Omit<InstalmentReader,'offer'> & Partial<Pick<InstalmentReader,'offer'>>
async function read(reader:Reader, owner:ClientScope, order:Order, since:number, prior?:Terms, issued?:Issued) {
  const { clientId, dealId, agreementId, seq } = order
  const ref = { clientId, dealId, agreementId, seq }
  // On recheck, finish the provider read before re-reading the agreement
  // and the assignment. Either may have changed while awaiting the offer.
  const loadAgreement = async () => requireAgreement(
    structuredClone(await reader.agreement({...owner},{...ref})),ref,issued?'record':'synthetic')
  const loadOffer = async (key:Terms) => structuredClone(issued?.publication
    ? issued.publication.offer : await reader.offer?.({...key}))
  const replay = prior && { offer:await loadOffer(prior), agreed:await loadAgreement() }
  const assigned = await reader.current({...ref})
  const source = structuredClone(assigned)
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
  if (!offer || offer.source !== (issued?.publication?.offer.source??'synthetic') || offer.status !== 'confirmed' || offer.currency !== 'JPY' ||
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
  const expiresAt = [offer.expiresAt, agreementUntil, ...(issued?.publication?[issued.publication.until]:[]),
    ...bill.sources.map(s => s.offer.price!.expiresAt)]
    .reduce((a,b) => Date.parse(a) <= Date.parse(b) ? a : b)
  const view = { state:'read', source:offer.source, canPay:false, count:offer.count, payments,
    principalJpy:bill.principal, customerFeeJpy:bill.fee, totalJpy:bill.total, expiresAt } as const
  // The final invoice and payment reads may span the first due date.
  // The lender's offer expiry alone does not cover this shorter window.
  const active = (at:number) => validInstalmentSchedule(booked,at) && same(assigned,source)
  return { now, view, terms, active, upfront:Number(invoice.payment_conditions.upfront_jpy),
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

// The active contract and the payer schedule are independent publications.
// Look up the current invoice, never ask an owner for the displayed edition.
// Both owners invalidate their snapshot on any change, even if later undone.
type Lookup=Pick<Link,'actorId'|'invoiceId'> & Pick<Order,'clientId'|'dealId'>
type Binding=Pick<Link,'invoiceId'|'approvalId'|'issuerId'|'variantId'|'quoteId'|'balanceRevision'|'terms'|'conditionsVersion'>
type Origin='record'|'synthetic'
type Original<T>=(lookup:Lookup)=>Promise<Readonly<{invalidated:AbortSignal;record:Readonly<T & {
  source:Origin;lenderId:string;key:Binding
}>}>|null>
// The publisher can supply the full schedule without stripping its own
// provenance. The enclosing publication must still identify the same terms.
export type PublishedInstalmentOffer=Omit<InstalmentOffer,'source'|'terms'> &
  Readonly<{source?:Origin;terms?:Terms}>
export interface InvoiceInstalmentRecords extends Omit<InvoiceInstalments,'offer'> {
  contract:Original<{status:'approved'|'pending'|'withdrawn';validFrom:string;validUntil:string}>
  buyerTerms:Original<{payer:'customer'|'merchant'|null;offer:PublishedInstalmentOffer}>
}

async function publishedTerms(records:InvoiceInstalmentRecords,grant:Link){
  const {actorId,order:{clientId,dealId},invoiceId,approvalId,issuerId,variantId,quoteId,
    balanceRevision,terms,conditionsVersion}=grant
  const lookup=Object.freeze({actorId,clientId,dealId,invoiceId})
  const key:Binding={invoiceId,approvalId,issuerId,variantId,quoteId,balanceRevision,terms,conditionsVersion}
  const agreement=await records.contract(lookup)
  if(!agreement||!(agreement.invalidated instanceof AbortSignal)||agreement.invalidated.aborted)return null
  const agreementSignal=agreement.invalidated
  const contract=structuredClone(agreement.record)
  const {source,lenderId,validFrom,validUntil}=contract
  if((source!=='record'&&source!=='synthetic')||!named(lenderId)||contract.status!=='approved'||
    !same(key,contract.key)||!validDeadline(validFrom)||!validDeadline(validUntil))return null
  const start=records.nowMs()
  if(!Number.isSafeInteger(start)||start<Date.parse(validFrom)||start>=Date.parse(validUntil))return null
  const conditions=await records.buyerTerms(lookup)
  if(!conditions||!(conditions.invalidated instanceof AbortSignal))return null
  const buyer=structuredClone(conditions.record)
  if(buyer.source!==source||buyer.lenderId!==lenderId||!same(key,buyer.key)||buyer.payer!=='customer'||
    buyer.offer.status!=='confirmed'||buyer.offer.customerFeeJpy==null)return null
  // Never relabel a synthetic schedule or replace a different contract
  // revision just because its amounts and dates match the current invoice.
  const offer={source,terms:buyer.key.terms,...buyer.offer}
  if(offer.source!==source||!same(offer.terms,terms))return null
  const buyerSignal=conditions.invalidated
  const stamp=stableStamp([contract,buyer])
  const active=(now:number)=>Number.isSafeInteger(now)&&now>=start&&now<Date.parse(validUntil)&&
    agreement.invalidated===agreementSignal&&!agreementSignal.aborted&&conditions.invalidated===buyerSignal&&!buyerSignal.aborted&&
    stableStamp([agreement.record,conditions.record])===stamp
  if(!active(records.nowMs()))return null
  return {offer,until:validUntil,stamp,active}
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

type Issued={visible:Visible;grant:Link;publication?:NonNullable<Awaited<ReturnType<typeof publishedTerms>>>}
function orderKey({clientId,dealId,agreementId,seq,offerId,round,orderRevision}:Order){
  return {clientId,dealId,agreementId,seq,offerId,round,orderRevision}
}

// Optional restriction from the server document viewer. It can only narrow
// the authenticated current invoice, never select or authorize an assignment.
export type ViewedInvoice=Readonly<{invoiceId:string;documentId:string;clientId?:string;dealId?:string
  number:string;dueOn:string;line:Visible['pair']['line']}>

// The case list only has a pointer. The invoice route also pins the exact
// document the buyer opened. Both resolve payment on the authenticated session.
type InvoiceCheck=(ViewedInvoice|Readonly<{invoiceId:string;dealId:string}>) &
  Readonly<{read():Promise<ViewedInvoice|null>}>

export async function readCustomerInstalments(db:Parameters<typeof currentInvoice>[0],target:Parameters<typeof currentInvoice>[1],
  source:InvoiceInstalments|InvoiceInstalmentRecords|null,displayed?:string,viewed?:InvoiceCheck){
  try{
    if(!source||(typeof target!=='string'&&(!viewed||target.invoiceId!==viewed.invoiceId)))return held
    const visible=await currentInvoice(db,target)
    const {dealId}=visible,owner=Object.freeze(visible.owner)
    const paymentMatches=async()=>{
      const {pair}=visible
      if(!viewed||viewed.invoiceId!==pair.invoiceId||(viewed.dealId!==undefined&&viewed.dealId!==dealId))return false
      const matches=(view:ViewedInvoice|null)=>view&&'dueOn' in pair&&!!pair.dueOn&&
        view.dueOn===pair.dueOn&&view.number===pair.invoiceNumber&&
        (view.dealId===undefined||view.dealId===dealId)&&(view.clientId===undefined||view.clientId===owner.clientId)&&
        view.invoiceId===pair.invoiceId&&view.documentId===pair.originals[1]&&same(view.line,pair.line)
      if('documentId' in viewed&&!matches(viewed))return false
      return matches(await viewed.read())
    }
    if(viewed&&!await paymentMatches())return held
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
    if(!currentLine(visible,grant,base.order))return held
    // Never mix the old isolated offer and published lender records.
    if('offer' in source&&('contract' in source||'buyerTerms' in source))return held
    const published='offer' in source?null:source
    if(published&&(grant.terms.actorId!==owner.actorId||!validQuantity(grant.terms.revision)||
      ![grant.terms.contractId,grant.terms.reference].every(named)))return held
    const reader:Reader={
      current:key=>source.current(key),nowMs:()=>source.nowMs(),agreement:async()=>base.order,
      ...('offer' in source?{offer:(key:Terms)=>source.offer(key)}:{}),
    }
    const start=source.nowMs()
    if(!Number.isSafeInteger(start)||start<0)return held
    const refresh=published&&displayed!==undefined?{state:'changed',canPay:false} as const:held
    const original=published?await publishedTerms(published,grant):undefined
    if(original===null)return refresh
    const first=await read(reader,owner,grant.order,start,undefined,{visible,grant,publication:original})
    if(!first||invalidated.aborted)return refresh
    const stamp=[first.stamp,visible,grant,base]
    const tag=await reviewFingerprint({stamp:stableStamp(original?[...stamp,original.stamp]:stamp)})
    const replay=published?await publishedTerms(published,grant):undefined
    if(replay===null||original?.stamp!==replay?.stamp)return refresh
    const last=await read(reader,owner,grant.order,first.now,first.terms,{visible,grant,publication:replay})
    if(!last||first.stamp!==last.stamp||invalidated.aborted)return refresh
    const current=await source.link(owner,dealId)
    if(!current||!(current.invalidated instanceof AbortSignal)||current.invalidated.aborted||
      !same(base,await source.balance(owner,dealId))||(viewed&&!await paymentMatches())||
      !same(await currentInvoice(db,target),visible))return held
    const now=source.nowMs()
    if(!Number.isSafeInteger(now)||now<last.now||now>=Date.parse(first.view.expiresAt)||
      !first.active(now)||!last.active(now)||(original&&!original.active(now))||(replay&&!replay.active(now))||
      invalidated.aborted||entry.invalidated!==invalidated||current.invalidated.aborted||
      !same(current.record,grant)||!same(entry.record,grant))return refresh
    if(displayed!==undefined&&displayed!==tag)return {state:'changed',canPay:false} as const
    return {...last.view,tag,conditionsVersion:grant.conditionsVersion,
      orderUpfrontJpy:last.upfront,canPay:false} as const
  }catch{return held}
}
