import assert from 'node:assert/strict'
import test from 'node:test'
import {confirmedReorderLine,type ReorderRecords} from '../src/lib/commerce/confirmed-line'
import {readConfirmedReorderPair} from '../src/lib/commerce/confirmed-reorders'
import {buyer,order100,paperCup,priceBook} from './fixtures/standard-cup'
import {confirmedReorderExample,originalLine,saved} from './fixtures/commerce-confirmed-reorders'

const {expected,id,revision,purchaseId,factoryId,variantId,tier,option}=originalLine
const {invoice}=order100
const read=(rows:ReorderRecords)=>confirmedReorderLine(buyer,expected,'synthetic',rows)
test('confirmed history takes one chosen option, not an equal amount or a sum of choices',()=>{
  const rows=saved(),before=structuredClone(rows)
  const line=read(rows)
  assert.deepEqual(line,{order:order100,tier,revision,productId:paperCup.catalogId,
    variantId,purchaseId,factoryId,offeredUntil:priceBook.expiresAt,agreementUntil:rows.agreement.expires_at})
  assert.deepEqual(rows,before)
  assert.ok(!JSON.stringify(line).includes('staff-only'))
  rows.offer.expires_at='2020-02-29T00:00:00Z'
  assert.equal(read(rows).offeredUntil,rows.offer.expires_at,'carry the past deadline; never mint a new one')
  rows.agreement.snapshot.payment_conditions.upfront_jpy='1'
  assert.equal(line.order.invoice.payment_conditions.upfront_jpy,'1394')
  assert.throws(()=>read(rows))
})
test('archived, incomplete, cancelled or cross-company and cross-case records do not authorize a history line',()=>{
  const rows=saved()
  assert.throws(()=>confirmedReorderLine({...buyer,clientId:id(218)},expected,'synthetic',rows))
  for(const change of [
    {clientId:id(218)}, {dealId:id(222)}, {seq:2}, {round:2}, {offerId:id(223)}, {agreementId:id(224)},
  ])assert.throws(()=>confirmedReorderLine(buyer,{...expected,...change},'synthetic',rows))
  for(const key of ['agreement','offer','quote','purchase'] as const){
    const other=saved()
    other[key].deal_id=id(218)
    assert.throws(()=>read(other))
    const cancelled=saved()
    cancelled[key].status='cancelled'
    assert.throws(()=>read(cancelled))
  }
  rows.deal.archived_at='2027-01-08T00:00:00Z'
  assert.throws(()=>read(rows))
  rows.deal.archived_at=null
  rows.deal.simple_status='quoting'
  assert.throws(()=>read(rows))
})
test('do not infer a signed line from an equal total, duplicate, changed packing source or missing version',()=>{
  const changes:((r:ReturnType<typeof saved>)=>void)[]=[
    r=>r.offer.choices=[id(215)],
    r=>r.offer.choices.push(id(215)),
    r=>r.offer.snapshot.items[0].options.push(option),
    r=>r.offer.snapshot.items[0].options[1].unit_jpy++,
    r=>r.offer.snapshot.items[0].options[1].spec_revision=null,
    r=>r.offer.snapshot.items[0].options[1].tax_jpy=invoice.tax_jpy,
    r=>r.offer.snapshot.tax_rate++,
    r=>r.agreement.snapshot.lines[0].price_revision=id(220),
    r=>r.agreement.snapshot.lines[0].quantity_unit='枚',
    r=>r.agreement.snapshot.lines.push(r.agreement.snapshot.lines[0]),
    r=>r.agreement.snapshot.revision=id(222),
    r=>r.offer.expires_at='2027-02-29T00:00:00Z',
    r=>r.agreement.expires_at='2027-01-01',
    r=>r.quote.variant_id=id(217),
    r=>r.quote.price_revision=id(218),
    r=>r.quote.selling_price_jpy++,
    r=>{
      // A rounded display value is not the unrounded Phase 1 quote.
      r.quote.selling_price_jpy=25.3
      r.offer.snapshot.items[0].options[1].unit_jpy=25.3
      r.agreement.snapshot.lines[0].unit_jpy=25.3
    },
    r=>{
      r.quote.selling_price_jpy=100
      r.offer.snapshot.items[0].options[1].unit_jpy=100
      r.agreement.snapshot.lines[0].unit_jpy=100
    },
    r=>r.purchase.factory_id=id(218),
    r=>r.purchase.source_quote_id=id(215),
    r=>r.purchase.snapshot.agreement_revision=id(217),
    r=>r.purchase.snapshot.quantity_unit='枚',
    r=>r.purchase.snapshot.quantity++,
    r=>r.variant.spec_revision=id(219),
  ]
  for(const [i,change] of changes.entries()){
    const rows=saved()
    change(rows)
    assert.throws(()=>read(rows),/照合/,'mismatch '+i)
  }
})

test('本人の再注文は別々に確定した2つの単一明細と自力注文の対応が揃うときだけ返す',async()=>{
  const {first,second,next,recorded,repeat,control,source,read}=confirmedReorderExample()
  control.assigned=false
  assert.equal(await read(),null)
  control.assigned=true
  const joined=await read()
  assert.ok(joined)
  assert.deepEqual([joined.initial.ref,joined.initial.from,joined.repeat.ref,joined.repeat.from],[first,null,second,first])
  assert.deepEqual(joined.repeat.line,{quote_id:id(236),price_revision:id(243),spec_revision:paperCup.specRevision,
    quantity:100,quantity_unit:'個',unit_jpy:25.33,net_jpy:2533})
  assert.doesNotMatch(JSON.stringify(joined),/factory|staff-only|packing|notes|address|purchaseId/)
  assert.equal(await readConfirmedReorderPair({...buyer,clientId:id(245)},second,source),null)
  control.approvedBy=id(239)
  assert.equal(await read(),null)
  control.approvedBy=buyer.actorId
  recorded.buyer.actorId=id(240)
  assert.equal(await read(),null)
  recorded.buyer.actorId=buyer.actorId
  Object.assign(recorded.from,second)
  assert.equal(await read(),null)
  Object.assign(recorded.from,first)
  repeat.product.sku=repeat.line.sku='OTHER'
  assert.equal(await read(),null)
  repeat.product.sku=repeat.line.sku=paperCup.sku
  next.agreement.status='sent'
  assert.equal(await read(),null)
  next.agreement.status='agreed'
  control.withdraw=true
  assert.equal(await read(),null)
  assert.ok(joined.initial.invalidated.aborted&&joined.repeat.invalidated.aborted)
})
