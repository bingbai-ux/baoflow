import assert from 'node:assert/strict'
import test from 'node:test'
import {prepareHistory} from './previews/hq-history-data.mjs'
import standard from './fixtures/standard-cup.ts'
import commerce from './fixtures/commerce.ts'
import cart from '../src/lib/commerce/checkout.ts'

const {order100,buyer,paperCup,priceBook,carton}=standard
const {sampleShop,sampleChoices}=commerce

test('history exports only the original selection and the fixed expiry, with fresh nested values',()=>{
  const before=structuredClone({order100,sampleChoices})
  const first=prepareHistory()
  const expected={line:{
    sku:paperCup.sku,specRevision:paperCup.specRevision,packingRevision:carton.packingRevision,
    priceRevision:priceBook.priceRevision,quantity:100,unit:'個',
    design:{sku:paperCup.sku,specRevision:paperCup.specRevision,clientId:buyer.clientId,
      id:sampleShop.design.id,revision:'D1',rights:'cleared'},
    delivery:{kind:'bulk',addressId:sampleShop.addressId},
  },expiredAt:'2027-01-05T00:00:00.000Z'}
  assert.deepEqual(first,expected)
  assert.deepEqual(JSON.parse(JSON.stringify(first)),expected)
  first.line.design.revision='D2'
  first.line.delivery.addressId='other'
  assert.deepEqual(prepareHistory(),expected)
  assert.deepEqual({order100,sampleChoices},before)
})

test('history rejects another customer, deal, agreement or version even at the same total',()=>{
  for(const patch of [{clientId:'other'},{dealId:'other'},{agreementId:'previous'},{seq:order100.seq+1}])
    assert.throws(()=>prepareHistory({...order100,...patch}),/承認済みの注文版/)
  assert.throws(()=>prepareHistory(null),/承認済みの注文版/)
})

test('the same D1 selection is valid through the last millisecond and quote-only at the deadline',()=>{
  const {line,expiredAt}=prepareHistory()
  const deadline=Date.parse(expiredAt)
  const lookup=nowMs=>{
    const choices=sampleChoices.map(shop=>({...shop,nowMs,
      offer:shop.offer.price?.priceRevision===priceBook.priceRevision
        ? {...shop.offer,price:{...shop.offer.price,expiresAt:expiredAt}}:shop.offer}))
    return cart.reselect(choices[0],line,choices)
  }
  const valid=lookup(deadline-1)
  assert.equal(valid.state,'line')
  assert.deepEqual(valid.selection,line)
  assert.equal(valid.grossJpy,2787)
  for(const at of [deadline,deadline+1]){
    const held=lookup(at)
    assert.equal(held.state,'quote')
    assert.match(held.reason,/有効な価格/)
    assert.equal('selection' in held,false)
  }
})
