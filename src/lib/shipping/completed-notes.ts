import type { FactoryOrderRow } from '@/lib/actions/factory-orders'

type One<T> = T | T[] | null
export type DeliveryNoteRow = {
  id: string
  deal_id: string
  order_id: string
  client_id: string
  quantity: number
  fulfillment_loads: One<{shipping_ref: string}>
  shipment_delivery_documents: One<{
    id: string; document_number: string; client: string; plan: string; units: string; qty: string; ref: string
  }>
}
export type CompletedNote = {
  id: string; number: string; reference: string; order: string; quantity: number; unit: string
}

const one = <T>(value: One<T>) => Array.isArray(value) ? value.length === 1 ? value[0] : null : value

/** Staff shortcut only. A current order, all of its plans and the issued
 * copies must agree. Never guess a PDF from the deal status or newest row. */
export function completedNotes(
  deal: string, customer: string | null, orders: Pick<FactoryOrderRow,'id'|'deal_id'|'quantity'|'snapshot'|'status'>[],
  rows: DeliveryNoteRow[],
): CompletedNote[] | null {
  if (!customer || !rows.length || !orders.length || new Set(orders.map(o=>o.id)).size!==orders.length) return null
  const byId = new Map(orders.map(o=>[o.id,o]))
  const totals = new Map<string,number>()
  const notes: CompletedNote[] = []
  const plans = new Set<string>()
  const documents = new Set<string>()
  for (const row of rows) {
    const order = byId.get(row.order_id)
    const load = one(row.fulfillment_loads)
    const doc = one(row.shipment_delivery_documents)
    if (!order || order.deal_id !== deal || order.status !== 'ordered' || !order.snapshot.spec_revision ||
        row.deal_id !== deal || row.client_id !== customer || !row.id || plans.has(row.id) ||
        !Number.isSafeInteger(row.quantity) || row.quantity<=0 ||
        !load?.shipping_ref?.trim() || !doc?.document_number?.trim() || !doc.id || documents.has(doc.id) ||
        doc.client !== customer || doc.plan !== row.id || doc.ref !== load.shipping_ref ||
        doc.qty !== String(row.quantity) || !doc.units || doc.units !== order.snapshot.quantity_unit) return null
    totals.set(order.id,(totals.get(order.id) || 0)+row.quantity)
    plans.add(row.id)
    documents.add(doc.id)
    notes.push({id:doc.id,number:doc.document_number,reference:load.shipping_ref,order:order.id,
      quantity:row.quantity,unit:doc.units})
  }
  return orders.every(o=>totals.get(o.id)===o.quantity) ? notes : null
}
