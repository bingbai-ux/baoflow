import test from 'node:test'
import assert from 'node:assert/strict'
import {
  compareTier, lineKey, priceRows, putLine, reviewCart, reviewSession, selectLine, type CartLine, type Shop,
} from '../src/lib/commerce/checkout'
import { cartonTotals, coverage, deliveryEstimate, displayRate, quantityFor, sum, usageRate } from '../src/lib/commerce/forecast'
import { buyer, carton, cupOffer, exerciseNow, factoryPacking, order100, paperCup, priceBook } from './fixtures/standard-cup'

const design = { sku: paperCup.sku, specRevision: paperCup.specRevision, id: 'art', revision: 'V1',
  clientId: buyer.clientId, rights: 'cleared' } as const
const rates = { direct: 0, inbound: 300, cartonMonth: 60, perDispatch: 300, perCarton: 20, perDelivery: 800, taxPercent: 10 }
const split = { planId: 'three', planRevision: 'R1', months: 3, dispatch: 'monthly' } as const
const last = { ...split, planId: 'late', dispatch: 'last' } as const
const shop: Shop = { scope: buyer, nowMs: Date.parse(exerciseNow), offer: cupOffer, design,
  deliveryPriceRevision: priceBook.priceRevision, rates, plans: [split,last], financing: null, addressId: 'destination', invoiceTaxPercent:order100.invoice.tax_rate }

function line(quantity = 100, plan: string | null = null, from = shop) {
  const value = selectLine(from, quantity, plan)
  if (value.state !== 'line') throw Error(value.reason)
  return value
}
function summary(cart: CartLine[], from = shop, method: 'split'|'transfer'|'card' = 'transfer') {
  const value = reviewCart(from, cart, method)
  if (value.state !== 'summary') throw Error(value.reason)
  return value
}

test('calendar days include closed days, 30-day months and reverse quantity preserve the original decimal', () => {
  const entered = { text: '100.01', period: 'month' } as const
  for (let i = 0; i < 50; i++) {
    assert.equal(displayRate(entered,'day'), '3.33366667')
    assert.equal(displayRate(entered,'month'), '100.01')
    assert.equal(quantityFor(entered,3), 301)
  }
  assert.equal(displayRate({ text:'100', period:'day' },'month'), '3000')
  assert.equal(displayRate({ text:'0.000001', period:'month' },'day'), '0.00000003')
  assert.deepEqual(coverage({ text:'100', period:'day' },3000), { days:30,months:1 })
  assert.equal(quantityFor({text:'0.1',period:'day'},1),3)
  assert.equal(quantityFor(entered,0), null)
  assert.equal(quantityFor(entered,1.5),null)
})

test('empty usage is optional, zero is unknown and malformed or unsafe decimals produce no forecast', () => {
  for (const text of ['', '  ', '0','0.0','-1','0x10','+2','1e3','NaN','Infinity','1.0000009','1,000','999999999999999999']) {
    const input = {text,period:'day'} as const
    assert.equal(usageRate(input).state, !text.trim() ? 'empty' : Number(text) === 0 ? 'unknown' : 'invalid')
    assert.equal(coverage(input, 100), null)
    assert.equal(quantityFor(input, 3), null)
  }
  assert.equal(summary([line()]).total, 2787)
})

test('factory packing is readonly, partial cartons round up, weights and m³ use all cartons', () => {
  assert.deepEqual(cartonTotals(paperCup, factoryPacking.packing, 101), { cartons:2,kg:2.76,cubicMetres:.034914 })
  assert.deepEqual(line(5000).totals, { cartons:50,kg:69,cubicMetres:.87285 })
  for (const pack of [null,{...carton,unitsPerCarton:0},{...carton,specRevision:'old'},
    {...carton,grossGrams:NaN},{...carton,basis:{kind:'pending' as const,reference:''}},
    {...carton,outerMm:{...carton.outerMm,length:Number.MAX_VALUE}}])
    assert.equal(cartonTotals(paperCup,pack,100),null)
  assert.equal(cartonTotals(paperCup,carton,1.5),null)
})

