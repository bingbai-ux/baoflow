// Joint synthetic exercise only. The browser uses a disposable local cart.
// No connected inventory, account, order adapter or real payment.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import preview from './previews/preview.ts'
import standard from './fixtures/standard-cup.ts'
import inventory from './fixtures/finance-warehouse.ts'
import stock from './fixtures/finance-stock.ts'
import usage from './fixtures/finance-usage.ts'
import repeat from './fixtures/finance-reorder.ts'
import finance from '../src/lib/finance/usage.ts'
import commerce from './fixtures/commerce.ts'
import cases from './fixtures/commerce-db.ts'
import operations from '../src/lib/contracts/operations.ts'
import warehouse from '../src/lib/finance/warehouse.ts'
import reorder from '../src/lib/finance/reorder.ts'
import cart from '../src/lib/commerce/checkout.ts'
import entry from '../src/lib/commerce/entry.ts'
import drafts from '../src/lib/commerce/draft.ts'

const {buyer,order100,priceBook}=standard
const {sampleShop,sampleChoices}=commerce
const {caseId}=cases
const {balance,plan}=inventory
const {itemId}=plan
const now=sampleShop.nowMs
const ref={clientId:buyer.clientId,dealId:order100.dealId,agreementId:order100.agreementId,seq:order100.seq}
const assigned={
  scope:buyer,assignment:{actorId:buyer.actorId,clientId:buyer.clientId,dealId:caseId},
  deal:{id:caseId,client_id:buyer.clientId,simple_status:'quoting',archived_at:null},choices:sampleChoices,
}

function offerToCustomer(forecastPlan=plan){
  const original=cart.selectLine(sampleShop,100,null)
  assert.equal(original.state,'line')
  assert.equal(original.grossJpy,order100.invoice.total_jpy)
  const source=structuredClone({
    ref,order:order100,line:original.selection,offer:sampleShop.offer,balance,plan:forecastPlan,
    permission:{actorId:buyer.actorId,clientId:buyer.clientId,itemId,revision:1,
      active:true,until:new Date(now+60000).toISOString()},
    ordersVerified:true,stopped:false,
  })
  const published=warehouse.forecastReplenishment(buyer,source.offer,source.balance,source.plan)
  const review=reorder.reviewReorder(buyer,itemId,source,published,now)
  const decision={kind:'approve-draft',requestId:randomUUID(),reviewKey:review.reviewKey}
  return {source,published,review,decision}
}

function approve({source,published,decision},at=now){
  return reorder.approvedDraft(buyer,itemId,source,published,at,decision)
}

// Checkout independently resolves the approved selection. The buyer reviews
// the new terms and chooses transfer in this example. A finance review key
// cannot serve as that second confirmation or as a payment instruction.
async function customerReview({draft,review},choices=sampleChoices){
  assert.equal(draft.next,'sales-review')
  const {intent}=draft
  const shop=choices[0]
  const selected=cart.reselect(shop,intent.lines[0],choices)
  assert.equal(selected.state,'line')
  const summary=cart.reviewCart(shop,[selected],'transfer',choices)
  assert.equal(summary.state,'summary')
  assert.equal(summary.reason,null)
  assert.equal(summary.goods,review.grossJpy)
  assert.equal(summary.total,review.grossJpy)
  const confirmation={payment:summary.payment,fingerprint:await drafts.reviewFingerprint(summary)}
  const checkout=cart.confirmCheckout(shop,[selected],summary.payment,summary.stamp,intent.requestId,choices)
  assert.equal(checkout.state,'review')
  assert.deepEqual(checkout.intent,intent)
  return confirmation
}

