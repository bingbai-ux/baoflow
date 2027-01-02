import assert from 'node:assert/strict'
import { test } from 'node:test'
import { comparePeriod, selectLine, type Shop } from '../src/lib/commerce/checkout'
import { comparePurchases, type PurchasePeriod } from '../src/lib/commerce/period'
import { sampleChoices, sampleShop } from './fixtures/commerce'
import { storageShop } from './fixtures/commerce-storage'
import { priceBook } from './fixtures/standard-cup'

// A separate synthetic offer covers both order instants. Do not carry the
// January-only prices in the original fixture into future months by default.
function exercise(basis?: 'm3' | 'pallet'): Shop {
  const base = basis ? storageShop(basis) : sampleShop
  const priceRevision = 'period-quote'
  const price = {...priceBook,priceRevision,expiresAt:'2027-04-01T00:00:00+09:00',
    basis:{kind:'synthetic' as const,reference:'Synthetic repeated order comparison'},
    tiers:priceBook.tiers.map((row,i)=>({...row,priceRevision,quoteId:'period-'+i}))}
  return {...base,offer:{...base.offer,price},deliveryPriceRevision:priceRevision,financing:null,
    ...(base.storage ? {storage:{...base.storage,priceRevision,allocatedPositions:[5,3,2]}} : {})}
}
function entry(shop: Shop, quantity: number, plan: string | null) {
  const line = selectLine(shop,quantity,plan)
  assert.equal(line.state,'line')
  return {selection:line.selection,stamp:line.stamp}
}
const first = Date.parse('2027-01-06T12:00:00+09:00')
const later = Date.parse('2027-03-26T12:00:00+09:00')
function schedule(shop: Shop) {
  const small = entry(shop,5000,null)
  const large = entry(shop,10000,shop.storage?.planId ?? 'DEMO-3-monthly')
  return {
    firstMonth:'2027-02',months:4,openingUnits:1200,totalUnits:10000,demand:[1300,4000,1200,5000],
    repeats:[
      {entry:small,orderAtMs:first,receiveMonth:'2027-02',cardDueOn:'2027-02-21'},
      {entry:small,orderAtMs:later,receiveMonth:'2027-04',cardDueOn:'2027-04-20'},
    ],
    stored:{entry:large,orderAtMs:first,payment:{kind:'card',dueOn:'2027-02-22'}},
  } satisfies PurchasePeriod
}
const shop = exercise()
const plan = schedule(shop)
function held(input: PurchasePeriod, source = shop) {
  const result = comparePurchases(source,input)
  assert.equal(result.state,'quote')
  assert.ok(result.reason)
  assert.ok(!('stored' in result || 'repeated' in result))
  return result.reason
}

test('10,000 units over four months: arrivals cannot erase a shortage, storage is not a second payment',()=>{
  const before = structuredClone({shop,plan})
  const result = comparePurchases(shop,plan)
  assert.deepEqual({shop,plan},before)
  assert.equal(result.state,'estimate')
  const {repeated,stored} = result
  const balances = (v:typeof stored)=>v.rows.map(m=>[m.received,m.consumed,m.shortage,m.closingUnits,m.warehouseUnits])
  assert.deepEqual(balances(repeated),[
    [5000,1200,100,5000,0],[0,4000,0,1000,0],[5000,1000,200,5000,0],[0,5000,0,0,0],
  ])
  assert.deepEqual(balances(stored),[
    [3400,1200,100,3400,6600],[3300,3400,600,3300,3300],[3300,1200,0,5400,0],[0,5000,0,400,0],
  ])
  for (const v of [repeated,stored]) {
    assert.equal(v.firstShortageMonth,'2027-02')
    assert.equal(v.rows.reduce((s,m)=>s+m.received,0),10000)
    assert.equal(v.rows.reduce((s,m)=>s+m.paymentJpy,0),v.totalJpy)
    assert.equal(v.goodsJpy + v.servicesJpy + v.financingJpy,v.totalJpy)
  }
  assert.deepEqual(repeated.rows.map(m=>m.paymentJpy),[132000,0,132000,0])
  assert.deepEqual(stored.rows.map(m=>m.paymentJpy),[255794,0,0,0])
  assert.deepEqual(stored.rows.map(m=>m.openingCartons),[100,66,33,0])
  assert.deepEqual(stored.rows.map(m=>m.storageNetJpy),[6000,3960,1980,0])
  assert.deepEqual([repeated.totalJpy,repeated.effectiveUnitJpy,repeated.includedTaxJpy],[264000,26.4,24000])
  assert.deepEqual([stored.goodsJpy,stored.servicesJpy,stored.includedTaxJpy,stored.totalJpy,stored.effectiveUnitJpy],
    [236500,19294,23254,255794,25.5794])
  assert.doesNotMatch(JSON.stringify(result),/DEMO|selection|stamp|clientId|actorId|allocationId|factoryId/)
})

