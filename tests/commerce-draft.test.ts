import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import type { CheckoutIntent } from '../src/lib/contracts/operations'
import type { ClientScope } from '../src/lib/contracts/work'
import { checkDraft, reviewFingerprint, type DraftContext } from '../src/lib/commerce/draft'
import { compareTier, confirmCheckout, priceRows, reviewCart, selectLine, type Shop } from '../src/lib/commerce/checkout'
import { buyer, order100, priceBook } from './fixtures/standard-cup'
import { sampleChoices, sampleShop } from './fixtures/commerce'
import { caseId, caseReceiver, prepareCase } from './fixtures/commerce-db'
import { verifyReceiptBoundaries } from './fixtures/commerce-receipt'

const context: DraftContext = {
  scope:buyer, assignment:{actorId:buyer.actorId, clientId:buyer.clientId, dealId:caseId},
  deal:{id:caseId,client_id:buyer.clientId,simple_status:'quoting',archived_at:null}, choices:sampleChoices,
}
function select(source: Shop, quantity = 100, plan: string | null = null) {
  const line = selectLine(source, quantity, plan)
  if (line.state !== 'line') throw Error(line.reason)
  return line
}
async function prepared(cart = [select(sampleShop)]) {
  const summary = reviewCart(sampleShop, cart, 'transfer', sampleChoices)
  if (summary.state !== 'summary') throw Error(summary.reason)
  const proposed = confirmCheckout(sampleShop, cart, 'transfer', summary.stamp, randomUUID(), sampleChoices)
  if (proposed.state !== 'review') throw Error(proposed.reason)
  return { intent:proposed.intent, summary,
    confirmation:{payment:summary.payment, fingerprint:await reviewFingerprint(summary)} }
}

test('one basket, different artwork, specifications, SKUs and delivery all keep their own quotes', async () => {
  const cart = [...sampleChoices.map(source => select(source)), select(sampleShop,5000,'DEMO-3-monthly')]
  const {intent, summary, confirmation} = await prepared(cart)
  assert.equal(summary.total, 154668)
  assert.deepEqual(summary.lines.map(l => l.grossJpy), [2787,2787,3080,2420,132000])
  assert.deepEqual(summary.lines.map(l => l.totals.kg), [1.38,1.38,1.46,2.1,69])
  assert.equal(summary.lines[3].totals.cartons,1)
  assert.equal(summary.lines[4].fees.storage,5940)
  assert.equal((await checkDraft(context,intent,confirmation)).state,'checked')
  const reordered = {...intent,lines:[...intent.lines].reverse()}
  const normalized = await checkDraft(context, reordered, confirmation)
  assert.equal(normalized.state,'checked')
  assert.equal(reviewCart(sampleShop, cart, 'transfer').state, 'quote')
  assert.equal(reviewCart(sampleShop, cart, 'transfer', [...sampleChoices,sampleShop]).state, 'quote')
  assert.equal(reviewCart(sampleShop, cart, 'transfer', sampleChoices.slice(0,-1)).state,'quote')
  const foreign = {...sampleChoices[2],scope:{...buyer,actorId:randomUUID()}}
  assert.equal(reviewCart(sampleShop,cart,'transfer', sampleChoices.map((s,i) => i === 2 ? foreign : s)).state,'quote')
  assert.equal(reviewCart(sampleShop,cart,'transfer', sampleChoices.map((s,i) => i === 3 ? {...s,nowMs:0} : s)).state,'quote')
  assert.doesNotMatch(JSON.stringify(intent), /gross|payment|tax|cost|amount|approval|factory/i)
})

