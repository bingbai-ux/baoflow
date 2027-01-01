// Exercise a single new offline file. Test inputs are synthetic and the only
// permitted navigation is the exact file whose bytes were checked on entry.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {mkdir} from 'node:fs/promises'
import {join} from 'node:path'
import {offlineReview} from './hq-offline.mjs'
import {historyFixture,openCase} from './hq-history-read.mjs'

const add='同じ仕様でカートに入れる'
const back='注文履歴に戻る'
const quote='同じ仕様で見積へ'
const waitCart='カートの確認を続ける'
const keepCart='今のカートを確認'
function act(page,phone){
  const button=name=>page.getByRole('button',{name,exact:typeof name==='string'})
  const press=async name=>phone?button(name).tap():button(name).click()
  const see=async name=>page.getByRole('heading',{name,exact:true}).waitFor()
  const change=async value=>page.getByRole('combobox',{name:'表示例'}).selectOption(value)
  const idle=async()=>page.locator('main[aria-busy="false"]').waitFor()
  return {button,press,see,change,idle}
}
async function ready(page,url){
  await page.goto(url)
  await page.getByRole('button',{name:add}).waitFor()
  assert.ok(await page.evaluate(()=>!navigator.onLine))
}
async function snap(page,width,url,key,engine='chrome'){
  assert.equal(page.url(),url)
  assert.equal(await page.locator('form,a[href]').count(),0)
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'overflow '+key)
  if(!process.env.BAO_PREVIEW_OUTPUT)return
  const dir=process.env.BAO_PREVIEW_OUTPUT
  await mkdir(dir,{recursive:true})
  await page.evaluate(async()=>{await document.fonts.ready;scrollTo(0,0)})
  await page.screenshot({path:join(dir,'history-'+engine+'-'+width+'-'+key+'.png'),fullPage:true,animations:'disabled'})
}

// Inspect only the in-browser exercise writes. Hold the UI completion while a
// write has committed, or roll back its final acknowledgement for the recovery case.
async function observe(page,scenario='ordinary'){
  await page.evaluate(mode=>{
    const open=IDBFactory.prototype.open
    const put=IDBObjectStore.prototype.put
    const seen=window.historyReview={stores:[],writes:[],blocked:false,pending:null}
    IDBFactory.prototype.open=function(...args){
      seen.stores.push(args[0])
      return open.apply(this,args)
    }
    IDBObjectStore.prototype.put=function(value,key){
      const tx=this.transaction
      const trace=[value.revision,!!value.pending,value.accepted.length,value.lines.length]
      if(value.pending)seen.pending=value.pending.requestId
      if(mode==='lost' && value.accepted.length && !seen.blocked){
        seen.blocked=true
        tx.abort()
        return
      }
      const copy=structuredClone(value)
      tx.addEventListener('complete',()=>{
        seen.writes.push(trace)
        if(copy.pending)seen.reserved=copy
        if(copy.accepted.length)seen.accepted=copy.accepted
      })
      if(mode==='hold' && value.revision===2){
        const finish=tx.oncomplete
        tx.oncomplete=event=>{window.finishHistoryWrite=()=>finish.call(tx,event)}
      }
      return put.call(this,value,key)
    }
  },scenario)
}
async function evidence(page){
  const state=await page.evaluate(()=>window.historyReview)
  assert.ok(state.stores.every(s=>s==='bao-history-exercise-v1'))
  return state
}

test('history cannot be reopened while the revised cart is saving',async t=>{
  const open=await offlineReview(t,{history:true})
  const {page,phone,url,close}=await open(390)
  const {press,button,see,idle}=act(page,phone)
  await ready(page,url)
  await observe(page,'hold')
  await press(add)
  await see('カート')
  await press('数量変更')
  await press(/^5,000個/)
  await press('変更を反映')
  await page.waitForFunction(()=>typeof window.finishHistoryWrite==='function')
  await page.locator('main[aria-busy="true"]').waitFor()
  assert.ok(await button(back).isDisabled(),'a delayed save still allows leaving the checkout')
  await button(back).evaluate(b=>b.click())
  assert.equal(await page.locator('.hx-wrap').count(),0)
  await page.evaluate(()=>window.finishHistoryWrite())
  await idle()
  await see('カート')
  await press(back)
  await button(keepCart).waitFor()
  await press(keepCart)
  await see('カート')
  assert.match(await page.locator('.co-item').innerText(),/5,000個/)
  assert.deepEqual((await evidence(page)).writes,[[1,false,0,1],[2,false,0,1]])
  await close()
})

