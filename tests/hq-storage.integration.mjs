// One synthetic product. The optional estimate, a historical invoice and a
// separate lot exercise deliberately use different periods and evidence.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import cases from './fixtures/commerce-db.ts'
import shops from './fixtures/commerce.ts'
import drafts from '../src/lib/commerce/draft.ts'
import supply from '../src/lib/product/catalog.ts'
import checkout from '../src/lib/commerce/checkout.ts'
import period from '../src/lib/commerce/period.ts'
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

test('compare the same 10,000 cups from the published synthetic catalog and stop on any stale price',async()=>{
  const shop={...shops.sampleShop,offer:await currentOffer()}
  const select=(count,plan)=>{
    const line=checkout.selectLine(shop,count,plan)
    assert.equal(line.state,'line')
    return {selection:line.selection,stamp:line.stamp}
  }
  // Both commitments fall within the January quote. A later receipt does
  // not imply a promise to keep that price for a future reorder.
  const small=select(5000,null), first=Date.parse('2027-01-06T00:00:00Z')
  const plan={firstMonth:'2027-02',months:4,openingUnits:1200,totalUnits:10000,
    demand:[1300,4000,1200,5000],
    repeats:[
      {entry:small,orderAtMs:first,receiveMonth:'2027-02',cardDueOn:'2027-02-21'},
      {entry:small,orderAtMs:Date.parse('2027-01-25T00:00:00Z'),receiveMonth:'2027-04',cardDueOn:'2027-04-20'},
    ],
    stored:{entry:select(10000,'DEMO-3-monthly'),orderAtMs:first,payment:{kind:'card',dueOn:'2027-02-22'}},
  }
  const result=period.comparePurchases(shop,plan)
  assert.equal(result.state,'estimate')
  const {repeated,stored}=result
  assert.deepEqual([repeated.totalJpy,stored.totalJpy],[264000,255794])
  assert.deepEqual([repeated,stored].map(option=>option.rows.map(r=>r.shortage)),[[100,0,200,0],[100,600,0,0]])
  for(const option of [repeated,stored]){
    assert.equal(option.rows.reduce((a,r)=>a+r.received,0),10000)
    assert.equal(option.rows.reduce((a,r)=>a+r.paymentJpy,0),option.totalJpy)
    assert.equal(option.rows.reduce((a,r)=>a+r.consumed,0)+option.rows.at(-1).closingUnits,11200)
  }
  const later=structuredClone(plan)
  later.repeats[1].orderAtMs=Date.parse(shop.offer.price.expiresAt)
  const {source}=structuredClone(factory.cupReplyExample)
  source.price.tiers.find(t=>t.quantity===10000).grossJpy++
  const offer=await supply.cupReader(source).offer(standard.buyer,source.product)
  assert.equal(offer.price,null)
  for(const held of [period.comparePurchases(shop,later),period.comparePurchases({...shop,offer},plan)]){
    assert.equal(held.state,'quote')
    assert.ok(!('stored' in held || 'repeated' in held))
  }
})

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
    assert.equal(line.fees.monthly,storageFees.reduce((a,b)=>a+b)/3)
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

test('a direct shipment and both storage plans recheck expiry after the insert and before commit',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await cases.prepareCase(db)
  const offer=await currentOffer()
  const expires=Date.parse(offer.price.expiresAt)
  assert.ok(Number.isSafeInteger(expires))
  let count=0
  const rows=async()=>Number((await db.query('select count(*) as n from exercise_review')).rows[0].n)
  for(const kind of ['direct','m3','pallet']){
    const direct=kind==='direct'
    const shop={...(direct?shops.sampleShop:storage.storageShop(kind)),offer}
    // The two reference tariffs normally illustrate alternatives for the
    // same delivery plan. Give each a distinct plan in this shared case.
    if(!direct){
      shop.storage.planId='monthly-3-'+kind
      shop.plans[0].planId=shop.storage.planId
    }
    const item=checkout.selectLine(shop,direct?100:5000,direct?null:shop.storage.planId)
    assert.equal(item.state,'line')
    const summary=checkout.reviewCart(shop,[item],'transfer')
    assert.equal(summary.state,'summary')
    const review=checkout.confirmCheckout(shop,[item],'transfer',summary.stamp,randomUUID())
    assert.equal(review.state,'review')
    const intent={...review.intent,dealId:cases.caseId}
    const args=[intent,{payment:'transfer',fingerprint:await drafts.reviewFingerprint(summary)}]
    let at=expires-1,advance=true,writes=0
    // Observe a real insert on this connection. Advance only the recipient
    // clock after the insert, leaving the displayed catalog and request intact.
    const connection={transaction:run=>db.transaction(tx=>run({
      query:async (sql,values)=>{
        const result=await tx.query(sql,values)
        if(sql.startsWith('insert into exercise_review')){
          writes++
          if(advance)at=expires
        }
        return result
      },
    }))}
    const receiver=cases.caseReceiver(connection,{catalog:()=>[structuredClone(shop)],factoryNow:()=>at})
    const invalid=await receiver.accept(...args)
    assert.deepEqual([invalid.state,writes,await rows(),await receiver.status(intent.requestId)],
      ['quote',1,count,null],kind)
    // A separate synthetic replay just before the deadline. Rejected writes
    // must not consume the receipt ID, or turn draft recovery into an order.
    advance=false
    at=expires-1
    const accepted=await receiver.accept(...args)
    assert.equal(accepted.state,'review',kind)
    assert.deepEqual(await receiver.accept(...args),accepted)
    count++
    assert.deepEqual([writes,await rows()],[2,count])
    const duplicate=await receiver.accept({...intent,requestId:randomUUID()},args[1])
    assert.equal(duplicate.state,'blocked')
    at=expires
    assert.equal((await receiver.accept(...args)).state,'quote')
    assert.deepEqual(await receiver.status(intent.requestId),accepted)
    assert.deepEqual([writes,await rows()],[2,count])
  }
})
