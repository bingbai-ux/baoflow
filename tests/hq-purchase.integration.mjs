// Safety checks on the handoff itself. Human comprehension is a separate exercise.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {join} from 'node:path'
import {mkdir} from 'node:fs/promises'
import {offlineReview} from './hq-offline.mjs'

const approved='別の審査済み見本で数量を選ぶ'
const compare='納品・保管費も比較'
const shape='紙カップの2D参考図。口径 90 mm、底径 55 mm、高さ 110 mm'
const drawing=async page=>{
  const pixels=await page.evaluate(()=>{
    const canvas=document.createElement('canvas')
    canvas.height=canvas.width=160
    canvas.getContext('2d').fillRect(30,40,90,70)
    return canvas.toDataURL().split(',')[1]
  })
  return {name:'example-pending.png',mimeType:'image/png',buffer:Buffer.from(pixels,'base64')}
}

for(const width of [320,390,1280])test('purchase rehearsal, offline file at '+width+'px',async t=>{
  const open=await offlineReview(t)
  const {page,phone,url,close}=await open(width)
  const button=name=>page.getByRole('button',{name,exact:typeof name==='string'})
  const tap=async node=>phone?node.tap():node.click()
  const click=name=>tap(button(name))
  const pick=(name,value)=>page.getByRole('combobox',{name,exact:true}).selectOption(value)
  const visit=async name=>{await click('画面一覧');await click(name)}
  const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
  const headingOrText=async re=>page.getByText(re).filter({visible:true}).first().waitFor()
  const usage=page.getByRole('textbox',{name:/全拠点の使用量/})
  const price=()=>page.locator('.co-total:visible strong').innerText()
  const size=button(/^5,000個/)
  const reset=async()=>{
    await page.reload()
    await heading('紙カップ 350ml')
    assert.equal(await page.getByRole('checkbox',{name:/権利/}).count(),0)
  }
  const screen=async name=>{
    assert.equal(page.url(),url)
    assert.ok(await page.evaluate(()=>!navigator.onLine&&document.documentElement.scrollWidth<=innerWidth+1),name)
    assert.equal(await page.locator('form,a[href]').count(),0)
    if(process.env.BAO_PREVIEW_OUTPUT){
      const dir=process.env.BAO_PREVIEW_OUTPUT
      await mkdir(dir,{recursive:true})
      await page.evaluate(()=>window.scrollTo(0,0))
      await page.screenshot({path:join(dir,'purchase-'+width+'-'+name+'.png'),animations:'disabled',fullPage:true})
    }
  }
  const quoteOnly=async()=>{
    await click(/^100個/)
    assert.equal(await button('カートに入れる').count(),0)
    await click('見積条件を確認')
    await heading('見積依頼の下書き')
    await headingOrText('この画面から依頼は送信されません。')
    assert.equal(await button('確認を完了').count(),0)
    assert.equal(await page.getByText('審査済みの見本').filter({visible:true}).count(),0)
  }
  // 1. The drawing surface may be unavailable at first paint.
  await page.addInitScript(mode=>{
    if(!window.name){
      window.name='first-load-exercised'
      HTMLCanvasElement.prototype.getContext=()=>{
        if(mode==='throw')throw Error('Cannot draw sample')
        return null
      }
    }
  },width===320?'null':'throw')
  await page.goto(url)
  await page.getByRole('img',{name:shape}).waitFor()
  await headingOrText('3Dを表示できません。2D参考図です。')
  assert.ok(await button('画像を選ぶ').isDisabled())
  await page.getByRole('radio',{name:'深緑'}).check()
  await screen('dimensions')
  await click('画像なしで見積へ')
  await headingOrText('深緑 · 画像なし')
  await quoteOnly()

  // 2. A local picture is not approved, including after losing the 3D surface.
  await reset()
  await page.getByRole('radio',{name:'深緑'}).check()
  await page.getByLabel('デザイン画像',{exact:true}).setInputFiles(await drawing(page))
  const rights=page.getByRole('checkbox',{name:/権利/})
  await rights.waitFor()
  assert.ok(await button('このデザインで見積へ').isDisabled())
  await rights.check()
  await page.getByRole('slider',{name:'紙カップの3D回転'}).dispatchEvent('contextlost')
  await page.getByRole('img',{name:shape}).waitFor()
  assert.ok(await rights.isChecked())
  await click('このデザインで見積へ')
  await headingOrText('深緑 · 画像 第1版・審査前')
  await quoteOnly()
  await screen('pending')
  await click('デザインに戻る')
  assert.ok(await rights.isChecked())
  assert.ok(await page.getByRole('radio',{name:'深緑'}).isChecked())
  await click(approved)
  await headingOrText('選択した画像は使いません。')
  await headingOrText('審査済みの見本')

  // 3. No usage is required. Changing a quantity invalidates the reviewed total.
  assert.equal(await usage.inputValue(),'')
  assert.equal(await page.locator(':required').count(),0)
  await click(/^100個/)
  await click('カートに入れる')
  await click('注文内容を確認')
  await heading('注文内容の確認')
  assert.equal(await price(),'¥2,787')
  await click('カートに戻る')
  await click('数量変更')
  await tap(size)
  assert.match(await size.innerText(),/変更前の100個との差（税込）[\s\S]*商品 \+¥129,213/)
  await click('変更を反映')
  await heading('カート')
  assert.equal(await page.locator('.co-item:visible').count(),1)
  assert.equal(await price(),'¥132,000')
  assert.equal(await button('確認を完了').count(),0)

  // 4. Round trips keep the entered decimal, missing values give no forecast.
  await click('数量変更')
  for(const value of ['0','不明','']){
    await usage.fill(value)
    assert.doesNotMatch(await size.innerText(),/使い切る目安|日分|個多い/)
    assert.ok(await button('変更を反映').isEnabled())
  }
  await pick('使用量の期間','month')
  await usage.fill('359.999999')
  for(let i=0;i<3;i++){
    await pick('使用量の期間','day')
    assert.equal(await usage.inputValue(),'11.99999997')
    await pick('使用量の期間','month')
    assert.equal(await usage.inputValue(),'359.999999')
  }
  await usage.fill('360')
  assert.equal(await page.getByRole('checkbox',{name:/補充の目安/}).isChecked(),false)
  await click(compare)
  await pick('支払い方法','card')
  assert.match(await size.innerText(),/支払見込 ¥132,000（税込）/)
  await pick('受け取り方','DEMO-3-monthly')
  assert.match(await size.innerText(),/50箱 · 69 kg · 0\.87285 m³[\s\S]*保管 ¥5,940/)
  // Reconcile only visible addends. The tax note partitions tax, never adds to it.
  const basis=page.locator('.co-columns>span').last()
  const goods=size.locator(':scope > strong')
  const shown=size.locator('.co-costs strong')
  assert.equal(await basis.innerText(),'商品計（税別）')
  assert.equal(await goods.innerText(),'¥120,000')
  const fees=await size.locator('.co-addends>span').allInnerTexts()
  assert.deepEqual(fees,['保管 ¥5,940','送料 ¥2,400','入庫 ¥300','出庫 ¥900','作業 ¥1,000','消費税 ¥13,054'])
  const tax=await size.locator('.co-tax-note').innerText()
  assert.match(tax,/^税の内訳\s+商品 ¥12,000・納品保管 ¥1,054$/)
  const amount=s=>Number(s.match(/¥([\d,]+)/)[1].replaceAll(',',''))
  const add=(n,s)=>n+amount(s)
  assert.equal(tax.match(/¥[\d,]+/g).reduce(add,0),amount(fees.at(-1)))
  const expected=fees.reduce(add,amount(await goods.innerText()))
  assert.equal(expected,143594)
  assert.equal(amount(await shown.innerText()),expected)
  await click(compare)
  assert.equal(await basis.innerText(),'商品計（税込）')
  assert.equal(await goods.innerText(),'¥132,000')
  assert.equal(await size.locator('.co-addends,.co-tax-note').count(),0)
  assert.equal(amount(await shown.innerText()),expected)
  assert.equal(await size.getAttribute('aria-pressed'),'true')
  assert.equal(await button(/^50,000個/).getAttribute('aria-pressed'),'false')
  assert.match(await size.innerText(),/3か月・毎月分納[\s\S]*支払見込 ¥143,594（税込）/)
  assert.match(await size.innerText(),/使い切る目安 約416\.7日分（13\.9か月）/)
  assert.match(await size.innerText(),/3か月目の末までに全量を納品。[\s\S]*受取後はお客様が保管/)
  assert.match(await size.innerText(),/3か月分の必要量より3,920個多い/)
  await screen('selected')
  await click('変更を反映')
  await heading('カート')
  assert.equal(await price(),'¥143,594')
  const schedule=page.locator('.co-item:visible details').filter({hasText:'月ごとの出庫予定'})
  await tap(schedule.locator('summary'))
  assert.deepEqual(await schedule.locator('tbody td:nth-child(3)').allInnerTexts(),['17箱','17箱','16箱'])
  await screen('schedule')

  // 5. Cart choices survive reload. No usage, approval, image or prior confirmation follows.
  await reset()
  await visit('購入')
  await heading('カート')
  assert.equal(await price(),'¥143,594')
  assert.equal(await button('確認を完了').count(),0)
  await click('数量変更')
  assert.equal(await usage.inputValue(),'')
  assert.equal(await page.getByRole('checkbox',{name:/補充の目安/}).count(),0)
  await click('変更を反映')
  await click('注文内容を確認')
  await heading('注文内容の確認')
  assert.equal(await price(),'¥143,594')
  await screen('review')
  await click('確認を完了')
  await heading('注文内容を確認しました')
  await headingOrText('この試作では、注文・在庫の確保・決済は行いません。')

  // 6. Same recovery control as the checkout, here with only a synthetic
  // receipt. The lost-response database exercise is in commerce-resume.test.ts.
  await visit('共通デザイン')
  await pick('表示例','unknown')
  await heading('下書きの受付を確認中です')
  await headingOrText('結果が不明なため、同じ内容は再送しません。')
  assert.equal(await page.locator('.co-recovery:visible button').count(),1)
  assert.equal(await button(/再送|確認を完了/).count(),0)
  await screen('unknown')
  await click('受付記録を確認')
  await heading('下書きの受付記録が1件あります')
  await headingOrText(/DEMO-001。注文・契約・支払いは発生していません/)
  await visit('購入')
  await heading('注文内容を確認しました')
  await close()
})