test('history identifies an unresolved receipt after a failed acknowledgement and never resends',async t=>{
  const open=await offlineReview(t,{history:true})
  const {page,phone,url,close,reopen}=await open(320)
  const {press,see}=act(page,phone)
  await ready(page,url)
  await observe(page,'lost')
  await press(add)
  await press('注文内容を確認')
  await see('注文内容の確認')
  await press('確認を完了')
  await page.getByRole('button',{name:'最新のカートを読み直す'}).waitFor()
  const {pending,writes,blocked}=await evidence(page)
  assert.ok(blocked && pending)
  assert.deepEqual(writes,[[1,false,0,1],[2,true,0,1]])
  const next=await reopen()
  await next.getByRole('button',{name:'読み直す'}).waitFor()
  await observe(next)
  const {button,press:again}=act(next,phone)
  for(let i=0;i<2;i++){
    await button('読み直す').waitFor()
    const text=await next.locator('.hx-budget').innerText()
    assert.ok(text.includes(pending) && text.includes('再送') && text.includes('担当'),'no reference or recovery guidance')
    assert.equal(await button(/同じ仕様|確認を完了|注文内容を確認|カート/).count(),0)
    if(!i)await again('読み直す')
  }
  await snap(next,320,url,'pending')
  assert.deepEqual((await evidence(next)).writes,[])
  await close()
})

for(const width of [320,390,1280])historyBrowser('chrome',width)

