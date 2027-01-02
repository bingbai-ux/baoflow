import { isDeepStrictEqual } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isInventoryInteger } from '../utils/inventory-validation'

export type PartialInboundInput = {
  request_key: string
  client_id: string
  deal_id: string
  purchase_order_id: string
  lines: [{
    item_id: string | null
    item_name: string
    quantity_unit: '個'
    expected_quantity: number
    expected_cartons: 1
  }]
  partial: {
    version: 1
    quality: string
    agreement_id: string
    price_revision: string
    direct: number
    booked: number
    approved: number
    origin_line?: string
  }
}

type Selection = Readonly<{
  actorId: string
  clientId: string
  dealId: string
  orderId: string
  requestKey: string
  input: unknown
  stopped: AbortSignal
  stillSelected?: () => boolean
  rebuild: () => Promise<unknown>
  readSubmittedInboundReceipt: (db: SupabaseClient, dealId: string, orderId: string, input: PartialInboundInput) => Promise<unknown>
}>

const held = Object.freeze({ state: 'held', canResend: false } as const)
const uuid = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v)
const record = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype

function exact(row: Record<string, unknown>, keys: string[]) {
  return Reflect.ownKeys(row).length === keys.length && keys.every(k => Object.hasOwn(row, k))
}

function valid(input: unknown): input is PartialInboundInput {
  if (!record(input) || !exact(input, ['request_key','client_id','deal_id','purchase_order_id','lines','partial'])) return false
  const { lines, partial: p } = input
  if (!Array.isArray(lines) || lines.length !== 1 || Reflect.ownKeys(lines).length !== 2 ||
      !record(lines[0]) || !record(p)) return false
  const line = lines[0]
  const keys = ['version','quality','agreement_id','price_revision','direct','booked','approved']
  if (!exact(line, ['item_id','item_name','quantity_unit','expected_quantity','expected_cartons']) ||
      !exact(p, p.booked === 0 ? keys : [...keys, 'origin_line'])) return false
  return [input.request_key,input.client_id,input.deal_id,input.purchase_order_id,p.agreement_id,p.price_revision].every(uuid) &&
    p.version === 1 && typeof p.quality === 'string' && /^[0-9a-f]{64}$/.test(p.quality) &&
    typeof line.item_name === 'string' && !!line.item_name && line.item_name.trim() === line.item_name &&
    line.quantity_unit === '個' && line.expected_cartons === 1 && isInventoryInteger(line.expected_quantity, 1) &&
    isInventoryInteger(p.direct, 1) && isInventoryInteger(p.approved, 1) && isInventoryInteger(p.booked, 0) &&
    (p.booked === 0 ? line.item_id === null :
      p.booked === line.expected_quantity && uuid(p.origin_line) && uuid(line.item_id)) &&
    p.direct + p.booked + line.expected_quantity <= p.approved
}