test('the approved replenishment selection reaches the assigned draft only, at its own quantity and current quoted amount',async()=>{
  const before=structuredClone({order100,balance,plan,sampleShop})
  assert.notEqual(caseId,order100.dealId)
  const normal=offerToCustomer()
  const larger=offerToCustomer({...plan,minimumUnits:5000,revision:plan.revision+1})
  assert.throws(()=>approve({...larger,decision:normal.decision}),/承認/)
  let oldConfirmation
  for(const [input,quantity,gross] of [[normal,100,2787],[larger,5000,132000]]){
    const prior=structuredClone(input.source)
    const result=approve(input)
    const {review,draft}=result
    const {intent}=draft
    const expected={...input.source.line,quantity,priceRevision:priceBook.priceRevision}
    assert.deepEqual(review.sourceOrder,ref)
    assert.equal(review.quantity,input.published.quantity)
    assert.equal(review.quantity,quantity)
    assert.equal(review.grossJpy,gross)
    assert.equal(review.quoteId,priceBook.tiers.find(t=>t.quantity===quantity).quoteId)
    assert.deepEqual(draft,{next:'sales-review',intent:{requestId:input.decision.requestId,
      clientId:buyer.clientId,dealId:null,lines:[expected]}})
    const confirmation=await customerReview(result)
    assert.equal((await drafts.checkDraft(assigned,intent,{...confirmation,fingerprint:review.reviewKey})).state,'quote')
    if(input===normal)oldConfirmation=confirmation
    else assert.equal((await drafts.checkDraft(assigned,intent,oldConfirmation)).state,'quote')
    const checked=await drafts.checkDraft(assigned,structuredClone(intent),confirmation)
    assert.equal(checked.state,'checked')
    assert.equal(checked.target,null)
    assert.equal(checked.dealId,caseId)
    assert.equal(checked.requestId,input.decision.requestId)
    assert.deepEqual(checked.lines,[expected])
    assert.deepEqual(input.source,prior)
    assert.throws(()=>operations.requireAgreement(checked,ref,'synthetic'),/注文版/)
    assert.doesNotMatch(JSON.stringify(checked),/agreementId|offerId|invoice|reservation|payment_conditions|grossJpy/)
  }
  assert.deepEqual({order100,balance,plan,sampleShop},before)
})

test('neither a stale original order nor a changed authority can initiate the checkout review',async()=>{
  const input=offerToCustomer()
  const {source,decision,review}=input
  assert.equal(review.expiresAt,Date.parse(source.permission.until))
  assert.throws(()=>approve(input,review.expiresAt),/期限/)
  assert.throws(()=>approve({...input,source:{...source,ref:{...ref,seq:ref.seq+1}}}),/注文版/)
  assert.throws(()=>approve({...input,source:{...source,permission:{...source.permission,active:false}}}),/権限/)
  assert.throws(()=>approve({...input,source:{...source,line:{...source.line,design:sampleChoices[1].design}}}),/承認/)
  assert.throws(()=>approve({...input,decision:{...decision,kind:'acknowledge'}}),/承認/)
  const at=review.expiresAt-1
  const approved=approve(input,at)
  const choices=sampleChoices.map(shop=>({...shop,nowMs:at}))
  const confirmation=await customerReview(approved,choices)
  assert.equal((await drafts.checkDraft({...assigned,choices},approved.draft.intent,confirmation)).state,'checked')
  const foreign={...assigned,choices,assignment:{...assigned.assignment,actorId:randomUUID()}}
  assert.equal((await drafts.checkDraft(foreign,approved.draft.intent,confirmation)).state,'blocked')
})

