// Explicit joint review only. Run in an isolated snapshot with all five tracks.
// Missing tracks fail this run. The default unit suite remains independent.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import preview from './preview.ts'
import fixture from '../fixtures/standard-cup.ts'
import operations from '../../src/lib/contracts/operations.ts'
import supply from '../../src/lib/product/catalog.ts'
import factory from '../fixtures/product-reply.ts'
import cart from '../../src/lib/commerce/checkout.ts'
import finance from '../../src/lib/finance/exercise.ts'
import collections from '../../src/lib/finance/collections.ts'
import accounting from '../../src/lib/finance/accounting.ts'
import growth from '../../src/lib/growth/outcome.ts'
import director from '../../src/lib/growth/director.ts'
import pilot from '../fixtures/growth.ts'
import drafts from '../../src/lib/commerce/draft.ts'
import corporate from '../fixtures/enterprise.ts'
import {prepareSites} from './hq-orders.mjs'

const {buyer,paperCup,priceBook,carton,factoryPacking,order100,exerciseNow,sales}=fixture
const time=Date.parse(exerciseNow)

const routes=new Set(['共通デザイン','商品・入稿','素材比較','購入','入金','在庫','営業','法人','マイページ','経営','案件進行'])
async function operate(page,name) {
  if (routes.has(name)) {
    await page.getByRole('button',{name:'画面一覧',exact:true}).press('Enter')
    const drawer=page.getByRole('dialog',{name:'画面一覧'})
    await drawer.getByRole('button',{name,exact:true}).press('Enter')
    await drawer.waitFor({state:'detached'})
  } else await page.getByRole('button',{name,exact:true}).press('Enter')
}

// One synthetic invoice, two individually matched receipt entries. This is
// a test mapping, not a journal writer or a source of recognized revenue.
function checkReceipts(order,requests,sources,balance){
  const {accountingReview,mockAccounting}=accounting
  const {clientId:partyId,dealId,agreementId,seq}=order
  const map={companyId:'company-1',officeId:'office-1',bankCompanyId:'company-1',partyId,dealId,
    partner:'party-A',project:'project-A',department:'demo',account:'mock-account',taxCategory:'reviewed',
    closedThrough:'2026-12-31'}
  assert.deepEqual([balance.funded,balance.holds,balance.remainingJpy],[true,[],0])
  const rows=requests.map(request=>{
    const {fact,statementId,reportId,reviewer}=sources.bank.match(request)
    assert.deepEqual([fact.clientId,fact.dealId,fact.agreementId,fact.seq,fact.requestId],
      [partyId,dealId,agreementId,seq,request.requestId])
    assert.deepEqual([fact.refundJpy,fact.disputedJpy,fact.paidJpy-fact.merchantFeeJpy],[0,0,fact.bankNetJpy])
    const source={companyId:map.companyId,kind:'customer-receipt',sourceId:reportId,revision:1,partyId,
      dealId,originalId:agreementId,bankReference:statementId,postedOn:'2027-01-05',
      amount:{currency:fact.currency,minor:fact.paidJpy},carryingJpy:fact.paidJpy,settledJpy:fact.paidJpy,
      feeJpy:fact.merchantFeeJpy,state:'reconciled',action:'propose',replaces:null}
    const read=(entries,prior)=>accountingReview(reviewer,source,map,mockAccounting(map.officeId,entries),prior)
    const first=read([],[])
    assert.equal(first.state,'draft')
    return {read,attempt:first.candidate,paid:fact.paidJpy,fee:fact.merchantFeeJpy,net:fact.bankNetJpy}
  })
  assert.deepEqual(rows.map(r=>[r.paid,r.fee,r.net]),[[1394,42,1352],[1393,0,1393]])
  assert.equal(new Set(rows.map(r=>r.attempt.bankReference)).size,2)
  const prior=rows.map(r=>({attempt:r.attempt,result:'accepted'}))
  // Pin the expected entries independently of the generated candidates.
  // The sample accounting data is neither a live ledger nor evidence of a sale.
  const receipt=(report,bankReference,amount,fee,externalId)=>{
    const origin=JSON.stringify(['office-1','company-1','customer-receipt',report])
    const content=JSON.stringify([buyer.clientId,order100.dealId,order100.agreementId,'2027-01-05','JPY',
      amount,amount,amount,fee,'propose',null,'party-A','project-A','demo','mock-account','reviewed'])
    return {origin,officeId:'office-1',revision:1,key:JSON.stringify([origin,1]),content,
      bankReference,differenceJpy:0,externalId}
  }
  const advance=amount=>receipt('report-DEMO-ADV','payout-TEST-DEMO-ADV',amount,42,'receipt-A')
  const entries=[advance(1394),receipt('report-DEMO-BAL','TEST-DEMO-BAL',1393,0,'receipt-B')]
  const offByOne=[advance(1395),entries[1]]
  assert.equal(rows[0].read(offByOne,prior).state,'review')
  assert.deepEqual(rows[1].read(offByOne,prior),{state:'matched',externalId:'receipt-B'})
  for(const [i,row] of rows.entries()){
    assert.deepEqual({...row.attempt,externalId:entries[i].externalId},entries[i])
    // Accepted with only the OTHER instalment on file is still unresolved.
    assert.equal(row.read([entries[1-i]],prior).state,'review')
    assert.equal(row.read([...entries,entries[i]],prior).state,'review')
    assert.deepEqual(row.read(entries,prior),{state:'matched',externalId:entries[i].externalId})
  }
}

