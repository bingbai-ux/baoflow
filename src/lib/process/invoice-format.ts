// 再設計 工程5: 請求書の内容の型と表示用の書式（画面・PDFの両方から使う）。

import { positiveAmount, priceUnit, quantityLabel, unitPrice, validQuantity, validTax, yen, type PriceDimensions, type QuoteContext } from './offer-format'

export interface InvoiceLine extends PriceDimensions { quote_id?: string; name: string; quantity: number; unit_jpy: number; net_jpy: number }
import type { AgreedTerms } from './contract-terms'
export interface InvoiceSnapshot extends AgreedTerms {
  revision?: string
  settlement?:string
  invoice_number: string; issue_date: string; due_date: string
  deal_name: string | null; deal_code: string | null; client_name: string | null; brand: string | null
  lines: InvoiceLine[]; subtotal_jpy: number; tax_rate: number; tax_jpy: number; total_jpy: number
  issuer: { id?: string; name: string; postal_code?: string | null; address: string; phone: string | null; email: string | null; registration_number: string | null }
  bank: { bank_name: string; branch_name: string; account_type: string; account_number: string; account_holder: string }
  notes: string | null
}
export const issuerAddress = (i: InvoiceSnapshot['issuer']) => `${i.postal_code ? `〒${i.postal_code} ` : ''}${i.address}`
export const jpDate = (d: string) => d.replace(/-/g, '/')
export const bankLine = (b: InvoiceSnapshot['bank']) => `${b.bank_name} ${b.branch_name} ${b.account_type} ${b.account_number} ${b.account_holder}`

export interface InvoiceDraftLine extends Partial<QuoteContext> { name: string; quantity: number | null; unitJpy: number | null; netJpy: number | null }

export const invoiceName = (name: string, variant?: string | null) => [name, variant].filter(Boolean).join(' ・ ')
export const invoiceDetail = (line: InvoiceLine) => `${invoiceName(line.name, line.variant_label)}　${quantityLabel(line.quantity, priceUnit(line))} × ${unitPrice(line.unit_jpy, priceUnit(line))} = ${yen(line.net_jpy)}`

export function invoiceIsOutdated(snapshot: InvoiceSnapshot, approved: InvoiceDraftLine[]) {
  if (!snapshot.revision) return false
  const byPrice = new Map(approved.map(line => [line.priceRevision, line]))
  return !approved.length || approved.length !== snapshot.lines.length || snapshot.lines.some(l => {
    const current = l.price_revision && byPrice.get(l.price_revision)
    return !current || !current.current || current.quantityUnit !== priceUnit(l) ||
      (l.spec_revision != null && current.specRevision !== l.spec_revision) ||
      current.quantity !== l.quantity || current.unitJpy !== l.unit_jpy || current.netJpy !== l.net_jpy
  })
}

export function invoiceDraftTotals(lines: InvoiceDraftLine[], taxRate: number) {
  if (!lines.length || !validTax(taxRate)) return null
  let subtotal = 0
  for (const line of lines) {
    if (line.current === false || line.quantityUnit === null || !validQuantity(line.quantity) ||
      !positiveAmount(line.unitJpy) || !positiveAmount(line.netJpy)) return null
    subtotal += line.netJpy
  }
  const total = Math.ceil(subtotal * (1 + taxRate / 100) - 1e-9)
  return { subtotal, total, tax: total - subtotal }
}

// create_order_agreement は承認済みの全行を一緒に請求する。不備のある行を除いた合計は表示しない。
export function hasInvoiceAmounts(quotes: {
  current?: boolean; status: string | null; quantity?: number | null; selling_price_jpy: number | null; total_billing_jpy: number | null
}[]) {
  const approved = quotes.filter(q => q.status === 'approved')
  return approved.length > 0 && approved.every(q =>
    q.current !== false && validQuantity(q.quantity) && positiveAmount(q.selling_price_jpy) && positiveAmount(q.total_billing_jpy))
}

export function invoiceLineIssues(lines: InvoiceDraftLine[]) {
  return lines.flatMap((line, i) => {
    const fields = [
      line.current === false && '現行の仕様・見積条件を再確認',
      line.quantityUnit === null && '数量単位',
      !validQuantity(line.quantity) && '数量',
      !positiveAmount(line.unitJpy) && '単価',
      !positiveAmount(line.netJpy) && '税別金額',
    ].filter(Boolean)
    return fields.length ? [`${i + 1}行目 ${invoiceName(line.name, line.variantName)}（${fields.join('・')}）`] : []
  })
}