// O11 → C01 → O01. Two disposable stores and two distinct decisions. This
// sequential rehearsal is not a live adapter or an atomic cross-store write.
test('reopen the stock draft and the new case separately without repeating either decision',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bao-reorder-review-'))
  const withStore=async(name,operation)=>{
    const db=new PGlite(join(dir,name))
    try{return await operation(db)}finally{await db.close()}
  }
  try{
    const {source}=offerToCustomer()
    const {observed,sampleAuthority}=usage
    const grant=()=>sampleAuthority(observed,observed)
    let at=now
    const clock=()=>at
    const requestId=randomUUID()
    const receipt=(db,read=grant)=>repeat.readReorder(db,buyer,itemId,requestId,clock,read)
    const original=structuredClone(source)
    const {review,decision}=await withStore('stock',async db=>{
      await db.exec(await readFile('tests/fixtures/finance-exercise.sql','utf8'))
      const estimate=finance.estimateUsage(buyer,source.offer,balance,plan,observed,grant(),now)
      assert.equal(estimate.state,'forecast')
      assert.equal(estimate.confidence,'observed')
      const current=()=>({offer:source.offer,balance,plan,authority:grant(),nowMs:now})
      await stock.recordSuggestion(db,buyer,estimate.projection,false,current)
      await db.query('insert into finance_exercise.repeat_source values ($1,$2,$3)',
        [buyer.clientId,itemId,JSON.stringify(source)])
      const review=await repeat.openReorder(db,buyer,itemId,clock,grant)
      assert.deepEqual([review.quantity,review.grossJpy,review.line.design.revision],[100,2787,'D1'])
      assert.deepEqual(review.sourceOrder,ref)
      const decision={kind:'approve-draft',requestId,reviewKey:review.reviewKey}
      await stock.recordSuggestion(db,buyer,estimate.projection,true,current)
      assert.deepEqual(await receipt(db),{state:'review'})
      // Discard the returned draft to simulate an interrupted reply.
      assert.equal((await repeat.storeReorder(db,buyer,itemId,decision,clock,grant)).state,'new')
      return {review,decision}
    })
    const draft=await withStore('stock',async db=>{
      await assert.rejects(receipt(db,()=>null),/許諾/)
      await assert.rejects(receipt(db,()=>({...grant(),active:false})),/許諾/)
      const {state,...saved}=await receipt(db)
      assert.equal(state,'draft')
      // A historical receipt is not evidence of current approval terms.
      assert.deepEqual(await repeat.openReorder(db,buyer,itemId,clock,grant),review)
      assert.deepEqual(saved.intent,{clientId:buyer.clientId,dealId:null,requestId,lines:[review.line]})
      return saved
    })
    assert.equal(draft.next,'sales-review')
    const intent={...draft.intent,requestId:randomUUID()}
    assert.notEqual(intent.requestId,requestId)
    const confirmation=await customerReview({review,draft:{...draft,intent}})
    const count=async db=>(await db.query('select count(*)::int n from exercise_review')).rows[0].n
    await withStore('checkout',async db=>{
      await cases.prepareCase(db)
      const receiver=cases.caseReceiver(db)
      assert.equal(await receiver.status(requestId),null)
      assert.equal((await receiver.accept(intent,{...confirmation,fingerprint:review.reviewKey})).state,'quote')
      const expired={...sampleShop,nowMs:Date.parse(priceBook.expiresAt)}
      const wrongPack={...sampleShop,offer:{...sampleShop.offer,
        packing:{...sampleShop.offer.packing,unitsPerCarton:200}}}
      for(const shop of [expired,wrongPack,{...sampleShop,design:{...sampleShop.design,rights:'pending'}}]){
        const changed=cases.caseReceiver(db,{catalog:()=>[shop]})
        assert.equal((await changed.accept(intent,confirmation)).state,'quote')
      }
      const unassigned=cases.caseReceiver(db,{scope:{...buyer,actorId:randomUUID()}})
      assert.equal((await unassigned.accept(intent,confirmation)).state,'blocked')
      assert.equal(await count(db),0)
      await assert.rejects(cases.caseReceiver(db,{failBeforeCommit:true}).accept(intent,confirmation),
        /synthetic interruption/)
      assert.equal(await receiver.status(intent.requestId),null)
      assert.equal(await count(db),0)
      // After a known rollback, reopen the stock record, resolve today's
      // terms again and simulate a new choice. A lost reply alone is never
      // permission to resubmit. Neither step measures a person's response.
      const later=now+1000
      const latest=await withStore('stock',async stockDb=>{
        const fromStock=await repeat.readReorder(stockDb,buyer,itemId,requestId,()=>later,grant)
        assert.deepEqual(fromStock,{state:'draft',...draft})
        const reread=await repeat.openReorder(stockDb,buyer,itemId,()=>later,grant)
        assert.deepEqual(reread,review)
        return {draft:{next:fromStock.next,intent:{...fromStock.intent,requestId:intent.requestId}},review:reread}
      })
      const choices=sampleChoices.map(s=>({...s,nowMs:later}))
      const reconfirmed=await customerReview(latest,choices)
      assert.notEqual(reconfirmed,confirmation)
      assert.deepEqual(reconfirmed,confirmation)
      await cases.caseReceiver(db,{catalog:()=>choices}).accept(latest.draft.intent,reconfirmed)
    })
    await withStore('checkout',async db=>{
      const receiver=cases.caseReceiver(db,{catalog:()=>sampleChoices.map(s=>({...s,nowMs:now+2000}))})
      const expected={state:'review',requestId:intent.requestId,dealId:caseId,fingerprint:confirmation.fingerprint}
      assert.deepEqual(await receiver.status(intent.requestId),expected)
      assert.equal(await receiver.status(requestId),null)
      const alternate=cases.caseReceiver(db,{scope:{...buyer,actorId:randomUUID()}})
      assert.equal(await alternate.status(intent.requestId),null)
      assert.deepEqual(await receiver.accept(intent,confirmation),expected)
      assert.equal((await receiver.accept({...intent,requestId:randomUUID()},confirmation)).state,'blocked')
      assert.equal(await count(db),1)
      const {rows:[row]}=await db.query('select draft from exercise_review')
      assert.deepEqual(row.draft.lines,draft.intent.lines)
      assert.equal(row.draft.dealId,caseId)
      assert.notEqual(row.draft.dealId,original.order.dealId)
      assert.equal(row.draft.target,null)
      assert.doesNotMatch(JSON.stringify(row.draft),/agreementId|reviewKey|approved_at|invoice|reservation/)
    })
    at=now+3000
    await withStore('stock',async db=>{
      const saved=await db.query('select snapshot,draft,decision,reviewed from finance_exercise.repeat_source '+
        'join finance_exercise.repeat_draft using(client_id,item_id)')
      assert.deepEqual(saved.rows,[{snapshot:original,draft,decision,reviewed:review}])
      assert.deepEqual(await receipt(db),{state:'draft',...draft})
      assert.deepEqual(await repeat.readReorder(db,buyer,itemId,intent.requestId,clock,grant),{state:'review'})
      await stock.withdrawEstimate(db,buyer,plan,{...grant(),active:false})
    })
    // Even an old reader returning a formerly valid grant cannot revive it.
    await withStore('stock',async db=>{
      await assert.rejects(receipt(db),/補充提案の正本|利用停止/)
      await assert.rejects(repeat.storeReorder(db,buyer,itemId,decision,clock,grant),/補充提案の正本|利用停止/)
      assert.deepEqual((await db.query('select request_id from finance_exercise.repeat_draft')).rows,
        [{request_id:requestId}])
    })
    assert.deepEqual(source,original)
  }finally{await rm(dir,{recursive:true,force:true})}
})

