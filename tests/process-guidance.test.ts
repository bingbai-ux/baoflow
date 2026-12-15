import test from 'node:test'
import assert from 'node:assert/strict'
import { caseAction } from '../src/lib/deals/case-workspace'
import { deliveryOutlook, needsScheduleReview, shipBy, type DeliveryFacts } from '../src/lib/process/delivery'
import { hasInvoiceAmounts, invoiceLineIssues } from '../src/lib/process/invoice-format'
import { isComplete, nextWork, partnerTask, rfqProgress, type Progress, type RfqEvidence } from '../src/lib/process/work'
import { calcLine } from '../src/components/process/price-offer-panel'

const delivery = (facts: DeliveryFacts, target: string | null = '2027-01-10', today = '2026-12-20') =>
  deliveryOutlook(facts, target, today)

test('製造予定・発送記録・到着実績の順に根拠を更新し、希望納期とは別に扱う', () => {
  const plan = { dueOn: '2026-12-31', transitDays: 8, inspectionRequired: true, inspectionDays: 3 }
  const first = delivery(plan)
  assert.equal(first.date, '2027-01-08')
  assert.match(first.basis, /完成予定日.*輸送 8日.*検査日数は発送後/)
  assert.equal(first.excludesInspection,true)
  assert.equal(first.difference, 2)
  assert.equal(first.comparison, '希望より2日早い')
  const shipped = { ...plan, shippedOn: '2027-01-02' }
  const second = delivery(shipped, '2027-01-10', '2027-01-03')
  assert.equal(second.date, '2027-01-13')
  assert.equal(second.comparison, '希望より3日遅い')
  assert.match(second.basis, /発送日.*食品検査 3日/)
  const arrived = { ...shipped, arrivedOn:'2027-01-10', arrived:true }
  const third = delivery(arrived, '2027-01-10', '2027-01-15')
  assert.equal(third.kind, 'actual')
  assert.equal(third.comparison, '希望日どおり')
  assert.match(third.basis, /受領確認中/)
  assert.equal(delivery({ ...arrived, complete:true }).date, '2027-01-10')
  assert.match(delivery({ ...arrived, complete:true }).basis, /受領済み/)
})

test('日程の根拠が欠けている場合、希望納期や日数ゼロで見込みを補わない', () => {
  for (const facts of [
    {}, { transitDays:2 }, { dueOn:'2026-12-30' }, { dueOn:'2026-02-30', transitDays:1 },
    { dueOn:'2026-12-30', transitDays:-1 }, { dueOn:'2026-12-30', transitDays:366 },
    { dueOn:'2026-12-30', transitDays:2.5 }, { dueOn:'2026-12-30', transitDays:0, shipped:true },
    { shippedOn:'2026-12-20', transitDays:1, inspectionRequired:true },
    { shippedOn:'2026-12-20', transitDays:1, inspectionDays:-1 },
    { arrived:true, shippedOn:'2026-12-20', transitDays:12 }, { complete:true },
  ]) {
    const r = delivery(facts)
    assert.equal(r.kind, 'missing', JSON.stringify(facts))
    assert.equal(r.date, null)
    assert.ok(r.basis)
  }
  const zero = delivery({shippedOn:'2026-12-20',transitDays:0,inspectionRequired:true,inspectionDays:0}, null)
  assert.equal(zero.date, '2026-12-20')
  assert.equal(zero.difference, null)
  assert.equal(zero.comparison, '')
})

test('期限を過ぎた古い計画は予定どおりと表示しない。うるう日と当日到着に対応', () => {
  assert.equal(delivery({dueOn:'2026-12-19',transitDays:20}).kind, 'stale')
  assert.equal(delivery({shippedOn:'2026-12-15',transitDays:4}).comparison, '日程を再確認')
  assert.equal(delivery({shippedOn:'2026-12-19',transitDays:1}).kind, 'estimate')
  assert.equal(delivery({dueOn:'2028-02-28',transitDays:1},null).date, '2028-02-29')
})

test('日程要確認は予測の遅れと古い日程だけ。未定や、遅れて到着した実績は対象外', () => {
  const planned = { dueOn:'2027-01-01',transitDays:10 }
  assert.equal(needsScheduleReview(delivery(planned)),true)
  assert.equal(needsScheduleReview(delivery({ ...planned, transitDays:9 })),false)
  assert.equal(needsScheduleReview(delivery({ ...planned, shippedOn:'2026-12-30',inspectionDays:3 })),true)
  assert.equal(needsScheduleReview(delivery({ dueOn:'2026-12-19',transitDays:5 },null)),true)
  assert.equal(needsScheduleReview(delivery({transitDays:10})),false)
  assert.equal(needsScheduleReview(delivery(planned,null)),false)
  assert.equal(needsScheduleReview(delivery({ ...planned,arrivedOn:'2027-01-17' },'2027-01-10','2027-01-18')),false)
})

const evidence = { products:1, variants:1, rfqs:0, pricedQuotes:0, approvedQuotes:0, missingAmounts:0, quotationDocs:0, invoiceDocs:0 }
const choose = (facts: Progress, rfqs = 0) => nextWork('quoting', caseAction('quoting', { ...evidence, rfqs }), facts)
const when = '2026-12-17T00:01:00Z'
const invite = (mail: string | null, shared: string | null = when, responded: string | null = null) =>
  ({ invitation_sent_at: shared, responded_at: responded, rfq_email_receipts: mail ? { status:mail } : null })
