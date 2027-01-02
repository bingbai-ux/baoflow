import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import {
  comparePeriod, compareTier, confirmCheckout, reselect, reviewCart, selectLine, type Shop,
} from '../src/lib/commerce/checkout'
import { displayRate, quantityFor, type Usage } from '../src/lib/commerce/forecast'
import { reviewFingerprint } from '../src/lib/commerce/draft'
import { sampleChoices, sampleShop } from './fixtures/commerce'
import { caseId, caseReceiver, prepareCase } from './fixtures/commerce-db'
import { buyer, carton, cupOffer, priceBook } from './fixtures/standard-cup'

const month = {length:1,period:'month'} as const
const bulk = {planId:null,payment:'transfer'} as const
const monthly = (text:string):Usage => ({text,period:'month'})
const withMinimum = (minimumUnits:number | null):Shop => ({
  ...sampleShop, offer:{...cupOffer,price:{...priceBook,minimumUnits}},
})

test('all-site day and month projections round once, even at a one-unit boundary', () => {
  const usage = Object.freeze(monthly('200'))
  for (let i=0; i<50; i++) {
    assert.equal(displayRate(usage,'day'),'6.66666667')
    assert.equal(quantityFor(usage,3,'day'),20)
    assert.equal(displayRate(usage,'month'),'200')
    assert.equal(quantityFor(usage,360,'day'),quantityFor(usage,12,'month'))
  }
  assert.equal(quantityFor(monthly('749999983.454039'),359,'day'),8974999803)
  assert.equal(quantityFor({text:'0.1',period:'day'},10,'day'),1)
  assert.equal(quantityFor(monthly('0.000001'),1,'day'),1)
  for (const length of [0,-1,0.5,361,Infinity])
    assert.equal(comparePeriod(sampleShop,usage,{length,period:'day'},bulk).state,'invalid')
  assert.equal(comparePeriod(sampleShop,usage,{length:13,period:'month'},bulk).state,'invalid')
})

test('optional forecasts never gate a manually selected quote or confer permission to order', () => {
  for (const [text,state] of [['','empty'],['0','unknown'],['-1','invalid'],['1e5','invalid']]) {
    assert.deepEqual(comparePeriod(sampleShop,monthly(text),month,bulk),{state})
  }
  const line = selectLine(sampleShop,100,null)
  assert.equal(line.state,'line')
  const summary = reviewCart(sampleShop,[line],'transfer')
  assert.equal(summary.state,'summary')
  assert.equal(summary.total,2787)
  assert.equal(confirmCheckout(sampleShop,[line],'transfer','',randomUUID()).state,'quote')
  assert.equal(confirmCheckout(sampleShop,[line],'transfer',summary.stamp,randomUUID()).state,'review')
})

test('distinguish required units, full cartons and the smallest listed quantity above the minimum', () => {
  const daily = {text:'2.5001',period:'day'} as const
  const small = comparePeriod(sampleShop,daily,month,{...bulk,payment:'split'})
  assert.equal(small.state,'candidate')
  assert.deepEqual([small.required,small.cartonQuantity,small.line.selection.quantity,small.surplus,small.total],
    [76,100,100,24,2847])
  const shop = withMinimum(101)
  const larger = comparePeriod(shop,daily,month,bulk)
  assert.equal(larger.state,'candidate')
  assert.deepEqual([larger.required,larger.cartonQuantity,larger.line.selection.quantity,larger.surplus,larger.total],
    [76,200,5000,4924,132000])
  assert.equal(selectLine(shop,100,null).state,'quote')
  assert.equal(selectLine(shop,200,null).state,'quote')
  assert.equal(reselect(shop,small.line.selection,[shop]).state,'quote')
  const partial = comparePeriod(sampleChoices[3],daily,month,bulk)
  assert.ok(partial.state === 'quote' && 'cartonQuantity' in partial)
  assert.equal(partial.cartonQuantity,200)
  assert.match(partial.reason,/端数箱/)
  const manual = selectLine(sampleChoices[3],100,null)
  assert.equal(manual.state,'line')
  assert.deepEqual([manual.selection.quantity,manual.totals.cartons,manual.totals.kg,manual.grossJpy],[100,1,2.1,2420])
})