// C04 / O01. Compare a single order and permission on both sides of the
// price deadline. The normal sample's permission expires before its price,
// so it cannot isolate this transition with a change to the clock alone.
test('same approved reorder stays intact across the last valid millisecond and the first requiring a new price',async()=>{
  const before=structuredClone({order100,balance,plan,sampleShop})
  const prior=offerToCustomer()
  const input=structuredClone(prior)
  const until=now+30000
  const priceRevision=randomUUID()
  const price={...priceBook,priceRevision,expiresAt:new Date(until).toISOString(),
    tiers:priceBook.tiers.map(t=>({...t,priceRevision,quoteId:randomUUID()}))}
  input.source.offer={...sampleShop.offer,price}
  const shop={...sampleShop,offer:input.source.offer,deliveryPriceRevision:priceRevision}
  input.published=warehouse.forecastReplenishment(buyer,input.source.offer,input.source.balance,input.source.plan)
  input.review=reorder.reviewReorder(buyer,itemId,input.source,input.published,now)
  assert.equal(input.review.expiresAt,until)
  assert.ok(Date.parse(input.source.permission.until)>until)
  assert.notEqual(prior.review.reviewKey,input.review.reviewKey)
  assert.throws(()=>approve(input),/承認/)
  input.decision={kind:'approve-draft',requestId:randomUUID(),reviewKey:input.review.reviewKey}
  const original=structuredClone(input)
  const approved=approve(input,until-1)
  const {intent}=approved.draft
  const choicesAt=nowMs=>[{...shop,nowMs}]
  const review=await customerReview(approved,choicesAt(until-1))
  const submitted=structuredClone({intent,review})
  const inspect=at=>drafts.checkDraft({...assigned,choices:choicesAt(at)},intent,review)
  const open=await inspect(until-1)
  assert.equal(open.state,'checked')
  assert.equal(open.dealId,caseId)
  assert.notEqual(open.dealId,order100.dealId)
  assert.deepEqual(open.lines,[{...prior.source.line,priceRevision}])
  assert.equal(open.target,null)
  // At the boundary the old approval cannot create a second draft. Even
  // a draft prepared in time has to return to pricing at the recipient.
  assert.throws(()=>approve(input,until),/価格の期限/)
  const expired=await inspect(until)
  assert.equal(expired.state,'quote')
  assert.match(expired.reason,/有効な価格/)
  assert.doesNotMatch(JSON.stringify(expired),/lines|grossJpy|agreementId|receipt|invoice|stamp/)
  assert.deepEqual({intent,review},submitted)
  assert.deepEqual(input,original)
  assert.deepEqual({order100,balance,plan,sampleShop},before)
})