const request = (invites:RfqEvidence['rfq_factory_invitations'], status='sent') =>
  ({ id:'rfq', status, rfq_factory_invitations:invites })

test('工場への依頼作成と送信の記録と工場回答を分ける。未確認の相手が混じる場合は運営が照合する', () => {
  assert.equal(rfqProgress([]), 'none')
  assert.equal(rfqProgress([request([])]), 'verify')
  assert.equal(rfqProgress([request([invite(null,null)])]), 'verify')
  assert.equal(rfqProgress([request([invite('accepted'),invite('unknown')])]), 'verify')
  assert.equal(rfqProgress([request([invite('rejected')])]), 'verify')
  assert.equal(rfqProgress([request([invite('accepted')])]), 'waiting')
  assert.equal(rfqProgress([request([invite(null,null,when)])]), 'review')
  assert.equal(rfqProgress([request([], 'closed')]), 'review')
  assert.equal(choose({rfq:'verify'},1).party, 'us')
  assert.equal(choose({rfq:'waiting'},1).party, 'factory')
  assert.equal(choose({rfq:'review'},1).party, 'us')
})

test('顧客への各依頼で、送信不明・期限切れのリンクを顧客の作業と決めつけない', () => {
  for (const field of ['confirmation','offer','invoice','receipt'] as const) {
    const status = field === 'confirmation' ? 'pending' : 'sent'
    for (const sendStatus of [null,'unknown','rejected']) {
      assert.equal(choose({[field]:{status,sendStatus}}).party,'us')
    }
    const expired = choose({[field]:{status,sendStatus:'accepted',expired:true}})
    assert.equal(expired.party,'us')
    assert.match(expired.reason,/期限/)
    const accepted = choose({[field]:{status,sendStatus:'accepted'}})
    assert.equal(accepted.party,'client')
    assert.ok(partnerTask(accepted.party,accepted.step,{}))
  }
})

test('配送・倉庫入庫・顧客確認・受領まで、次の担当と必要な作業を分ける', () => {
  const shipment = {shipped:true}
  assert.equal(choose(shipment).party, 'carrier')
  assert.match(partnerTask('carrier',12,shipment)!,/配送/)
  const arriving = {...shipment,inbound:{pending:1,received:0}}
  assert.equal(choose(arriving).party,'warehouse')
  assert.match(partnerTask('warehouse',12,arriving)!,/照合.*入庫/)
  const stock = {...shipment,inbound:{pending:0,received:1}}
  assert.equal(choose(stock).party,'us')
  assert.equal(isComplete('shipped',stock),false)
  const pending = {...stock,receipt:{status:'sent',sendStatus:'accepted'}}
  assert.equal(isComplete('delivered',pending),false)
  assert.equal(choose(pending).party,'client')
  assert.equal(choose({...pending,receipt:{status:'received'}}).party,'none')
  assert.match(partnerTask('factory',11,{} )!,/ラベル/)
})

test('工場単価は1個、諸費用と送料は1行。単価を丸める前の原価から利益と原価率を計算', () => {
  const d = {unit:'0.1', fees:'50', freight:'30',sell:'60'}
  assert.deepEqual(calcLine(1000,d,150,10), { costJpy:27, ratio:0.45, net:60000, taxIn:66000, profit:33000 })
  const c = calcLine(3,{unit:'0.101',fees:'0.3',freight:'0.1',sell:'45.01'},151,10)
  assert.equal(c.net,136)
  assert.equal(c.taxIn,150)
  assert.equal(c.profit,136-107)
  assert.ok(Math.abs(c.ratio! - (0.703 / 3 * 151 / 45.01)) < 1e-12)
  assert.equal(calcLine(1000,d,0,10).costJpy,null)
})

test('請求の採用見積から欠落行を特定し、正しい金額の行は変更しない', () => {
  const valid = Object.freeze({name:'平袋',quantity:1000,unitJpy:15.5,netJpy:15500})
  assert.deepEqual(invoiceLineIssues([valid]),[])
  assert.deepEqual(invoiceLineIssues([valid,{...valid,name:'ラベル',quantity:0,unitJpy:NaN},{...valid,netJpy:-1}]),
    ['2行目 ラベル（数量・単価）','3行目 平袋（税別金額）'])
})

test('一部の承認明細が不足しても発行へ誘導しない。新方式の請求書は行ごとの税込額を使わない', () => {
  const line = {status:'approved', quantity:250, selling_price_jpy:4.5, total_billing_jpy:1125}
  const work = (rows:Parameters<typeof hasInvoiceAmounts>[0]) => choose({ offer:{ status:'approved' }, hasInvoiceAmounts:hasInvoiceAmounts(rows) })
  assert.equal(work([{...line,status:'drafting'}]).label, '請求明細の不足を確認')
  for (const key of ['quantity','selling_price_jpy','total_billing_jpy']) {
    assert.equal(work([line,{...line,[key]:null}]).label, '請求明細の不足を確認')
  }
  assert.equal(work([line]).label, '請求書を発行')
})

test('希望日から輸送・検査を逆算。月末・うるう日と欠けた日数を区別', () => {
  assert.equal(shipBy('2028-03-01',1,0),'2028-02-29')
  assert.equal(shipBy('2027-01-02',3,2),'2026-12-28')
  assert.equal(shipBy('2027-01-02',0,0),'2027-01-02')
  assert.equal(shipBy('2027-01-02',3,null),null)
  assert.equal(shipBy('2027-01-02',-1,0),null)
  assert.equal(shipBy('2027-02-29',3,1),null)
})