test('report an actual shortfall only against a usable maximum, never promote a held tier', () => {
  const high = monthly('50000.000001')
  assert.deepEqual(comparePeriod(sampleShop,high,month,bulk),
    {state:'shortage',required:50001,cartonQuantity:50100,missing:1})
  const stale:Shop[] = [
    {...sampleShop,nowMs:Date.parse(priceBook.expiresAt)},
    {...sampleShop,scope:{...buyer,clientId:randomUUID()}},
    {...sampleShop,offer:{...cupOffer,packing:null}},
    {...sampleShop,offer:{...cupOffer,packing:{...carton,packingRevision:randomUUID()}}},
    {...sampleShop,offer:{...cupOffer,price:null}},
    {...sampleShop,design:{...sampleShop.design!,rights:'pending'}},
    {...sampleShop,deliveryPriceRevision:'expired'},
    {...sampleShop,rates:{...sampleShop.rates,direct:null}},
    {...sampleShop,invoiceTaxPercent:null},
    ...[null,0,1.5,NaN,Number.MAX_SAFE_INTEGER].map(withMinimum),
  ]
  for (const shop of stale) {
    const result = comparePeriod(shop,high,month,bulk)
    assert.ok(result.state === 'quote' && result.reason && !('line' in result) && !('total' in result))
  }
  const tiers = [{...priceBook.tiers[0],grossJpy:null}, ...priceBook.tiers.slice(1)]
  const held = {...sampleShop,offer:{...cupOffer,price:{...priceBook,tiers}}}
  assert.equal(comparePeriod(held,monthly('100'),month,bulk).state,'quote')
  assert.equal(comparePeriod(sampleShop,monthly('100'),month,{...bulk,planId:'DEMO-3-monthly'}).state,'quote')
  assert.equal(comparePeriod(sampleShop,monthly('101'),month,{...bulk,payment:'split'}).state,'quote')
})

test('coverage and storage remain independent from comparison through re-selection and assigned draft receipt', async () => {
  const terms = {planId:'DEMO-3-monthly',payment:'transfer'} as const
  const shop = withMinimum(101)
  const result = comparePeriod(shop,{text:'118.75',period:'day'},{length:42,period:'day'},terms)
  assert.equal(result.state,'candidate')
  const {line} = result
  assert.deepEqual([result.required,result.cartonQuantity,line.selection.quantity,result.surplus],[4988,5000,5000,12])
  assert.ok(result.span && Math.abs(result.span.days - 5000/118.75) < 1e-10)
  assert.deepEqual(line.totals,{cartons:50,kg:69,cubicMetres:.87285})
  assert.deepEqual([line.fees.storage,line.fees.shipping,line.fees.tax,line.grossJpy,result.total],
    [5940,2400,1054,132000,143594])
  assert.equal(compareTier(shop,5000,terms).total,result.total)
  const selected = reselect(shop,line.selection,[shop])
  assert.equal(selected.state,'line')
  const summary = reviewCart(shop,[selected],terms.payment)
  assert.equal(summary.state,'summary')
  assert.equal(summary.total,result.total)
  const next = confirmCheckout(shop,[selected],terms.payment,summary.stamp,randomUUID())
  assert.equal(next.state,'review')
  const intent = {...next.intent,dealId:caseId}
  assert.deepEqual(intent.lines,[line.selection])
  assert.doesNotMatch(JSON.stringify(intent),/118\.75|4988|usage|minimum|duration|consent|gross|payment|order/i)
  const confirmation = {payment:terms.payment,fingerprint:await reviewFingerprint(summary)}
  const db = new PGlite()
  try {
    await prepareCase(db)
    const count = async () => (await db.query<{n:number}>('select count(*)::int n from exercise_review')).rows[0].n
    for (const current of [
      {...shop,nowMs:Date.parse(priceBook.expiresAt)}, {...shop,design:null},
      {...shop,rates:{...shop.rates,perDelivery:801}}, withMinimum(102), withMinimum(5001), sampleShop,
    ]) {
      const receiver = caseReceiver(db,{catalog:()=>[current]})
      assert.equal((await receiver.accept(intent,confirmation)).state,'quote')
    }
    for (const scope of [{...buyer,actorId:randomUUID()},{...buyer,clientId:randomUUID()}])
      assert.equal((await caseReceiver(db,{scope,catalog:()=>[shop]}).accept(intent,confirmation)).state,'blocked')
    assert.equal(await count(),0)
    const current = {...shop,nowMs:Date.parse(priceBook.expiresAt)-1}
    const receiver = caseReceiver(db,{catalog:()=>[current]})
    const receipt = await receiver.accept(intent,confirmation)
    assert.equal(receipt.state,'review')
    assert.deepEqual(await receiver.status(intent.requestId),receipt)
    assert.equal(await count(),1)
  } finally {
    await db.close()
  }
})