// C04 / O01. Compare the callers at the same instant. A projected field is
// not an input operation. These are domain calls, not measured clicks or time.
function pairedInputs(){
  const valid=offerToCustomer()
  const {line,offer}=valid.source
  assert.ok(offer.price && line.design)
  const expired=structuredClone({...valid,source:{...valid.source,offer:{
    ...offer,price:{...offer.price,expiresAt:new Date(now).toISOString()},
  }}})
  const before=structuredClone({valid,expired,sampleChoices})
  assert.ok(Date.parse(offer.price.expiresAt)>now)
  assert.notEqual(order100.dealId,caseId)
  assert.deepEqual(offer.packing,standard.factoryPacking.packing)
  assert.deepEqual(valid.source.balance.master,{product:offer.product,packing:offer.packing})
  assert.deepEqual(line.delivery,{kind:'bulk',addressId:sampleShop.addressId})
  assert.deepEqual([line.quantity,line.design.revision,line.design.rights],[100,'D1','cleared'])
  assert.deepEqual({...expired.source.offer.price,expiresAt:offer.price.expiresAt},offer.price)
  assert.deepEqual({...expired.source,offer:{...expired.source.offer,price:offer.price}},valid.source)

  // The fixture supplies D1 and bulk delivery. Both callers explicitly use
  // transfer. One selects 100, the other identifies a stock item and
  // supplies an explicit decision only after the current offer is readable.
  const manual={quantity:100}, lookup={itemId}
  const planId=null
  const [open,stale]=[valid,expired].map(input=>{
    const {source,published}=input
    const choices=sampleChoices.map(s=>s.offer.price?.priceRevision===priceBook.priceRevision
      ? {...s,offer:source.offer} : s)
    const current=entry.checkoutEntry({mode:'approved',viewer:buyer,shop:choices[0],choices})
    assert.ok(current)
    const {shop}=current
    assert.equal(shop.nowMs,now)
    assert.deepEqual(shop.design,line.design)
    assert.deepEqual(warehouse.forecastReplenishment(buyer,source.offer,source.balance,source.plan),published)
    const selected=cart.selectLine(shop,manual.quantity,planId)
    const context={...assigned,choices}
    const proposal=()=>reorder.reviewReorder(buyer,lookup.itemId,source,published,now)
    return {shop,choices,selected,context,proposal}
  })

  return {valid,expired,before,line,manual,lookup,open,stale}
}

test('manual selection and replenishment use the same originals with only price expiry changed',async t=>{
  const {valid,expired,before,line,manual,lookup,open,stale}=pairedInputs()
  const payment='transfer'
  assert.equal(open.selected.state,'line')
  const added=cart.putLine([],open.selected)
  assert.equal(added.state,'cart')
  const summary=cart.reviewCart(open.shop,added.lines,payment,open.choices)
  assert.equal(summary.state,'summary')
  assert.equal(summary.reason,null)
  const checkout=cart.confirmCheckout(open.shop,added.lines,payment,summary.stamp,randomUUID(),open.choices)
  assert.equal(checkout.state,'review')
  const manualConfirmation={payment:summary.payment,fingerprint:await drafts.reviewFingerprint(summary)}
  assert.deepEqual(open.proposal(),valid.review)
  assert.deepEqual(Object.keys(valid.decision).sort(),['kind','requestId','reviewKey'])
  const approved=approve(valid)
  const {intent}=approved.draft
  assert.deepEqual(Object.keys(intent.lines[0]).sort(),['delivery','design','packingRevision','priceRevision',
    'quantity','sku','specRevision','unit'])
  const confirmation=await customerReview(approved,open.choices)
  assert.deepEqual(confirmation,manualConfirmation)
  assert.deepEqual(intent,{...checkout.intent,requestId:valid.decision.requestId})
  for(const checked of [
    await drafts.checkDraft(open.context,checkout.intent,manualConfirmation),
    await drafts.checkDraft(open.context,intent,confirmation),
  ]){
    assert.equal(checked.state,'checked')
    assert.equal(checked.dealId,caseId)
    assert.equal(checked.target,null)
    assert.deepEqual(checked.lines,[line])
  }

  assert.equal(stale.selected.state,'quote')
  assert.match(stale.selected.reason,/有効な価格/)
  assert.throws(stale.proposal,/価格の期限/)
  assert.throws(()=>approve(expired),/価格の期限/)
  // A previous selection or confirmation cannot bypass expiry. The Finance
  // exception and the Commerce quote below are separate checks, not a redirect.
  for(const held of [cart.reselect(stale.shop,intent.lines[0],stale.choices),
    await drafts.checkDraft(stale.context,checkout.intent,manualConfirmation),
    await drafts.checkDraft(stale.context,intent,confirmation)]){
    assert.equal(held.state,'quote')
    assert.equal(held.reason,stale.selected.reason)
    assert.equal('lines' in held,false)
  }
  assert.deepEqual({valid,expired,sampleChoices},before)
  t.diagnostic('Selection input: '+Object.keys(manual).join(', ')+'. D1 and bulk delivery from fixture, transfer explicitly supplied for both valid confirmations.')
  t.diagnostic('Proposal lookup: '+Object.keys(lookup).join(', ')+'. Valid price only: '+valid.decision.kind+
    ' (requestId and reviewKey supplied by the exercise), then fresh checkout confirmation. Line fields carried: '+
    Object.keys(intent.lines[0]).join(', ')+'.')
  t.diagnostic('Each path: 2 synthetic starts, 1 checked draft. On expiry, direct selection requires a quote and replenishment stops. Re-entry, correction returns and human seconds were not measured.')
})