// Server composition only. The caller retains the original key and selection
// across interruptions and resumes through lookup(), never a fresh submit().
export function bindPartialInbound(db: SupabaseClient, selection: Selection) {
  const { actorId, clientId, dealId, orderId, requestKey, stopped, rebuild, readSubmittedInboundReceipt } = selection
  let first = true
  let input: unknown
  try {
    if (valid(selection.input)) input = structuredClone(selection.input)
  } catch { return { submit: async () => held, lookup: async () => held } }

  function unchanged() {
    return actorId === selection.actorId && clientId === selection.clientId && dealId === selection.dealId &&
      orderId === selection.orderId && requestKey === selection.requestKey && stopped === selection.stopped &&
      (!selection.stillSelected || selection.stillSelected()) && isDeepStrictEqual(input, selection.input)
  }

  async function assigned(approved: number) {
    const auth = await db.auth.getUser()
    if (auth.error || auth.data.user?.id !== actorId) return false
    const profile = await db.from('profiles').select('id,role').eq('id', actorId).single()
    if (profile.error || profile.data?.id !== actorId || profile.data.role !== 'sales') return false
    const deal = await db.from('deals').select('id,client_id,sales_user_id,archived_at')
      .eq('id', dealId).single()
    if (deal.error || deal.data?.id !== dealId || deal.data.client_id !== clientId ||
        deal.data.sales_user_id !== actorId || deal.data.archived_at !== null) return false
    const storage = await db.from('clients').select('id').eq('id', clientId)
      .eq('uses_storage_service', true).contains('assigned_sales_ids', [actorId]).single()
    if (storage.error || storage.data?.id !== clientId) return false
    const order = await db.from('factory_purchase_orders').select('id,deal_id,status,quantity')
      .eq('id', orderId).eq('deal_id', dealId).single()
    return !order.error && order.data?.id === orderId && order.data.deal_id === dealId &&
      order.data.status === 'ordered' && isInventoryInteger(order.data.quantity, approved)
  }

  async function unclaimed() {
    try {
      const prior = await db.from('inbound_shipments').select('id', { count: 'exact', head: true })
        .eq('source_request_key', requestKey)
      return !prior.error && prior.count === 0
    } catch { return false }
  }

  async function perform(submit: boolean) {
    // Consume the chance to submit before any await, even for a lookup first.
    const attempt = first && submit
    first = false
    try {
      if (typeof window !== 'undefined' || !uuid(actorId) || !valid(input) || !unchanged() ||
          input.client_id !== clientId || input.deal_id !== dealId || input.purchase_order_id !== orderId ||
          input.request_key !== requestKey || !(stopped instanceof AbortSignal) ||
          typeof readSubmittedInboundReceipt !== 'function' || !await assigned(input.partial.approved)) return held
      let reported: string | undefined
      if (attempt && !stopped.aborted && await unclaimed()) {
        if (!unchanged() || stopped.aborted) return held
        const current = await rebuild()
        if (!valid(current) || !isDeepStrictEqual(current, input) || !await assigned(input.partial.approved)) return held
        // The slow comparison may have overlapped another registration.
        // Only the RPC's transaction can settle a race after this final read.
        if (await unclaimed()) {
          if (!unchanged() || stopped.aborted || !isDeepStrictEqual(current, input)) return held
          try {
            // The isolated guard assigns the number. Without it, NOT NULL
            // prevents this route from falling back to a legacy booking.
            const result = await db.rpc('create_inbound_shipment_atomic', {
              p_input: structuredClone(input), p_shipment_no: null,
            })
            if (!result.error && result.data?.success === true && uuid(result.data.shipmentId)) {
              reported = result.data.shipmentId
            }
          } catch {
            // A lost response is resolved only against the original receipt.
          }
        }
      }
      if (!unchanged()) return held
      const receipt = await readSubmittedInboundReceipt(db, dealId, orderId, structuredClone(input))
      if (!record(receipt) || receipt.state !== 'read' || receipt.original !== 'matched' ||
          receipt.canResend !== false || receipt.orderId !== orderId || !uuid(receipt.shipmentId) ||
          (reported !== undefined && receipt.shipmentId !== reported) || !uuid(receipt.lineId) ||
          receipt.lineId === input.partial.origin_line || receipt.unit !== '個' ||
          receipt.expectedQuantity !== input.lines[0].expected_quantity) return held
      const { status, receivedQuantity, shipmentId, lineId } = receipt
      if (!(status === 'in_transit' && receivedQuantity === null ||
            status === 'received' && isInventoryInteger(receivedQuantity, 0) && receivedQuantity <= input.lines[0].expected_quantity) ||
          !await assigned(input.partial.approved) || !unchanged()) return held
      return { state: 'read', original: 'matched', canResend: false, orderId, shipmentId, lineId, status,
        unit: '個', expectedQuantity: input.lines[0].expected_quantity, receivedQuantity } as const
    } catch { return held }
  }
  return { submit: () => perform(true), lookup: () => perform(false) }
}

type CartonSelection = Readonly<{
  actorId: string
  dealId: string
  company: string
  orderId: string
  agreementId: string
  quoteId: string
  requestKey: string
  quantity: number
  first: null | { shipmentId: string; lineId: string; input: PartialInboundInput }
}>

// Server only. The caller provides an explicit selection from the order desk.
// The signed-in purchase reader owns the live review (including packing and QC).
// No browser-supplied line, receipt ID generator or automatic retry lives here.
export async function preparePartialInbound<Choice extends CartonSelection>(
  db: SupabaseClient, choice: Choice, stopped: AbortSignal,
  readCarton: (client: SupabaseClient, selected: Choice) =>
    Promise<{ state: 'prepared'; input: PartialInboundInput } | { state: 'held' }>,
  readSubmittedInboundReceipt: Selection['readSubmittedInboundReceipt'],
  stillSelected: () => boolean = () => true,
) {
  try {
    if (typeof window !== 'undefined' || !(stopped instanceof AbortSignal) || stopped.aborted ||
        typeof readCarton !== 'function' || typeof readSubmittedInboundReceipt !== 'function') return held
    const snapshot = structuredClone(choice)
    const { actorId, dealId, company, orderId, agreementId, quoteId, requestKey, quantity, first } = snapshot
    if (![actorId, dealId, company, orderId, agreementId, quoteId, requestKey].every(uuid) ||
        !isInventoryInteger(quantity, 1)) return held
    if (first !== null && (!uuid(first.shipmentId) || !uuid(first.lineId) || !valid(first.input) ||
        first.input.request_key === requestKey || first.input.client_id !== company ||
        first.input.deal_id !== dealId || first.input.purchase_order_id !== orderId ||
        first.input.partial.agreement_id !== agreementId || first.input.partial.booked !== 0 ||
        first.input.lines[0].expected_quantity !== quantity)) return held
    const active = () => stillSelected() && isDeepStrictEqual(choice, snapshot)
    const current = () => !stopped.aborted && active()
    async function rebuild() {
      if (!current()) return null
      const draft = await readCarton(db, choice)
      if (!current() || draft.state !== 'prepared' || !valid(draft.input)) return null
      const { input } = draft
      if (input.request_key !== requestKey || input.client_id !== company || input.deal_id !== dealId ||
          input.purchase_order_id !== orderId || input.partial.agreement_id !== agreementId ||
          input.lines[0].expected_quantity !== quantity || input.partial.origin_line !== first?.lineId ||
          (first && input.partial.price_revision !== first.input.partial.price_revision)) return null
      return structuredClone(input)
    }
    const input = await rebuild()
    if (!input || !current()) return held
    const service = bindPartialInbound(db, { actorId, dealId, orderId, clientId: company, requestKey,
      input, stopped, rebuild, readSubmittedInboundReceipt, stillSelected: active })
    return { state: 'prepared', input, ...service } as const
  } catch { return held }
}

