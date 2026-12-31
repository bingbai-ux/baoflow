import { tierFromOption, type Tier } from '../contracts/catalog'
import { requireAgreement, type ApprovedOrder, type OfferRef, type OrderRef } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import type { InvoiceLine } from '../process/invoice-format'
import { type OfferItem, type OfferOption, type OfferSnapshot } from '../process/offer-format'
import { isQuantityUnit } from '../process/package-spec'
import { matchesSubtotal } from './forecast'
import { validDeadline } from './period'

// Server projections for a single delivered line. The authenticated reader
// must resolve the visible case and unique active versions in one snapshot.
// No identity, source kind or approved row here is supplied by a buyer action.
type Version = {id:string; deal_id:string; status:string}
export type ReorderRecords = Readonly<{
  deal:{id:string; client_id:string; simple_status:string; archived_at:string|null}
  agreement:Version & {seq:number; expires_at:string; snapshot:ApprovedOrder['invoice'] & {
    revision?:string; lines:readonly Omit<InvoiceLine,'name'>[]
  }}
  offer:Version & {round:number; expires_at:string; choices:readonly string[]
    snapshot:Pick<OfferSnapshot,'revision'|'round'|'tax_rate'> & {items:readonly Pick<OfferItem,'product_id'|'options'>[]}}
  quote:Version & {variant_id:string; factory_id:string; spec_revision:string; price_revision:string
    quantity:number; quantity_unit:string; selling_price_jpy:number; total_billing_jpy:number; total_billing_tax_jpy:number}
  variant:{id:string; product_id:string; spec_revision:string; quantity_unit:string}
  purchase:Version & {source_quote_id:string; factory_id:string; quantity:number; snapshot:{
    agreement_revision:string; spec_revision:string; variant_id:string; quantity:number; quantity_unit:string
  }}
}>
type Confirmed = Readonly<{
  order:ApprovedOrder; tier:Tier; revision:string; variantId:string; productId:string
  purchaseId:string; factoryId:string; offeredUntil:string; agreementUntil:string
}>
const identifier=(x:unknown):x is string=>typeof x==='string' && !!x.trim() && x===x.trim()
const mismatch=()=>new Error('元の注文・合意した明細・採用した見積版を照合できません')

// Resolves historical facts, never reuse rights, a current price or a new
// commitment. Pass expired facts to the existing pricing/quote decision.
export function confirmedReorderLine(owner:ClientScope,expected:OrderRef & OfferRef,
  source:ApprovedOrder['source'],rows:ReorderRecords):Confirmed {
  const {deal,agreement:a,offer:o,quote:q,variant:v,purchase:p}=rows
  if(!owner || owner.role!=='client' || !identifier(owner.actorId) || !expected ||
    ![expected.clientId,expected.dealId,expected.agreementId,expected.offerId].every(identifier) ||
    owner.clientId!==expected.clientId || deal?.client_id!==owner.clientId || deal.id!==expected.dealId ||
    deal.archived_at!==null || deal.simple_status!=='delivered' ||
    ![a,o,q,p].every(r=>r?.deal_id===deal.id && identifier(r.id)) ||
    a.status!=='agreed' || o.status!=='approved' || q.status!=='approved' || p.status!=='ordered' ||
    a.id!==expected.agreementId || a.seq!==expected.seq || o.id!==expected.offerId || o.round!==expected.round ||
    !validDeadline(a.expires_at) || !validDeadline(o.expires_at)) throw mismatch()

  const invoice=a.snapshot, offer=o.snapshot, made=p.snapshot
  if(!identifier(invoice?.revision) || invoice.revision!==offer?.revision || invoice.revision!==made?.agreement_revision ||
    offer.round!==o.round || offer.tax_rate!==invoice.tax_rate ||
    !Array.isArray(invoice.lines) || invoice.lines.length!==1 ||
    !Array.isArray(offer.items) || offer.items.length!==1 ||
    !Array.isArray(o.choices) || o.choices.length!==1 || o.choices[0]!==q.id ||
    !identifier(v?.id) || !identifier(v.product_id) || !identifier(q.factory_id) ||
    !identifier(q.price_revision) || !identifier(q.spec_revision) ||
    q.variant_id!==v.id || v.spec_revision!==q.spec_revision || v.product_id!==offer.items[0]?.product_id ||
    !Array.isArray(offer.items[0]?.options) || p.factory_id!==q.factory_id || p.source_quote_id!==q.id ||
    made.variant_id!==v.id || made.spec_revision!==v.spec_revision ||
    !matchesSubtotal(q.quantity,q.selling_price_jpy,q.total_billing_jpy) ||
    p.quantity!==q.quantity || made.quantity!==q.quantity || !isQuantityUnit(q.quantity_unit) ||
    made.quantity_unit!==q.quantity_unit || v.quantity_unit!==q.quantity_unit) throw mismatch()

  const options=offer.items[0].options.filter((option:OfferOption)=>option?.quote_id===q.id)
  if(options.length!==1 || options[0].spec_revision!==v.spec_revision ||
    options[0].tax_jpy!==q.total_billing_tax_jpy || q.total_billing_tax_jpy!==invoice.total_jpy ||
    q.total_billing_jpy!==invoice.subtotal_jpy) throw mismatch()
  for(const row of [invoice.lines[0],options[0]]){
    if(row?.quote_id!==q.id || row.price_revision!==q.price_revision || row.quantity!==q.quantity ||
      row.quantity_unit!==q.quantity_unit || row.unit_jpy!==q.selling_price_jpy || row.net_jpy!==q.total_billing_jpy ||
      (row.spec_revision!==undefined && row.spec_revision!==v.spec_revision)) throw mismatch()
  }

  // Rebuild the allowlisted invoice, even if a staff-side snapshot contains
  // other lines of business, internal notes, addresses or banking details.
  const {subtotal_jpy,tax_jpy,tax_rate,total_jpy,payment_conditions:terms}=invoice
  if(!terms)throw mismatch()
  const {mode,balance_due,upfront_jpy,shipment_required_jpy}=terms
  const order=requireAgreement({clientId:owner.clientId,dealId:deal.id,agreementId:a.id,seq:a.seq,
    offerId:o.id,round:o.round,status:a.status,currency:'JPY',source,
    invoice:{subtotal_jpy,tax_jpy,tax_rate,total_jpy,payment_conditions:{mode,balance_due,upfront_jpy,shipment_required_jpy}}},
    expected,source)
  return {order,tier:tierFromOption(options[0]),revision:invoice.revision,productId:v.product_id,
    variantId:v.id,purchaseId:p.id,factoryId:q.factory_id,offeredUntil:o.expires_at,agreementUntil:a.expires_at}
}
