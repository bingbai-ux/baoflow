import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { chromium, type BrowserContext, type Page } from '@playwright/test'
import { build } from 'esbuild'
import type { CheckoutIntent } from '../../src/lib/contracts/operations'
import type { UsageStatement } from '../../src/lib/commerce/usage'
import type { Confirmation } from '../../src/lib/commerce/draft'
import { caseReceiver, prepareCase } from '../fixtures/commerce-db'
import { buyer, paperCup, priceBook } from '../fixtures/standard-cup'
import { sampleChoices, sampleShop } from '../fixtures/commerce'
import { previewHtml } from './preview'

// Route interception provides a stable local storage origin. We never bind a port,
// load .env or allow a browser request through to the network.
const here = 'http://127.0.0.1:31906/'
async function scenario(width: number, run: (context: BrowserContext) => Promise<void>, localFile?: string) {
  const html = await previewHtml('commerce')
  const browser = await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  const failures: string[] = []
  try {
    const context = await browser.newContext({viewport:{width,height:width<600 ? 844 : 900},serviceWorkers:'block'})
    context.on('page', p => {
      p.setDefaultTimeout(7500)
      p.on('pageerror', error => failures.push(error.message))
      p.on('console', log => { if (log.type() === 'error') failures.push(log.text().slice(0,120)) })
    })
    await context.route('**/*',route => {
      const r = route.request()
      if (localFile && r.url() === localFile && r.isNavigationRequest()) return route.continue()
      if (r.url() === here && r.isNavigationRequest() && r.method() === 'GET')
        return route.fulfill({contentType:'text/html; charset=utf-8',body:html})
      failures.push('outbound ' + r.resourceType())
      return route.abort()
    })
    await run(context)
    assert.deepEqual(failures,[])
  } finally { await browser.close() }
}

const button = (page: Page, name:string) => page.getByRole('button',{name,exact:true})
const key = (page: Page, name:string) => button(page,name).press('Enter')
const heading = (page: Page, name:string) => page.getByRole('heading',{name,exact:true}).waitFor()
const goods = (page: Page) => page.getByRole('combobox',{name:'商品・デザイン'})
const savedText = 'この端末にカートを保存しました。'
const restoredText = 'カートを復元しました。まだ注文していません。'
async function cartStatus(page: Page, expected: 'saved'|'restored') {
  const restored = expected === 'restored'
  await page.getByRole('status').filter({hasText:restored ? restoredText : savedText}).waitFor()
  if (restored) assert.ok(await page.getByText(restoredText,{exact:true}).evaluate(e => {
    const box = e.getBoundingClientRect()
    return box.top >= 0 && box.bottom <= innerHeight && box.right <= innerWidth
  }))
  assert.equal(await page.getByText(restored ? savedText : restoredText,{exact:true}).count(),0)
  assert.equal(await button(page,'確認を完了').count(),0)
}
async function timing(page: Page) {
  const labels = page.locator('.hub-note').filter({hasText:'価格期限'})
  assert.match(await labels.innerText(),/見本の価格期限 2027\/01\/31 23:59:59（日本時間）\s*見本の判定日時 2027\/01\/05 09:00:00（固定）/)
  assert.ok(await labels.evaluate(e => e.getBoundingClientRect().right <= innerWidth + 1 &&
    e.clientHeight <= 2 * parseFloat(getComputedStyle(e).lineHeight) + 1))
}
const price = (page: Page) => page.getByText('支払い見込み',{exact:true}).locator('..').innerText()
async function open(context: BrowserContext, title: string) {
  const page = await context.newPage()
  await page.goto(here)
  await heading(page,title)
  return page
}
async function inspect(page: Page, name: string) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
  assert.equal(await page.locator('.ux-primary:visible').count(),1)
  const dir=process.env.BAO_PREVIEW_OUTPUT
  if (!dir) return
  await mkdir(dir,{recursive:true})
  await page.screenshot({path:join(dir,`commerce-${page.viewportSize()!.width}-${name}.png`),fullPage:true})
}
async function add(page: Page, index: number) {
  await goods(page).selectOption(String(index))
  await page.getByRole('button',{name:/^100個/}).press('Enter')
  await key(page,'カートに入れる')
  await heading(page,'カート')
}

