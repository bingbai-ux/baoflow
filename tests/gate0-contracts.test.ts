import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reviewTier, fitsProduct, tierFromOption, type CatalogOffer } from '../src/lib/contracts/catalog'
import { requireAgreement, taxOnSubtotal, type ApprovedOrder } from '../src/lib/contracts/operations'
import { buyer, carton, cupOffer, order100, paperCup, priceBook, exerciseNow } from './fixtures/standard-cup'

const now=Date.parse(exerciseNow)
const inspect=(offer:CatalogOffer, quantity=100)=>reviewTier(offer,buyer.clientId,quantity,now,'exercise')

test('a 100-piece offer maps its gross amount, never another tax on top',()=>{
  const reviewed=inspect(cupOffer)
  assert.equal(reviewed.state,'review')
  if (reviewed.state!=='review') throw Error('Missing tier')
  assert.equal(reviewed.tier.netJpy,2533)
  assert.equal(reviewed.tier.grossJpy,2787)
  const {invoice}=requireAgreement(order100,order100,'synthetic')
  assert.equal(invoice.total_jpy,reviewed.tier.grossJpy)
  assert.equal(invoice.tax_jpy,invoice.total_jpy-reviewed.tier.netJpy)
  assert.equal(invoice.payment_conditions.upfront_jpy,'1394')
  for(const tier of priceBook.tiers) assert.equal(inspect(cupOffer,tier.quantity).state,'review')
  assert.equal(tierFromOption({quote_id:'q',quantity:1,unit_jpy:10,net_jpy:10,tax_jpy:null}).grossJpy,null)
})
test('a missing, expired, mismatched or ambiguous price is a quotation only',()=>{
  const first=priceBook.tiers[0]
  for(const quantity of [0,1.2,101,NaN,Infinity])assert.equal(inspect(cupOffer,quantity).state,'quote')
  for(const update of [
    {clientId:'other'},{priceRevision:''},{priceRevision:'new'},{specRevision:'prior'},{packingRevision:'prior'},
    {sku:'other'},{expiresAt:exerciseNow},{expiresAt:'invalid'},{expiresAt:'2027-01-31'},
    {expiresAt:'2027-02-30T14:00:00Z'},{expiresAt:'2027-02-29T09:00:00+09:00'},
    {expiresAt:'2027-01-30T24:00:00Z'},{expiresAt:'2027-01-30 09:00:00Z'},
    {tiers:[first,first]}, {tiers:[first,{...first,quantity:40}]},
    {tiers:[{...first,grossJpy:null}]},{tiers:[{...first,grossJpy:254}]},
    {tiers:[{...first,unit:null}]},{tiers:[{...first,specRevision:'previous'}]},
    {tiers:[{...first,unitJpy:Infinity}]},{tiers:[{...first,netJpy:NaN}]},
  ])assert.equal(inspect({...cupOffer,price:{...priceBook,...update}}).state,'quote')
  assert.equal(inspect({...cupOffer,price:{...priceBook,expiresAt:'2028-02-29T00:30:00+09:00'}}).state,'review')
  assert.equal(reviewTier(cupOffer,buyer.clientId,100,now,'approved').state,'quote')
  assert.equal(inspect({...cupOffer,price:null}).state,'quote')
})
test('no factory metadata in the buyer response, no implicit packing or unit conversion',()=>{
  assert.ok(fitsProduct(paperCup,carton))
  assert.doesNotMatch(JSON.stringify(cupOffer),/factoryId|cost|storage_path/)
  for(const packing of [null,{...carton,unitsPerCarton:0},{...carton,unit:'巻' as const},
    {...carton,specRevision:'previous'},{...carton,outerMm:{...carton.outerMm,height:NaN}}])
    assert.equal(inspect({...cupOffer,packing}).state,'quote')
  for(const product of [{...paperCup,standard:false},{...paperCup,material:''},
    {...paperCup,specification:{...paperCup.specification,fields:{}}}])
    assert.equal(inspect({...cupOffer,product}).state,'quote')
})
test('a review intent cannot authorize payment and a later agreement needs a new check',()=>{
  for(const id of ['dealId','clientId','agreementId']){
    assert.throws(()=>requireAgreement(order100,{...order100,[id]:'other'},'synthetic'))
  }
  assert.throws(()=>requireAgreement(null,order100,'synthetic'))
  assert.throws(()=>requireAgreement(order100,order100,'record'))
  assert.throws(()=>requireAgreement(order100,{...order100,seq:2},'synthetic'))
  assert.throws(()=>requireAgreement({...order100,status:'cancelled'} as unknown as ApprovedOrder,order100,'synthetic'))
  const payment=order100.invoice.payment_conditions
  for(const update of [{total_jpy:2990},{tax_jpy:2787},{tax_rate:-1},
    {payment_conditions:{...payment,mode:'new'}},{payment_conditions:{...payment,upfront_jpy:'0'}},
    {payment_conditions:{...payment,shipment_required_jpy:'2787'}}]){
    assert.throws(()=>requireAgreement({...order100,invoice:{...order100.invoice,...update}},order100,'synthetic'))
  }
})

test('agreement checks tax once on the entire net amount before any settlement or attribution',()=>{
  function approval(net:number,rate:number,tax:number):ApprovedOrder {
    const total=net+tax,half=String(Math.ceil(total/2))
    return {...order100,invoice:{subtotal_jpy:net,tax_rate:rate,tax_jpy:tax,total_jpy:total,
      payment_conditions:{...order100.invoice.payment_conditions,upfront_jpy:half,shipment_required_jpy:half}}}
  }
  for(const [net,rate] of [[-1,10],[2.1,10],[100,101],[100,NaN],[Number.MAX_SAFE_INTEGER+1,0]])
    assert.throws(()=>taxOnSubtotal(net,rate))
  assert.equal(taxOnSubtotal(0,10),0)
  for(const [net,rate,tax] of [[5066,10,507],[12000,10,1200],[100,0,0],[400,8.25,33],
    [1,1e-7,1],[100000000,10,10000000],[8000000000000000,10,800000000000000]]){
    assert.equal(taxOnSubtotal(net,rate),tax)
    const order=approval(net,rate,tax)
    assert.equal(requireAgreement(order,order,'synthetic'),order)
    assert.throws(()=>requireAgreement(approval(net,rate,tax+1),order,'synthetic'),/請求明細/)
  }
})