export function historyBrowser(browser,width){
  const engine=browser==='chrome'?browser:browser.name()
  test(engine+' '+width+'px: history to current quote or one fresh confirmation',async t=>{
    const open=await offlineReview(t,{history:true,engine:browser})
    const {page,phone,url,close,reopen,loadFile}=await open(width)
    const {press,see,button,change}=act(page,phone)
    await loadFile(page)
    await button(add).waitFor()
    assert.ok(await page.evaluate(()=>!navigator.onLine))
    await observe(page)
    const sample=key=>snap(page,width,url,key,engine)
    assert.match(await page.locator('article').innerText(),/紙カップ 350ml[\s\S]*D1[\s\S]*100個（1箱）[\s\S]*一括[\s\S]*2,787円/)
    assert.equal(await page.locator('article button').count(),1)
    assert.ok(await button(add).evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight))
    await sample('order')
    assert.ok(await page.getByRole('combobox',{name:'表示例'}).evaluate(el=>el.getBoundingClientRect().height>=44))
    await change('expired')
    await button(quote).waitFor()
    assert.equal(await button(add).count(),0)
    assert.doesNotMatch(await page.locator('article').innerText(),/2,787/)
    assert.ok(await button(quote).evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight))
    assert.match(await page.locator('article').innerText(),/未送信の見積案/)
    await sample('expired')
    await press(quote)
    await see('見積の条件')
    const quantity=page.getByRole('textbox',{name:/希望数量/})
    assert.equal(await quantity.inputValue(),'100')
    assert.match(await page.locator('main').innerText(),/デザイン D1/)
    for(const value of ['','0','2.8','-1','9007199254740992']){
      await quantity.fill(value)
      assert.ok(await button('見積条件を確認').isDisabled())
      assert.equal(await quantity.getAttribute('aria-invalid'),'true')
    }
    await quantity.fill('100')
    await button('見積条件を確認').waitFor()
    assert.equal(await button(/カートに入れる|注文内容を確認|確認を完了/).count(),0)
    assert.doesNotMatch(await page.locator('main').innerText(),/2,787/)
    await sample('quantity')
    await press('見積条件を確認')
    await see('見積依頼の下書き')
    assert.match(await page.locator('.co-end').innerText(),/デザイン D1[\s\S]*100個[\s\S]*価格は期限切れ/)
    assert.match(await page.locator('main').innerText(),/未送信の見積案（受付0件）/)
    await sample('quote')
    await press('条件を見直す')
    await quantity.fill('250')
    await press('見積条件を確認')
    await see('見積依頼の下書き')
    assert.match(await page.locator('main').innerText(),/デザイン D1[\s\S]*250個/)
    assert.doesNotMatch(await page.locator('main').innerText(),/2,787/)
    assert.deepEqual((await evidence(page)).stores,[])
    await press(back)
    await button(quote).waitFor()
    assert.equal(await page.getByRole('combobox',{name:'表示例'}).inputValue(),'expired')
    await change('ready')
    await button(add).waitFor()
    const spec=page.getByText('仕様と価格の詳細',{exact:true})
    await spec.focus()
    await spec.press('Enter')
    assert.match(await page.locator('details').innerText(),/90 mm[\s\S]*110 mm[\s\S]*2027\/01\/31/)
    await sample('details')
    await spec.press('Enter')
    if(!phone){
      await button(add).focus()
      await button(add).press('Enter')
    }else await press(add)
    await see('カート')
    assert.equal(await page.locator('.co-item').count(),1)
    assert.match(await page.locator('.co-item').innerText(),/デザイン D1[\s\S]*100個/)
    assert.equal(await page.getByRole('combobox',{name:'支払い方法'}).inputValue(),'transfer')
    assert.equal(await page.locator('.co-total strong').innerText(),'¥2,787')
    await sample('cart')
    await press('注文内容を確認')
    await see('注文内容の確認')
    await sample('confirm')
    assert.equal((await evidence(page)).pending,null)
    await press('カートに戻る')
    await see('カート')
    await press(back)
    await button(waitCart).waitFor()
    await sample('saved')
    assert.equal(await button(add).count(),0)
    await press(waitCart)
    await see('カート')
    await press('注文内容を確認')
    assert.deepEqual((await evidence(page)).writes,[[1,false,0,1]])
    await press('確認を完了')
    await see('注文内容を確認しました')
    const {writes,pending}=await evidence(page)
    assert.deepEqual(writes,[[1,false,0,1],[2,true,0,1],[3,false,1,0]])
    assert.ok(pending && !pending.endsWith('000000000011') && !pending.endsWith('000000000013'))
    assert.match(await page.locator('.co-end').innerText(),/注文・在庫の確保・決済は行いません/)
    await sample('complete')
    const reopened=await reopen()
    assert.ok(await reopened.evaluate(()=>!navigator.onLine))
    await reopened.getByText('この内容は確認済みです',{exact:true}).waitFor()
    assert.equal(await reopened.getByRole('button',{name:add}).count(),0)
    await snap(reopened,width,url,'checked',engine)
    await close()
  })
}

test('a second tab cannot overwrite a different cart, including a trip through quote-only mode',async t=>{
  const open=await offlineReview(t,{history:true})
  const {page,url,close,another}=await open(1280)
  await ready(page,url)
  await observe(page)
  const second=await another()
  const a=act(page,false),b=act(second,false)
  await b.button(add).waitFor()
  await observe(second)
  await a.press(add)
  await a.see('カート')
  await a.press('数量変更')
  await page.getByRole('combobox',{name:'商品・デザイン'}).selectOption('1')
  await a.press(/^100個/)
  await a.press('変更を反映')
  await a.see('カート')
  assert.match(await page.locator('.co-item').innerText(),/デザイン D2/)
  await b.press(add)
  await b.button('読み直す').waitFor()
  assert.equal(await b.button(add).count(),0)
  await b.press('読み直す')
  await b.button(keepCart).waitFor()
  await snap(second,1280,url,'occupied')
  await b.change('expired')
  await b.press(quote)
  await b.see('見積の条件')
  assert.equal(await second.getByRole('textbox',{name:/希望数量/}).inputValue(),'100')
  await b.press('見積条件を確認')
  await b.see('見積依頼の下書き')
  await b.press(back)
  await b.change('ready')
  await b.press(keepCart)
  await b.see('カート')
  assert.equal(await second.locator('.co-item').count(),1)
  assert.match(await second.locator('.co-item').innerText(),/デザイン D2/)
  assert.deepEqual((await evidence(page)).writes,[[1,false,0,1],[2,false,0,1]])
  assert.deepEqual((await evidence(second)).writes,[])
  await close()
})