test('one paper cup, four consumers of the same revisions, no cart-to-agreement shortcut', async()=>{
  const material=supply.sampleD1.material
  const source=supply.cupReader({
    buyer,product:paperCup,price:priceBook,material,pricing:factory.cupReplyExample.source.pricing,
    supply:{factoryId:factoryPacking.factoryId,packingRevision:carton.packingRevision},
    cartons:[{...factoryPacking,materialRevision:material.revision}],
  })
  const offer=await source.offer(buyer,paperCup)
  assert.deepEqual(offer,fixture.cupOffer)
  assert.equal(await source.offer({...buyer,actorId:pilot.id(620)},paperCup),null)
  assert.ok(!JSON.stringify(offer).includes(factoryPacking.factoryId))
  const proof=supply.inspectCup(offer,supply.sampleD1)
  const design={sku:paperCup.sku,specRevision:paperCup.specRevision,clientId:buyer.clientId,
    id:pilot.id(625),revision:'D1',rights:'cleared'}
  const store={offer,scope:buyer,deliveryPriceRevision:offer.price.priceRevision,invoiceTaxPercent:order100.invoice.tax_rate,
    nowMs:time,design,addressId:pilot.id(626),plans:[],financing:null,
    rates:{direct:0,inbound:null,cartonMonth:null,perDispatch:null,perCarton:null,perDelivery:null,taxPercent:10}}
  const selection=cart.selectLine(store,100,null)
  assert.equal(selection.state,'line')
  assert.equal(selection.totals.cubicMetres,proof.cubicMetres)
  const review=cart.reviewCart(store,[selection],'transfer')
  const unchecked=cart.reviewCart({...store,invoiceTaxPercent:null},[selection],'transfer')
  assert.ok(unchecked.reason && unchecked.total===null)
  const check=cart.reviewSession()
  const action=check(store,[selection],'transfer',review.stamp,pilot.id(630))
  assert.equal(action.state,'review')
  assert.equal(action.intent.dealId,null)
  assert.equal(check(store,[selection],'transfer',review.stamp,pilot.id(630)).state,'quote')
  assert.throws(()=>operations.requireAgreement(action.intent,pilot.facts.ref,'synthetic'))
  const dealId=pilot.facts.ref.dealId
  const ctx={scope:buyer,assignment:{actorId:buyer.actorId,clientId:buyer.clientId,dealId},
    deal:{id:dealId,client_id:buyer.clientId,simple_status:'quoting',archived_at:null},choices:[store]}
  const confirmation={payment:'transfer',fingerprint:await drafts.reviewFingerprint(review)}
  const checked=await drafts.checkDraft(ctx,action.intent,confirmation)
  assert.equal(checked.state,'checked')
  assert.equal(checked.dealId,dealId)
  assert.deepEqual(checked.lines,[selection.selection])
  assert.throws(()=>operations.requireAgreement(checked,pilot.facts.ref,'synthetic'))
  for(const context of [
    {...ctx,assignment:{...ctx.assignment,actorId:pilot.id(621)}},
    {...ctx,deal:{...ctx.deal,client_id:pilot.id(622)}},
    {...ctx,deal:{...ctx.deal,simple_status:'agreed'}},
  ])assert.equal((await drafts.checkDraft(context,action.intent,confirmation)).state,'blocked')
  for(const other of [{...store,nowMs:Date.parse(priceBook.expiresAt)+1},
    {...store,design:{...design,revision:'D2'}},{...store,offer:{...offer,packing:null}}])
    assert.equal((await drafts.checkDraft({...ctx,choices:[other]},action.intent,confirmation)).state,'quote')
  for (const design of [null,{...store.design,rights:'pending'}])
    assert.equal(cart.selectLine({...store,design},100,null).state,'quote')

  // Independently supplied, immutable Operations / CRM link. No new deal or
  // payment can be created using the browser's request or the price it displayed.
  const order=operations.requireAgreement(order100,pilot.facts.ref,'synthetic')
  assert.equal(order.clientId,action.intent.clientId)
  assert.equal(pilot.facts.link.deal_id,order.dealId)
  assert.equal(pilot.facts.link.agreement_id,order.agreementId)
  assert.equal(pilot.facts.link.seq,order.seq)
  assert.deepEqual([review.total,review.goodsTax,review.services],[order.invoice.total_jpy,order.invoice.tax_jpy,0])
  for(const state of ['pending','mismatch']){
    const hold=finance.exerciseSettlement(order,buyer,state,time,42)
    assert.ok(hold.holds.length && !hold.funded && !hold.ship)
  }
  const {requests,sources}=finance.exerciseRecords(order,buyer,'balance',time,42)
  const balance=collections.reconcileCollections(order,requests,sources)
  checkReceipts(order,requests,sources,balance)
  const {flow,source:crm}=pilot.exercise()
  const draft=await flow.prepare(pilot.event,sales)
  crm.complete()
  await flow.review(pilot.reviewer,draft.requestId,pilot.accepted)
  const lead=await flow.handoff(sales,draft.requestId)
  // Matched cash is not permission to fill in the separate sales record.
  // Keep the known cost while sales are open, then withhold just the cost.
  const open={...pilot.facts,order,state:'open',bookedJpy:null}
  assert.equal(open.costJpy,1800)
  for(const value of [balance.creditedJpy,balance.bankNetJpy,order.invoice.subtotal_jpy])
    assert.throws(()=>growth.projectOutcome(lead,{...open,bookedJpy:value}),/会計上の売上/)
  const recognized={...pilot.facts,order}
  for(const [facts,booked,gross] of [[open,null,null],[{...recognized,costJpy:null},2533,null],[recognized,2533,733]]){
    const view=director.adviseGrowth(pilot.director,lead,facts,pilot.conditions)
    assert.deepEqual([view.bookedJpy,view.grossProfitJpy],[booked,gross])
    if(gross===null)assert.equal(view.contributionJpy,null)
    assert.equal(view.reasons.includes('売上未確定・取消'),booked===null)
  }
  const result=growth.projectOutcome(lead,recognized)
  assert.equal(result.orderedGrossJpy,balance.creditedJpy)
  assert.equal(result.orderedGrossJpy,balance.bankNetJpy+balance.merchantFeeJpy)
  assert.deepEqual([result.orderedGrossJpy,balance.merchantFeeJpy,balance.bankNetJpy,balance.remainingJpy,
    result.bookedJpy,result.grossProfitJpy],[2787,42,2745,0,2533,733])
  assert.ok(!balance.manufacture && !balance.ship)
  assert.equal(result.shares.reduce((sum,row)=>sum+row.whole,0),80)
  const mismatch={...order,invoice:{...order.invoice,subtotal_jpy:5066,tax_jpy:508,total_jpy:5574,
    payment_conditions:{...order.invoice.payment_conditions,upfront_jpy:'2787',shipment_required_jpy:'2787'}}}
  assert.throws(()=>growth.projectOutcome(lead,{...pilot.facts,order:mismatch}),/請求明細/)
  assert.throws(()=>finance.exerciseSettlement(mismatch,buyer,'balance',time,42),/請求明細/)
})

