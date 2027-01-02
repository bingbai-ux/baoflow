import type { InventoryItemRow, InventoryTxRow } from '../actions/inventory'
import type { AgreementRow } from '../actions/order-agreement'
import { conditions, previewTerms, type ConditionKey } from '../process/contract-terms'
import type { InvoiceSnapshot } from '../process/invoice-format'
import type { QuantityUnit } from '../process/package-spec'
import { validQuantity, validTax } from '../process/offer-format'
import type { DesignRef, PackingKey } from './catalog'

export type Delivery =
  | Readonly<{ kind: 'bulk'; addressId: string }>
  | Readonly<{ kind: 'store'; addressId: string; planId: string; planRevision: string }>
export type LineSelection = PackingKey & Readonly<{
  quantity: number; unit: QuantityUnit; priceRevision: string; design: DesignRef | null; delivery: Delivery
}>
// An intent is a proposed handoff to the existing case. No accepted amount, receipt,
// reservation, purchase order or permission is supplied by the browser.
export type CheckoutIntent = Readonly<{
  clientId: string; requestId: string; dealId: string | null; lines: readonly LineSelection[]
}>
export type OfferRef = Readonly<{ offerId: string; round: number }>
export type OrderRef = Readonly<{ clientId: string; dealId: string; agreementId: string; seq: number }>
export type ApprovedOrder = OrderRef & OfferRef & Readonly<{
  source: 'synthetic' | 'record'
  status: Extract<AgreementRow['status'], 'agreed'>
  currency: 'JPY'
  invoice: Readonly<Pick<InvoiceSnapshot,'subtotal_jpy' | 'tax_jpy' | 'tax_rate' | 'total_jpy'> &
    Required<Pick<InvoiceSnapshot,'payment_conditions'>>>
}>

// Match #9 create_order_agreement: ceil once on the summed net amount.
// Keep the decimal rate exact, including when a safe integer subtotal times
// the rate would exceed the precision of a JavaScript Number.
export function taxOnSubtotal(net: number, rate: number): number {
  if (!Number.isSafeInteger(net) || net < 0 || !validTax(rate))
    throw new Error('税抜合計と税率を確認してください')
  const [coefficient, exponent='0']=String(rate).split('e')
  const [whole, fraction='']=coefficient.split('.')
  const divisor=BigInt('1'+'0'.repeat(2+fraction.length-Number(exponent)))
  return Number((BigInt(net)*BigInt(whole+fraction)+divisor-BigInt(1))/divisor)
}

// Reload through Operations for each decision. No fallback to the newest agreement,
// the cart total, a portal URL, or a payment provider's return page.
export function requireAgreement(current: ApprovedOrder | null, ref: OrderRef, source: ApprovedOrder['source']) {
  if (!current || !['synthetic','record'].includes(source) || current.source !== source || current.status !== 'agreed' ||
      current.currency !== 'JPY' || !validQuantity(current.round) || !current.offerId?.trim() ||
      !validQuantity(ref.seq) || current.seq !== ref.seq ||
      (['clientId','dealId','agreementId'] as const).some(k => !ref[k]?.trim() || current[k] !== ref[k]))
    throw new Error('顧客と承認済みの注文版を照合できません')
  const i = current.invoice
  if (!i || !validQuantity(i.total_jpy) || !validQuantity(i.subtotal_jpy) || !validTax(i.tax_rate) ||
      !Number.isSafeInteger(i.tax_jpy) || i.tax_jpy < 0 || i.total_jpy - i.subtotal_jpy !== i.tax_jpy ||
      taxOnSubtotal(i.subtotal_jpy,i.tax_rate) !== i.tax_jpy)
    throw new Error('請求明細と合計が一致しません')
  const terms = i.payment_conditions
  const choice = (Object.keys(conditions) as ConditionKey[]).find(k =>
    conditions[k].mode === terms?.mode && conditions[k].balance === terms?.balance_due)
  const expected = choice && previewTerms(i.total_jpy, {choice, freight:'', schedule:''})?.payment_conditions
  if (!expected || terms.upfront_jpy !== expected.upfront_jpy ||
      terms.shipment_required_jpy !== expected.shipment_required_jpy)
    throw new Error('前受・出荷前の入金条件を確認してください')
  return current
}

export type Money = Readonly<{ currency: 'JPY' | 'USD' | 'CNY'; minor: number }>
export type Payable = Readonly<{
  payableId: string; revision: number; supplierId: string; dealId: string; orderId: string; invoiceId: string
  amount: Money; dueOn: string; state: 'review' | 'approved' | 'cancelled' | 'settled'
}>
export type TransferEvidence = Readonly<{
  requestId: string; reference: string | null; amount: Money
  state: 'pending' | 'accepted' | 'settled' | 'failed' | 'unknown'
}>

// Read-only projections from the Phase 1 ledger. Stock is per item. No conversion
// from a carton count or a warehouse dispatch into actual consumption.
export type Stock = Readonly<Pick<InventoryItemRow, 'id' | 'deal_id' | 'unit' | 'quantity_on_hand' |
  'cartons_on_hand' | 'cartons_verified' | 'updated_at'> & {client_id: string; reserved_quantity: number}>
export type Reservation = Readonly<{
  clientId: string; itemId: string; requestId: string; quantity: number; unit: string
  state: 'held' | 'released' | 'shipped'
}>
export type Dispatch = Readonly<Pick<InventoryTxRow,'id' | 'item_id' | 'quantity_delta' | 'quantity_unit' | 'occurred_on'> &
  { clientId: string; requestId: string }>