test('storage by opening cartons, split releases conserve cartons, tax is on services only', () => {
  const item = line(5000,split.planId)
  assert.deepEqual(item.fees.schedule, [
    { opening:50, released:17, storage:3000 }, { opening:33, released:17, storage:1980 }, { opening:16, released:16, storage:960 },
  ])
  assert.equal(item.fees.monthly,1980)
  assert.equal(item.fees.storage,5940)
  assert.equal(item.fees.inbound,300)
  assert.equal(item.fees.dispatch,900)
  assert.equal(item.fees.work,1000)
  assert.equal(item.fees.shipping,2400)
  assert.equal(item.fees.tax,1054)
  assert.equal(summary([item]).total,143594)
  const held = line(5000,last.planId)
  assert.deepEqual(held.fees.schedule.map(r => r.released),[0,0,50])
  assert.equal(held.fees.storage,9000)
  assert.equal(deliveryEstimate(1,split,rates),null)
  assert.equal(deliveryEstimate(50,{...last,months:0},rates),null)
  assert.equal(deliveryEstimate(4,null,{...rates,direct:101})?.tax,10)
})

test('100-piece goods retain the exact gross quote even with rounded unit display and zero shipping', () => {
  assert.deepEqual(priceRows(shop).map(r => r.quantity),[100,5000,10000,30000,50000])
  const modified = { ...shop, offer: { ...cupOffer, price: { ...priceBook, tiers:[{ ...priceBook.tiers[0], unitJpy:25.3 }] } } }
  const s = summary([line(100,null,modified)],modified)
  assert.equal(s.goods, order100.invoice.total_jpy)
  assert.equal(s.goodsTax, order100.invoice.tax_jpy)
  assert.equal(s.services, 0)
  assert.equal(s.total, 2787)
})

test('unknown, negative and overflowing charges never silently turn into zero or a payable total', () => {
  assert.equal(sum(Number.MAX_SAFE_INTEGER,1),null)
  for (const direct of [null,NaN,-1,10.5,Number.MAX_SAFE_INTEGER]) {
    const source = { ...shop,rates:{...rates,direct} }
    const item = line(100,null,source)
    const s = summary([item],source)
    assert.equal(s.total,null)
    assert.ok(s.reason)
    assert.equal(reviewSession()(source,[item],'transfer',s.stamp,'hold').state,'quote')
  }
  const unknown = deliveryEstimate(50,split,{...rates,cartonMonth:null})
  assert.equal(unknown?.monthly,null)
  assert.equal(unknown?.gross,null)
  assert.equal(deliveryEstimate(50,split,{...rates,cartonMonth:0})?.monthly,0)
})

test('another buyer’s prices are never listed and unconfirmed goods, stale prices and rights are quote only', () => {
  const other = { ...shop, scope:{...buyer,clientId:'other'} }
  assert.deepEqual(priceRows(other), [])
  const expired = { ...shop,nowMs:Date.parse(priceBook.expiresAt) }
  assert.ok(priceRows(expired).every(r => r.state === 'quote' && !('tier' in r)))
  const invalid: Shop[] = [other, expired, { ...shop, design:null }, { ...shop, addressId:'' },
    { ...shop, design:{ ...design,rights:'pending' } }, { ...shop, design:{ ...design,clientId:'foreign' } },
    { ...shop, design:{ ...design,specRevision:'old' } }, { ...shop,design:{ ...design,revision:'' } },
    { ...shop, offer:{ ...cupOffer,price:null } }, { ...shop,offer:{ ...cupOffer,packing:null } },
    { ...shop, offer:{ ...cupOffer,product:{...paperCup,standard:false} } },
    { ...shop, offer:{ ...cupOffer,product:{...paperCup,specification:{...paperCup.specification,drawing:null}} } },
    { ...shop, offer:{ ...cupOffer,price:{ ...priceBook,tiers:[...priceBook.tiers,priceBook.tiers[0]] } } },
    { ...shop, offer:{ ...cupOffer,price:{ ...priceBook,packingRevision:'old' } } },
  ]
  for (const bad of invalid) {
    assert.equal(selectLine(bad,100,null).state,'quote')
    assert.equal(reviewCart(bad,[line()],'card').state,'quote')
  }
  for (const n of [-1,0,100.1,NaN,200]) assert.equal(selectLine(shop,n,null).state,'quote')
})