test('corporate price covers all deliveries, approvals are separate from the checkout and historical movements',()=>{
  const c=corporate.enterpriseSample()
  const result=prepareSites(c)
  assert.deepEqual([result.amountJpy,result.quantity,result.cartons],[13200,500,5])
  const stages=result.approve()
  assert.deepEqual(stages.map(p=>[p.shipped,p.accepted,p.returned,p.pending,p.retained]),
    [[0,0,0,500,0],[500,400,0,100,400],[500,500,0,0,500],[500,500,100,0,400]])
  for(const patch of [{amountJpy:15180},{coverage:'freight-extra'},{taxRate:8},{creditJpy:13199},
    {priceRevision:priceBook.priceRevision},{clientId:pilot.id(623)}])
    assert.throws(()=>prepareSites({...c,contract:{...c.contract,...patch}}))
  const changed=corporate.enterpriseSample(),fresh=prepareSites(changed)
  changed.allocations[0].quantity+=100
  changed.allocations[1].quantity-=100
  assert.throws(()=>fresh.approve())
  assert.throws(()=>operations.requireAgreement(result,order100,'synthetic'))
})

test('another application cannot adopt the historical receipts or leave a hidden approval after a hold',()=>{
  const other=corporate.enterpriseSample()
  other.intent.requestId=pilot.id(687)
  const revised=corporate.enterpriseSample()
  revised.revision++
  const reallocated=corporate.enterpriseSample()
  reallocated.allocations[0].quantity+=100
  reallocated.allocations[1].quantity-=100
  for(const c of [other,revised,reallocated,corporate.enterpriseTaxSample()]){
    const view=prepareSites(c)
    assert.throws(()=>view.approve(),/履歴/)
    // A failure must have left no old approval. A separate design exercise
    // may decide this request later, without inheriting any historical receipt.
    c.nowMs+=1
    const decision=corporate.approveEnterprise(c,corporate.reviewEnterprise(c),c.approver)
    assert.equal(decision.approvedAt,c.nowMs)
    const opened=corporate.enterpriseProgress(c,decision,[])
    assert.deepEqual([opened.accepted,opened.returned,opened.shipped],[0,0,0])
  }
})

