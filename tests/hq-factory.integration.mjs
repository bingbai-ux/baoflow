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
  assert.notEqual(master,source.pricing.master)
  assert.deepEqual(master,source.pricing.master)
  const current={master,nowMs:now,reply:{...reply,deal_id:dealId},selected:{...selected,dealId},source}
  current.selected.review=factory.captureFactoryTerms(source,master,current.selected,current.reply,now)
  return current
}
async function displayed(current){
  const {selected,reply,source,nowMs}=current
  const result=await factory.linkedCupOffer(source,current.master,buyer,selected,reply,nowMs)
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
function recipient(db,shop,readLive,afterRead=()=>{}) {
  return caseReceiver(db,{catalog:()=>[shop],factoryNow:()=>readLive().nowMs,
    // Synchronous stand-in for a version read under the same lock. The
    // comparison stays here. A buyer never receives private factory terms.
    factoryVersions(ids,assigned) {
      if(ids.length!==1)return null
      const [id]=ids
      const {master,source,selected,reply}=readLive()
      if(!master||!selected.review||selected.review.id!==id||assigned.dealId!==selected.dealId||
        assigned.scope.actorId!==source.buyer.actorId||assigned.scope.clientId!==selected.clientId)return null
      return new Map([[id,JSON.stringify([master,source,reply,selected])]])
    },
    async readFactoryOffer(id,assigned){
      const result=await factory.readAssignedCup(id,assigned,readLive())
      afterRead()
      return result
    }})
}
const count=async db=>(await db.query('select count(*)::integer as total from exercise_review')).rows[0].total

test('one selected factory quote → an independent case read → one recoverable draft before expiry',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await prepareCase(db)
  const live=initial()
  const {shop,intent,confirmation}=await displayed(live)
  const receiver=recipient(db,shop,()=>live)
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
  const receiver=recipient(db,shop,()=>current)
  for(const change of [
    v=>{v.nowMs=expires},
    v=>{v.master.diagram.sha256='c'.repeat(64)},
    v=>{v.master=structuredClone(v.master);v.master.diagram.sha256='d'.repeat(64)},
    v=>{v.master=null},
    v=>{delete v.master},
    v=>{v.source.pricing.master.diagram.sha256='f'.repeat(64)},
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
  const wrongCase=recipient(db,foreign.shop,()=>other)
  assert.equal((await wrongCase.accept(foreign.intent,foreign.confirmation)).state,'quote')
  assert.equal(await count(db),0)
  // A separate decision may be independently reviewed. Its new reference
  // cannot validate the old fingerprint, even with identical prices.
  const fresh=initial()
  fresh.source.pricing=product.captureCupPricing(structuredClone(fresh.master),fresh.source.price)
  const next=await displayed(fresh)
  const after=recipient(db,next.shop,()=>fresh)
  assert.equal((await after.accept(intent,confirmation)).state,'quote')
  assert.equal((await after.accept(next.intent,next.confirmation)).state,'review')
  assert.equal(await count(db),1)
})

test('factory evidence is reread before the transaction commits, even when the retained shop looks current',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await prepareCase(db)
  const original=initial()
  const {shop,intent,confirmation}=await displayed(original)
  for(const [change,after] of [
    [v=>{v.master.diagram.sha256='e'.repeat(64)},1],
    [v=>{v.nowMs=expires},1],
    [v=>{v.nowMs=expires},2],
    [v=>{v.master=null},1],
    [v=>{v.master.diagram.sha256='e'.repeat(64)},2],
    [v=>{v.source.pricing.master.diagram.sha256='e'.repeat(64)},2],
    [v=>{v.selected.review=null},2],
    [v=>{v.reply.factory_response.line.pcs_per_carton=20},2],
    [v=>{v.reply.factory_response.line.pcs_per_carton=20},1],
  ]){
    const live=structuredClone(original)
    let reads=0
    const receiver=recipient(db,shop,()=>live,()=>{if(++reads===after)change(live)})
    const result=await receiver.accept(intent,confirmation)
    assert.equal(result.state,'quote',String(change))
    assert.ok(reads>=after)
    assert.equal(await count(db),0)
    assert.equal(await receiver.status(intent.requestId),null)
  }
  const fresh=recipient(db,shop,()=>original)
  const receipt=await fresh.accept(intent,confirmation)
  assert.equal(receipt.state,'review')
  const prior=structuredClone(original)
  let reads=0
  const again=recipient(db,shop,()=>prior,()=>{if(++reads===1)prior.master=null})
  assert.equal((await again.accept(intent,confirmation)).state,'quote')
  assert.deepEqual(await again.status(intent.requestId),receipt)
  assert.equal(await count(db),1)
})

test('correcting a 20-piece answer requires a fresh decision and renders the old confirmed selection unusable',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await prepareCase(db)
  const live=initial()
  const original=await displayed(live)
  const {source,selected,reply,master,nowMs}=live
  const receiver=recipient(db,original.shop,()=>live)
  const stale=selected.review
  const correction=randomUUID()
  reply.factory_response.line.pcs_per_carton=20
  selected.review=null
  assert.throws(()=>factory.captureFactoryTerms(source,master,selected,reply,nowMs),/工場/)
  // Fixing a field is not approval. Copying the old terms under a different
  // number cannot produce an approved offer either.
  reply.factory_response.line.pcs_per_carton=100
  for(const unapproved of [null,{...stale,id:correction}]){
    selected.review=unapproved
    assert.equal((await factory.linkedCupOffer(source,master,buyer,selected,reply,nowMs)).state,'quote')
    assert.equal((await receiver.accept(original.intent,original.confirmation)).state,'quote')
    assert.equal(await count(db),0)
  }
  selected.review=factory.captureFactoryTerms(source,master,selected,reply,nowMs)
  const current=await displayed(live)
  assert.notEqual(current.confirmation.fingerprint,original.confirmation.fingerprint)
  assert.equal((await receiver.accept(original.intent,original.confirmation)).state,'quote')
  const updated=recipient(db,current.shop,()=>live)
  const receipt=await updated.accept(current.intent,current.confirmation)
  assert.equal(receipt.state,'review')
  assert.deepEqual(await updated.accept(current.intent,current.confirmation),receipt)
  assert.equal(await count(db),1)
})