test('scheduled card day and two instalments are independent of three warehouse months and four demand months',()=>{
  const financing = {clientId:shop.scope.clientId,reference:'split-example',expiresAt:'2027-01-10T00:00:00Z',
    selections:[plan.stored.entry.selection],principal:255794,fee:1001,
    dueDates:['2027-02-10','2027-05-25'],instalments:[130000,126795]}
  const split = {...plan,stored:{...plan.stored,payment:{kind:'split' as const}}}
  const result = comparePurchases({...shop,financing},split)
  assert.equal(result.state,'estimate')
  assert.deepEqual(result.stored.rows.map(m=>m.paymentJpy),[130000,0,0,126795])
  assert.deepEqual(result.stored.rows[3].payments,[{on:'2027-05-25',jpy:126795}])
  assert.equal(result.stored.totalJpy,256795)
  assert.equal(result.stored.financingJpy,1001)
  held(split)
  for (const expiresAt of ['2027-01-10T00:00:00+23:59','2027-01-10T24:00:00Z','2027-02-30T00:00:00Z'])
    assert.match(held(split,{...shop,financing:{...financing,expiresAt}}),/分割見積の有効期限/)
  for (const patch of [{fee:null},{fee:1000},{dueDates:undefined},{dueDates:['2027-02-10','2027-06-10']},
    {dueDates:['2027-02-10','2027-02-10']},{clientId:'other'},{selections:[plan.repeats[0].entry.selection]},
    {expiresAt:new Date(first).toISOString()}])
    held(split,{...shop,financing:{...financing,...patch}})
})

test('two independent invoices round tax separately, not once on the combined subtotal',()=>{
  const prices = shop.offer.price!
  const tiers = prices.tiers.map(row=>row.quantity === 5000 ?
    {...row,unitJpy:24.0002,netJpy:120001,grossJpy:132002} : row)
  const source = {...shop,rates:{...shop.rates,perDelivery:801},offer:{...shop.offer,price:{...prices,tiers}}}
  const result = comparePurchases(source,schedule(source))
  assert.equal(result.state,'estimate')
  assert.deepEqual([result.repeated.includedTaxJpy,result.repeated.totalJpy],[24002,264004])
  assert.deepEqual([result.stored.includedTaxJpy,result.stored.totalJpy],[23254,255797])
  const wrong = {...source,offer:{...source.offer,price:{...prices,tiers:
    tiers.map(row=>row.quantity === 5000 ? {...row,grossJpy:132001} : row)}}}
  held(schedule(wrong),wrong)
})

test('全拠点の任意使用量 | 数量比較と同じ累計を使い、小口と保管の出庫・料金を需要で置き換えない',()=>{
  const source = exercise('m3')
  const {demand,...period} = schedule(source)
  const manual = comparePurchases(source,{...period,demand})
  assert.equal(manual.state,'estimate')
  assert.ok(!('forecast' in manual))
  for (const usage of [{text:'80.01',period:'day'},{text:'2400.3',period:'month'}] as const) {
    const selected = comparePeriod(source,usage,{length:period.months,period:'month'},
      {planId:source.storage!.planId,payment:'card'})
    assert.equal(selected.state,'candidate')
    assert.equal(selected.required,9602)
    assert.deepEqual(selected.line.selection,period.stored.entry.selection)
    const result = comparePurchases(source,{...period,usage})
    assert.equal(result.state,'estimate')
    assert.deepEqual(result.forecast,{source:'declared-estimate',scope:'all-sites',daysPerMonth:30,required:selected.required})
    for (const kind of ['stored','repeated'] as const) {
      assert.deepEqual(result[kind].rows.map(row=>row.demand),[2401,2400,2400,2401])
      assert.deepEqual([result[kind].rows[0].consumed,result[kind].rows[0].shortage],[1200,1201])
      assert.deepEqual(result[kind].rows.map(row=>row.received),manual[kind].rows.map(row=>row.received))
      assert.equal(result[kind].totalJpy,manual[kind].totalJpy)
    }
    assert.equal(result.stored.totalJpy,selected.total)
    assert.deepEqual(result.stored.rows.map(row=>row.storageNetJpy),[3492,2305,1153,0])
    assert.doesNotMatch(JSON.stringify(result),/80\.01|2400\.3|consentId|evidenceId/)
  }
  const tiny = comparePurchases(source,{...period,usage:{period:'month',text:'0.25'}})
  assert.equal(tiny.state,'estimate')
  assert.deepEqual(tiny.stored.rows.map(row=>row.demand),[1,0,0,0])
  for (const text of ['','0','-1'])
    assert.equal(comparePurchases(source,{...period,usage:{period:'day',text}}).state,'quote')
  const mixed = {...period,demand,usage:{period:'day' as const,text:'80.01'}}
  assert.equal(comparePurchases(source,mixed).state,'quote')
})