test('the identity includes all revisions and receiving terms, duplicate adds and colliding edits are blocked', () => {
  const item = line(), held = line(100,last.planId)
  const { selection } = item
  for (const value of [{...selection,sku:'B'},{...selection,specRevision:'C'},{...selection,packingRevision:'C'},
    {...selection,design:{...design,id:'other'}},{...selection,design:{...design,revision:'V2'}},
    {...selection,priceRevision:'P2'},line(5000).selection,held.selection,
    {...selection,delivery:{...selection.delivery,addressId:'second'}}])
    assert.notEqual(lineKey(value),lineKey(selection))
  assert.equal(putLine([item],line()).state,'quote')
  assert.equal(putLine([item],held).state,'cart')
  assert.equal(putLine([item,held],line(),1).state,'quote')
  assert.equal(reviewCart(shop,[item,item],'transfer').state,'quote')
  assert.equal(summary([item,held]).lines.length,2)
})

test('lender schedule requires a matching selection, customer, amount, date and sum of instalments', () => {
  const item = line()
  const f = { clientId:buyer.clientId,reference:'funding',expiresAt:priceBook.expiresAt,
    selections:[item.selection],principal:2787,fee:60,instalments:[949,949,949],
    dueDates:['2027-01-25','2027-02-25','2027-03-25'] }
  const via = { ...shop,financing:f }
  assert.equal(summary([item],via,'split').total,2847)
  for(const expiresAt of ['2027-02-30T00:00:00Z','2027-02-29T00:00:00+09:00','2027-01-20T24:00:00Z']){
    const invalid={...via,financing:{...f,expiresAt}}
    const review=summary([item],invalid,'split')
    assert.equal(review.total,null,expiresAt)
    assert.equal(reviewSession()(invalid,[item],'split',review.stamp,'invalid').state,'quote')
  }
  for(const expiresAt of ['2028-02-29T00:00:00+09:00','2027-01-05T09:00:00.001+09:00']){
    assert.equal(summary([item],{...via,financing:{...f,expiresAt}},'split').total,2847)
  }
  const extended={...via,financing:{...f,expiresAt:'2027-03-01T00:00:00Z'}}
  assert.equal(reviewSession()(extended,[item],'split',summary([item],via,'split').stamp,'old').state,'quote')
  assert.equal(summary([item],via,'card').total,2787)
  assert.equal(summary([line(5000)],via,'split').total,null)
  assert.equal(summary([item],shop,'split').fee,null)
  for (const update of [{fee:null},{fee:0},{principal:100},{instalments:[949,949,948]},{clientId:'other'},
    {selections:[line(100,last.planId).selection]},{expiresAt:exerciseNow},{expiresAt:'unknown'},{reference:''},
    {dueDates:undefined},{dueDates:[]},{dueDates:['2027-01-25','2027-02-30','2027-03-25']},
    {dueDates:['2027-01-01','2027-02-25','2027-03-25']},{dueDates:['2027-01-25','2027-01-25','2027-03-25']}]) {
    const bad = { ...via,financing:{ ...f,...update } }
    const s = summary([item],bad,'split')
    assert.equal(s.fee,null)
    assert.equal(s.total,null)
    assert.equal(reviewSession()(bad,[item],'split',s.stamp,'test').state,'quote')
  }
  assert.equal(summary([item],{...via,financing:{...f,fee:0,instalments:[929,929,929]}},'split').fee,0)
})

