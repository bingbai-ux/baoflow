// 再設計 工程5: 請求書の内容の型と表示用の書式（画面・PDFの両方から使う）。

export interface InvoiceLine { name: string; quantity: number; unit_jpy: number; net_jpy: number }
export interface InvoiceSnapshot {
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

export interface InvoiceDraftLine { name: string; quantity: number; unitJpy: number; netJpy: number }

// create_order_agreement は承認済みの全行を一緒に請求する。不備のある行を除いた合計は表示しない。
const positive = (n: number) => Number.isFinite(n) && n > 0
export function hasInvoiceAmounts(quotes: {
  status: string | null; quantity?: number | null; selling_price_jpy: number | null; total_billing_jpy: number | null
}[]) {
  const approved = quotes.filter(q => q.status === 'approved')
  return approved.length > 0 && approved.every(q =>
    [q.quantity, q.selling_price_jpy, q.total_billing_jpy].every(v => positive(Number(v))))
}

export function invoiceLineIssues(lines: InvoiceDraftLine[]) {
  return lines.flatMap((line, i) => {
    const fields = [
      !positive(line.quantity) && '数量',
      !positive(line.unitJpy) && '単価',
      !positive(line.netJpy) && '税別金額',
    ].filter(Boolean)
    return fields.length ? [`${i + 1}行目 ${line.name}（${fields.join('・')}）`] : []
  })
}
