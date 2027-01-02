import assert from 'node:assert/strict'
import test from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ShipmentCommand } from '../src/lib/fulfillment/model'
import { lookupStaffReceipt, savedResponse } from '../src/lib/fulfillment/receipt'

const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const actor = uuid(1), orderId = uuid(2), id = uuid(3), planId = uuid(4), other = uuid(5)
const base = { confirmed: true, unit: '個', spec_revision: uuid(6) }
const release: ShipmentCommand = { id, orderId, op: 'release', input: {
  ...base, label_id: uuid(7), lot_id: uuid(8), expected_revision: 0,
  quantity: 20, legs: { export: { actor_id: uuid(9) } },
} }
const document: ShipmentCommand = { id, orderId, op: 'document', input: { ...base, plan_id: planId } }
const saved = { outcome: 'saved', planId }
const held = { outcome: 'held' }
const plan = { id: planId, revision: 1, clearance_id: id, label_id: uuid(7), lot_id: uuid(8),
  dispatch_ready: false, document: { id } }
const order = { id: orderId, deal_id: uuid(10), unit: base.unit, spec_revision: base.spec_revision,
  plans: [{ ...plan, id: other, clearance_id: other }, plan] }
const queue = { actor: 'staff', order }
const row = { id, order_id: orderId, created_by: actor, operation: release.op, payload: release.input,
  result: { id, plan_id: planId } }

// No network or database client. Only the two permitted reads are implemented.
function mock(options: {
  receipt?: object | null; initial?: object; final?: object; endUser?: string
} = {}) {
  const calls: string[] = []
  const filters: Record<string, string> = {}
  let auth = 0, context = 0
  const query = {
    select() { return query },
    eq(field: string, value: string) { filters[field] = value; return query },
    async single() { return { data: structuredClone(options.receipt === undefined ? row : options.receipt), error: null } },
  }
  const db = {
    auth: { async getUser() { return { data: { user: { id: auth++ ? options.endUser ?? actor : actor } } } } },
    async rpc(name: string, args: object) {
      calls.push(name)
      assert.equal(name, 'fulfillment_context_v1')
      assert.deepEqual(args, { p_order_id: orderId, p_deal_id: null, p_cursor: null })
      return { data: structuredClone((context++ ? options.final : options.initial) ?? queue), error: null }
    },
    from(table: string) {
      calls.push(table)
      assert.equal(table, 'fulfillment_requests')
      return query
    },
  } as unknown as SupabaseClient
  return { db, calls, filters }
}

test('元の出荷承認を再送せず照合。現在の出荷可否や受付の入力内容を返さない', async () => {
  const { db, calls, filters } = mock()
  assert.deepEqual(await lookupStaffReceipt(db, release), saved)
  assert.deepEqual(calls, ['fulfillment_context_v1', 'fulfillment_requests', 'fulfillment_context_v1'])
  assert.deepEqual(filters, { id, order_id: orderId, operation: 'release', created_by: actor })
  const receipt = { ...row, operation: 'document', payload: document.input, result: { id, document_id: id } }
  assert.deepEqual(await lookupStaffReceipt(mock({ receipt }).db, document), saved)
  const final = { ...queue, order: { ...order, plans: [{ ...plan, clearance_id: other, revision: 2 }] } }
  assert.deepEqual(await lookupStaffReceipt(mock({ receipt, final }).db, document), held)
})

test('作成者・受付・操作・発注・入力・結果が一致しない場合や原本欠落は保留', async () => {
  for (const change of [
    { id: other }, { created_by: other }, { order_id: other }, { operation: 'lot' },
    { payload: { ...release.input, legs: { export: { actor_id: other } } } },
    { payload: { ...release.input, extra: null } }, { result: { id: other, plan_id: planId } },
    { result: { id } }, { result: { id, plan_id: other } },
  ]) assert.deepEqual(await lookupStaffReceipt(mock({ receipt: { ...row, ...change } }).db, release), held)
  assert.deepEqual(await lookupStaffReceipt(mock({ receipt: null }).db, release), held)
})

test('外部担当は受付を読まず、本人・閲覧権限・便・版の変更も保留', async () => {
  for (const role of ['factory', 'client', 'logistics']) {
    const { db, calls } = mock({ initial: { ...queue, actor: role } })
    assert.deepEqual(await lookupStaffReceipt(db, release), held)
    assert.deepEqual(calls, ['fulfillment_context_v1'])
  }
  for (const change of [{ id: other }, { deal_id: other }, { spec_revision: other }, { unit: '巻' },
    { plans: [] }, { plans: [plan, plan] }, { plans: [{ ...plan, revision: 2 }] },
    { plans: [{ ...plan, clearance_id: other }] }]) {
    const { db } = mock({ final: { ...queue, order: { ...order, ...change } } })
    assert.deepEqual(await lookupStaffReceipt(db, release), held)
  }
  assert.deepEqual(await lookupStaffReceipt(mock({ endUser: other }).db, release), held)
  assert.deepEqual(await lookupStaffReceipt(mock({ final: { ...queue, actor: 'client' } }).db, release), held)
})

test('保存応答は選択便と照合。新規便番号の欠落・矛盾を成功にしない', () => {
  assert.deepEqual(savedResponse(release, row.result), saved)
  assert.deepEqual(savedResponse(document, { id }), saved)
  assert.deepEqual(savedResponse(document, { id, plan_id: planId }), saved)
  assert.equal(savedResponse(document, { id, plan_id: other }), null)
  assert.equal(savedResponse(document, { id: other }), null)
  assert.equal(savedResponse(release, { id }), null)
  assert.equal(savedResponse(release, { id, plan_id: 'bad' }), null)
  assert.equal(savedResponse({ ...release, op: 'lot' }, row.result), null)
})
