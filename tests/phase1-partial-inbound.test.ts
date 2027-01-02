import assert from 'node:assert/strict'
import test from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { bindPartialInbound, preparePartialInbound, reviewPartialInbound, type PartialInboundInput } from '../src/lib/actions/partial-inbound'

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const scope = { actorId: id(1), clientId: id(2), dealId: id(3), orderId: id(4), requestKey: id(5) }
const first: PartialInboundInput = {
  request_key: scope.requestKey, deal_id: scope.dealId, client_id: scope.clientId, purchase_order_id: scope.orderId,
  lines: [{ item_id: null, item_name: '紙カップ', quantity_unit: '個', expected_quantity: 20, expected_cartons: 1 }],
  partial: { version: 1, quality: 'a'.repeat(64), agreement_id: id(6), price_revision: id(7),
    direct: 60, booked: 0, approved: 100 },
}
const saved = { state: 'read', original: 'matched', canResend: false, orderId: scope.orderId,
  shipmentId: id(8), lineId: id(9), status: 'in_transit', unit: '個', expectedQuantity: 20, receivedQuantity: null }
const held = { state: 'held', canResend: false }

function fixture(input: unknown = structuredClone(first), requestKey = scope.requestKey) {
  const stop = new AbortController()
  const state = { count: 0 as number | null, user: scope.actorId, sales: scope.actorId, client: scope.clientId,
    storage: true, role: 'sales', orderStatus: 'ordered', response: 'success', receipt: saved as unknown,
    beforeWrite: () => {}, duringRead: () => {}, rebuilt: structuredClone(input), rebuilds: 0 }
  const writes: unknown[] = [], reads: unknown[] = []
  const db = {
    auth: { getUser: async () => ({ data: { user: { id: state.user } } }) },
    from(table: string) {
      const rows: Record<string, unknown> = {
        clients: state.storage ? { id: scope.clientId } : null,
        profiles: { id: scope.actorId, role: state.role },
        deals: { id: scope.dealId, client_id: state.client, sales_user_id: state.sales, archived_at: null },
        factory_purchase_orders: { id: scope.orderId, deal_id: scope.dealId, status: state.orderStatus, quantity: 100 },
      }
      const query = {
        select() { return query },
        contains(key: string, value: string[]) {
          assert.equal(table, 'clients')
          assert.equal(key, 'assigned_sales_ids')
          assert.deepEqual(value, [scope.actorId])
          return query
        },
        eq(key: string, value: string) {
          if (table !== 'inbound_shipments') return query
          assert.equal(key, 'source_request_key')
          assert.equal(value, requestKey)
          return { count: state.count }
        },
        async single() { return { data: rows[table] } },
      }
      return query
    },
    async rpc(name: string, args: object) {
      writes.push({ name, args })
      if (state.response === 'lost') throw Error('interrupted')
      if (state.response === 'missing') return { error: { code: '23502' }, data: null }
      return { data: { success: true, shipmentId: saved.shipmentId } }
    },
  } as unknown as SupabaseClient
  const binding = bindPartialInbound(db, {
    ...scope, requestKey, input, stopped: stop.signal,
    async rebuild() { state.rebuilds++; state.beforeWrite(); return state.rebuilt },
    async readSubmittedInboundReceipt(client, dealId, orderId, body) {
      assert.equal(client, db)
      reads.push({ dealId, orderId, body })
      state.duringRead()
      return state.receipt
    },
  })
  return { ...binding, db, state, stop, writes, reads }
}

test('初回と実入庫後の次便は選択した1箱を各1回だけ申請、元の受付で確認', async () => {
  const next = structuredClone(first)
  next.request_key = id(14)
  next.partial.booked = 20
  next.partial.origin_line = id(10)
  next.lines[0].item_id = id(11)
  for (const input of [first, next]) {
    const f = fixture(input, input.request_key)
    f.state.receipt = { ...saved, privateDetail: 'not returned' }
    assert.deepEqual(await f.submit(), saved)
    assert.deepEqual(f.writes, [{ name: 'create_inbound_shipment_atomic', args: { p_input: input, p_shipment_no: null } }])
    assert.deepEqual(f.reads, [{ dealId: scope.dealId, orderId: scope.orderId, body: input }])
    assert.equal(f.state.rebuilds, 1)
  }
})

test('既受付・明示照会・不明な受付件数からは新しい予定を登録しない', async () => {
  for (const count of [1, null, 0]) {
    const f = fixture()
    f.state.count = count
    assert.deepEqual(await (count === 0 ? f.lookup() : f.submit()), saved)
    f.state.receipt = held
    assert.deepEqual(await f.submit(), held)
    assert.equal(f.writes.length, 0)
    assert.equal(f.state.rebuilds, 0)
  }
  const concurrent = fixture()
  concurrent.state.beforeWrite = () => { concurrent.state.count = 1 }
  assert.deepEqual(await concurrent.submit(), saved)
  assert.equal(concurrent.writes.length, 0)
})

test('応答断・SQL未装着・受付不一致では保存を推測せず、再送もしない', async () => {
  for (const response of ['lost','missing','success']) {
    const f = fixture()
    f.state.response = response
    f.state.receipt = response === 'success' ? { ...saved, shipmentId: id(12) } : held
    assert.deepEqual(await f.submit(), held)
    assert.equal(f.reads.length, 1)
    f.state.receipt = { ...saved, status: 'cancelled' }
    assert.deepEqual(await f.submit(), held)
    assert.equal(f.writes.length, 1)
  }
  const f = fixture()
  f.state.response = 'lost'
  assert.deepEqual(await f.submit(), saved)
  assert.equal(f.writes.length, 1)
})