for (const width of [320,360,1280]) test(`isolated review from product to all workspaces at ${width}px`,
  ()=>preview.withPreview('handoff',width,async(page,snap)=>{
    const button=name=>page.getByRole('button',{name,exact:true})
    const key=name=>operate(page,name)
    const text=value=>page.getByText(value,{exact:true}).filter({visible:true}).first().waitFor()
    const hundred=()=>page.getByRole('button',{name:/^100個/}).press('Enter')
    const elapsed=[]
    async function step(action,done){
      const start=performance.now()
      await key(action)
      await text(done)
      elapsed.push([action,Math.round(performance.now()-start)])
    }
    const bottom=await button('画像なしで見積へ').evaluate(el=>el.getBoundingClientRect().bottom)
    assert.ok(bottom<=page.viewportSize().height,'Entry action should be visible')
    await page.getByRole('slider',{name:'紙カップの3D回転'}).press('ArrowRight')
    await key('寸法')
    await snap('cup',true)
    await page.getByRole('radio',{name:'深緑'}).check()
    if (width===1280) {
      const bytes=await page.evaluate(()=>{
        const c=document.createElement('canvas')
        c.width=120;c.height=120
        c.getContext('2d').fillRect(24,24,72,72)
        return c.toDataURL('image/png').split(',')[1]
      })
      await page.getByLabel('デザイン画像',{exact:true}).setInputFiles({
        name:'unreviewed.png',mimeType:'image/png',buffer:Buffer.from(bytes,'base64')})
      await page.locator('summary:visible').first().press('Enter')
      const vertical=page.getByRole('slider',{name:'上下'})
      await vertical.press('ArrowLeft')
      await page.getByRole('checkbox',{name:/権利/}).check()
      await step('このデザインで見積へ','深緑 · 画像 第2版・審査前')
      await page.getByText(/mm.*中央から上1.0 mm（仮）/).waitFor()
    } else await step('画像なしで見積へ','深緑 · 画像なし')
    await hundred()
    assert.equal(await button('カートに入れる').count(),0)
    await step('見積条件を確認','見積依頼の下書き')
    assert.equal(await button('確認を完了').count(),0)
    assert.ok(!(await page.locator('body').innerText()).includes('unreviewed.png'))
    await snap('quote')
    await key('デザインに戻る')
    await button('別の審査済み見本で数量を選ぶ').waitFor()
    assert.ok(await page.getByRole('radio',{name:'深緑'}).isChecked())
    if(width===1280)assert.ok(await page.getByRole('checkbox',{name:/権利/}).isChecked())
    await step('購入','審査済みの見本')
    await hundred()
    await key('カートに入れる')
    await page.getByRole('heading',{name:'カート'}).waitFor()
    await key('注文内容を確認')
    await text('注文内容の確認')
    await snap('review',true)
    await step('確認を完了','注文内容を確認しました')
    await step('入金','銀行明細を照合')
    await step('銀行明細と照合する','不一致のため保留')
    await step('最新の記録で再照合','前受金を確認済み')
    await text('1,352円')
    await text('1,393円')
    await snap('receipt')
    await step('営業','営業案内の同意あり')
    await step('下書きを作成','下書きを確認する')
    await key('審査担当の画面へ')
    await page.locator('.proposal-review').waitFor()
    const submit=button('確認結果を営業に戻す')
    assert.ok(await submit.isDisabled())
    const types=async()=>page.evaluate(()=>document.activeElement?.tagName)
    let keys=0
    const press=async value=>{keys++;await page.keyboard.press(value)}
    await press('Tab')
    await press('Tab')
    for (let i=0;i<5;i++) {
      assert.equal(await page.evaluate(()=>document.activeElement?.getAttribute('type')),'checkbox')
      await press('Space')
    }
    for (const value of ['4','3','4','5','4']) {
      assert.equal(await types(),'SELECT')
      await press(value)
    }
    assert.ok(await submit.isDisabled())
    assert.equal(await types(),'TEXTAREA')
    await page.keyboard.insertText('見積と納期は別に確認します。')
    await press('Tab')
    assert.equal(await submit.evaluate(el=>document.activeElement===el),true)
    await press('Enter')
    assert.equal(keys,14)
    await step('成約後の記録を見る','733円')
    await text('2,787円')
    await text('2,533円')
    await snap('outcome')
    await step('法人','13,200円')
    const sites=page.getByRole('table',{name:'拠点ごとの数量'})
    assert.equal(await sites.getByRole('row').count(),3)
    assert.equal(await page.locator('button.work-primary:visible').count(),1)
    await snap('application',true)
    await step('承認担当の画面へ','承認担当が判断')
    await step('社内承認を試す','社内承認済み')
    await step('分納の記録を見る','拠点Bで100個が未検収')
    await snap('split',true)
    await step('残りの検収を見る','全拠点で検収済み')
    await step('返品の記録を見る','拠点Bから100個を返品')
    await text('受取数（返品後） 400個')
    await snap('returned',true)
    await step('最初から見る','本部で申請内容を確認')
    await key('購入')
    await text('注文内容を確認しました')
    assert.equal(await button('確認を完了').count(),0)
    assert.ok(await page.evaluate(()=>document.querySelectorAll('a[href],form').length===0))
    console.log('Observed keyboard to visible (ms)',width,JSON.stringify(elapsed))
  }))