// The public drawing revision (D1) and the customer's selected artwork (D2)
// are independent. Check both after editing and restoring the basket.
for(const width of [320,1280])test('select D2, type a priced or unpriced quantity and reopen the cart at '+width+'px',async t=>{
  const open=await offlineReview(t)
  const {page,url,phone,close}=await open(width)
  const button=name=>page.getByRole('button',{name,exact:typeof name==='string'})
  const click=name=>phone?button(name).tap():button(name).click()
  const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
  const pick=(name,value)=>page.getByRole('combobox',{name,exact:true}).selectOption(value)
  const title=page.locator('.exercise-title:visible b')
  const input=page.getByRole('textbox',{name:/希望数量/})
  const item=page.locator('.co-item:visible')
  const cart=async name=>{
    await heading(name)
    assert.equal(await title.innerText(),'審査済みの見本')
    assert.equal(await item.count(),1)
    assert.match(await item.innerText(),/図面 D1 · デザイン D2/)
    assert.equal(await page.locator('.co-total:visible strong').innerText(),'¥143,594')
  }
  await page.goto(url)
  await click(approved)
  await pick('商品・デザイン','1')
  assert.equal(await title.innerText(),'審査済みの見本')
  await pick('使用量の期間','month')
  await page.getByRole('textbox',{name:/全拠点/}).fill('300')
  await pick('必要な期間','3')
  assert.equal(await input.count(),0)
  assert.match(await button('一覧にない数量で見積').innerText(),/900個/)
  await click('一覧にない数量で見積')
  assert.equal(await input.inputValue(),'900')
  await input.fill('4999')
  await click('見積条件を確認')
  await heading('見積依頼の下書き')
  const quote=await page.locator('.co-end:visible').innerText()
  assert.match(quote,/デザイン D2/)
  assert.match(quote,/4,999個/)
  assert.equal(await button('確認を完了').count(),0)
  await click('条件を見直す')
  await pick('使用量の期間','month')
  await page.getByRole('textbox',{name:/全拠点/}).fill('360')
  assert.equal(await input.inputValue(),'4999')
  await click(compare)
  await pick('受け取り方','DEMO-3-monthly')
  await pick('支払い方法','card')
  await input.fill('5000')
  for(const expanded of [true,false]){
    if(!expanded)await click(compare)
    const terms=await page.locator('.co-pick:visible').innerText()
    assert.equal(await input.inputValue(),'5000')
    assert.match(terms,/¥24(?!\d)/)
    assert.equal(await page.locator('.co-columns>span').last().innerText(),expanded?'商品計（税別）':'商品計（税込）')
    assert.equal(await page.locator('.co-match > strong').innerText(),expanded?'¥120,000':'¥132,000')
    assert.doesNotMatch(terms,expanded?/¥132,000/:/¥120,000/)
    assert.equal(await page.locator('.co-match .co-addends>span').count(),expanded?6:0)
    assert.match(terms,/¥143,594/)
    assert.match(terms,/13\.9か月/)
    assert.match(terms,/3,920個/)
    assert.match(terms,/3か月目の末までに全量を納品/)
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
  }
  await input.fill('4999')
  assert.doesNotMatch(await page.locator('.co-pick:visible').innerText(),/143,594|132,000|120,000/)
  assert.equal(await button('カートに入れる').count(),0)
  await input.fill('5000')
  await click('カートに入れる')
  await cart('カート')
  await page.reload()
  await click('画面一覧')
  await click('購入')
  await cart('カート')
  await click('注文内容を確認')
  await cart('注文内容の確認')
  await close()
})