test('担当変更・停止・旧版・別会社・取消済み発注は登録不可、読取中の交代も保留', async () => {
  for (const change of [{ user: id(13) }, { sales: id(13) }, { role: 'admin' }, { storage: false }, { client: id(13) },
    { orderStatus: 'cancelled' }, { rebuilt: { ...first, partial: { ...first.partial, quality: 'b'.repeat(64) } } }]) {
    const f = fixture()
    f.state.beforeWrite = () => Object.assign(f.state, change)
    assert.deepEqual(await f.submit(), held)
    assert.equal(f.writes.length, 0)
  }
  const f = fixture()
  f.state.beforeWrite = () => f.stop.abort()
  assert.deepEqual(await f.submit(), held)
  assert.equal(f.writes.length, 0)
  f.state.duringRead = () => { f.state.sales = id(13) }
  assert.deepEqual(await f.lookup(), held)
})

test('旧入力・別受付・余分な日付・元品目なし・検品残12への20個指定を保留', async () => {
  for (const change of [{ partial: undefined }, { request_key: id(99) }, { shipped_on: null },
    { lines: [{ ...first.lines[0], expected_cartons: 2 }] }, { partial: { ...first.partial, origin_line: null } },
    { partial: { ...first.partial, booked: 20, origin_line: id(10) } },
    { partial: { ...first.partial, booked: 20, origin_line: id(10), approved: 92 },
      lines: [{ ...first.lines[0], item_id: id(11) }] }]) {
    const f = fixture({ ...first, ...change })
    assert.deepEqual(await f.submit(), held)
    assert.equal(f.reads.length + f.writes.length, 0)
  }
})

test('担当発注を1回選ぶと最新の1箱だけを準備。中断・対象変更・確認不能で再入力や新規登録は起こさない', async () => {
  for (const reason of ['valid','changed','stopped','unconfirmed','other line','prior'] as const) {
    const f = fixture()
    const choice = { actorId: scope.actorId, company: scope.clientId, dealId: scope.dealId,
      orderId: scope.orderId, agreementId: id(6), quoteId: id(15), requestKey: scope.requestKey, quantity: 20,
      first: null, view: { selected: id(15) } }
    let checks = 0
    if (reason === 'prior') f.state.count = 1
    const candidate = await preparePartialInbound(f.db, choice, f.stop.signal, async (db, selected) => {
      assert.equal(db, f.db)
      assert.equal(selected.view.selected, selected.quoteId)
      checks++
      if (reason === 'unconfirmed') return { state: 'held' }
      const input = structuredClone(first)
      if (reason === 'other line') input.lines[0].expected_quantity = 10
      return { state: 'prepared', input }
    }, async () => f.state.receipt)
    if (reason === 'other line' || reason === 'unconfirmed') {
      assert.deepEqual(candidate, held)
      assert.equal(f.writes.length, 0)
      continue
    }
    assert.equal(candidate.state, 'prepared')
    assert.deepEqual(candidate.input, first)
    if (reason === 'stopped') f.stop.abort()
    if (reason === 'changed') choice.view.selected = id(16)
    if (reason === 'changed' || reason === 'stopped') f.state.receipt = held
    const receipt = await candidate.submit()
    assert.deepEqual(receipt, f.state.receipt)
    assert.equal(checks, reason === 'valid' ? 2 : 1)
    assert.deepEqual(await candidate.lookup(), receipt)
    assert.equal(f.writes.length, reason === 'valid' ? 1 : 0)
  }
})

test('同じ発注から1箱を表示。営業の入力原文を出さず、入庫後だけ次の準備に渡す', async () => {
  for (const step of ['post','switch','stale','other','short'] as const) {
    const f = fixture()
    const order = { actorId: scope.actorId, dealId: scope.dealId, orderId: scope.orderId,
      requestKey: scope.requestKey, first: null }
    const selection = { actorId: step === 'other' ? id(40) : scope.actorId, company: scope.clientId,
      dealId: scope.dealId, orderId: scope.orderId, quoteId: id(15), agreementId: id(6),
      quantity: 20, view: { revision: 5 } }
    const review = await reviewPartialInbound(f.db, order, f.stop.signal,
      async () => ({ state: 'reviewed', selection } as const),
      async (_, choice) => choice.view.revision === 5 && choice.requestKey === first.request_key
        ? { state: 'prepared', input: structuredClone(first) } as const : { state: 'held' } as const,
      async () => f.state.receipt)
    assert.equal(f.writes.length, 0)
    if (step === 'other') {
      assert.deepEqual(review, held)
      continue
    }
    assert.equal(review.state, 'reviewed')
    assert.deepEqual(review.preview, { orderId: order.orderId, itemName: '紙カップ', unit: '個',
      quantity: 20, cartons: 1, approved: 100, direct: 60, booked: 0 })
    assert.deepEqual(JSON.parse(JSON.stringify(review)), { state: 'reviewed', preview: review.preview })
    if (step === 'switch' || step === 'stale') {
      if (step === 'switch') order.orderId = id(20)
      else selection.view.revision++
      assert.deepEqual(await review.submit(), held)
      assert.equal(f.writes.length, 0)
      continue
    }
    assert.deepEqual(await review.postedFirst(), held)
    assert.equal(f.reads.length, 0)
    assert.deepEqual(await review.submit(), saved)
    assert.deepEqual(await review.postedFirst(), held)
    f.state.receipt = { ...saved, status: 'received', receivedQuantity: step === 'short' ? 19 : 20 }
    assert.deepEqual(await review.postedFirst(), step === 'short' ? held : {
      state: 'posted', first: { shipmentId: saved.shipmentId, lineId: saved.lineId, input: first } })
    assert.equal(f.writes.length, 1)
  }
})
