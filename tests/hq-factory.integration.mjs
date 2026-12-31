// Test a recipient-side read against independent, mutable synthetic originals.
// No real factory, approval, credential, payment, or connected database.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test} from 'node:test'
import {PGlite} from '@electric-sql/pglite'
import original from './fixtures/product-reply.ts'
import commerce from './fixtures/commerce.ts'
import cases from './fixtures/commerce-db.ts'
import factory from '../src/lib/product/factory-reply.ts'
import product from '../src/lib/product/catalog.ts'
import cart from '../src/lib/commerce/checkout.ts'
import drafts from '../src/lib/commerce/draft.ts'

const {caseId,caseReceiver,prepareCase}=cases
const {sampleShop}=commerce
const {buyer}=original.cupReplyExample.source
const expires=Date.parse('2027-01-05T15:00:00Z')
const target={scope:buyer,dealId:caseId}

// Create the independently reviewed fictitious source for the chosen case,
// not a production workflow or a binding passed in by the buyer.
function initial(dealId=caseId){
  const {now,selected,reply,source,master}=structuredClone(original.cupReplyExample)
  assert.equal(master,source.pricing.master)
  const current={master,nowMs:now,reply:{...reply,deal_id:dealId},selected:{...selected,dealId},source}
  current.selected.review=factory.captureFactoryTerms(randomUUID(),source,current.selected,current.reply)
  return current
}
async function displayed(current){
  const {selected,reply,source,nowMs}=current
  const result=await factory.linkedCupOffer(source,buyer,selected,reply,nowMs)
  assert.equal(result?.state,'review')
  assert.equal(result.manufacture,false)
  const shop={...sampleShop,offer:result.offer,nowMs}
  const item=cart.selectLine(shop,100,null)
  assert.equal(item.state,'line')
  const summary=cart.reviewCart(shop,[item],'transfer')
  assert.equal(summary.state,'summary')
  assert.equal(summary.total,2787)
  const prepared=cart.confirmCheckout(shop,[item],'transfer',summary.stamp,randomUUID())
  assert.equal(prepared.state,'review')
  const confirmation={payment:'transfer',fingerprint:await drafts.reviewFingerprint(summary)}
  for(const term of [selected.factoryId,source.pricing.master.diagram.sha256,selected.review.content,'合成出荷口','unit_price_usd'])
    assert.ok(!JSON.stringify([result,prepared.intent,confirmation]).includes(term))
  return {shop,intent:prepared.intent,confirmation}
}
const count=async db=>(await db.query('select count(*)::integer as total from exercise_review')).rows[0].total

test('one selected factory quote → an independent case read → one recoverable draft before expiry',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await prepareCase(db)
  const live=initial()
  const {shop,intent,confirmation}=await displayed(live)
  const receiver=caseReceiver(db,{catalog:()=>[{...shop,nowMs:live.nowMs}],
    readFactoryOffer:(id,assigned)=>factory.readAssignedCup(id,assigned,live)})
  assert.equal(await factory.readAssignedCup(live.selected.review.id,
    {...target,scope:{...buyer,actorId:randomUUID()}},live),null)
  assert.equal(await factory.readAssignedCup(randomUUID(),target,live),null)
  live.nowMs=expires-1
  const accepted=await receiver.accept(intent,confirmation)
  assert.equal(accepted.state,'review')
  assert.equal(accepted.dealId,caseId)
  assert.deepEqual(await receiver.accept(intent,confirmation),accepted)
  live.nowMs=expires
  assert.equal((await receiver.accept(intent,confirmation)).state,'quote')
  assert.deepEqual(await receiver.status(intent.requestId),accepted)
  assert.equal(await count(db),1)
})

test('retained display cannot rescue an expired or altered factory decision, including same version replacements',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await prepareCase(db)
  const saved=initial()
  const {shop,intent,confirmation}=await displayed(saved)
  // Even a stale catalog snapshot cannot authorize a fresh save.
  let current
  const receiver=caseReceiver(db,{catalog:()=>[shop],readFactoryOffer:(id,assigned)=>
    factory.readAssignedCup(id,assigned,current)})
  for(const change of [
    v=>{v.nowMs=expires},
    v=>{v.master.diagram.sha256='c'.repeat(64)},
    v=>{v.source.material.basis.reference='別の確認書'},
    v=>{v.master.detail.basis.reference='改訂後の立体寸法'},
    v=>{v.master.minimumUnits=200},
    v=>{v.source.cartons[0].packing.grossGrams++},
    v=>{v.reply.factory_response.line.pcs_per_carton=20},
    v=>{v.reply.factory_response.line.unit_price_usd=.11},
    v=>{v.reply.factory_response.line.supply_terms.named_place='引渡場所は未定'},
    v=>{v.reply.factory_response.line.supply_terms.named_place='別の倉庫'},
    v=>{v.reply.factory_response.line.supply_terms.valid_until='2027-01-06'},
    v=>{v.selected.review=null},
    v=>{v.source.price.tiers[0].unitJpy=25.34},
  ]){
    current=structuredClone(saved)
    change(current)
    assert.equal((await receiver.accept(intent,confirmation)).state,'quote',String(change))
  }
  const other=initial(randomUUID())
  const foreign=await displayed(other)
  const wrongCase=caseReceiver(db,{catalog:()=>[foreign.shop],readFactoryOffer:(id,assigned)=>
    factory.readAssignedCup(id,assigned,other)})
  assert.equal((await wrongCase.accept(foreign.intent,foreign.confirmation)).state,'quote')
  assert.equal(await count(db),0)
  // A separate decision may be independently reviewed. Its new reference
  // cannot validate the old fingerprint, even with identical prices.
  const fresh=initial()
  fresh.source.pricing=product.captureCupPricing(fresh.master,fresh.source.price)
  const next=await displayed(fresh)
  const after=caseReceiver(db,{catalog:()=>[next.shop],readFactoryOffer:(id,assigned)=>
    factory.readAssignedCup(id,assigned,fresh)})
  assert.equal((await after.accept(intent,confirmation)).state,'quote')
  assert.equal((await after.accept(next.intent,next.confirmation)).state,'review')
  assert.equal(await count(db),1)
})
