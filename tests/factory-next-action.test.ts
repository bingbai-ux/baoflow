import { strict as assert } from 'node:assert'
import test from 'node:test'
import { orderUnit } from '../src/lib/factory-workflow/order-unit'
import { confirmedQc, visibleQc } from '../src/lib/factory-workflow/qc-snapshot'
import { factoryProgress, qcProgress } from '../src/lib/factory-workflow/next-action'
import type { FactoryWorkflowContext } from '../src/lib/factory-workflow/types'
import type { QcContext } from '../src/lib/factory-workflow/qc-types'

test('issued weight, length and roll units follow the order through inspection without converting quantities', () => {
  assert.deepEqual(orderUnit({}), {ja:'個',zh:'件',count:'pcs',price:'pc'})
  for (const [ja,zh] of [['個','件'],['巻','卷'],['kg','kg'],['m','m']]) {
    assert.deepEqual(orderUnit({spec_revision:'A',quantity_unit:ja}), {ja,zh,count:zh,price:zh})
  }
  assert.equal(orderUnit({spec_revision:'A',quantity_unit:null}),null)
  assert.equal(orderUnit({specification:{template:'film'}}),null)
  assert.equal(orderUnit({quantity_unit:'bags'}),null)
})

function order(): FactoryWorkflowContext {
  return {
    order: {
      id:'po', order_no:'TEST', source_quote_id:'quote', deal_id:'deal', factory_id:'factory',
      quantity:100, unit_price_usd:1, factory_total_usd:'100.0000', expected_delivery_date:null,
      status:'ordered', snapshot:{}, created_at:'2026-11-01',
    },
    factory_name:'試験工場', actor_role:'factory', deal_status:'data_confirmed',
    registered_bank:{factory_id:'factory', source:'test', updated_at:'2026-11-01', data:null},
    terms:[{
      id:'current', version:2, total_usd:'100', upfront_usd:'50.0000', payment_mode:'partial_prepaid',
      balance_due:'before_shipment', lead_days:20, bank_snapshot:{data:null}, note:'',
    }],
    agreement:{terms_id:'current', approved_at:'2026-11-03T21:00:00+00:00'},
    transfers:[], acknowledgments:[], production:null,
  }
}

function accepted(): QcContext {
  return {
    assets:[], submissions:[{id:'first', version:1, quantity:40, asset_ids:[], note:'', completed_on:'2026-11-26'}],
    reviews:[{submission_id:'first', decision:'approved', note:''}], today:'2026-11-27', days_remaining:0,
    approved_quantity:40, reserved_quantity:0, ship_ready:false,
  }
}

test('前払いは営業の送金、工場の着金、実際の製造開始の順。0.0001 USDの不足も切り捨てない', () => {
  const c = order()
  assert.equal(factoryProgress(c).next, 'transfer')
  c.transfers.push({id:'r', amount_usd:'50', sent_on:'2026-11-03', reference:'a'})
  assert.equal(factoryProgress(c).next, 'receipt')
  c.acknowledgments.push({id:'a',report_id:'r',amount_usd:'49.9999',received_on:'2026-11-04',bank_reference:'a'})
  assert.equal(factoryProgress(c).next, 'receipt')
  assert.equal(factoryProgress(c).pending[0].remaining, BigInt(1))
  c.acknowledgments.push({id:'b',report_id:'r',amount_usd:'0.0001',received_on:'2026-11-06',bank_reference:'b'})
  const progress = factoryProgress(c)
  assert.equal(progress.next, 'start')
  assert.equal(progress.pending.length, 0)
  assert.equal(progress.earliestStart, '2026-11-06')
  assert.equal(progress.receiptIsLatest, true)
})

test('分割送金の着金確認は明細ごとに差し引き、全額確認済みの送金を再び候補にしない', () => {
  const c = order()
  c.transfers = ['20', '30', '50'].map((amount_usd, i) => ({
    id: 'r'+i, amount_usd, sent_on:'2026-11-03', reference:'ref'+i,
  }))
  c.acknowledgments = ['12', '7.9999', '50'].map((amount_usd, i) => ({
    id: 'a'+i, report_id:i === 2 ? 'r2' : 'r0', amount_usd, received_on:'2026-11-04', bank_reference:'bank'+i,
  }))
  const p = factoryProgress(c)
  assert.equal(p.sent, BigInt(1000000))
  assert.equal(p.confirmed, BigInt(699999))
  assert.deepEqual(p.pending.map(r => [r.id, r.remaining]), [['r0', BigInt(1)], ['r1', BigInt(300000)]])
})

