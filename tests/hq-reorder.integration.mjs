// Joint synthetic exercise only. The browser uses a disposable local cart.
// No connected inventory, account, order adapter or real payment.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import preview from './previews/preview.ts'
import standard from './fixtures/standard-cup.ts'
import inventory from './fixtures/finance-warehouse.ts'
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

// Test-only bridge into the existing local cart. Neither the proposed receipt
// number nor the original approval is used to confirm the new selection.
test('count Checkout events for manual selection and a test-seeded cart, with expiry held separately',async t=>{
  const {valid,expired,before,line,open,stale}=pairedInputs()
  const html=(await preview.previewHtml('commerce')).replace(/<script>[\s\S]*<\/script>/,'')
  assert.ok(!html.includes('<script') && html.includes('id="root"') && html.includes('.co-shop'))
  const code=await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client'
    import {Checkout} from './src/components/commerce/checkout'
    import {emptyBasket,saveBasket} from './src/lib/commerce/cart-store'
    window.mount=async()=>{
      const {viewer,choices,row}=window.inputs
      const shop=choices[0]
      if(row) await saveBasket(shop,{...emptyBasket,revision:1,lines:[row]})
      const log=window.observed={clicks:[],inputs:0,variants:0,reviews:[]}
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
      // New exercise decision per run. A failed proposal opens no screen,
      // so its missing event count must never enter the comparison as zero.
      assert.throws(stale.proposal,/価格の期限/)
      const decision={kind:'approve-draft',requestId:randomUUID(),reviewKey:open.proposal().reviewKey}
      const {intent}=approve({...valid,decision}).draft
      const selected=cart.reselect(open.shop,intent.lines[0],open.choices)
      assert.equal(selected.state,'line')
      assert.deepEqual(selected.selection,line)
      for(const path of ['manual','seeded','expired']){
        const seeded=path==='seeded', quote=path==='expired'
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
          await page.evaluate(inputs=>{Object.assign(window,{inputs})},{viewer:buyer,choices,
            row:seeded?{selection:selected.selection,stamp:selected.stamp}:null})
          await page.addScriptTag({content:code.outputFiles[0].text})
          await page.evaluate('window.mount()')
          const read=()=>page.evaluate('window.observed')
          /** @param {string|RegExp} name */
          const press=async name=>{
            const button=page.getByRole('button',{name,exact:typeof name==='string'})
            if(phone)await button.tap()
            else await button.click()
          }
          if(!seeded){
            await page.getByRole('heading',{name:'紙カップ 350ml'}).waitFor()
            assert.equal(await page.getByRole('combobox',{name:'商品・デザイン'}).inputValue(),'0')
            await press(/^100個/)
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
            await press('注文内容を確認')
            await page.getByRole('heading',{name:'注文内容の確認'}).waitFor()
            assert.equal(await page.locator('.co-total strong').innerText(),'¥2,787')
            assert.equal((await read()).reviews.length,0)
            await press('確認を完了')
            await page.getByRole('heading',{name:'注文内容を確認しました'}).waitFor()
          }
          const observed=await read()
          const {inputs,variants,reviews}=observed
          /** @type {string[]} */
          const clicks=observed.clicks
          const confirm=['注文内容を確認','確認を完了']
          assert.deepEqual(clicks,quote?['quantity','見積条件を確認']:seeded?confirm:['quantity','カートに入れる',...confirm])
          assert.deepEqual([inputs,variants,reviews.length],[0,0,quote?0:1])
          if(!quote){
            assert.notEqual(reviews[0].requestId,intent.requestId)
            assert.deepEqual(reviews[0],{...intent,requestId:reviews[0].requestId})
          }
          assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
          assert.deepEqual(failures,[])
          t.diagnostic(JSON.stringify({width,path,buttonClicks:clicks.length,inputs,variants,
            quantitySelections:clicks.filter(s=>s==='quantity').length,
            back:clicks.filter(s=>/戻る|見直す|選び直す/.test(s)).length,
            reviewOpens:clicks.filter(s=>s==='注文内容を確認').length,
            quoteOpens:clicks.filter(s=>s==='見積条件を確認').length,
            checkoutConfirmations:reviews.length}))
        }finally{await context.close()}
      }
    }
    assert.deepEqual({valid,expired,sampleChoices},before)
    t.diagnostic('Test bridge only. Expired proposal stopped before Checkout. Its screen events, business returns and human seconds are unmeasured.')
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