test('explicit monthly capacity contracts retain tax rounding and reject other periods or stale space',()=>{
  for (const basis of ['m3','pallet'] as const) {
    const source = exercise(basis)
    const input = schedule(source)
    const result = comparePurchases(source,input)
    assert.equal(result.state,'estimate')
    assert.deepEqual(result.stored.rows.map(m=>m.storageNetJpy),basis==='m3' ? [3492,2305,1153,0] : [4500,2700,1800,0])
    assert.equal(result.stored.totalJpy,basis==='m3' ? 250305 : 252560)
    held({...input,firstMonth:'2027-01'},source)
    for (const patch of [{allocatedPositions:[4,3,2]},{unitJpy:null},{priceRevision:'changed'},
      {clientId:'other'},{validFromMs:first},{validUntilMs:Date.parse('2027-04-30T23:59:59+09:00')}])
      held(input,{...source,storage:{...source.storage!,...patch} as NonNullable<Shop['storage']>})
  }
})

test('a corrupt deadline on the reloaded price book holds a previously valid comparison',()=>{
  // Never require the catalog to issue new lines for an invalid price.
  const saved = schedule(shop)
  assert.equal(comparePurchases(shop,saved).state,'estimate')
  for (const expiresAt of ['','2027-02-31T00:00:00Z','2027-04-01T24:00:00Z','2027-04-01T12:60:00Z',
    '2027-04-01T12:00:60Z','2027-04-01','2027-04-01T00:00:00','2027-04-01T00:00:00+23:59',
    '2027-04-01T00:00:00-14:01','2027-04-01T00:00:00+14:01','2027-04-01T00:00:00+09:60']) {
    const changed = {...shop,offer:{...shop.offer,price:{...shop.offer.price!,expiresAt}}}
    assert.match(held(saved,changed),/価格の有効期限/)
  }
})

test('a second order at a real deadline expires, one millisecond earlier remains valid across offsets',()=>{
  for (const expiresAt of ['2027-03-26T12:00:00+09:00','2027-03-26T03:00:00.000Z',
    '2027-03-26T03:00:00+00:00','2027-03-26T17:00:00+14:00','2027-03-25T13:00:00-14:00']) {
    assert.equal(Date.parse(expiresAt),later)
    const source = {...shop,offer:{...shop.offer,price:{...shop.offer.price!,expiresAt}}}
    const saved = schedule(source)
    const [a,b] = saved.repeats
    const before = {...saved,repeats:[a,{...b,orderAtMs:later-1}]}
    assert.equal(comparePurchases(source,before).state,'estimate')
    held(saved,source)
  }
})

test('unavailable prices, invoice tax, old artwork or a changed company stop both alternatives',()=>{
  held(schedule(sampleShop),sampleShop)
  for (const source of [{...shop,invoiceTaxPercent:null},{...shop,invoiceTaxPercent:8},
    {...shop,scope:{...shop.scope,clientId:'other'}},{...shop,design:sampleChoices[1].design},
    {...shop,deliveryPriceRevision:'changed'},{...shop,rates:{...shop.rates,direct:null}},
    {...shop,rates:{...shop.rates,perDelivery:null}},{...shop,nowMs:first+1}]) held(plan,source)
  for (const replacement of [plan.stored.entry,entryForOtherClient(),entry(sampleChoices[3],5000,null)]) {
    held({...plan,repeats:[{...plan.repeats[0],entry:replacement},plan.repeats[1]]})
  }
  function entryForOtherClient(){
    const {selection,stamp} = plan.repeats[0].entry
    return {stamp,selection:{...selection,design:{...selection.design!,clientId:'other'}}}
  }
})

test('duplicate, incomplete, overflow and unmatched quantity assumptions are never filled in',()=>{
  const [a,b] = plan.repeats
  for (const patch of [{months:2},{totalUnits:9999},{openingUnits:-1},{openingUnits:Number.MAX_SAFE_INTEGER},
    {demand:[5000,5000]},{demand:[100,0,100,100]},{demand:[100,0.2,100,100]},
    {demand:Array<number>(4)},{demand:[100,100,100,Number.MAX_SAFE_INTEGER]},{firstMonth:'2027-13'},
    {repeats:[a]},{repeats:[a,a]},{repeats:[b,a]},{repeats:[a,{...b,receiveMonth:a.receiveMonth}]},
    {repeats:[a,{...b,orderAtMs:first}]},{repeats:[a,{...b,receiveMonth:'2027-01'}]},
    {repeats:[a,{...b,entry:entry(shop,100,null)}]},
    {repeats:[a,{...b,cardDueOn:'2027-02-28'}]},{repeats:[a,{...b,cardDueOn:'2027-06-01'}]},
    {stored:{...plan.stored,entry:entry(shop,10000,'DEMO-3-last')}}])
    held({...plan,...patch})
  const partial = {...shop,offer:{...shop.offer,packing:{...shop.offer.packing!,unitsPerCarton:120}}}
  held(schedule(partial),partial)
  for (const dueOn of ['','2027-02-29','2027-01-05','2027-06-01'])
    held({...plan,stored:{...plan.stored,payment:{kind:'card',dueOn}}})
})
