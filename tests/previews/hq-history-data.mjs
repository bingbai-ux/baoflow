// Node-only preparation for the separate history mock. ApprovedOrder has no
// lines: bind the same synthetic selection as hq-reorder.integration.mjs.
import assert from 'node:assert/strict'
import standard from '../fixtures/standard-cup.ts'
import commerce from '../fixtures/commerce.ts'
import inventory from '../fixtures/finance-warehouse.ts'
import operations from '../../src/lib/contracts/operations.ts'
import warehouse from '../../src/lib/finance/warehouse.ts'
import reorder from '../../src/lib/finance/reorder.ts'
import cart from '../../src/lib/commerce/checkout.ts'
import entry from '../../src/lib/commerce/entry.ts'

const {buyer,order100,paperCup,priceBook,factoryPacking,exerciseNow}=standard
const {sampleShop,sampleChoices}=commerce
const {balance,plan}=inventory
const {clientId,dealId,agreementId,seq}=order100
const ref={clientId,dealId,agreementId,seq}

// The optional order is only for negative tests. It cannot change the reference.
export function prepareHistory(order=order100){
  const original=operations.requireAgreement(order,ref,'synthetic')
  assert.deepEqual(original,order100)
  const {offer,nowMs}=sampleShop
  assert.equal(nowMs,Date.parse(exerciseNow))
  assert.deepEqual(sampleShop.scope,buyer)
  assert.deepEqual(offer,{product:paperCup,packing:factoryPacking.packing,price:priceBook})
  assert.ok(factoryPacking.factoryId.trim() && Date.parse(priceBook.expiresAt)>nowMs)
  assert.deepEqual(balance.master,{product:offer.product,packing:offer.packing})
  const selected=cart.selectLine(sampleShop,100,null)
  assert.equal(selected.state,'line')
  const line=selected.selection
  assert.deepEqual(line.delivery,{kind:'bulk',addressId:sampleShop.addressId})
  assert.deepEqual(line.design,sampleShop.design)
  assert.deepEqual([line.design?.revision,line.design?.rights],['D1','cleared'])

  const {itemId}=plan
  const source={ref,order:original,line,offer,balance,plan,ordersVerified:true,stopped:false,
    permission:{actorId:buyer.actorId,clientId:buyer.clientId,itemId,revision:1,active:true,
      until:new Date(nowMs+60000).toISOString()}}
  const published=warehouse.forecastReplenishment(buyer,offer,balance,plan)
  const review=reorder.reviewReorder(buyer,itemId,source,published,nowMs)
  assert.deepEqual(review.sourceOrder,ref)
  assert.deepEqual(review.line,line)
  assert.equal(review.grossJpy,original.invoice.total_jpy)
  const active=entry.checkoutEntry({mode:'approved',viewer:buyer,shop:sampleShop,choices:sampleChoices})
  assert.ok(active)
  const current=cart.reselect(active.shop,line,active.choices)
  assert.equal(current.state,'line')
  assert.equal(current.stamp,selected.stamp)
  const summary=cart.reviewCart(active.shop,[current],'transfer',active.choices)
  assert.equal(summary.state,'summary')
  assert.equal(summary.reason,null)
  const invoice=original.invoice
  assert.deepEqual([summary.comparison?.subtotal,summary.goodsTax,summary.total],
    [invoice.subtotal_jpy,invoice.tax_jpy,invoice.total_jpy])

  // Keep the approved artwork, rights and delivery. Only the deadline changes.
  const expiredAt=new Date(nowMs).toISOString()
  const expired={...offer,price:{...priceBook,expiresAt:expiredAt}}
  const choices=sampleChoices.map(shop=>shop.offer.price?.priceRevision===priceBook.priceRevision
    ? {...shop,offer:expired}:shop)
  const stale=entry.checkoutEntry({mode:'approved',viewer:buyer,shop:choices[0],choices})
  assert.ok(stale)
  assert.throws(()=>reorder.reviewReorder(buyer,itemId,{...source,offer:expired},published,nowMs),/価格の期限/)
  const held=cart.reselect(stale.shop,line,stale.choices)
  assert.equal(held.state,'quote')
  assert.match(held.reason,/有効な価格/)
  assert.deepEqual(cart.reviewCart(stale.shop,[current],'transfer',stale.choices),held)
  return {line:structuredClone(line),expiredAt}
}