// C04 / O01. This synthetic order and its separately bound line stand in for
// a history read. The portal's unrelated inspection example is not an order
// reader. Keep this bridge inside the test, never pass an approval to Checkout.
function startFromHistory(history,input,current,reuse){
  const {source,published}=input
  const {shop,choices}=current
  const steps=[]
  steps.push('read-history')
  const order=operations.requireAgreement(history.order,ref,'synthetic')
  const previous=structuredClone(history.line)
  reorder.requireReorderAccess(buyer,itemId,source,now)
  assert.deepEqual([source.order,source.ref,source.line],[order,ref,previous])
  assert.deepEqual([shop.scope,shop.design,shop.addressId,shop.rates],
    [buyer,previous.design,previous.delivery.addressId,history.rates])
  assert.deepEqual([shop.offer.product,shop.offer.packing,standard.factoryPacking],
    [history.product,history.factory.packing,history.factory])
  assert.deepEqual(source.offer,shop.offer)
  if(!reuse)return {steps,previous}

  // On expiry the replenishment itself must stop. This harness explicitly
  // opens ordinary quantity selection for a quote, not an automatic redirect.
  const snapshot={...source,order,line:previous}
  const propose=()=>reorder.reviewReorder(buyer,itemId,snapshot,published,now)
  steps.push('check-proposal')
  if(current.selected.state==='quote'){
    assert.throws(propose,/価格の期限/)
    steps.push('reselect-for-quote')
    const held=cart.reselect(shop,previous,choices)
    assert.equal(held.state,'quote')
    assert.equal(held.reason,current.selected.reason)
    return {steps,previous}
  }
  const review=propose()
  assert.deepEqual(review.sourceOrder,ref)
  steps.push('approve-draft')
  const decision={kind:'approve-draft',requestId:randomUUID(),reviewKey:review.reviewKey}
  const {intent}=reorder.approvedDraft(buyer,itemId,snapshot,published,now,decision).draft
  assert.deepEqual(intent.lines,[previous])
  steps.push('reselect')
  const selected=cart.reselect(shop,intent.lines[0],choices)
  assert.equal(selected.state,'line')
  assert.deepEqual(selected.selection,previous)
  return {steps,previous,requestId:intent.requestId,row:{selection:selected.selection,stamp:selected.stamp}}
}

