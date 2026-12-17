import { usdUnits, type FactoryWorkflowContext } from './types'
import type { QcContext } from './qc-types'

type PaymentStep = 'receipt' | 'transfer' | 'check'
type ProductionStep = 'cancelled' | 'reflect' | 'propose' | 'agree' | 'start' | 'started' | PaymentStep
type QcStep = 'cancelled' | 'reflect' | 'submit' | 'review' | 'revise' | 'allocate' | 'allocated' | 'remaining' | PaymentStep

// 表示用。金額の比較には台帳と同じ小数4桁を使う。保存と出荷の可否は従来通りDBが判定する。
export function factoryProgress(c: FactoryWorkflowContext) {
  const terms = c.terms.find(t => t.id === c.agreement?.terms_id)
  const credited = new Map<string, bigint>()
  let confirmed = BigInt(0)
  for (const a of c.acknowledgments) {
    const amount = usdUnits(a.amount_usd)
    confirmed += amount
    credited.set(a.report_id, (credited.get(a.report_id) ?? BigInt(0)) + amount)
  }
  const sent = c.transfers.reduce((sum, r) => sum + usdUnits(r.amount_usd), BigInt(0))
  const pending = c.transfers.flatMap(r => {
    const remaining = usdUnits(r.amount_usd) - (credited.get(r.id) ?? BigInt(0))
    return remaining > 0 ? [{ ...r, remaining }] : []
  })
  const canStart = !!terms && confirmed >= usdUnits(terms.upfront_usd)
  const transferOutstanding = !!terms && sent < usdUnits(terms.total_usd)
  const agreedOn = c.agreement?.approved_at.slice(0, 10)
  const lastReceipt = c.acknowledgments.reduce((last, a) => a.received_on > last ? a.received_on : last, '')
  const receiptIsLatest = !!lastReceipt && !!agreedOn && lastReceipt >= agreedOn
  const earliestStart = receiptIsLatest ? lastReceipt : agreedOn
  const reflected = ['in_production', 'shipped', 'delivered'].includes(c.deal_status)
  const payment: PaymentStep = pending.length ? 'receipt' : transferOutstanding ? 'transfer' : 'check'
  function next(): ProductionStep {
    if (c.order.status !== 'ordered') return 'cancelled'
    if (!c.agreement) return c.terms.length ? 'agree' : 'propose'
    if (!terms || !agreedOn) return 'check'
    if (c.production) return !reflected && c.actor_role === 'staff' ? 'reflect' : 'started'
    return canStart ? 'start' : payment
  }
  return {
    terms, confirmed, sent, pending, canStart, transferOutstanding, earliestStart, receiptIsLatest,
    reflected, payment, next: next(),
  } as const
}

export function qcProgress(c: FactoryWorkflowContext, qc: QcContext) {
  const progress = factoryProgress(c)
  const latest = qc.submissions[0]
  const review = qc.reviews.find(r => r.submission_id === latest?.id)
  const approved = qc.approved_quantity ?? (review?.decision === 'approved' ? latest.quantity : 0)
  const reserved = qc.reserved_quantity ?? 0
  function next(): QcStep {
    if (progress.next === 'cancelled' || progress.next === 'check') return progress.next
    if (progress.next === 'reflect') return 'reflect'
    // 部分承認の残数は、次の提出版への承認を意味しない。
    if (!latest) return 'submit'
    if (!review) return 'review'
    if (review.decision === 'rejected') return 'revise'
    if (!qc.ship_ready) {
      if (progress.terms?.balance_due === 'before_shipment' && progress.confirmed < usdUnits(progress.terms.total_usd)) {
        return progress.payment
      }
      return 'check'
    }
    if (reserved > approved || approved > c.order.quantity || !approved) return 'check'
    if (reserved < approved) return 'allocate'
    return approved < c.order.quantity ? 'remaining' : 'allocated'
  }
  return { next: next(), latest, review, approved, reserved }
}
