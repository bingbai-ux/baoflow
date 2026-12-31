// One synthetic product. The optional estimate, a historical invoice and a
// separate lot exercise deliberately use different periods and evidence.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import supply from '../src/lib/product/catalog.ts'
import checkout from '../src/lib/commerce/checkout.ts'
import warehouse from '../src/lib/finance/warehouse.ts'
import lots from '../src/lib/finance/lots.ts'
import standard from './fixtures/standard-cup.ts'
import factory from './fixtures/product-reply.ts'
import archive from './fixtures/finance-warehouse.ts'
import accounts from './fixtures/finance.ts'
import stock from './fixtures/finance-lots.ts'
import storage from './fixtures/commerce-storage.ts'

async function currentOffer(){
  const {source}=factory.cupReplyExample
  const offer=await supply.cupReader(source).offer(standard.buyer,source.product)
  assert.deepEqual(offer,standard.cupOffer)
  assert.ok(!JSON.stringify(offer).includes(source.supply.factoryId))
  return offer
}

test('same 50 cartons, distinct capacity tariffs, neither is a warehouse invoice',async()=>{
  const offer=await currentOffer()
  const {terms,statement,bill}=archive
  const actual=warehouse.reviewWarehouseBill(accounts.officer,offer,terms,statement,bill)
  assert.deepEqual([actual.units,actual.cartons,actual.fees.total],[90,2,407])
  assert.equal(Math.ceil(actual.units/offer.packing.unitsPerCarton),1)
  for(const [basis,storageFees,payable] of [
    ['m3',[1746,1153,600],140908],
    ['pallet',[2700,1800,900],143000],
  ]){
    const shop={...storage.storageShop(basis),offer}
    const line=checkout.selectLine(shop,5000,'monthly-3')
    assert.equal(line.state,'line')
    const {estimate}=line.fees
    assert.equal(estimate.kind,'estimate')
    assert.equal(estimate.basis,basis)
    assert.deepEqual([line.totals.cartons,line.totals.kg,line.totals.cubicMetres],[50,69,0.87285])
    // 4 lengthwise x 3 across x 2 layers. A position occupies 0.99 m²,
    // independent of the 0.017457 m³ of contents in each packed carton.
    assert.equal(estimate.cartonsPerPosition,24)
    assert.deepEqual(estimate.months.map(v=>[v.opening,v.released,v.remaining,v.positions,v.floorM2]),
      [[50,17,33,3,2.97],[33,17,16,2,1.98],[16,16,0,1,.99]])
    assert.deepEqual(estimate.months.map(v=>v.storage),storageFees)
    assert.equal(line.fees.storage,storageFees.reduce((a,b)=>a+b))
    const summary=checkout.reviewCart(shop,[line],'transfer')
    assert.equal(summary.state,'summary')
    assert.equal(summary.total,payable)
    const other={...offer,packing:{...offer.packing,grossGrams:offer.packing.grossGrams+1}}
    assert.equal(checkout.selectLine({...shop,offer:other},5000,'monthly-3').state,'quote')
    assert.throws(()=>warehouse.reviewWarehouseBill(accounts.officer,other,terms,statement,bill))
    assert.throws(()=>warehouse.reviewWarehouseBill(accounts.officer,offer,terms,{...statement,
      contractRevision:shop.storage.revision,countedCartons:line.totals.cartons},bill))
    assert.deepEqual(warehouse.reviewWarehouseBill(accounts.officer,offer,terms,statement,bill),actual)
  }
})

test('item total cannot replace a missing lot record or be counted as consumption',async()=>{
  const offer=await currentOffer()
  const {lotA,lotB,lotExample}=stock
  const lotsAtWarehouse=lotExample('two')
  const read=(key,source=lotsAtWarehouse)=>lots.reviewStockLot(standard.buyer,offer,key,()=>source)
  const a=read(lotA),b=read(lotB)
  assert.deepEqual([a.status,a.onHand,a.reserved,a.available,a.consumed],['reviewed',30,20,10,null])
  assert.deepEqual([b.status,b.onHand,b.reserved,b.available,b.consumed],['reviewed',70,0,70,null])
  assert.equal(a.onHand+b.onHand,lotsAtWarehouse.balance.stock.quantity_on_hand)
  for(const key of ['clientId','sku','locationId','packingRevision','lotId']){
    const result=read({...lotA,[key]:'different'})
    assert.deepEqual([result.status,result.available,result.consumed],['held',null,null])
  }
  const unknown=read(lotA,{...lotsAtWarehouse,report:null})
  assert.deepEqual([unknown.status,unknown.available,unknown.consumed],['held',null,null])
  const past=read(lotA,lotExample('one'))
  assert.deepEqual([past.onHand,past.available,past.consumed],[90,70,null])
  assert.equal(past.onHand,archive.statement.closingUnits)
  assert.deepEqual(read(lotA),a)
})