test('an unavailable local cart requires a fresh read and cannot reuse an old price',async t=>{
  const open=await offlineReview(t,{history:true})
  const {page,phone,url,close}=await open(390)
  const {press,button,change}=act(page,phone)
  await ready(page,url)
  await observe(page)
  await page.evaluate(()=>{
    const open=IDBFactory.prototype.open
    window.restoreBasketAccess=()=>{IDBFactory.prototype.open=open}
    IDBFactory.prototype.open=()=>{throw Error('offline example')}
  })
  await press(add)
  await button('読み直す').waitFor()
  assert.equal(await button(add).count(),0)
  assert.doesNotMatch(await page.locator('article').innerText(),/2,787/)
  await snap(page,390,url,'failed')
  await change('expired')
  await button(quote).waitFor()
  await change('ready')
  await button('読み直す').waitFor()
  await page.evaluate(()=>window.restoreBasketAccess())
  await press('読み直す')
  await button(add).waitFor()
  assert.deepEqual((await evidence(page)).writes,[])
  await close()
})

// One profile, both distributed files, two different designs. No storage reset
// between turns. Count the normal path without the variant edits or the safety probes.
for(const width of [390,1280])test('history keeps the previous file separate and counts both direct paths at '+width+'px',async t=>{
  const open=await offlineReview(t,{history:true,paired:true})
  const {page:old,phone,another,url,close,otherUrl}=await open(width)
  const original=act(old,phone)
  await old.goto(otherUrl)
  await original.press('別の審査済み見本で数量を選ぶ')
  await old.getByRole('combobox',{name:'商品・デザイン'}).selectOption('1')
  await original.press(/^100個/)
  await original.press('カートに入れる')
  await old.getByText('この端末にカートを保存しました。',{exact:true}).waitFor()
  const page=await another()
  const {press,button,change,see}=act(page,phone)
  await button(add).waitFor()
  await observe(page)
  const report=async(path,finish)=>{
    const writes=await evidence(page)
    const counts=await page.evaluate(()=>window.buttons.slice())
    const current=path==='valid'
    assert.deepEqual(counts,current?[add,'注文内容を確認','確認を完了']:[quote,'見積条件を確認'])
    assert.deepEqual(writes.writes,current?[[1,false,0,1],[2,true,0,1],[3,false,1,0]]:[])
    const offscreen=await finish(page,writes)
    t.diagnostic(JSON.stringify({path,width,from:'open-history',clicks:counts.length,offscreen,
      writes:writes.writes.length,quantityEdits:0,humanSeconds:null,returnRate:null}))
  }
  await page.evaluate(()=>{
    window.buttons=[]
    document.addEventListener('click',event=>{
      const node=event.target.closest('button')
      if(node)window.buttons.push(node.innerText.trim())
    },true)
    document.addEventListener('input',event=>{
      if(event.target.tagName==='INPUT')window.buttons.push('input')
    },true)
  })
  await change('expired') // scenario setup, outside the customer's choices
  const checkQuote=await openCase(t,true)
  await press(quote)
  assert.equal(await page.getByRole('textbox',{name:/希望数量/}).inputValue(),'100')
  await press('見積条件を確認')
  await see('見積依頼の下書き')
  await report('expired',checkQuote)
  await press(back)
  await change('ready')
  await button(add).waitFor()
  const checkDraft=await openCase(t,false)
  await page.evaluate(()=>{window.buttons=[]})
  await press(add)
  await see('カート')
  assert.match(await page.locator('.co-item').innerText(),/デザイン D1/)
  assert.equal(await page.locator('.co-total strong').innerText(),'¥2,787')
  await press('注文内容を確認')
  await press('確認を完了')
  await see('注文内容を確認しました')
  await report('valid',checkDraft)
  assert.equal(page.url(),url)
  await old.reload()
  await original.press('別の審査済み見本で数量を選ぶ')
  await old.getByText('カートを復元しました。まだ注文していません。',{exact:true}).waitFor()
  assert.equal(await old.locator('.co-item:visible').count(),1)
  assert.match(await old.locator('.co-item:visible').innerText(),/デザイン D2/)
  await close()
})