test('changed price, packing, release, payment, address or design requires a fresh comparison and review', () => {
  const items = [line(5000,split.planId)]
  const stamp = summary(items).stamp
  const confirm = reviewSession()
  const stale: Shop[] = [
    { ...shop, design:{...design,revision:'V2'} }, { ...shop,addressId:'new' },
    { ...shop, plans:[{...split,planRevision:'R2'}] }, { ...shop,rates:{...rates,inbound:100} },
    { ...shop, offer:{...cupOffer,packing:{...carton,grossGrams:1400}} },
    { ...shop, offer:{...cupOffer,packing:{...carton,basis:{kind:'synthetic',reference:'B2'}}} },
    { ...shop, offer:{...cupOffer,price:{...priceBook,tiers:[{...priceBook.tiers[1],grossJpy:150000}]}} },
  ]
  for (const changed of stale) assert.equal(confirm(changed,items,'transfer',stamp,'request').state,'quote')
  assert.equal(confirm(shop,items,'card',stamp,'request').state,'quote')
  assert.equal(confirm(shop,[line(5000)],'transfer',stamp,'request').state,'quote')
  assert.equal(confirm(shop,items,'transfer',stamp,'request').state,'review')
})

test('compare every tier in isolation with the same packing, storage, tax and delivery calculation as the cart', () => {
  const terms = { planId: split.planId, payment: 'transfer' } as const
  const rows = priceRows(shop).map(row => compareTier(shop,row.quantity,terms))
  assert.deepEqual(rows.map(row => row.totals?.cartons),[1,50,100,300,500])
  assert.deepEqual(rows.map(row => row.changeDelivery),[true,false,false,false,false])
  assert.deepEqual(rows.map(row => row.storage),[null,5940,11940,36000,59940])
  assert.deepEqual(rows.map(row => row.total),[null,143594,255794,673860,1043394])
  for (const planId of [null, last.planId, split.planId]) {
    const result = compareTier(shop,5000,{...terms,planId})
    assert.equal(result.total,summary([line(5000,planId)]).total)
    assert.equal(result.storage,line(5000,planId).fees.storage)
  }
  assert.equal(compareTier(shop,100,{...terms,planId:last.planId}).total,4547)
  assert.equal(compareTier({...shop,rates:{ ...rates,perDelivery:null }},5000,terms).total,null)
  assert.equal(compareTier({...shop,design:null},5000,terms).total,null)
  assert.equal(compareTier(shop,5000,{ ...terms,planId:'expired' }).changeDelivery,true)
})

test('standalone lender schedule never covers a cart with other items', () => {
  const single = line()
  const source = { ...shop,financing:{ clientId:buyer.clientId,reference:'demo',expiresAt:priceBook.expiresAt,
    selections:[single.selection],principal:2787,fee:60,instalments:[949,949,949],
    dueDates:['2027-01-25','2027-02-25','2027-03-25'] } }
  const terms = { planId:null,payment:'split' } as const
  const entry = compareTier(source,100,terms)
  assert.equal(entry.total,2847)
  assert.equal(entry.fee,60)
  assert.equal(compareTier(source,5000,terms).total,null)
  assert.equal(compareTier(source,100,{...terms,planId:last.planId}).total,null)
  const combined = summary([single,line(5000,split.planId)],source,'split')
  assert.equal(combined.principal,146381)
  assert.equal(combined.fee,null)
  assert.equal(combined.total,null)
})

test('one local handoff per confirmed cart, allowlisted fields only, never authority or prices', () => {
  const raw = { ...design, factoryId:'private',url:'private' }
  const source = { ...shop,design:raw }
  const cart = [line(100,null,source),line(5000,null,source)]
  const stamp = summary(cart,source).stamp
  const confirm = reviewSession()
  const first = confirm(source,cart,'transfer',stamp,'request')
  assert.equal(first.state,'review')
  if (first.state !== 'review') throw Error('expected an intent')
  assert.deepEqual(Object.keys(first.intent).sort(), ['clientId','dealId','lines','requestId'])
  assert.equal(first.intent.dealId,null)
  assert.equal(first.intent.lines.length,2)
  assert.doesNotMatch(JSON.stringify(first.intent),/factoryId|private|gross|fee|amount|approved|payment|unitJpy|tax/i)
  assert.equal(confirm(source,cart,'transfer',stamp,'request').state,'quote')
  assert.equal(confirm(source,[...cart].reverse(),'transfer',stamp,'again').state,'quote')
  const other = [cart[0]]
  const second = summary(other,source).stamp
  assert.equal(confirm(source,other,'transfer',second,'request').state,'quote')
  assert.equal(confirm(source,other,'transfer',second,'different').state,'review')
})