for (const width of [320,1280]) test(`one optional estimate from checkout to stock, one-yen hold at ${width}px`,
  ()=>preview.withPreview('handoff',width,async(page,snap)=>{
    const button=name=>page.getByRole('button',{name,exact:true})
    const key=name=>operate(page,name)
    const stock=()=>page.getByRole('region',{name:'在庫と保管料'})
    const amount=page.getByRole('textbox',{name:/全拠点/})
    const consent=page.getByRole('checkbox',{name:/補充の目安/})
    const unknown=async()=>{
      await key('在庫')
      await stock().getByRole('heading',{name:'使用量が不明です'}).waitFor()
      assert.doesNotMatch(await stock().innerText(),/お客様の申告による目安|追加するか/)
    }
    await unknown()
    await key('購入')
    await page.getByRole('combobox',{name:'使用量の期間'}).selectOption('month')
    await amount.fill('360')
    assert.equal(await consent.isChecked(),false)
    await unknown()
    await key('購入')
    await consent.press('Space')
    await page.getByText(/補充の目安に使用中/).waitFor()
    await key('在庫')
    await stock().getByText(/お客様の申告による目安/).waitFor()
    await stock().getByText('補充案の根拠',{exact:true}).press('Enter')
    assert.match(await stock().innerText(),/30日あたり360個です。実消費は未確認/)
    await stock().getByText('補充案の根拠',{exact:true}).scrollIntoViewIfNeeded()
    await snap('usage',true)
    await key('購入')
    await consent.press('Space')
    await page.getByText(/補充への利用を取り消しました/).waitFor()
    await unknown()
    await stock().getByText('補充案の根拠',{exact:true}).press('Enter')
    assert.match(await stock().innerText(),/欠品日、発注期限、補充量は不明/)
    assert.doesNotMatch(await stock().innerText(),/360個/)
    await key('購入')
    await consent.press('Space')
    await amount.fill('300')
    assert.equal(await consent.isChecked(),false)
    await unknown()
    await key('購入')
    for (const id of ['0','1']) {
      if(id==='1')await key('商品・数量を追加')
      await page.getByRole('combobox',{name:'商品・デザイン'}).selectOption(id)
      await page.getByRole('button',{name:/^100個/}).press('Enter')
      await key('カートに入れる')
      await page.getByRole('heading',{name:'カート'}).waitFor()
    }
    const packs=page.locator('.co-pack:visible')
    assert.equal(await packs.count(),2)
    for (const pack of await packs.all()) {
      const summary=pack.locator('summary')
      if (await summary.count())await summary.press('Enter')
      assert.match(await pack.innerText(),/1箱[\s\S]*1\.38 kg[\s\S]*1箱 100個入り[\s\S]*230 × 230 × 330 mm/)
    }
    const difference=page.locator('.co-tax:visible')
    assert.match(await difference.innerText(),/1円の差[\s\S]*¥5,574[\s\S]*¥508[\s\S]*¥5,573[\s\S]*¥507/)
    await snap('tax',true)
    await page.getByRole('combobox',{name:'支払い方法'}).selectOption('split')
    await page.getByText(/金融会社の分割条件を確認/).filter({visible:true}).first().waitFor()
    assert.equal(await button('注文内容を確認').count(),0)
    assert.equal(await button('確認を完了').count(),0)
    await snap('split-hold',true)
  }))

