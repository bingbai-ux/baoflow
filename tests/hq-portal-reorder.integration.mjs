import assert from 'node:assert/strict'
import {test} from 'node:test'
import {writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {checkCancelledReceipt,launchPortal} from './hq-portal-reorder.mjs'

test('rollback at outer commit, same number issued under another review',checkCancelledReceipt)

const start='もう一度注文する',add='同じ仕様でカートに入れる',estimate='同じ仕様で見積へ'
const back='注文履歴に戻る',confirm='注文内容を確認',submit='確認を完了'
const next='受付記録を確認'
const count=(v,key)=>v.trace.filter(x=>x===key).length
const body=v=>v.page.locator('body').innerText()
const noMoney=async v=>assert.doesNotMatch(await body(v),/2,787|132,000|¥|商品計|支払い見込み|価格有効/)
async function shot(v,name){
  await v.fits()
  const dir=process.env.BAO_PREVIEW_OUTPUT
  if(!dir)return
  const png=await v.page.screenshot({fullPage:true,animations:'disabled'})
  await writeFile(join(dir,'repeat-'+v.page.viewportSize().width+'-'+name+'.png'),png,{flag:'wx'})
}
async function rows(v){
  return v.page.evaluate(async()=>{
    const open=indexedDB.open('bao-commerce-exercise-v1',1)
    return new Promise((resolve,reject)=>{
      open.onerror=()=>reject(Error('basket unavailable'))
      open.onsuccess=()=>{
        const db=open.result
        if(!db.objectStoreNames.contains('carts'))return reject(Error('missing cart store'))
        const entries=db.transaction('carts').objectStore('carts').getAll()
        entries.onsuccess=()=>{db.close();resolve(entries.result)}
        entries.onerror=()=>reject(Error('cart read'))
      }
    })
  })
}
function deferred(){
  let release
  const done=new Promise(ok=>{release=ok})
  return {done,release}
}
async function detail(v,action=add){
  await v.press(start)
  await v.button(action).waitFor()
  assert.equal(await v.page.getByRole('combobox',{name:'表示例'}).count(),0)
  assert.equal(await v.page.getByRole('heading',{name:start}).count(),1)
  await v.fits()
}
async function basket(v){
  await detail(v)
  await v.press(add)
  await v.see('カート')
  await v.idle()
  await v.fits()
}
async function ready(v){
  await v.press(confirm)
  await v.see('注文内容の確認')
  await v.idle()
  await v.fits()
}
async function unchanged(v,n=0){
  assert.equal((await v.data.saved()).length,n)
  await v.data.verifyOriginal()
  await v.fits()
}
async function accepted(v,qty){
  await v.see('注文内容を確認しました')
  await v.idle()
  const [{draft}]=await v.data.saved()
  assert.notEqual(draft.dealId,v.sourceId)
  assert.deepEqual(draft.lines.map(l=>[l.design.revision,l.quantity,l.delivery.kind]),[['D1',qty,'bulk']])
  assert.equal(count(v,'accept'),1)
  assert.doesNotMatch(JSON.stringify(draft),/agreementId|invoice|reservation|grossJpy/)
  const [cart]=await rows(v)
  assert.deepEqual([cart.lines,cart.pending,cart.accepted.length],[[],null,1])
  await unchanged(v,1)
}
for(const width of [1280,390]){
  test('existing portal and integrated repeat at '+width+'px',async t=>{
    const launch=await launchPortal(t)
    // Match the approved example's open history and each separate end state.
    // No wall time from automation represents a person or a business return.
    for(const expired of [false,true])await t.test('unmodified D1 × 100 from open history, '+(expired?'quote':'review'),async sub=>{
      const v=await launch(width,expired)
      const {page}=v
      await detail(v,expired?estimate:add)
      await page.evaluate(()=>{
        window.observed=[]
        document.addEventListener('click',event=>{
          const node=event.target.closest('button')
          if(node)window.observed.push(node.innerText.trim())
        },true)
        document.addEventListener('input',()=>window.observed.push('edit'),true)
      })
      if(expired){
        await noMoney(v)
        await v.press(estimate)
        await v.see('見積の条件')
        assert.equal(await page.getByRole('textbox',{name:/希望数量/}).inputValue(),'100')
        await v.press('見積条件を確認')
        await v.see('見積依頼の下書き')
        assert.match(await body(v),/デザイン D1[\s\S]*100個/)
        await noMoney(v)
        assert.deepEqual(await rows(v),[])
        await unchanged(v)
      }else{
        await v.press(add)
        await v.see('カート')
        await v.idle()
        assert.match(await page.locator('.co-item').innerText(),/デザイン D1/)
        assert.equal(await page.locator('.co-total strong').innerText(),'¥2,787')
        await ready(v)
        await unchanged(v)
        await v.press(submit)
        await accepted(v,100)
      }
      const clicks=await page.evaluate(()=>window.observed)
      assert.deepEqual(clicks,expired?[estimate,'見積条件を確認']:[add,confirm,submit])
      assert.equal(count(v,'accept'),expired?0:1)
      sub.diagnostic(JSON.stringify({from:'open-history',width,path:expired?'expired':'valid',
        finish:expired?'quote-preview':'checked-draft',clicks:clicks.length,quantityEdits:0,
        entries:(await v.data.saved()).length,humanSeconds:null,returnRate:null}))
    })
    await t.test('same delivered order, update quantity before confirmation, draft only',async()=>{
      const v=await launch(width)
      await v.button(start).waitFor()
      assert.equal(await v.button(start).count(),1)
      await shot(v,'portal')
      await detail(v)
      assert.match(await body(v),/紙カップ 350ml[\s\S]*D1[\s\S]*100個（1箱）[\s\S]*2,787円/)
      assert.equal(await v.page.locator('.hx-visual img').count(),1)
      await shot(v,'order')
      await v.press(add)
      await v.see('カート')
      await v.idle()
      assert.equal(await v.page.getByText('カード分割',{exact:true}).count(),0)
      assert.equal(await v.button('商品・数量を追加').count(),0)
      await shot(v,'cart')
      const select=v.page.getByRole('combobox',{name:'数量変更'})
      await select.selectOption('5000')
      await v.page.getByText('¥132,000 税込',{exact:true}).waitFor()
      await v.idle()
      assert.match(await body(v),/50箱/)
      await v.render()
      await v.see('カート')
      assert.equal(await select.inputValue(),'5000')
      await ready(v)
      assert.match(await body(v),/5,000個[\s\S]*¥132,000[\s\S]*うち消費税[\s\S]*¥12,000[\s\S]*支払い見込み[\s\S]*¥132,000/)
      await shot(v,'review')
      await unchanged(v)
      await v.press(submit)
      await accepted(v,5000)
      await v.press(back)
      await v.see('受付記録を確認しました')
      await v.press('案件に戻る')
      await v.press(start)
      await v.see('受付記録を確認しました')
      await noMoney(v)
      assert.equal(count(v,'accept'),1)
      await unchanged(v,1)
    })
    await t.test('expired price, invalid and revised quantity, no stale amount or saved order',async()=>{
      const v=await launch(width,true)
      await detail(v,estimate)
      await noMoney(v)
      await shot(v,'expired')
      await v.press(estimate)
      await v.see('見積の条件')
      const edit=v.page.getByRole('textbox',{name:/希望数量/})
      assert.equal(await edit.inputValue(),'100')
      await edit.fill('0')
      assert.ok(await v.button('見積条件を確認').isDisabled())
      await edit.fill('250')
      await v.press('見積条件を確認')
      await v.see('見積依頼の下書き')
      assert.match(await body(v),/デザイン D1[\s\S]*250個/)
      await noMoney(v)
      assert.deepEqual(await rows(v),[])
      await shot(v,'quote')
      assert.equal(count(v,'accept'),0)
      await unchanged(v)
    })
    await t.test('expired at confirmation, preserve the existing basket',async()=>{
      const v=await launch(width)
      await basket(v)
      await ready(v)
      const [before]=await rows(v)
      v.data.expire()
      await v.press(submit)
      await v.button(estimate).waitFor()
      await noMoney(v)
      const [held]=await rows(v)
      assert.deepEqual([held.lines,held.pending],[before.lines,null])
      assert.equal(count(v,'accept'),1)
      await unchanged(v)
    })
    await t.test('receipt lookup survives reply loss and price expiry without resubmission',async()=>{
      const v=await launch(width)
      await basket(v)
      await ready(v)
      v.modes.accept=async()=>{throw Error('Lost reply after commit')}
      await v.press(submit)
      await v.button(next).waitFor()
      const [held]=await rows(v)
      assert.ok(held.pending.requestId)
      await unchanged(v,1)
      await v.press(back)
      await v.button(next).waitFor()
      v.data.expire()
      await v.press('案件に戻る')
      await v.press(start)
      await v.button(next).waitFor()
      await noMoney(v)
      v.data.unassignedViewer()
      await v.press(next)
      await v.page.getByText(/一致する受付記録がありません/).waitFor()
      assert.deepEqual(await rows(v),[held])
      v.data.restoreViewer()
      await v.press(next)
      await v.see('受付記録を確認しました')
      assert.deepEqual([count(v,'accept'),count(v,'status')],[1,2])
      assert.equal((await rows(v))[0].pending,null)
      await unchanged(v,1)
    })
  })
}

for(const width of [390,1280])test('portal safeguards at '+width+'px',async t=>{
  const launch=await launchPortal(t)
  const hold='再注文の前に確認が必要です'
  await t.test('original portal, controls and ineligible orders remain unchanged',async()=>{
    const v=await launch(width)
    const {page,workspace,sourceId}=v
    const portal=()=>page.locator('#customer-deals').innerText()
    await v.render('original')
    const original=await portal()
    assert.match(original,/受領記録を確認/)
    for(const mode of ['empty','duplicate']){
      await v.render(mode)
      assert.equal(await portal(),original)
    }
    await v.render()
    assert.equal((await portal()).replace('\n'+start,''),original)
    const index=workspace.deals.findIndex(d=>d.id===sourceId)
    const dates=workspace.dates.rows[sourceId]
    assert.equal(dates.receivedCount,1)
    for(const fault of [
      s=>{s.deals[index].simple_status='shipped'},
      s=>{s.dates.error='納品日は未確認です'},
      s=>{delete s.dates.rows[sourceId]},
      s=>{s.dates.rows[sourceId].partial=true},
      s=>{Object.assign(s.dates.rows[sourceId],{receivedCount:0,planCount:0});s.deals[index].jobs=[]},
      s=>{s.dates.rows[sourceId].actualOn=null},
      s=>{s.dates.rows[sourceId].risk=true},
      s=>{s.dates.rows[sourceId].proposedOn='2027-02-05'},
      s=>{s.deals[index].jobs[0].priority='quality'},
    ]){
      const props=structuredClone(workspace)
      fault(props)
      await v.render('normal',props)
      assert.equal(await v.button(start).count(),0)
    }
    await v.render()
    await v.press('在庫 ・ 出荷')
    assert.equal(await v.button(start).count(),0)
    await v.press('案件の進捗 (2)')
    await v.button(start).waitFor()
    assert.deepEqual(v.trace,[])
    await unchanged(v)
  })
  await t.test('owner, company and same-amount agreement are re-read, then recovery',async()=>{
    const v=await launch(width)
    for(const [disable,recover] of [['unassignedViewer','restoreViewer'],['changeCompany','restoreCompany'],
      ['changeAgreement','restoreAgreement']]){
      v.data[disable]()
      await v.press(start)
      await v.see(hold)
      await noMoney(v)
      await unchanged(v)
      if(disable==='changeCompany')await shot(v,'blocked')
      v.data[recover]()
      await v.press('最新の条件を確認')
      await v.button(add).waitFor()
      await v.press('案件に戻る')
      await v.button(start).waitFor()
    }
    await basket(v)
    await ready(v)
    v.data.changeAgreement()
    await v.press(submit)
    await v.see(hold)
    await noMoney(v)
    assert.equal((await rows(v))[0].pending,null)
    await unchanged(v)
    v.data.restoreAgreement()
    await v.press('最新の条件を確認')
    await v.press('カートの確認を続ける')
    await v.see('カート')
    await v.idle()
    assert.equal(count(v,'accept'),1)
    await unchanged(v)
  })
  await t.test('stale delivery on the screen does not override the current inspection count',async()=>{
    const v=await launch(width)
    await basket(v)
    await ready(v)
    const [previous]=await rows(v)
    v.data.withholdReceipt()
    await v.press(submit)
    await v.see(hold)
    await noMoney(v)
    const [held]=await rows(v)
    assert.deepEqual([held.lines,held.pending],[previous.lines,null])
    assert.equal(count(v,'accept'),1)
    await unchanged(v)
    await v.render('normal',await v.data.workspace())
    assert.equal(await v.button(start).count(),0)
    v.data.restoreReceipt()
    await v.render()
    await v.button(start).waitFor()
    await detail(v,'カートの確認を続ける')
    await v.press('カートの確認を続ける')
    await v.see('カート')
    await v.idle()
    await ready(v)
    await unchanged(v)
    assert.equal(count(v,'accept'),1)
  })
  await t.test('same-session repaint, switching viewer while verifying before cart insertion',async()=>{
    const v=await launch(width)
    await detail(v)
    const waiting=deferred(),resume=deferred()
    v.modes.verify=async result=>{waiting.release();await resume.done;return result}
    await v.press(add)
    await waiting.done
    await v.render()
    await v.button('確認中…').waitFor()
    const other={...v.workspace,actorId:'10000000-0000-4000-8000-000000000141'}
    await v.render('empty',other)
    resume.release()
    await v.render()
    await detail(v)
    assert.deepEqual(await rows(v),[])
    assert.equal(count(v,'accept'),0)
    await unchanged(v)
  })
  await t.test('cart changed in another window wins, D2 stays intact even on expiry',async()=>{
    const v=await launch(width)
    await detail(v)
    await v.page.evaluate(()=>window.otherCart())
    const before=await rows(v)
    await v.press(add)
    await v.button('読み直す').waitFor()
    await v.press('読み直す')
    await v.press('今のカートを確認')
    await v.see('今のカート')
    assert.match(await body(v),/デザイン D2/)
    assert.equal(await v.button(confirm).count(),0)
    assert.deepEqual(await rows(v),before)
    v.data.expire()
    await v.press(back)
    await v.press(estimate)
    await v.press('見積条件を確認')
    await v.see('見積依頼の下書き')
    await noMoney(v)
    assert.deepEqual(await rows(v),before)
    await unchanged(v)
  })
  for(const failure of ['withdrawRights','removeFee']){
    await t.test('terms withdrawn after entering cart, '+failure,async()=>{
      const v=await launch(width)
      await basket(v)
      const previous=await rows(v)
      v.data[failure]()
      await v.press(confirm)
      await v.see(hold)
      assert.equal(count(v,'accept'),0)
      assert.deepEqual(await rows(v),previous)
      await noMoney(v)
      await unchanged(v)
    })
  }
  await t.test('a new session cannot claim a pending number or repeat an acknowledged save',async()=>{
    const v=await launch(width)
    await basket(v)
    await ready(v)
    v.modes.accept=async()=>{throw Error('Lost acknowledgement')}
    await v.press(submit)
    await v.button(next).waitFor()
    const previous=await rows(v)
    await v.fresh()
    await v.press(start)
    await v.press(next)
    await v.page.getByText(/一致する受付記録がありません/).waitFor()
    assert.deepEqual(await rows(v),previous)
    assert.deepEqual([count(v,'accept'),count(v,'status')],[1,1])
    await unchanged(v,1)
  })
  await t.test('receipt only when no longer eligible, no disclosure after changing viewers',async()=>{
    const v=await launch(width)
    await basket(v)
    await ready(v)
    v.modes.accept=async()=>{throw Error('Lost acknowledgement')}
    await v.press(submit)
    await v.button(next).waitFor()
    const [held]=await rows(v)
    await v.press(back)
    await v.button(next).waitFor()
    v.data.withholdReceipt()
    const incomplete=await v.data.workspace()
    await v.render('normal',incomplete)
    await v.button(next).waitFor()
    assert.equal(await v.button(start).count(),0)
    await noMoney(v)
    await v.render('empty',{...incomplete,actorId:'10000000-0000-4000-8000-000000000141'})
    assert.equal(await v.button(next).count(),0)
    assert.ok(!(await body(v)).includes(held.pending.requestId))
    await v.render('empty',incomplete)
    await v.page.getByText('受付番号を担当者に伝えてください。').waitFor()
    assert.equal(await v.button(next).count(),0)
    assert.ok((await body(v)).includes(held.pending.requestId))
    assert.equal(count(v,'status'),0)
    await v.render('normal',incomplete)
    await v.button(next).waitFor()
    await v.press(next)
    await v.see('受付記録を確認しました')
    await v.press('案件に戻る')
    assert.equal(await v.button(start).count(),0)
    assert.equal((await rows(v))[0].pending,null)
    assert.deepEqual([count(v,'accept'),count(v,'status')],[1,1])
    await unchanged(v,1)
  })
  await t.test('unsent quantity from another order is not resumed for identical merchandise',async()=>{
    const v=await launch(width)
    await v.page.evaluate(()=>window.otherOpen())
    const original=await rows(v)
    assert.equal(original[0].lines[0].selection.quantity,5000)
    await v.press(start)
    await v.page.locator('.hx-body button.hx-go').waitFor()
    assert.equal(await v.button('カートの確認を続ける').count(),0)
    await v.press('今のカートを確認')
    await v.see('今のカート')
    assert.match(await body(v),/デザイン D1 · 5,000個/)
    assert.deepEqual(await rows(v),original)
    assert.deepEqual([count(v,'verify'),count(v,'accept')],[0,0])
    await unchanged(v)
  })
  await t.test('an identical line on a different order does not mark this one as checked',async()=>{
    const v=await launch(width)
    await v.page.evaluate(()=>window.otherConfirmed())
    const [prior]=await rows(v)
    assert.equal(prior.accepted.length,1)
    await basket(v)
    await ready(v)
    await v.press(submit)
    await v.see('注文内容を確認しました')
    await v.idle()
    const [after]=await rows(v)
    assert.equal(new Set(after.accepted).size,2)
    assert.equal(after.accepted[0],prior.accepted[0])
    assert.deepEqual([after.lines,after.pending],[[],null])
    assert.deepEqual([count(v,'accept'),count(v,'status')],[1,0])
    await unchanged(v,1)
  })
  await t.test('the original confirmation stays locked until the draft reply arrives',async()=>{
    const v=await launch(width)
    await basket(v)
    await ready(v)
    const waiting=deferred(),resume=deferred()
    v.modes.accept=async result=>{waiting.release();await resume.done;return result}
    await v.press(submit)
    await waiting.done
    try{
      assert.ok(await v.button(back).isDisabled())
      await v.render()
      assert.ok(await v.button(back).isDisabled())
      await v.button(back).evaluate(el=>el.click())
      assert.equal(await v.button(start).count(),0)
      assert.equal(count(v,'accept'),1)
      assert.ok((await rows(v))[0].pending)
    }finally{resume.release()}
    await accepted(v,100)
  })
})