test('count Checkout events from the same synthetic order history to confirmation or quote, including cart preparation',async t=>{
  const {valid,expired,before,line,open,stale}=pairedInputs()
  const history=structuredClone({order:order100,line,factory:standard.factoryPacking,
    product:standard.paperCup,rates:sampleShop.rates})
  const original=structuredClone(history)
  assert.throws(()=>startFromHistory({...history,order:{...order100,seq:2}},valid,open,true),/承認済みの注文版/)
  assert.throws(()=>startFromHistory({...history,order:{...order100,clientId:'other'}},valid,open,true),/承認済みの注文版/)
  const html=(await preview.previewHtml('commerce')).replace(/<script>[\s\S]*<\/script>/,'')
  assert.ok(!html.includes('<script') && html.includes('id="root"') && html.includes('.co-shop'))
  const code=await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client'
    import {Checkout} from './src/components/commerce/checkout'
    import {emptyBasket,readBasket,saveBasket} from './src/lib/commerce/cart-store'
    const log=window.observed={clicks:[],inputs:0,variants:0,reviews:[],preSaves:0}
    window.readCart=choices=>readBasket(choices[0],choices)
    window.prepareCart=async({choices,row})=>{
      await saveBasket(choices[0],{...emptyBasket,revision:1,lines:[row]})
      log.preSaves++
    }
    window.mount=({viewer,choices})=>{
      const shop=choices[0]
      document.addEventListener('click',event=>{
        const button=event.target.closest('button')
        if(button)log.clicks.push(button.matches('.co-tier')?'quantity':button.textContent.trim())
      },true)
      document.addEventListener('input',()=>{log.inputs++},true)
      document.addEventListener('change',event=>{
        if(event.target.matches('.co-variant select'))log.variants++
      },true)
      createRoot(document.getElementById('root')).render(<Checkout mode="approved" viewer={viewer}
        shop={shop} choices={choices} resume onReview={intent=>log.reviews.push(intent)}/>)
    }`},bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},
    define:{'process.env.NODE_ENV':'"production"'}})
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  const here='http://127.0.0.1:31906/'
  try{
    for(const width of [390,1280]){
      const phone=width===390
      for(const path of ['manual','reuse','expired-manual','expired-reuse','prior-cart']){
        const probe=path==='prior-cart'
        const reuse=path.endsWith('reuse')
        const quote=path.startsWith('expired')
        const seeded=reuse&&!quote
        const choices=quote?stale.choices:open.choices
        const context=await browser.newContext({viewport:{width,height:phone?844:900},
          hasTouch:phone,isMobile:phone,serviceWorkers:'block',offline:true})
        try{
          /** @type {string[]} */
          const failures=[]
          const page=await context.newPage()
          page.setDefaultTimeout(7500)
          page.on('pageerror',error=>failures.push(error.message))
          page.on('console',msg=>{if(msg.type()==='error')failures.push('console error')})
          context.on('page',()=>failures.push('additional page'))
          await context.route('**/*',route=>{
            const r=route.request()
            if(r.url()===here && r.isNavigationRequest() && r.method()==='GET')
              return route.fulfill({contentType:'text/html; charset=utf-8',body:html})
            failures.push('unexpected '+r.resourceType())
            return route.abort()
          })
          await page.goto(here)
          assert.equal(await page.evaluate(()=>navigator.onLine),false)
          await page.addScriptTag({content:code.outputFiles[0].text})
          const read=()=>page.evaluate('window.observed')
          const inspect=(catalog=choices)=>page.evaluate(c=>window.readCart(c),catalog)
          const save=row=>page.evaluate(input=>window.prepareCart(input),{choices,row})
          const mount=catalog=>page.evaluate(input=>window.mount(input),{viewer:buyer,choices:catalog})
          const {steps,previous,row,requestId}=startFromHistory(history,quote?expired:valid,
            quote?stale:open,reuse||probe)
          assert.deepEqual(await inspect(),{revision:0,lines:[],payment:'transfer',pending:null,accepted:[]})
          if(probe){
            // Outside the paired counts: a different cart wins the first
            // write. History must neither replace it nor revive its old price.
            const other=cart.selectLine(choices[1],previous.quantity,null)
            assert.equal(other.state,'line')
            assert.equal(other.selection.design.revision,'D2')
            await save({selection:other.selection,stamp:other.stamp})
            await assert.rejects(save(row),/別の画面でカートが変わりました/)
            const kept=await inspect()
            assert.equal(kept.revision,1)
            assert.deepEqual(kept.lines,[{selection:other.selection,stamp:other.stamp}])
            const old=await inspect(stale.choices)
            assert.deepEqual(old.lines,[{selection:other.selection,stamp:''}])
            await mount(stale.choices)
            await page.getByRole('button',{name:'選び直す',exact:true}).waitFor()
            assert.match(await page.locator('.co-end').innerText(),/有効な価格[\s\S]*D2/)
            assert.equal(await page.getByRole('button',{name:/注文内容を確認|確認を完了/}).count(),0)
            assert.deepEqual(await inspect(),kept)
            assert.deepEqual([(await read()).reviews.length,failures],[0,[]])
            t.diagnostic('Separate prior-cart probe at '+width+'px: D2 retained, expired price blocked.')
            continue
          }
          const expected=seeded?['check-proposal','approve-draft','reselect']:
            reuse?['check-proposal','reselect-for-quote']:[]
          assert.deepEqual(steps,['read-history',...expected])
          assert.equal(!!row,seeded)
          if(row)await save(row)
          const prepared=await inspect()
          assert.equal(prepared.revision,seeded?1:0)
          assert.deepEqual(prepared.lines,row?[row]:[])
          await mount(choices)
          /** @param {string|RegExp} name */
          const press=async name=>{
            const button=page.getByRole('button',{name,exact:typeof name==='string'})
            if(phone)await button.tap()
            else await button.click()
          }
          if(!seeded){
            await page.getByRole('heading',{name:'紙カップ 350ml'}).waitFor()
            assert.equal(await page.getByRole('combobox',{name:'商品・デザイン'}).inputValue(),'0')
            await press(new RegExp('^'+previous.quantity+previous.unit))
            await press(quote?'見積条件を確認':'カートに入れる')
          }
          if(quote){
            await page.getByRole('heading',{name:'見積依頼の下書き'}).waitFor()
            assert.match(await page.locator('.co-end').innerText(),/デザイン D1[\s\S]*100個[\s\S]*有効な価格/)
            assert.equal(await page.getByRole('button',{name:/注文内容を確認|確認を完了/}).count(),0)
          }else{
            const note=seeded?'カートを復元しました。まだ注文していません。':'この端末にカートを保存しました。'
            await page.getByText(note,{exact:true}).waitFor()
            assert.match(await page.locator('.co-item').innerText(),/デザイン D1[\s\S]*100個/)
            assert.equal((await read()).reviews.length,0)
            assert.equal(await page.getByRole('combobox',{name:'支払い方法'}).inputValue(),'transfer')
            assert.equal(await page.locator('.co-total strong').innerText(),'¥2,787')
            const ready=await inspect()
            assert.equal(ready.revision,1)
            assert.deepEqual(ready.lines,[{selection:previous,stamp:open.selected.stamp}])
            assert.deepEqual([ready.pending,ready.accepted],[null,[]])
            await press('注文内容を確認')
            await page.getByRole('heading',{name:'注文内容の確認'}).waitFor()
            assert.equal(await page.locator('.co-total strong').innerText(),'¥2,787')
            assert.equal((await read()).reviews.length,0)
            await press('確認を完了')
            await page.getByRole('heading',{name:'注文内容を確認しました'}).waitFor()
          }
          const observed=await read()
          const {inputs,variants,reviews,preSaves}=observed
          /** @type {string[]} */
          const clicks=observed.clicks
          const confirm=['注文内容を確認','確認を完了']
          assert.deepEqual(clicks,quote?['quantity','見積条件を確認']:seeded?confirm:['quantity','カートに入れる',...confirm])
          assert.deepEqual([inputs,variants,reviews.length],[0,0,quote?0:1])
          const final=await inspect()
          assert.equal(preSaves,seeded?1:0)
          assert.deepEqual([final.revision,final.lines,final.pending,final.accepted.length],
            [quote?0:3,[],null,quote?0:1])
          if(!quote){
            assert.ok(drafts.requestNumber(reviews[0].requestId))
            assert.notEqual(reviews[0].requestId,requestId)
            assert.notEqual(reviews[0].requestId,valid.decision.requestId)
            assert.deepEqual(final.accepted,[await drafts.reviewFingerprint({stamp:cart.selectionKey([previous])})])
            assert.deepEqual(reviews[0],{clientId:buyer.clientId,dealId:null,lines:[previous],requestId:reviews[0].requestId})
          }
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
          assert.deepEqual(failures,[])
          t.diagnostic(JSON.stringify({width,path,steps,preSaves,checkoutSaves:final.revision-preSaves,
            buttonClicks:clicks.length,inputs,variants,
            quantitySelections:clicks.filter(s=>s==='quantity').length,
            back:clicks.filter(s=>/戻る|見直す|選び直す/.test(s)).length,
            reviewOpens:clicks.filter(s=>s==='注文内容を確認').length,
            quoteOpens:clicks.filter(s=>s==='見積条件を確認').length,
            checkoutConfirmations:reviews.length,businessReturnRate:null,humanSeconds:null}))
        }finally{await context.close()}
      }
    }
    assert.deepEqual({valid,expired,sampleChoices},before)
    assert.deepEqual(history,original)
    t.diagnostic('Test-only history bridge. Count browser actions separately from automated steps and saved cart revisions. Expired proposals stop; the harness opens ordinary quote selection. No measured human effort or return rate.')
  }finally{await browser.close()}
})

test('the recipient requires a new quote when current goods, delivery, design rights or prices differ from the reviewed draft',async()=>{
  const result=approve(offerToCustomer())
  const confirmation=await customerReview(result)
  const {intent}=result.draft
  const {offer,design}=sampleShop
  const priceRevision=randomUUID()
  const revisedPrice={...priceBook,priceRevision,tiers:priceBook.tiers.map(t=>({...t,priceRevision}))}
  const changedTerms=[
    ['different design',sampleChoices[1]],['different specification',sampleChoices[2]],['different SKU',sampleChoices[3]],
    ['unknown artwork',{...sampleShop,design:null}],
    ['pending rights',{...sampleShop,design:{...design,rights:'pending'}}],
    ['unresolved packaging',{...sampleShop,offer:{...offer,packing:null}}],
    ['revised carton',{...sampleShop,offer:{...offer,packing:{...offer.packing,unitsPerCarton:200}}}],
    ['missing price',{...sampleShop,offer:{...offer,price:null}}],
    ['expired price',{...sampleShop,nowMs:Date.parse(priceBook.expiresAt)}],
    ['new price revision at the same amount',{...sampleShop,deliveryPriceRevision:priceRevision,
      offer:{...offer,price:revisedPrice}}],
    ['other delivery price',{...sampleShop,deliveryPriceRevision:randomUUID()}],
    ['changed destination',{...sampleShop,addressId:randomUUID()}],
    ['changed gross',{...sampleShop,offer:{...offer,price:{...priceBook,
      tiers:[{...priceBook.tiers[0],grossJpy:2788}]}}}],
  ]
  for(const [name,current] of changedTerms){
    const checked=await drafts.checkDraft({...assigned,choices:[current]},intent,confirmation)
    assert.equal(checked.state,'quote',name)
    assert.ok(checked.reason,name)
    assert.equal('lines' in checked,false,name)
  }
})