for(const width of [320,1280]) test(`mock directory, separate customers and operational decisions at ${width}px`,
  ()=>preview.withPreview('handoff',width,async(page,snap)=>{
    const visit=name=>operate(page,name)
    const button=name=>page.getByRole('button',{name,exact:true})
    const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
    const pick=name=>page.getByRole('combobox',{name,exact:true})
    const stock=page.getByRole('region',{name:'在庫と保管料'})
    await page.emulateMedia({reducedMotion:'reduce'})
    await snap('entry',true)
    await visit('画面一覧')
    const menu=page.getByRole('dialog',{name:'画面一覧'})
    assert.deepEqual((await menu.getByRole('navigation').getByRole('button').evaluateAll(
      els=>els.map(el=>el.getAttribute('aria-label')))).sort(),[...routes].sort())
    assert.equal(await menu.locator('[aria-current=page]').count(),1)
    assert.equal(await menu.evaluate(el=>el.scrollWidth<=el.clientWidth+1),true)
    await snap('directory')
    await page.keyboard.press('Escape')
    await menu.waitFor({state:'detached'})
    await visit('共通デザイン')
    await pick('表示例').selectOption('empty')
    await heading('画像はまだありません')
    await pick('表示例').selectOption('waiting')
    assert.ok(await button('確認中').isDisabled())
    await pick('表示例').selectOption('failed')
    await heading('内容を確認できません')
    await snap('failed')
    await visit('読み直す')
    await visit('商品を開く')
    await visit('別の審査済み見本で数量を選ぶ')
    await heading('紙カップ 350ml')
    await snap('tiers',true)
    await visit('案件進行')
    await heading('箱の入数が違います')
    await snap('case')
    await visit('再確認の内容を見る')
    await visit('回答待ちを試す')
    await heading('工場の再回答待ちです')
    await page.locator('.hq-case-body .work-primary').press('Enter')
    await heading('第2版でも入数が違います')
    assert.match(await page.locator('.hq-case-status').innerText(),/再注文は保留中/)
    await visit('マイページ')
    await heading('ご注文の進捗')
    await snap('portal')
    await visit('届いた商品を確認')
    await visit('注文の進捗に戻る')
    await visit('別の見本を見る')
    await heading('紙カップ 350ml')
    await visit('在庫')
    await heading('使用量が不明です')
    const amount=()=>stock.getByRole('definition').allTextContents()
    assert.deepEqual(await amount(),['不明','不明','不明'])
    await pick('使用量の例').selectOption('observed')
    assert.deepEqual(await amount(),['1月13日','1月5日','100個'])
    await pick('入荷の例').selectOption('scheduled')
    assert.match(await stock.innerText(),/予測期間内に欠品の見込みはありません/)
    assert.equal((await amount())[2],'0個')
    await pick('入荷の例').selectOption('late')
    assert.deepEqual(await amount(),['1月13日','1月5日','50個'])
    await snap('delay')
    await pick('入荷の例').selectOption('tentative')
    assert.match(await stock.innerText(),/未確定の100個/)
    await pick('入荷の例').selectOption('none')
    await pick('使用量の例').selectOption('proxy')
    assert.match(await stock.innerText(),/出庫からの推定/)
    assert.equal((await amount())[2],'150個')
    await pick('使用量の例').selectOption('purchase')
    assert.deepEqual(await amount(),['不明','不明','不明'])
    await visit('購入画面で使用量を確認')
    await heading('紙カップ 350ml')
    await visit('経営')
    await heading('入金と売上')
    await visit('銀行明細と照合')
    await button('最新の記録で再照合').waitFor()
    await snap('finance-hold')
    await visit('最新の記録で再照合')
    await visit('納品後の入金を照合')
    await button('前受金の見本を開く').waitFor()
    const view=await page.getByRole('region',{name:'入金と売上'}).innerText()
    assert.match(view,/2,745円/)
    const label=page.getByRole('region',{name:'入金と売上'}).getByText('会計上の売上',{exact:true})
    assert.equal(await label.locator('..').locator('dd').innerText(),'帳簿未確認')
    await visit('前受金の見本を開く')
    await heading('前受金の照合')
    await heading('銀行明細を照合')
  }))