// Mount a parent that can replace its inputs without reloading the page.
// The test binding is never bundled into the standalone preview.
async function entryParent(page: Page, useReceiver=false) {
  const code = await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client'
    import {flushSync} from 'react-dom'
    import {Checkout} from './src/components/commerce/checkout'
    import View from './tests/previews/commerce'
    const parent = document.createElement('div')
    document.getElementById('root').replaceWith(parent)
    const root = createRoot(parent)
    window.reviews = []
    const recipient = ${useReceiver} ? {draftClient:{
      accept:async (intent,confirmation)=>{
        window.reviews.push(intent)
        if (window.loseReply) throw Error('lost reply')
        return {state:'review',dealId:'exercise',requestId:intent.requestId,fingerprint:confirmation.fingerprint}
      },
      status:async()=>null,
    }} : {onReview:intent=>window.reviews.push(intent)}
    window.present = (props,preview) => {
      const Screen = preview ? View : Checkout
      const forbidden = () => { throw Error('quote reached purchase tools') }
      const tools = props.mode === 'quote'
        ? {resume:true,onReview:forbidden,onUsage:forbidden,usageFor:forbidden,draftClient:{accept:forbidden,status:forbidden}}
        : recipient
      flushSync(()=>root.render(<div hidden={props.visible===false}><Screen {...props} {...tools}/></div>))
    }`},bundle:true,write:false,jsx:'automatic',loader:{'.css':'empty'},
    define:{'process.env.NODE_ENV':'"production"'}})
  await page.addScriptTag({content:code.outputFiles[0].text})
  return (props:object,preview=false) => page.evaluate(({props,preview}) => {
    (window as Window & {present?:(props:object,preview:boolean)=>void}).present!(props,preview)
  },{props,preview})
}

// Pause the notification after the browser has persisted the reservation.
// Use both recipient interfaces, with no service or database behind them.
for (const change of ['quote','rights','expiry','hidden','return','equivalent'] as const)
test(`a delayed reservation respects the current purchase screen: ${change}`,async()=>{
  await scenario(390,async context=>{
    const page = await open(context,'紙カップ 350ml')
    const present = await entryParent(page,change==='rights')
    const approved = {mode:'approved',viewer:buyer,shop:sampleShop,choices:sampleChoices,resume:true,visible:true}
    const retained = change==='hidden' || change==='return' || change==='equivalent'
    await present(approved,retained)
    await add(page,1)
    await key(page,'注文内容を確認')
    await page.evaluate(()=>{
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function(value,key) {
        const tx = this.transaction
        if (value.pending) {
          const finish = tx.oncomplete!
          tx.oncomplete = event=>{Object.assign(window,{resumeSave:finish.bind(tx,event)})}
        } else {
          IDBObjectStore.prototype.put = put
          tx.addEventListener('complete',()=>Object.assign(window,{settled:true}))
        }
        return put.call(this,value,key)
      }
    })
    await key(page,'確認を完了')
    await page.waitForFunction(()=> 'resumeSave' in window)
    if (change==='quote') await present({mode:'quote',viewer:buyer,shop:sampleShop,product:paperCup,design:null})
    else if (change==='rights') await present({...approved,choices:sampleChoices.map((s,i)=>
      i===1 ? {...s,design:{...s.design,rights:'pending'}} : s)})
    else if (change==='expiry') {
      const nowMs = Date.parse(priceBook.expiresAt)
      await present({...approved,shop:{...sampleShop,nowMs},choices:sampleChoices.map(s=>({...s,nowMs}))})
    } else {
      if (change!=='equivalent') {
        await present({...approved,visible:false},true)
        assert.equal(await page.locator('[hidden] .co-shop').count(),1)
      }
      if (change!=='hidden') await present(approved,true)
    }
    await page.evaluate(()=>(window as Window & {resumeSave?:()=>void}).resumeSave!())
    await page.waitForFunction(()=> 'settled' in window)
    const sent = await page.evaluate(()=>(window as Window & {reviews?:CheckoutIntent[]}).reviews!.length)
    assert.equal(sent,change==='equivalent'?1:0)
    if (change==='equivalent') {
      await heading(page,'注文内容を確認しました')
      const accepted = await browserCart(page,'inspect')
      await present({...approved,visible:false},true)
      await present(approved,true)
      await heading(page,'注文内容を確認しました')
      assert.equal(await browserCart(page,'inspect'),accepted)
      return
    }
    const stored = JSON.parse(await browserCart(page,'inspect'))
    assert.equal(stored.pending,null)
    assert.equal(stored.accepted.length,0)
    if (retained) {
      await present(approved,true)
      await heading(page,'注文内容の確認')
      assert.match(await page.locator('.co-item').innerText(),/デザイン D2/)
      await key(page,'確認を完了')
      await heading(page,'注文内容を確認しました')
      assert.equal(await page.evaluate(()=>(window as Window & {reviews?:CheckoutIntent[]}).reviews!.length),1)
      return
    }
    await present({mode:'quote',viewer:buyer,shop:sampleShop,product:paperCup,design:null})
    await present(approved)
    await cartStatus(page,'restored')
    assert.match(await page.locator('.co-item').innerText(),/デザイン D2/)
  })
})

test('hiding the purchase screen after a lost reply preserves its receipt without resending',async()=>{
  await scenario(390,async context=>{
    const page = await open(context,'紙カップ 350ml')
    const present = await entryParent(page,true)
    const approved = {mode:'approved',viewer:buyer,shop:sampleShop,choices:sampleChoices,resume:true,visible:true}
    await page.evaluate(()=>{Object.assign(window,{loseReply:true})})
    await present(approved)
    await add(page,0)
    await key(page,'注文内容を確認')
    await key(page,'確認を完了')
    await heading(page,'下書きの受付を確認中です')
    const pending = await browserCart(page,'inspect')
    await present({...approved,visible:false})
    await present(approved)
    await heading(page,'下書きの受付を確認中です')
    await key(page,'受付記録を確認')
    await page.getByText(/一致する受付記録がありません/).waitFor()
    assert.equal(await browserCart(page,'inspect'),pending)
    assert.equal(await page.evaluate(()=>(window as Window & {reviews?:CheckoutIntent[]}).reviews!.length),1)
  })
})

test('a new quote cannot resume, overwrite or approve another design in the buyer cart', async () => {
  await scenario(390, async context => {
    const page = await open(context,'紙カップ 350ml')
    const present = await entryParent(page)
    const viewer = buyer
    const approved = {mode:'approved',viewer,shop:sampleShop,choices:structuredClone(sampleChoices),resume:true}
    const quote = {mode:'quote',viewer,shop:sampleShop,product:paperCup,design:null}
    const candidate = {...sampleShop.design!,id:'customer-art',revision:'V1'}
    const tier = (n:string) => page.getByRole('button',{name:new RegExp('^'+n+'個')})
    const reviews = () => page.evaluate(() => (window as Window & {reviews?:CheckoutIntent[]}).reviews!)
    for (const invalid of [{viewer,design:null},{mode:'invalid',viewer},{mode:'quote',viewer,product:paperCup},
      {mode:'approved',viewer,design:candidate},{mode:'approved',viewer:{...buyer,actorId:'other'}},
      {...quote,viewer:{...buyer,clientId:'other'}},{...quote,product:{...paperCup,sku:'other'}}]) {
      await present(invalid,true)
      await page.getByRole('alert').waitFor()
      assert.equal(await page.getByRole('button').count(),0)
    }
    await present({mode:'quote',viewer,product:paperCup,design:candidate},true)
    await tier('100').click()
    await key(page,'見積条件を確認')
    await heading(page,'見積依頼の下書き')
    await present({mode:'approved',viewer},true)
    await heading(page,'紙カップ 350ml')
    assert.equal(await button(page,'カートに入れる').isDisabled(),true)
    await present(approved)
    await heading(page,'紙カップ 350ml')
    await goods(page).selectOption('1')
    await tier('100').click()
    await present(approved)
    assert.equal(await goods(page).inputValue(),'1')
    assert.equal(await tier('100').getAttribute('aria-pressed'),'true')
    await key(page,'カートに入れる')
    await cartStatus(page,'saved')
    const saved = await browserCart(page,'inspect')
    await present(approved)
    await cartStatus(page,'saved')
    await present(quote)
    await heading(page,'紙カップ 350ml')
    const usage = page.getByRole('textbox',{name:/全拠点/})
    for (const design of [null,candidate,{...candidate,revision:'V2'}]) {
      await present({...quote,design})
      assert.equal(await usage.inputValue(),'')
      assert.equal(await button(page,'見積条件を確認').isDisabled(),true)
      assert.equal(await goods(page).count(),0)
      await usage.fill('100')
      assert.equal(await page.getByRole('checkbox').count(),0)
      await tier('5,000').click()
      await present({...quote,design})
      assert.equal(await usage.inputValue(),'100')
      assert.equal(await button(page,'カートに入れる').count(),0)
      await key(page,'見積条件を確認')
      await heading(page,'見積依頼の下書き')
      assert.equal(await page.locator('.co-end p').first().innerText(),'紙カップ 350ml · 5,000個')
      assert.match(await page.locator('.co-end').innerText(),/デザインの版・利用権の確認が必要です/)
      assert.equal(await button(page,'注文内容を確認').count(),0)
      await key(page,'条件を見直す')
      assert.equal(await tier('5,000').getAttribute('aria-pressed'),'true')
      assert.equal(await browserCart(page,'inspect'),saved)
    }
    assert.deepEqual(await reviews(),[])
    await present(approved)
    await cartStatus(page,'restored')
    assert.match(await page.locator('.co-item').innerText(),/デザイン D2[\s\S]*100個/)
    const changed = {...paperCup,specification:{...paperCup.specification,
      fields:{...paperCup.specification.fields,capacity:240}}}
    await present({...approved,choices:sampleChoices.map((s,i)=>i===1 ? {...s,offer:{...s.offer,product:changed}} : s)})
    await page.getByRole('alert').waitFor()
    assert.equal(await page.getByRole('button').count(),0)
    assert.equal(await browserCart(page,'inspect'),saved)
    await present({...approved,choices:sampleChoices.map((s,i)=>i===1 ? {...s,design:{...s.design,rights:'pending'}} : s)})
    await page.getByRole('alert').waitFor()
    assert.equal(await page.getByRole('button').count(),0)
    assert.equal(await browserCart(page,'inspect'),saved)
    await present(approved)
    await cartStatus(page,'restored')
    const nowMs = Date.parse(priceBook.expiresAt)
    await present({...approved,shop:{...sampleShop,nowMs},choices:sampleChoices.map(s=>({...s,nowMs}))})
    assert.equal(await button(page,'注文内容を確認').count(),0)
    await page.getByRole('alert').waitFor()
    assert.equal(await browserCart(page,'inspect'),saved)
    await present(approved)
    await key(page,'注文内容を確認')
    await key(page,'確認を完了')
    await heading(page,'注文内容を確認しました')
    const intents = await reviews()
    assert.equal(intents.length,1)
    assert.deepEqual(intents[0].lines.map(item=>item.design),[sampleChoices[1].design])
    assert.doesNotMatch(JSON.stringify(intents),/customer-art|usage/)
  })
})

// Only within the browser test, model a stale revision, corruption or a sibling tab.
async function browserCart(page: Page, action: 'inspect' | 'stale' | 'foreign') {
  return page.evaluate(async operation => {
    const db = await new Promise<IDBDatabase>((resolve,reject) => {
      const open = indexedDB.open('bao-commerce-exercise-v1',1)
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    const tx = db.transaction('carts', 'readwrite')
    const store = tx.objectStore('carts')
    const result = await new Promise<string>((resolve,reject) => {
      const cursor = store.openCursor()
      let result: string
      cursor.onsuccess = () => {
        const row = cursor.result!
        const data = row.value
        result = JSON.stringify(data)
        if (operation === 'inspect') return
        if (operation === 'stale') data.lines[0].selection.priceRevision = 'outdated'
        if (operation === 'foreign') data.lines[0].selection.design.clientId = 'other'
        row.update(data)
      }
      tx.oncomplete = () => resolve(result)
      tx.onabort = () => reject(tx.error)
    })
    db.close()
    return result
  }, action)
}

for (const width of [320,1280]) test(`optional all-site estimate is revocable and never stored, ${width}px`, async () => {
  await scenario(width,async context => {
    const changes: (UsageStatement | null)[] = []
    await context.exposeFunction('onUsageExercise',(value:UsageStatement | null) => { changes.push(value) })
    const page = await open(context,'紙カップ 350ml')
    const amount = page.getByRole('textbox',{name:/全拠点/})
    const period = page.getByRole('combobox',{name:'使用量の期間'})
    const consent = page.getByRole('checkbox',{name:/補充の目安/})
    for (const value of ['','0','-1']) {
      await amount.fill(value)
      assert.equal(await consent.count(),0)
    }
    await period.selectOption('month')
    await amount.fill('100.010002')
    await page.getByText(/使用量は端末に保存しません/).waitFor()
    assert.equal(await consent.isChecked(),false)
    assert.equal(changes.at(0),undefined)
    await consent.press('Space')
    await page.getByText(/補充の目安に使用中/).waitFor()
    const fitsInput = () => amount.evaluate(e => e.scrollWidth <= e.clientWidth+1)
    assert.equal(await fitsInput(),true)
    await inspect(page,'usage-consent')
    await period.selectOption('day')
    assert.equal(await amount.inputValue(),'3.33366673')
    assert.equal(await fitsInput(),true)
    assert.equal(await consent.isChecked(),true)
    await period.selectOption('month')
    assert.equal(await amount.inputValue(),'100.010002')
    assert.equal(changes.length,1)
    assert.equal(changes[0]?.scope,'all-sites')
    assert.equal(changes[0]?.quantity,100010002)
    assert.equal(changes[0]?.scale,1000000)
    assert.equal(changes[0]?.period,'month')
    await consent.press('Space')
    await page.getByText(/補充への利用を取り消しました/).waitFor()
    assert.equal(await consent.isChecked(),false)
    await consent.click()
    await amount.fill('950')
    await page.getByText(/使用量を変えたため/).waitFor()
    assert.equal(await consent.isChecked(),false)
    await consent.click()
    await goods(page).selectOption('1')
    assert.equal(await consent.isChecked(),true)
    await goods(page).selectOption('2')
    await page.getByText(/商品や仕様が変わったため/).waitFor()
    assert.equal(await consent.isChecked(),false)
    await goods(page).selectOption('3')
    assert.equal(await amount.inputValue(),'')
    assert.equal(await consent.count(),0)
    await goods(page).selectOption('0')
    await period.selectOption('day')
    await amount.fill('1234.567891')
    await consent.press('Space')
    await add(page,0)
    assert.deepEqual(changes.map(v => v?.revision ?? null),[1,null,3,null,5,null,7])
    assert.equal(changes[6]?.period,'day')
    assert.equal(changes[6]?.quantity,1234567891)
    assert.doesNotMatch(await browserCart(page,'inspect'),/1234\.567891|1234567891|usage|consent|evidence|period|estimate/i)
    assert.deepEqual(await page.evaluate(() => [localStorage.length,sessionStorage.length]),[0,0])
    await page.reload()
    await heading(page,'カート')
    await key(page,'数量変更')
    assert.equal(await amount.inputValue(),'')
    assert.equal(await consent.count(),0)
  })
})

for (const width of [320,1280]) test(`resume exact basket across a closed page, detect a concurrent change, ${width}px`, async () => {
  await scenario(width, async context => {
    const page = await open(context,'紙カップ 350ml')
    await page.getByRole('textbox',{name:/全拠点/}).fill('1234.5')
    await inspect(page,'start')
    await add(page,0)
    for (const index of [1,2,3]) {
      await key(page,'商品・数量を追加')
      await goods(page).focus()
      await goods(page).selectOption(String(index))
      assert.equal(await goods(page).evaluate(e => e === document.activeElement), true)
      const value = await page.getByRole('textbox',{name:/全拠点/}).inputValue()
      assert.equal(value,index === 3 ? '' : '1234.5')
      await add(page,index)
      if (index === 1) {
        assert.match(await price(page),/¥5,574/)
        assert.match(await page.locator('.co-tax').innerText(),/1円の差[\s\S]*¥5,574[\s\S]*¥508[\s\S]*¥5,573[\s\S]*¥507[\s\S]*請求前に金額を再確認/)
        await key(page,'注文内容を確認')
        await heading(page,'注文内容の確認')
        await inspect(page,'tax-comparison')
        assert.match(await page.locator('.co-tax').innerText(),/1円の差/)
        await key(page,'カートに戻る')
      }
    }
    assert.equal(await page.locator('.co-item').count(),4)
    assert.match(await price(page),/¥11,074/)
    await page.getByRole('combobox',{ name:'支払い方法' }).selectOption('card')
    await page.locator('[aria-busy=false]').first().waitFor()
    const data = await browserCart(page,'inspect')
    assert.doesNotMatch(data,/1234\.5|gross|amount|approval|usage|factoryId|file_name|unitJpy|netJpy|capacity/i)
    assert.equal(JSON.parse(data).lines.length,4)
    await page.close()
    const restored = await open(context,'カート')
    await cartStatus(restored,'restored')
    await timing(restored)
    await inspect(restored,'resumed')
    assert.match(await price(restored),/¥11,074/)
    assert.equal(await restored.getByRole('combobox',{name:'支払い方法'}).inputValue(),'card')
    assert.deepEqual(await restored.locator('.co-item h2').allTextContents(),
      ['紙カップ 350ml','紙カップ 350ml','紙カップ 350ml 両面PE','紙カップ 240ml'])
    assert.match(await restored.locator('.co-item').nth(1).innerText(),/デザイン D2/)
    await restored.locator('.co-pack summary').nth(3).press('Enter')
    assert.match(await restored.locator('.co-item').nth(3).innerText(),/200個入り/)
    const sibling = await open(context,'カート')
    await restored.getByRole('button',{name:'数量変更'}).nth(3).press('Enter')
    assert.equal(await goods(restored).inputValue(),'3')
    await restored.getByRole('button',{name:/^5,000個/}).press('Enter')
    await key(restored,'変更を反映')
    await heading(restored,'カート')
    await cartStatus(restored,'saved')
    assert.match(await price(restored),/¥118,654/)
    await sibling.getByRole('button',{name:'削除'}).first().press('Enter')
    await sibling.getByRole('alert').filter({hasText:'別の画面'}).waitFor()
    await inspect(sibling,'conflict')
    await key(sibling,'最新のカートを読み直す')
    await heading(sibling,'カート')
    await cartStatus(sibling,'restored')
    assert.match(await price(sibling),/¥118,654/)
    await key(sibling,'注文内容を確認')
    await inspect(sibling,'multi-review')
    assert.equal(await sibling.getByRole('combobox').count(),0)
    assert.equal(await sibling.locator('.co-item').count(),4)
    await key(sibling,'カートに戻る')
    await cartStatus(sibling,'restored')
    await sibling.getByRole('combobox',{name:'支払い方法'}).selectOption('split')
    await cartStatus(sibling,'saved')
    await button(sibling,'見積条件を確認').waitFor()
    await key(sibling,'見積条件を確認')
    await heading(sibling,'見積依頼の下書き')
    assert.match(await sibling.locator('.co-end').innerText(),/240ml · デザイン D1 · 5,000個/)
    assert.equal(await button(sibling,'確認を完了').count(),0)
  })
})

test('reselect outdated lines and block corrupt ownership without overwriting the cart', async () => {
  await scenario(390, async context => {
    const page = await open(context,'紙カップ 350ml')
    await add(page,0)
    await browserCart(page,'stale')
    await page.reload()
    await button(page,'選び直す').waitFor()
    await cartStatus(page,'restored')
    assert.equal(await button(page,'注文内容を確認').count(),0)
    await key(page,'選び直す')
    await key(page,'変更を反映')
    await heading(page,'カート')
    assert.match(await price(page),/¥2,787/)
    await browserCart(page,'foreign')
    await page.reload()
    await page.getByRole('alert').filter({hasText:'保存したカート'}).waitFor()
    assert.equal(await page.locator('.co-item').count(),0)
    assert.match(await browserCart(page,'inspect'),/other/)
  })
})

test('after database commit and a lost reply, restore the same receipt without a second submission', async () => {
  await scenario(390, async context => {
    const db = new PGlite()
    try {
      await prepareCase(db)
      const server = caseReceiver(db)
      let submissions = 0, checks = 0
      await context.exposeFunction('submitExercise', async (intent:CheckoutIntent, confirmation:Confirmation) => {
        submissions++
        const r = await server.accept(intent,confirmation)
        assert.equal(r.state,'review')
        throw Error('simulated lost response')
      })
      await context.exposeFunction('readExercise', async (requestId:string) => {
        const r = await server.status(requestId)
        checks++
        return checks === 1 ? null : r
      })
      await context.addInitScript(`window.commerceFixture = { accept:window.submitExercise, status:window.readExercise }`)
      const page = await open(context,'紙カップ 350ml')
      await add(page,0)
      await key(page,'注文内容を確認')
      await key(page,'確認を完了')
      await heading(page,'下書きの受付を確認中です')
      await page.close()
      const replay = await open(context,'下書きの受付を確認中です')
      await inspect(replay,'pending')
      await key(replay,'受付記録を確認')
      await replay.getByText(/一致する受付記録がありません/).waitFor()
      assert.equal(await button(replay,'確認を完了').count(),0)
      await key(replay,'受付記録を確認')
      await heading(replay,'注文内容を確認しました')
      await replay.getByText('演習用の案件に下書きを保存しました。').waitFor()
      assert.equal(submissions,1)
      assert.equal(checks,2)
      const {rows} = await db.query<{draft:{lines:{quantity:number}[]}}>('select draft from exercise_review')
      assert.equal(rows.length,1)
      assert.equal(rows[0].draft.lines[0].quantity,100)
      await replay.reload()
      await heading(replay,'紙カップ 350ml')
      await add(replay,0)
      await key(replay,'注文内容を確認')
      await key(replay,'確認を完了')
      await replay.getByRole('alert').filter({hasText:'この内容は確認済みです'}).waitFor()
      assert.equal(submissions,1)
    } finally { await db.close() }
  })
})

test('standalone file restores only sample choices after closing the page and never saves usage or images', async () => {
  const folder = await mkdtemp(join(tmpdir(),'bao-commerce-local-'))
  const file = join(folder,'commerce.html')
  const url = pathToFileURL(file).href
  try {
    await writeFile(file, await previewHtml('commerce'))
    await scenario(390,async context => {
      const page = await context.newPage()
      await page.goto(url)
      await heading(page,'紙カップ 350ml')
      await timing(page)
      await page.getByRole('textbox',{name:/全拠点/}).fill('789.125')
      await page.getByRole('checkbox',{name:/補充の目安/}).press('Space')
      await page.getByText(/補充の目安に使用中/).waitFor()
      await goods(page).selectOption('1')
      await key(page,'納品・保管費も比較')
      await page.getByRole('combobox',{name:'受け取り方'}).selectOption('DEMO-3-monthly')
      await page.getByRole('combobox',{name:'支払い方法'}).selectOption('card')
      await page.getByRole('button',{name:/^5,000個/}).press('Enter')
      await key(page,'カートに入れる')
      await cartStatus(page,'saved')
      assert.match(await price(page),/¥143,594/)
      const saved = await browserCart(page,'inspect')
      await page.close()
      const restored = await context.newPage()
      // The exercise clock is independent of the machine that reopens the file.
      await restored.clock.setFixedTime(new Date('2028-01-01T00:00:00Z'))
      await restored.goto(url)
      await heading(restored,'カート')
      await cartStatus(restored,'restored')
      await timing(restored)
      assert.match(await price(restored),/¥143,594/)
      assert.equal(await restored.getByRole('combobox',{name:'支払い方法'}).inputValue(),'card')
      await inspect(restored,'file-restored')
      await key(restored,'注文内容を確認')
      await heading(restored,'注文内容の確認')
      await timing(restored)
      await restored.getByText('注文・決済は発生しません。',{exact:true}).waitFor()
      await key(restored,'カートに戻る')
      await cartStatus(restored,'restored')
      assert.match(await restored.locator('.co-item').innerText(),/デザイン D2/)
      assert.equal(await browserCart(restored,'inspect'),saved)
      assert.doesNotMatch(saved, /789\.125|789125|consent|evidence|blob:|data:|image|gross|amount|usage|factoryId|file_name|unitJpy|netJpy/i)
      await key(restored,'数量変更')
      assert.equal(await restored.getByRole('textbox',{name:/全拠点/}).inputValue(),'')
      const selected = restored.getByRole('button',{pressed:true})
      assert.match(await selected.innerText(),/^5,000個[\s\S]*¥120,000[\s\S]*消費税 ¥13,054[\s\S]*支払見込 ¥143,594/)
    },url)
  } finally { await rm(folder,{recursive:true,force:true}) }
})

test('storage denial blocks the cart and an unrecognized response cannot clear the pending request', async () => {
  await scenario(390, async context => {
    const failed = await context.newPage()
    await failed.addInitScript(`Object.defineProperty(window,'indexedDB',{value:undefined})`)
    await failed.goto(here)
    await failed.getByRole('alert').filter({hasText:'カートを保存できません'}).waitFor()
    assert.equal(await button(failed,'カートに入れる').count(),0)
    await failed.close()
    const page = await context.newPage()
    let received = 0
    await page.exposeFunction('unrecognized',()=>{received++;return {state:'unknown'}})
    await page.addInitScript(`window.commerceFixture = { accept:window.unrecognized, status:async () => null }`)
    await page.goto(here)
    await heading(page,'紙カップ 350ml')
    await add(page,0)
    await key(page,'注文内容を確認')
    await key(page,'確認を完了')
    await heading(page,'下書きの受付を確認中です')
    const pending = await browserCart(page,'inspect')
    await page.reload()
    await heading(page,'下書きの受付を確認中です')
    await key(page,'受付記録を確認')
    await page.getByText(/一致する受付記録がありません/).waitFor()
    assert.equal(received,1)
    assert.equal(await browserCart(page,'inspect'),pending)
    assert.equal(await page.getByText(restoredText,{exact:true}).count(),0)
    assert.equal(await page.getByText(savedText,{exact:true}).count(),0)
    assert.equal(await button(page,'確認を完了').count(),0)
  })
})