test('retain gross quotes and isolate the invoice rounding difference before any settlement', async () => {
  const cart = [select(sampleShop), select(sampleChoices[1])]
  const { summary, intent, confirmation } = await prepared(cart)
  assert.equal(summary.total,5574)
  assert.equal(summary.goodsTax,508)
  assert.deepEqual(summary.comparison,{subtotal:5066, total:5573, tax:507, rate:10, difference:-1})
  const financed = { ...sampleShop, financing:{...sampleShop.financing!, principal:5574,
    selections:summary.selections, fee:0, instalments:[1858,1858,1858]} }
  const split = reviewCart(financed,cart,'split',sampleChoices)
  assert.ok(split.state === 'summary' && split.reason)
  assert.equal(split.fee,null)
  assert.equal(split.total,null)
  assert.equal(confirmCheckout(financed,cart,'split',split.stamp,randomUUID(),sampleChoices).state,'quote')
  const stored = await prepared([select(sampleShop,100,'DEMO-3-last'), select(sampleChoices[1])])
  assert.deepEqual(stored.summary.comparison,summary.comparison)
  assert.equal(stored.summary.serviceTax,160)
  const other = sampleChoices.map(s => ({...s,invoiceTaxPercent:null}))
  assert.equal((await checkDraft({...context,choices:other},intent,confirmation)).state,'quote')
  const mismatch = reviewCart(sampleShop,cart,'transfer',[sampleShop, {...sampleChoices[1], invoiceTaxPercent:8}])
  assert.ok(mismatch.state === 'summary' && mismatch.reason && !mismatch.comparison)
  const revised = sampleChoices.map(s => ({...s,invoiceTaxPercent:8}))
  assert.equal((await checkDraft({...context,choices:revised},intent,confirmation)).state,'quote')
})

function priced(netJpy: number, grossJpy: number, rate: number | null): Shop {
  const tier = { ...priceBook.tiers[0], unitJpy:netJpy/100, netJpy, grossJpy }
  return { ...sampleShop, invoiceTaxPercent:rate, offer:{ ...sampleShop.offer, price:{ ...priceBook, tiers:[tier] } } }
}

test('reconcile the signed decimal before offering a price or accepting a draft', async () => {
  const shop = priced(7,8,10)
  assert.equal(selectLine(shop,100,null).state,'line')
  const summary = reviewCart(shop,[select(shop)],'transfer')
  assert.ok(summary.state==='summary' && summary.total===8)
  const submitted = confirmCheckout(shop,[select(shop)],'transfer',summary.stamp,randomUUID())
  assert.ok(submitted.state==='review')
  const witness = {payment:'transfer' as const,fingerprint:await reviewFingerprint(summary)}
  for (const [net,unit] of [[2533,100],[7,0.07000000000000002],[7,0.0699],[Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER/100]]) {
    const base = priced(net,net,0)
    const changed = {...base,offer:{...base.offer,price:{...base.offer.price!,
      tiers:[{...base.offer.price!.tiers[0],unitJpy:unit}]}}}
    assert.equal(selectLine(changed,100,null).state,'quote')
    assert.equal((await checkDraft({...context,choices:[changed]},submitted.intent,witness)).state,'quote')
  }
})

test('compare exact combined goods tax through the recipient without a spurious one-yen difference', async () => {
  for (const [net, rate, tax] of [[100000000,10,10000000],[100000010,10,10000001],[400,8.25,33],
    [1,1e-7,1],[8000000000000000,10,800000000000000],[1,100,1],[100,0,0]]) {
    const shop = priced(net, net + tax, rate)
    const cart = [select(shop)]
    const summary = reviewCart(shop,cart,'transfer')
    assert.ok(summary.state === 'summary')
    assert.deepEqual(summary.comparison,{ subtotal:net, total:net+tax, tax, rate, difference:0 })
    assert.equal(summary.total,net+tax)
    const next = confirmCheckout(shop,cart,'transfer',summary.stamp,randomUUID())
    assert.ok(next.state === 'review')
    const checked = await checkDraft({...context,choices:[shop]}, next.intent,
      {payment:'transfer',fingerprint:await reviewFingerprint(summary)})
    assert.equal(checked.state,'checked')
  }
})