test('後払いは合意日から。条件の提示・確認、合意記録の欠落、取消済みを区別する', () => {
  const c = order()
  Object.assign(c.terms[0], {payment_mode:'postpaid', upfront_usd:'0', balance_due:'after_delivery'})
  assert.equal(factoryProgress(c).next, 'start')
  assert.equal(factoryProgress(c).earliestStart, '2026-11-03')
  assert.equal(factoryProgress({...c,terms:[]}).next,'check')
  c.agreement = null
  assert.equal(factoryProgress(c).next, 'agree')
  c.terms = []
  assert.equal(factoryProgress(c).next, 'propose')
  c.order.status = 'cancelled'
  assert.equal(factoryProgress(c).next, 'cancelled')
  assert.equal(qcProgress(c, accepted()).next, 'cancelled')
})

test('承認後の残金も送金と着金を区別し、出荷できるかは保存先の判定を優先する', () => {
  const c = order()
  c.production = {started_on:'2026-11-06', expected_completion_on:'2026-11-26', note:''}
  c.actor_role = 'staff'
  const q = accepted()
  assert.equal(qcProgress(c,q).next,'reflect')
  c.deal_status = 'in_production'
  assert.equal(qcProgress(c,q).next,'transfer')
  c.transfers.push({id:'total', amount_usd:'100', sent_on:'2026-11-26', reference:'t'})
  assert.equal(qcProgress(c,q).next,'receipt')
  c.acknowledgments.push({id:'a',report_id:'total',amount_usd:'100',received_on:'2026-11-26',bank_reference:'a'})
  assert.equal(qcProgress(c,q).next,'check')
  q.ship_ready = true
  assert.equal(qcProgress(c,q).next,'allocate')
  q.reserved_quantity = 40
  assert.equal(qcProgress(c,q).next,'remaining')
  q.approved_quantity = q.reserved_quantity = 100
  assert.equal(qcProgress(c,q).next,'allocated')
})

test('40個の承認後に100個版を提出しても、審査中・修正中に全量出荷を案内しない', () => {
  const c = order()
  c.production = {started_on:'2026-11-06', expected_completion_on:'2026-11-26', note:''}
  const q = accepted()
  q.ship_ready = true
  q.submissions.unshift({...q.submissions[0],id:'second',version:2,quantity:100})
  assert.equal(qcProgress(c,q).next,'review')
  q.reviews.push({submission_id:'second',decision:'rejected',rejection_scope:'new_quantity',note:''})
  assert.equal(qcProgress(c,q).next,'revise')
  assert.equal(qcProgress(c,q).approved,40)
})

test('工場の提出とBAOの判断は読戻した同じ記録で確認。遅れた表示で再提出を促さない', () => {
  const before = {...accepted(), submissions:[], reviews:[], approved_quantity:0}
  const submitted = {...accepted(), reviews:[], approved_quantity:0}
  const judged = accepted()
  judged.reviews[0].id = 'review'
  assert.equal(confirmedQc(before,{submission_id:'first'}), null)
  assert.equal(confirmedQc(null,{submission_id:'first'}), null)
  assert.equal(confirmedQc(submitted,{submission_id:'first'}), submitted)
  assert.equal(confirmedQc(judged,{review_id:'review',decision:'rejected'}), null)
  assert.equal(confirmedQc(judged,{review_id:'review',decision:'approved'}), judged)
  assert.equal(confirmedQc(judged,{asset_id:'invalid'}), null)
  const committed = {order:'po',qc:submitted}
  assert.equal(visibleQc('po',before,committed), submitted)
  assert.equal(visibleQc('po',judged,committed), judged)
  assert.equal(visibleQc('po',submitted,{order:'po',qc:judged}), judged)
  assert.equal(visibleQc('other',before,committed), before)
  const paid = {...judged,ship_ready:true}
  assert.equal(visibleQc('po',paid,{order:'po',qc:judged}), paid)
})
