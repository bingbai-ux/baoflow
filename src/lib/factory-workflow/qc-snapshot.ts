import type { QcContext } from './qc-types'

// These three histories are append-only. The authenticated post-write
// snapshot can reach the browser before an older route refresh finishes.
// Use route data again once it has caught up (payment and reservations may
// have changed without another QC write). Never carry it across orders.
export function visibleQc(order: string, server: QcContext, saved: { order: string; qc: QcContext } | null) {
  if (!saved || saved.order !== order) return server
  const after = saved.qc
  if (server.submissions.length > after.submissions.length || server.reviews.length > after.reviews.length) return server
  if (server.submissions.length < after.submissions.length || server.reviews.length < after.reviews.length ||
    server.assets.length < after.assets.length) return after
  return server
}

export function confirmedQc(context: QcContext | null, result: Record<string,unknown>) {
  if (!context) return null
  if (typeof result.asset_id === 'string' && context.assets.some(row => row.id === result.asset_id)) return context
  if (typeof result.submission_id === 'string' && context.submissions.some(row => row.id === result.submission_id)) return context
  if (typeof result.review_id === 'string' && context.reviews.some(row =>
    row.id === result.review_id && row.decision === result.decision)) return context
  return null
}