test('unknown tax and overflow cannot produce a total, financing or a draft even for one line', async () => {
  const sources: Shop[] = [null,-1,101,NaN,Infinity].map(invoiceTaxPercent => ({...sampleShop,invoiceTaxPercent}))
  // A consistent pre-tax line whose tax still exceeds the safe-integer limit.
  sources.push(priced(Number.MAX_SAFE_INTEGER-1,Number.MAX_SAFE_INTEGER-1,10))
  for (const shop of sources) {
    const item = select(shop)
    for (const payment of ['transfer','card','split'] as const) {
      const result = reviewCart(shop,[item],payment)
      assert.ok(result.state === 'summary' && result.reason && !result.comparison)
      assert.equal(result.total,null)
      const tier = compareTier(shop,100,{planId:null,payment})
      assert.equal(tier.total,null)
      assert.equal(tier.tax,null)
      assert.equal(confirmCheckout(shop,[item],payment,result.stamp,randomUUID()).state,'quote')
      const intent = {clientId:buyer.clientId,dealId:null,requestId:randomUUID(),lines:[item.selection]}
      assert.equal((await checkDraft({...context,choices:[shop]}, intent,
        {payment,fingerprint:await reviewFingerprint(result)})).state,'quote')
    }
  }
})

test('do not reprice a bundled contract with the standard storage and delivery rates', async () => {
  const revision = randomUUID()
  const tier = { ...priceBook.tiers[0], priceRevision:revision, quantity:500, unitJpy:24, netJpy:12000, grossJpy:13200 }
  const bundled = { ...sampleShop, offer:{ ...sampleShop.offer,
    price:{ ...priceBook, priceRevision:revision, tiers:[tier] } } }
  assert.ok(priceRows(bundled).every(row => row.state === 'quote' && !('tier' in row)))
  assert.equal(selectLine(bundled,500,null).state,'quote')
  assert.equal(selectLine(bundled,500,'DEMO-1-last').state,'quote')
  assert.equal(compareTier(bundled,500,{planId:'DEMO-1-last',payment:'transfer'}).total,null)
  const {intent,confirmation} = await prepared([select(sampleShop,100,'DEMO-1-last')])
  const contractIntent = { ...intent,lines:[{ ...intent.lines[0],quantity:500,priceRevision:revision }] }
  const result = await checkDraft({...context,choices:[bundled]},contractIntent,confirmation)
  assert.ok(result.state === 'quote' && result.reason.includes('納品料金'))
  const missing = { ...sampleShop, deliveryPriceRevision:'' }
  assert.equal((await checkDraft({...context,choices:[missing]},intent,confirmation)).state,'quote')
})

test('draft recipient rejects non-canonical values and ambiguous or unauthorized targets', async () => {
  const {intent, confirmation} = await prepared()
  const [l] = intent.lines
  const hostile = [
    null, {}, {...intent,amount:1}, {...intent,requestId:'bad'}, {...intent,clientId:'other'},
    {...intent,dealId:order100.dealId}, {...intent,lines:[]}, {...intent, lines:[l,l]},
    ...[null, {}, {...l, price:10}, {...l, quantity:0}, {...l, quantity:'100'}, {...l, quantity:5000},
      {...l, unit:'巻'}, {...l, design:null}, {...l, design:{ ...l.design,rights:'pending'}},
      {...l, design:{ ...l.design,clientId:'other'}}, {...l, design:{ ...l.design,version:3}},
      {...l, delivery:{...l.delivery,kind:'other'}}, {...l,delivery:{...l.delivery, addressId:'foreign'}},
      {...l, delivery:{...l.delivery, price:1}}, {...l, specRevision:'old'},
      {...l, packingRevision:'fake'}, {...l, priceRevision:'other'},
    ].map(value => ({...intent, lines:[value]})),
  ]
  for (const fields of hostile)
    assert.notEqual((await checkDraft(context, fields as CheckoutIntent, confirmation)).state, 'checked')
  for (const session of [
    {...context, assignment:{...context.assignment, actorId:'other'}},
    {...context, assignment:{...context.assignment, clientId:'other'}},
    {...context, assignment:{...context.assignment, dealId:'other'}},
    {...context, scope:{...buyer,role:'partner'} as unknown as ClientScope},
    {...context, deal:{...context.deal, archived_at:'2027-01-06'}},
    {...context, deal:{...context.deal, simple_status:'paid'}},
    {...context, deal:{...context.deal, client_id:'another'}},
    {...context, choices:[]},
  ]) assert.equal((await checkDraft(session,intent,confirmation)).state,'blocked')
  for (const mismatch of [
    {...confirmation,payment:'card' as const},{...confirmation,fingerprint:'invalid'},
  ]) assert.equal((await checkDraft(context,intent,mismatch)).state,'quote')
})