// Internal composition for the assigned order. Only preview is a view model.
// The receipt key and the earlier posted line belong to the server caller.
// Losing the retained first request is a hold, not permission to recreate it.
type SelectedOrder = Pick<CartonSelection, 'actorId' | 'dealId' | 'orderId' | 'requestKey' | 'first'>
type ReviewedOrder = Omit<CartonSelection, 'requestKey' | 'first'> & { view: unknown }

export async function reviewPartialInbound<Review extends ReviewedOrder>(
  db: SupabaseClient, order: SelectedOrder, stopped: AbortSignal,
  readSelection: (client: SupabaseClient, dealId: string, orderId: string) =>
    Promise<{ state: 'reviewed'; selection: Review } | { state: 'held' }>,
  readCarton: (client: SupabaseClient, choice: Review & SelectedOrder) =>
    Promise<{ state: 'prepared'; input: PartialInboundInput } | { state: 'held' }>,
  readSubmittedInboundReceipt: Selection['readSubmittedInboundReceipt'],
) {
  try {
    if (typeof window !== 'undefined' || !(stopped instanceof AbortSignal) || stopped.aborted ||
        typeof readSelection !== 'function') return held
    const original = structuredClone(order)
    const { actorId, dealId, orderId, requestKey, first } = original
    if (![actorId, dealId, orderId, requestKey].every(uuid) || !record(order) ||
        !exact(order, ['actorId','dealId','orderId','requestKey','first'])) return held
    const result = await readSelection(db, dealId, orderId)
    if (result.state !== 'reviewed' || result.selection.actorId !== actorId ||
        result.selection.dealId !== dealId || result.selection.orderId !== orderId) return held
    const snapshot = structuredClone(result.selection)
    const selected = () => isDeepStrictEqual(order, original) && isDeepStrictEqual(result.selection, snapshot)
    const ready = await preparePartialInbound(db, { ...snapshot, requestKey, first }, stopped,
      readCarton, readSubmittedInboundReceipt, selected)
    if (ready.state !== 'prepared' || stopped.aborted || !selected()) return held
    const { submit, lookup, input } = ready
    const { lines: [line], partial } = input
    const preview = Object.freeze({ orderId, itemName: line.item_name, unit: line.quantity_unit,
      quantity: line.expected_quantity, cartons: line.expected_cartons,
      approved: partial.approved, direct: partial.direct, booked: partial.booked })
    // Merely asking whether a second carton is available must not consume
    // the first submission. An explicit lookup still disables all writes.
    let matched: { shipmentId: string; lineId: string } | undefined
    async function observe(operation: typeof lookup) {
      const receipt = await operation()
      if (receipt.state === 'read') {
        if (matched && (matched.shipmentId !== receipt.shipmentId || matched.lineId !== receipt.lineId)) return held
        matched = { shipmentId: receipt.shipmentId, lineId: receipt.lineId }
      }
      return receipt
    }
    // No browser storage. This handle can supply the exact W01 to the next
    // server review only after a fresh read. The next review still verifies
    // the posting, carton count, item and original request independently.
    async function postedFirst() {
      if (!matched || first !== null || stopped.aborted || !selected()) return held
      const receipt = await observe(lookup)
      if (stopped.aborted || !selected() || receipt.state !== 'read' || receipt.status !== 'received' ||
          receipt.receivedQuantity !== line.expected_quantity) return held
      return { state: 'posted', first: { shipmentId: receipt.shipmentId,
        lineId: receipt.lineId, input: structuredClone(input) } } as const
    }
    return { state: 'reviewed', preview, submit: () => observe(submit), lookup: () => observe(lookup), postedFirst } as const
  } catch { return held }
}
