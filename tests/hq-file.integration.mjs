// Exercise the same standalone file a reviewer opens, including the file:// storage path.
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp, readFile, rm, writeFile, mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import preview from './previews/preview.ts'

test('offline handoff file retains only the cart and requires a fresh decision',async t=>{
  const path=await mkdtemp(join(tmpdir(),'bao-offline-'))
  t.after(()=>rm(path,{recursive:true,force:true}))
  const output=process.env.BAO_HQ_PREVIEW_HTML
  const file=output||join(path,'demo.html')
  const generated=await preview.previewHtml('handoff')
  if(output){
    assert.equal((await readFile(file,'utf8'))===generated,true,'Supplied file differs from the pinned mock')
  }else await writeFile(file,generated,{flag:'wx'})
  const url=pathToFileURL(file).href
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  t.after(()=>browser.close())
  for(const width of [390,1280]){
    const phone=width===390
    const context=await browser.newContext({
      offline:true,serviceWorkers:'block',viewport:{width,height:phone?844:900},hasTouch:phone,isMobile:phone,
      reducedMotion:phone?'reduce':'no-preference',
    })
    const faults=[]
    await context.route('**/*',route=>{
      if(route.request().url()===url)return route.continue()
      faults.push('off-page request: '+route.request().resourceType())
      return route.abort()
    })
    const page=await context.newPage()
    context.on('page',()=>faults.push('new page'))
    page.on('pageerror',e=>faults.push(e.name))
    page.on('console',e=>{if(e.type()==='error')faults.push('console error')})
    page.setDefaultTimeout(8000)
    let actions=0
    const button=name=>page.getByRole('button',{name,exact:true})
    const activate=async el=>{actions++;if(phone)await el.tap();else await el.click()}
    const click=name=>activate(button(name))
    const visit=async name=>{await click('画面一覧');await click(name)}
    const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
    const pick=name=>page.getByRole('combobox',{name,exact:true})
    const quantity=name=>activate(page.getByRole('button',{name}))
    const see=async label=>{
      assert.equal(page.url(),url)
      await page.evaluate(async()=>{await document.fonts.ready;window.scrollTo(0,0)})
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,label)
      if(process.env.BAO_PREVIEW_OUTPUT){
        const dir=process.env.BAO_PREVIEW_OUTPUT
        await mkdir(dir,{recursive:true})
        await page.screenshot({path:join(dir,'offline-'+width+'-'+label+'.png'),fullPage:true,animations:'disabled'})
      }
    }
    await page.goto(url)
    await heading('紙カップ 350ml')
    assert.equal(await page.evaluate(()=>navigator.onLine),false)
    const model=page.getByRole('slider',{name:'紙カップの3D回転'})
    await model.waitFor()
    await see('cup')
    // The delivered file must draw new pixels, not just change the angle label.
    const pixels=()=>model.evaluate(c=>c.toDataURL())
    const front=await pixels()
    await model.press('ArrowRight')
    assert.equal(await model.getAttribute('aria-valuenow'),'15')
    assert.ok(await pixels()!==front)
    await model.press('Home')
    assert.equal(await model.getAttribute('aria-valuenow'),'0')
    assert.ok(await pixels()===front)
    await click('画像なしで見積へ')
    await quantity(/^100個/)
    await click('見積条件を確認')
    await heading('見積依頼の下書き')
    assert.equal(await button('確認を完了').count(),0)
    await click('デザインに戻る')
    await click('別の審査済み見本で数量を選ぶ')
    const usage=page.getByRole('textbox',{name:/全拠点/})
    const consent=page.getByRole('checkbox',{name:/補充の目安/})
    await pick('使用量の期間').selectOption('month')
    await usage.fill('360')
    await activate(consent)
    await page.getByText(/補充の目安に使用中/).waitFor()
    await click('納品・保管費も比較')
    await pick('受け取り方').selectOption('DEMO-3-monthly')
    await pick('支払い方法').selectOption('card')
    const tier=page.getByRole('button',{name:/^5,000個/})
    assert.match(await tier.innerText(),/50箱 · 69 kg · 0\.87285 m³[\s\S]*保管 ¥5,940[\s\S]*支払見込 ¥143,594/)
    await activate(tier)
    await see('compare')
    await click('カートに入れる')
    await heading('カート')
    await page.getByText('この端末にカートを保存しました。',{exact:true}).waitFor()
    await see('cart')
    await visit('在庫')
    await page.getByText(/お客様の申告による目安/).waitFor()
    await page.reload()
    await visit('在庫')
    await heading('使用量が不明です')
    await visit('購入')
    await heading('カート')
    assert.equal(await pick('保管期間と受け取り').inputValue(),'DEMO-3-monthly')
    assert.equal(await pick('支払い方法').inputValue(),'card')
    assert.match(await page.getByText('支払い見込み',{exact:true}).locator('..').innerText(),/¥143,594/)
    await click('商品・数量を追加')
    assert.equal(await usage.inputValue(),'')
    assert.equal(await consent.count(),0)
    await usage.fill('12')
    assert.equal(await consent.isChecked(),false)
    await click('カートへ（1）')
    await click('注文内容を確認')
    await heading('注文内容の確認')
    assert.match(await page.locator('body').innerText(),/注文・決済は発生しません/)
    await see('review')
    await click('確認を完了')
    await heading('注文内容を確認しました')
    await page.reload()
    await visit('購入')
    await button('カートに入れる').waitFor()
    assert.equal(await button('確認を完了').count(),0)
    assert.equal(await page.locator('a[href],form').count(),0)
    assert.deepEqual(faults,[])
    console.log('Offline proof',width,'pointer activations',actions,'outbound attempts',faults.length)
    // Count the straight path separately. Reopening, inspecting other workspaces
    // and consenting to an optional forecast are not necessary to check a purchase.
    await page.reload()
    await heading('紙カップ 350ml')
    const start=actions
    await click('別の審査済み見本で数量を選ぶ')
    assert.equal(await usage.inputValue(),'')
    assert.equal(await consent.count(),0)
    await quantity(/^100個/)
    await click('カートに入れる')
    await heading('カート')
    await click('注文内容を確認')
    await heading('注文内容の確認')
    assert.equal(await consent.count(),0)
    await click('確認を完了')
    await heading('注文内容を確認しました')
    assert.equal(actions-start,5)
    assert.equal(await button('確認を完了').count(),0)
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true)
    assert.deepEqual(faults,[])
    console.log('Direct review',width,'pointer activations',actions-start,'manual fields',0,'outbound attempts',faults.length)
    await context.close()
  }
})