// One shopping decision, the actual catalog contract and an independent
// receiver. No change of client or of both private copies may carry consent.
test('a different company, revision or coordinated drawing replacement cannot reuse a factory decision',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await prepareCase(db)
  const live=initial()
  const old=await displayed(live)
  const id=live.selected.review.id
  const foreign={...target,scope:{...buyer,clientId:randomUUID()}}
  assert.equal(await factory.readAssignedCup(id,foreign,live),null)
  assert.equal(await factory.linkedCupOffer(live.source,live.master,foreign.scope,live.selected,live.reply,live.nowMs),null)
  const archive=recipient(db,old.shop,()=>live)
  const refused=async receiver=>{
    assert.equal((await receiver.accept(old.intent,old.confirmation)).state,'quote')
    assert.equal(await receiver.status(old.intent.requestId),null)
    assert.equal(await count(db),0)
  }
  for(const change of [
    v=>{v.master.diagram.version='D2'},
    v=>{v.source.pricing.master.diagram.version='D2'},
    v=>{v.source.buyer.clientId=foreign.scope.clientId;v.selected.clientId=foreign.scope.clientId},
    v=>{v.reply.price_revision=randomUUID()},
    v=>{v.master.diagram.sha256=v.source.pricing.master.diagram.sha256='e'.repeat(64)},
  ]){
    const replacement=structuredClone(live)
    let reads=0
    const receiver=recipient(db,old.shop,()=>replacement,()=>{
      if(++reads===2)change(replacement)
    })
    await refused(receiver)
    assert.ok(reads>=2)
  }
  // Both copies now agree, but neither is the authorized original.
  live.master.diagram.sha256=live.source.pricing.master.diagram.sha256='f'.repeat(64)
  assert.equal(product.matchesCupPricing(live.source,live.master),false)
  await refused(archive)
  live.source.pricing=product.captureCupPricing(structuredClone(live.master),live.source.price)
  assert.equal(product.matchesCupPricing(live.source,live.master),true)
  assert.equal(await factory.readAssignedCup(id,target,live),null)
  await refused(archive)
  live.selected.review=factory.captureFactoryTerms(live.source,live.master,live.selected,live.reply,live.nowMs)
  assert.notEqual(id,live.selected.review.id)
  assert.equal(await factory.readAssignedCup(id,target,live),null)
  const next=await displayed(live)
  assert.notEqual(next.confirmation.fingerprint,old.confirmation.fingerprint)
  const resumed=recipient(db,next.shop,()=>live)
  await refused(resumed)
  const receipt=await resumed.accept(next.intent,next.confirmation)
  assert.equal(receipt.state,'review')
  assert.deepEqual(await resumed.status(next.intent.requestId),receipt)
  assert.deepEqual(await resumed.accept(next.intent,next.confirmation),receipt)
  assert.equal(await resumed.status(old.intent.requestId),null)
  assert.equal(await count(db),1)
})