// The combined page keeps an invisible cart mounted. Pause only the local
// IndexedDB completion callback, not navigation or React updates.
test('leaving the saved cart for a quote invalidates the original confirmation', async t=>{
  const open=await offlineReview(t)
  for(const width of [390,1280]){
    const {page,url,phone,close}=await open(width)
    const button=name=>page.getByRole('button',{name,exact:typeof name==='string'})
    const click=name=>phone?button(name).tap():button(name).click()
    const visit=async name=>{await click('画面一覧');await click(name)}
    const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
    await page.goto(url)
    await click(approved)
    await page.getByRole('combobox',{name:'商品・デザイン'}).selectOption('1')
    await click(/^100個/)
    await click('カートに入れる')
    await click('注文内容を確認')
    await heading('注文内容の確認')
    await page.evaluate(()=>{
      const put=IDBObjectStore.prototype.put
      const results=window.reservations=[]
      IDBObjectStore.prototype.put=function(value,key){
        const tx=this.transaction
        const save=[!!value.pending,value.accepted.length,value.lines.length]
        if(value.pending && !results.length){
          const finish=tx.oncomplete
          tx.oncomplete=event=>{
            results.push(save)
            window.resumeReview=()=>finish.call(tx,event)
          }
        }else tx.addEventListener('complete',()=>results.push(save))
        return put.call(this,value,key)
      }
    })
    await click('確認を完了')
    await page.waitForFunction(()=>typeof window.resumeReview==='function')
    await visit('商品・入稿')
    await click('画像なしで見積へ')
    await click(/^100個/)
    await click('見積条件を確認')
    await heading('見積依頼の下書き')
    assert.equal(await button('確認を完了').count(),0)
    // Complete the write both while hidden and after returning.
    if(!phone)await visit('購入')
    await page.evaluate(()=>window.resumeReview())
    await page.waitForFunction(()=>window.reservations.length>=2)
    assert.deepEqual(await page.evaluate(()=>window.reservations),[[true,0,1],[false,0,1]])
    if(phone)await visit('購入')
    await heading('注文内容の確認')
    assert.match(await page.locator('.co-item:visible').innerText(),/デザイン D2/)
    await click('確認を完了')
    await heading('注文内容を確認しました')
    assert.deepEqual(await page.evaluate(()=>window.reservations.slice(2)),[[true,0,1],[false,1,0]])
    await close()
  }
})