// A generated test-only harness connects the existing checkout to the
// local recipient while the screen is active. No callback enters either
// downloadable example. We never mark a button click as a saved draft.
for(const [kind,width] of [['delayed',1280],['lost',390],['expired',390],['closed',320],['denied',390]]){
  test('history recipient | '+kind+' acknowledgement '+width+'px',{timeout:28000},async t=>{
    const open=await offlineReview(t,{history:true,recipient:true,allowGenerated:true})
    const {page,phone,url,close,another,reopen}=await open(width)
    const {press,see,button,change}=act(page,phone)
    const {view,expire,saved,verifyDraft,verifyOriginal,freshView,unassignedViewer}=await historyFixture(t,false)
    const submissions=[],lookups=[]
    const entered=Promise.withResolvers(),allow=Promise.withResolvers()
    const arrived=Promise.withResolvers(),release=Promise.withResolvers()
    t.after(()=>{allow.resolve();release.resolve()})
    await page.exposeFunction('acceptHistory',async(intent,confirmation)=>{
      submissions.push({intent,confirmation})
      entered.resolve()
      await allow.promise
      let reply
      try{reply=await view.accept(intent,confirmation)}
      catch(error){
        arrived.resolve({error})
        throw error
      }
      arrived.resolve({reply})
      if(kind==='lost' || kind==='closed')throw Error('Dropped the synthetic reply after commit')
      await release.promise
      return reply
    })
    await page.exposeFunction('readHistory',async requestId=>{
      const found=await view.status(requestId)
      lookups.push({requestId,found})
      // The first response belongs to different terms. It cannot release a pending confirmation.
      return lookups.length===1 && found ? {...found,fingerprint:'other'} : found
    })
    await ready(page,url)
    await observe(page)
    await press(add)
    await see('カート')
    await press('注文内容を確認')
    await see('注文内容の確認')
    if(kind==='expired')expire()
    await press('確認を完了')
    await entered.promise
    assert.equal(submissions.length,1)
    const {intent,confirmation}=submissions[0]
    const trace=await evidence(page)
    const pending=trace.reserved.pending
    const done=page.getByRole('heading',{name:'注文内容を確認しました',exact:true})
    assert.deepEqual([intent.requestId,intent.dealId,intent.lines,confirmation],
      [pending.requestId,null,[view.line],{payment:'transfer',fingerprint:pending.fingerprint}])
    assert.equal(trace.accepted,undefined)
    assert.equal(await done.count(),0)
    assert.deepEqual(trace.writes,[[1,false,0,1],[2,true,0,1]])
    assert.deepEqual(await saved(),[])
    assert.ok(await button(back).isDisabled())
    assert.ok(await page.locator('main[aria-busy="true"]').isVisible())
    if(kind==='denied')unassignedViewer()
    allow.resolve()
    const {reply,error}=await arrived.promise
    assert.ifError(error)
    if(kind==='expired'||kind==='denied'){
      const rejection=kind==='denied'
        ? {state:'blocked',reason:'元の注文と担当者を確認してください'}
        : {state:'quote',reason:'有効な価格を再確認してください'}
      assert.deepEqual(reply,rejection)
      assert.deepEqual(await saved(),[])
      release.resolve()
      await page.getByRole('alert').filter({hasText:reply.reason}).waitFor()
      const finish=button('確認を完了')
      assert.ok(await finish.isDisabled())
      await finish.evaluate(b=>b.click())
      assert.equal(submissions.length,1)
      assert.equal(await done.count(),0)
      assert.equal(await button('受付記録を確認').count(),0)
      if(kind==='denied'){
        // Definite rejection releases the reservation, unlike a lost reply.
        assert.deepEqual(await freshView(),rejection)
        assert.equal(await button(quote).count(),0)
        assert.equal(await page.getByRole('heading',{name:'下書きの受付を確認中です'}).count(),0)
      }else{
        // The offline scenario switch represents a fresh price read. There
        // is no automatic price feed or automatic redirect in the mock.
        await press(back)
        await change('expired')
        await press(quote)
        await press('見積条件を確認')
        await see('見積依頼の下書き')
        const details=await page.locator('main').innerText()
        assert.match(details,/デザイン D1/)
        assert.match(details,/希望数量\s*100個/)
        assert.doesNotMatch(details,/2,787|¥|確認を完了/)
      }
      assert.deepEqual((await evidence(page)).writes,[[1,false,0,1],[2,true,0,1],[3,false,0,1]])
      assert.equal(await view.status(pending.requestId),null)
      assert.deepEqual(await saved(),[])
    }else{
      assert.equal(reply.state,'review')
      assert.equal(reply.requestId,pending.requestId)
      assert.equal(reply.fingerprint,pending.fingerprint)
      const first=await verifyDraft(reply)
      if(kind==='closed'){
        await see('下書きの受付を確認中です')
        const next=await reopen()
        assert.ok(page.isClosed())
        const fresh=await freshView()
        assert.equal(fresh.state,'ready')
        const {button:nextButton,press:again}=act(next,phone)
        // Observe both callbacks without sharing the former tab's access.
        // A displayed number alone must not release or resend the draft.
        const called=[]
        for(const name of ['acceptHistory','readHistory']){
          await next.exposeFunction(name,()=>{called.push(name);throw Error('Unexpected request')})
        }
        await next.reload()
        await nextButton('読み直す').waitFor()
        await observe(next)
        await again('読み直す')
        await nextButton('読み直す').waitFor()
        const shown=await next.locator('.hx-number bdi').innerText()
        assert.equal(shown,pending.requestId)
        assert.match(await next.locator('.hx-budget').innerText(),/再送せず、担当者/)
        assert.equal(await nextButton(/同じ仕様|確認を完了|注文内容を確認|カート|受付記録を確認/).count(),0)
        assert.equal(await fresh.status(shown),null)
        // A separate test-side lookup with the retained original view
        // verifies the saved record. It is not recovery by the new tab.
        assert.deepEqual(await view.status(shown),reply)
        assert.deepEqual(await saved(),first)
        assert.deepEqual((await evidence(next)).writes,[])
        assert.equal(submissions.length,1)
        assert.deepEqual([called,lookups],[[],[]])
        await verifyOriginal()
        assert.equal(next.url(),url)
        assert.ok(await next.evaluate(()=>!navigator.onLine))
        return close()
      }
      if(kind==='delayed'){
        // The database write is committed but no reply has reached the browser.
        assert.equal(await done.count(),0)
        assert.deepEqual((await evidence(page)).writes,trace.writes)
        assert.ok(await button(back).isDisabled())
        assert.ok(await page.locator('main[aria-busy="true"]').isVisible())
        release.resolve()
      }else{
        await see('下書きの受付を確認中です')
        assert.equal(await button('確認を完了').count(),0)
        await press('受付記録を確認')
        await page.getByText(/一致する受付記録がありません/).waitFor()
        assert.deepEqual((await evidence(page)).writes,trace.writes)
        assert.equal(await done.count(),0)
        assert.deepEqual(await saved(),first)
        // A second tab must preserve the unresolved number across reload
        // without replacing the first tab's status-only recovery path.
        const other=await another()
        const {button:otherButton}=act(other,phone)
        for(let visit=0;visit<2;visit++){
          if(visit)await other.reload()
          await otherButton('読み直す').waitFor()
          assert.equal(await other.locator('.hx-number bdi').innerText(),pending.requestId)
          assert.equal(await otherButton(/同じ仕様|確認を完了|注文内容を確認|カート/).count(),0)
        }
        assert.equal(submissions.length,1)
        assert.deepEqual(await saved(),first)
        await press('受付記録を確認')
      }
      await see('注文内容を確認しました')
      await page.getByText('演習用の案件に下書きを保存しました。').waitFor()
      const after=await evidence(page)
      assert.deepEqual(after.accepted,[pending.selection])
      assert.deepEqual(after.writes,[[1,false,0,1],[2,true,0,1],[3,false,1,0]])
      assert.deepEqual(await saved(),first)
      await page.reload()
      await page.getByText('この内容は確認済みです',{exact:true}).waitFor()
      assert.equal(await button(add).count(),0)
      assert.deepEqual(await saved(),first)
    }
    assert.deepEqual(lookups,Array.from({length:kind==='lost'?2:0},()=>({requestId:pending.requestId,found:reply})))
    assert.equal(submissions.length,1)
    await verifyOriginal()
    assert.equal(page.url(),url)
    assert.ok(await page.evaluate(()=>!navigator.onLine))
    await close()
  })
}
