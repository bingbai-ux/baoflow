import { isDeepStrictEqual } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ShipmentCommand, StaffOrder } from './model'

const uuid = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
const held = { outcome: 'held' } as const
type Saved = { outcome: 'saved'; planId?: string }

// Only release creates a plan. For an existing plan the RPC normally echoes
// just the request ID. An explicit plan in the response must agree.
export function savedResponse(command: ShipmentCommand, result: unknown): Saved | null {
  if (!result || typeof result !== 'object' || !('id' in result) || result.id !== command.id) return null
  const returned = 'plan_id' in result ? result.plan_id : undefined
  const selected = command.input.plan_id
  if (command.op === 'release') {
    return selected === undefined && uuid(returned) ? { outcome: 'saved', planId: returned } : null
  }
  if (command.op === 'food' || command.op === 'lot') {
    return selected === undefined && returned === undefined ? { outcome: 'saved' } : null
  }
  if (!uuid(selected) || (returned !== undefined && returned !== selected)) return null
  return { outcome: 'saved', planId: selected }
}

// Confirm the edition named by the receipt. An existing record conveys
// no new authority to ship, issue a document or change an assignment.
function visibleRecord(order: StaffOrder, command: ShipmentCommand, saved: Saved, result: Record<string, unknown>) {
  const { id, input } = command
  const nextEdition = (revision: unknown) => typeof input.expected_revision === 'number' &&
    Number.isSafeInteger(input.expected_revision) && revision === input.expected_revision + 1
  if (command.op === 'food') return order.food?.id === id && nextEdition(order.food.revision)
  if (command.op === 'lot') return order.lots.some(lot => lot.id === id)
  const matches = order.plans.filter(plan => plan.id === saved.planId)
  if (matches.length !== 1) return false
  const plan = matches[0]
  switch (command.op) {
    case 'release':
    case 'reconfirm':
      return plan.clearance_id === id && nextEdition(plan.revision) && plan.label_id === input.label_id &&
        (command.op === 'reconfirm' || plan.lot_id === input.lot_id)
    case 'assign':
      return uuid(result.leg_id) && plan.legs.some(leg => leg.id === result.leg_id && leg.live && !leg.revoked)
    case 'revoke':
      return uuid(input.leg_id) && plan.legs.some(leg => leg.id === input.leg_id && leg.revoked)
    case 'document':
      return result.document_id === id && plan.document?.id === id
    case 'advance_shipped':
      return result.deal_status === 'shipped'
    case 'advance_delivered':
      return result.deal_status === 'delivered'
    default:
      return false
  }
}

// Use the signed-in session for both the existing staff projection and the
// immutable, creator-only request row. Never call the write RPC to find it.
export async function lookupStaffReceipt(db: SupabaseClient, command: ShipmentCommand): Promise<Saved | typeof held> {
  if (typeof window !== 'undefined' || !command || !uuid(command.id) || !uuid(command.orderId) ||
      command.input?.confirmed !== true || !uuid(command.input.spec_revision) ||
      command.op === 'report' || command.op === 'inspect') return held
  const original = structuredClone(command)
  const { orderId, id, op, input } = original
  const start = await db.auth.getUser()
  const actor = start.data.user?.id
  if (start.error || !uuid(actor)) return held

  async function visibleOrder(): Promise<StaffOrder | null> {
    const { data, error } = await db.rpc('fulfillment_context_v1', {
      p_deal_id: null, p_order_id: orderId, p_cursor: null,
    })
    const order = data?.order
    if (error || data?.actor !== 'staff' || order?.id !== orderId || !uuid(order.deal_id) ||
        order.spec_revision !== input.spec_revision || order.unit !== input.unit ||
        !['個','巻','m','kg'].includes(order.unit) || !Array.isArray(order.plans)) return null
    return order
  }

  const before = await visibleOrder()
  if (!before) return held
  const { data, error } = await db.from('fulfillment_requests')
    .select('id,order_id,created_by,operation,payload,result')
    .eq('id', id).eq('order_id', orderId).eq('created_by', actor).eq('operation', op).single()
  if (error || data?.id !== id || data.order_id !== orderId || data.created_by !== actor ||
      data.operation !== op || !isDeepStrictEqual(data.payload, input)) return held
  const saved = savedResponse(original, data.result)
  if (!saved || !visibleRecord(before, original, saved, data.result)) return held
  const after = await visibleOrder()
  if (!after || after.deal_id !== before.deal_id || !visibleRecord(after, original, saved, data.result)) return held
  if (saved.planId) {
    // Even where the operation itself does not carry a clearance revision,
    // the selected plan must not change edition while we read its receipt.
    const first = before.plans.find(plan => plan.id === saved.planId)
    const last = after.plans.find(plan => plan.id === saved.planId)
    if (!first || !last || !uuid(first.clearance_id) || !Number.isSafeInteger(first.revision) ||
        first.clearance_id !== last.clearance_id || first.revision !== last.revision) return held
  }
  const end = await db.auth.getUser()
  return !end.error && end.data.user?.id === actor && isDeepStrictEqual(original, command) ? saved : held
}