test('recalculate the exact confirmed terms on the receiving side, holding expired, revoked or changed terms', async () => {
  const {intent, confirmation} = await prepared()
  const stale: Shop[] = [
    {...sampleShop, nowMs:Date.parse(priceBook.expiresAt)},
    {...sampleShop, design:null},
    {...sampleShop, design:{ ...sampleShop.design!, rights:'pending' }},
    {...sampleShop, addressId:'different'},
    {...sampleShop, rates:{ ...sampleShop.rates, direct:200 }},
    {...sampleShop, offer:{ ...sampleShop.offer, price:{...priceBook,tiers:[{...priceBook.tiers[0],grossJpy:3100}]}}},
  ]
  for (const shop of stale)
    assert.equal((await checkDraft({...context,choices:[shop]},intent,confirmation)).state,'quote')
  const first = select(sampleShop)
  const changed = reviewCart(sampleShop,[{...first,stamp:'not-confirmed'}],'transfer')
  assert.equal(changed.state,'quote')
})

test('PGlite stores a single draft for an assigned case across retry, competing callers, rollback and restart', async () => {
  const dir = await mkdtemp(join(tmpdir(),'bao-commerce-'))
  let db = new PGlite(dir)
  try {
    await prepareCase(db)
    const {intent, confirmation} = await prepared()
    const candidate = {...intent,dealId:caseId}
    const count = async () => (await db.query<{n:number}>('select count(*)::int n from exercise_review')).rows[0].n
    const next = await prepared([select(sampleShop,5000)])
    await assert.rejects(caseReceiver(db,{failBeforeCommit:true}).accept(candidate, confirmation), /synthetic interruption/)
    assert.equal(await count(),0)
    const receiver = caseReceiver(db)
    const [first, again, collision, duplicate] = await Promise.all([
      receiver.accept(candidate, confirmation), receiver.accept(candidate, confirmation),
      receiver.accept({...next.intent,dealId:caseId,requestId:intent.requestId}, next.confirmation),
      receiver.accept({...candidate,requestId:randomUUID()}, confirmation),
    ])
    assert.deepEqual(first, {state:'review',requestId:intent.requestId,dealId:caseId,fingerprint:confirmation.fingerprint})
    assert.deepEqual(again,first)
    assert.equal(collision.state,'blocked')
    assert.equal(duplicate.state,'blocked')
    assert.equal(await count(),1)
    await db.close()
    db = new PGlite(dir)
    const restored = caseReceiver(db)
    assert.deepEqual(await restored.status(intent.requestId),first)
    assert.equal(await restored.status(randomUUID()),null)
    assert.deepEqual(await restored.accept(candidate, confirmation),first)
    assert.equal((await restored.accept(intent,confirmation)).state,'blocked')
    assert.equal(await count(),1)
    await verifyReceiptBoundaries(db,first)
    await db.query("update deals set simple_status='paid' where id=$1", [caseId])
    assert.equal((await restored.accept(next.intent,next.confirmation)).state,'blocked')
    assert.equal(await restored.status(intent.requestId),null)
    assert.equal(await count(),1)
    assert.equal((await db.query('select id from deals')).rows.length,1)
  } finally {
    await db.close()
    await rm(dir,{recursive:true,force:true})
  }
})
