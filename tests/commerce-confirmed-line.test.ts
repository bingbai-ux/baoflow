import assert from 'node:assert/strict'
import test from 'node:test'
import {confirmedReorderLine,type ReorderRecords} from '../src/lib/commerce/confirmed-line'
import {buyer,order100,paperCup,priceBook} from './fixtures/standard-cup'

const {clientId,dealId,offerId,agreementId,seq,round,invoice}=order100
const expected={clientId,dealId,offerId,agreementId,seq,round}
const id=(n:number)=>'10000000-0000-4000-8000-000000000'+n
const revision=id(212),purchaseId=id(214),factoryId=id(213),variantId=id(211)
const tier=priceBook.tiers[0]
const option={quote_id:tier.quoteId,unit_jpy:tier.unitJpy,quantity:tier.quantity,net_jpy:tier.netJpy,
  tax_jpy:tier.grossJpy,quantity_unit:'個',spec_revision:tier.specRevision,price_revision:tier.priceRevision}
function saved(){
  const origin={deal_id:dealId},product_id=paperCup.catalogId
  const quote={...origin,id:tier.quoteId,status:'approved',variant_id:variantId,factory_id:factoryId,
    spec_revision:paperCup.specRevision,price_revision:priceBook.priceRevision,quantity:100,quantity_unit:'個',
    selling_price_jpy:tier.unitJpy,total_billing_jpy:invoice.subtotal_jpy,total_billing_tax_jpy:invoice.total_jpy}
  const agreement={...origin,id:agreementId,seq,status:'agreed',expires_at:'2027-02-01T00:00:00Z',
    snapshot:{...invoice,revision,lines:[{quote_id:tier.quoteId,quantity:100,quantity_unit:'個',unit_jpy:tier.unitJpy,
      net_jpy:tier.netJpy,price_revision:priceBook.priceRevision}],notes:'staff-only'}}
  const offer={...origin,id:offerId,round,status:'approved',choices:[tier.quoteId],expires_at:priceBook.expiresAt,
    snapshot:{revision,round,tax_rate:invoice.tax_rate,
      items:[{product_id,options:[{...option,quote_id:id(215)},option]}]}}
  return structuredClone({
    deal:{id:dealId,client_id:clientId,simple_status:'delivered',archived_at:null as string|null},
    agreement,offer,quote,variant:{id:variantId,product_id,spec_revision:paperCup.specRevision,quantity_unit:'個'},
    purchase:{...origin,id:purchaseId,status:'ordered',factory_id:factoryId,source_quote_id:tier.quoteId,
      quantity:100,snapshot:{agreement_revision:revision,variant_id:variantId,spec_revision:paperCup.specRevision,
        quantity:100,quantity_unit:'個'}},
  } satisfies ReorderRecords)
}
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
