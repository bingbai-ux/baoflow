import assert from 'node:assert/strict'
import test from 'node:test'
import {withPreview} from './preview'
import {display,handoffView,jumps,move,openScene,point,stepAt,terminal} from './hq-five-example'

test('担当・版・便・出庫結果を越えて作業できない',()=>{
  assert.throws(()=>handoffView('released',false),/未確認の便/)
  const quote=openScene('quote')
  for(const input of [{viewer:'顧客'} as const,{stale:true},{unknown:true},{unselected:true}])
    assert.throws(()=>move({...quote,...input},'quote',true,false))
  assert.throws(()=>move(quote,'agree',true,false))
  assert.throws(()=>move(openScene('agree'),'agree',false,false))
  const unknown=move(openScene('release'),'release',true,true)
  assert.equal(unknown.unknown,true)
  assert.equal(display(unknown).receipts.some(r=>r.id==='release'),false)
  assert.throws(()=>move(unknown,'release',true,false))
  assert.deepEqual(['hold','release','holdProof'].map(id=>display(openScene(id)).stock),
    [[40,0,40],[40,10,30],[30,0,30]])
})

for(const width of [1280,390,320])test('同じ見本で見積差分・担当の受渡し・便・失われた返事を照合 '+width,async()=>{
  await withPreview('hq-five',width,async(page,snap)=>{
    if(width===320)await page.setViewportSize({width,height:640})
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    const click=async(name:string)=>button(name).click()
    const job=page.locator('.five-work')
    const assertFit=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
    const choose=async(id:string)=>{
      await click('画面一覧')
      await page.getByRole('dialog').getByRole('button',{name:jumps[point(id)].title,exact:false}).click()
    }
    const waitCup=async()=>{
      await page.evaluate(()=>document.fonts.ready)
      await page.waitForFunction(()=>{
        const canvas=document.querySelector('canvas')
        return !!canvas&&canvas.getContext('2d')?.getImageData(0,0,canvas.width,canvas.height).data.some(value=>value!==0)
      })
    }
    const inspect=async(index:number)=>{
      const s=stepAt(index)
      await page.getByRole('heading',{level:1,name:s.title,exact:true}).waitFor()
      assert.equal(await page.locator('.five-header .five-person').innerText(),s.owner==='日本ロジ'?'日本ロジセンター':s.owner)
      assert.ok((await page.locator('.five-incoming').innerText()).length>4)
      if(['工場','輸出業者','日本ロジ'].includes(s.owner))assert.doesNotMatch(await job.innerText(),/青葉珈琲|2,787|1,394/)
      await assertFit()
      const doc=job.locator('.five-doc')
      const quantity=s.id==='direct'?60:['depart','pickup','export','handover','inbound'].includes(s.id)?20:index>=point('request')?10:100
      assert.equal((await doc.locator('strong').innerText()).replace(/\s+/g,''),quantity+'個')
      if(quantity!==100)assert.doesNotMatch(await doc.innerText(),/100\s*個|5箱/)
      if(quantity===10)assert.doesNotMatch(await doc.innerText(),/2箱|40\s*個/)
      if(index>=point('inbound')&&index<terminal){
        assert.match(await page.locator('.five-stage').innerText(),/案件 9 \/ 9/)
        assert.match(await page.locator('.five-operation').innerText(),/工程8 発送/)
      }
      if(s.id==='inbound'){
        assert.match(await doc.innerText(),/入庫 W-02/)
        assert.doesNotMatch(await doc.innerText(),/W-01|40\s*個|2箱/)
        assert.match(await job.innerText(),/W-01 の20個は入庫済み/)
        assert.deepEqual(await job.locator('.five-numbers dd').allTextContents(),['20個','20個','40個'])
        assert.equal(await job.getByRole('checkbox').count(),1)
      }
      if(s.id==='direct'){
        assert.match(await page.locator('.five-handoff').innerText(),/別便の作業例/)
        assert.match(await job.innerText(),/良品19個・再検収で1個/)
        assert.doesNotMatch(await job.innerText(),/合計100個/)
      }
      if(s.id==='contract'){
        assert.match(await doc.innerText(),/請求 I-07/)
        assert.match(await job.innerText(),/発注後にログインし、見積 I-07-Q の金額と支払条件を最終確認/)
        assert.match(await page.locator('.five-handoff').innerText(),/ログインと見積承認後の例/)
      }
      if(s.id==='report'){
        assert.match(await page.locator('.five-incoming').innerText(),/本人が見積 I-07-Q を承認した後の例/)
        assert.match(await job.innerText(),/ログインと見積の承認操作を省いています/)
      }
      if(['bank','report'].includes(s.id)){
        assert.match(await job.locator('.five-note').first().innerText(),/1,394円/)
        assert.equal(await job.locator('.five-numbers dd').first().textContent(),'1,394円')
      }
      if(s.id==='sign')assert.match(await job.innerText(),/1月31日までに届く数量は未定/)
      if(s.id==='handover'){
        assert.match(await job.innerText(),/国内の配送担当/)
        assert.match(await doc.innerText(),/第2便 D-02/)
        assert.doesNotMatch(await job.innerText(),/100個|40個/)
      }
      if(width<=390){
        await page.waitForFunction(()=>window.scrollY===0)
        const box=await job.locator('.work-primary').boundingBox()
        assert.ok(box&&box.y>=0&&box.y+box.height<=(page.viewportSize()?.height??0)+1,'主操作 '+s.id)
      }
      if(index!==terminal){
        const button=job.getByRole('button',{name:s.action,exact:true})
        const style=await button.evaluate(el=>{
          const css=getComputedStyle(el),root=getComputedStyle(document.documentElement)
          const test=document.createElement('span')
          test.style.color=root.getPropertyValue(el.matches(':hover')?'--accent':'--active')
          el.after(test)
          const active=getComputedStyle(test).color
          test.remove()
          return {bg:css.backgroundColor,ink:css.color,active,height:el.getBoundingClientRect().height}
        })
        assert.notEqual(style.bg,style.ink)
        assert.notEqual(style.bg,'rgba(0, 0, 0, 0)')
        assert.equal(style.bg,style.active)
        assert.ok(style.height>=44)
      }
    }
    await waitCup()
    await inspect(0)
    assert.equal(await button('前の画面').isDisabled(),true)
    assert.equal(await page.locator('select').count(),0)
    // This exercise is reachable in one place, separate from the
    // critical path. Closing it must not skip any of the desk decisions.
    await click('画面一覧')
    await click('配送の通信切れと倉庫の分納を試す')
    const scene=page.getByRole('dialog')
    const readback=scene.locator('.five-readback')
    const panelFits=async()=>assert.equal(await scene.evaluate(d=>{
      const action=d.querySelector('.work-primary')?.getBoundingClientRect()
      return !!action && d.scrollWidth<=d.clientWidth+1 && action.y>=0 && action.bottom<=innerHeight
    }),true)
    await panelFits()
    assert.match(await readback.innerText(),/受付 R-02/)
    assert.doesNotMatch(await readback.innerText(),/記録済み/)
    await snap('lost',false)
    await click('第1便　D-01')
    assert.match(await readback.innerText(),/第1便の引き継ぎは記録済み/)
    await click('第2便に戻る')
    assert.doesNotMatch(await readback.innerText(),/記録済み/)
    await click('再読込後の例')
    assert.match(await readback.innerText(),/第2便の記録は保留中/)
    assert.match(await readback.innerText(),/再入力せず/)
    assert.doesNotMatch(await readback.innerText(),/記録済み|R-01/)
    await panelFits()
    await click('第1便　D-01')
    assert.match(await readback.innerText(),/第2便 D-02 は保留中/)
    await click('第2便に戻る')
    assert.equal(await button('D-02 の記録を確認').count(),0)
    await click('D-02 の履歴を見る')
    assert.match(await readback.innerText(),/保留中/)
    assert.match(await readback.innerText(),/運営の配送担当/)
    assert.equal(await button('同じ発注の倉庫分を見る').count(),0)
    await panelFits()
    await click('別の例を試す')
    await click('表示だけ失敗した例')
    assert.match(await readback.innerText(),/記録済みです。画面の更新に失敗/)
    await click('D-02 の表示を更新')
    assert.match(await readback.innerText(),/最新の記録を表示/)
    await page.keyboard.press('Escape')
    await inspect(0)
    await click('画面一覧')
    await click('配送の通信切れと倉庫の分納を試す')
    await click('D-02 の記録を確認')
    assert.match(await readback.innerText(),/追加の保存はありません/)
    await click('同じ発注の倉庫分を見る')
    for(const [i,no] of ['W-01','W-02'].entries()){
      assert.equal(await scene.locator('.five-person').innerText(),'運営')
      const count=scene.locator('.five-evidence span')
      assert.deepEqual(await count.allTextContents(),[(40-i*20)+'個','20個・1箱',(i*20)+'個'])
      await panelFits()
      if(i===0)await snap('schedule',false)
      await click(no+' の20個を予定に登録')
      assert.equal(await scene.locator('.five-person').innerText(),'日本ロジセンター')
      assert.deepEqual(await count.allTextContents(),[no+'　20個・1箱',(i*20)+'個'])
      const receive=button(no+' の20個を入庫')
      assert.ok(await receive.isDisabled())
      await panelFits()
      await scene.getByRole('checkbox',{name:new RegExp(no)}).check()
      await receive.click()
    }
    assert.match(await readback.innerText(),/顧客の検収には加えません/)
    assert.match(await scene.locator('.five-evidence').innerText(),/40個/)
    await click('案件に戻る')
    await inspect(0)
    // Review both exceptions from the same order. No released state
    // may result from merely visiting an unresolved receipt or D-01.
    await click('画面一覧')
    await click('検品と配送の引き継ぎを見る')
    const actor=scene.locator('.five-person')
    const primary=scene.locator('.work-primary')
    const state=async(who:string,expected:RegExp)=>{
      await panelFits()
      assert.equal(await actor.innerText(),who)
      assert.match(await readback.innerText(),expected)
      assert.equal(await primary.count(),1)
      assert.equal(await scene.locator('input,textarea,select,form').count(),0)
    }
    await state('運営',/あと8個/)
    assert.deepEqual(await scene.locator('.five-numbers dd').allTextContents(),['20個','12個','20個'])
    await snap('shortage',false)
    await click('工場が再報告した場面へ')
    await state('運営',/判断待ち/)
    assert.doesNotMatch(await scene.innerText(),/12個|92個|承認残|予定に登録/)
    assert.equal(await primary.innerText(),'最新の検品報告を見る')
    await snap('qc-pending',false)
    await click('最新の検品報告を見る')
    await state('運営',/まだ承認されていません/)
    await click('配送中の第2便を見る')
    await state('輸出業者',/D-02[\s\S]*入力し直さない/)
    await click('第1便を確認')
    await state('輸出業者',/D-01[\s\S]*第1便は受領済み/)
    await click('第2便に戻る')
    await click('運営の画面を見る')
    await state('運営',/第2便の受領結果/)
    await click('第2便の元の受付を照合')
    await state('運営',/受領結果はまだ不明/)
    await snap('handback',false)
    await click('輸出担当が再び開いた画面へ')
    await state('輸出業者',/運営の確認待ち/)
    assert.doesNotMatch(await scene.innerText(),/記録済み|保留が解除/)
    await click('第1便を確認')
    await click('第2便に戻る')
    await state('輸出業者',/運営の確認待ち/)
    await click('一致した場合の見本を見る')
    await state('運営',/元の受付と一致/)
    await click('受付が不明')
    await state('運営',/受領結果はまだ不明/)
    await click('受付が一致')
    await click('輸出担当が再び開いた画面へ')
    await state('輸出業者',/受領は記録済み[\s\S]*保留の解除をお待ち/)
    await snap('returned',false)
    await click('別途、保留が解除された場面へ')
    await state('輸出業者',/次は輸出許可書/)
    await click('見本を閉じる')
    await inspect(0)
    const bounds=await job.locator('.work-primary').boundingBox()
    assert.ok(bounds&&bounds.y+bounds.height<=(page.viewportSize()?.height??0))
    if(width!==320)await snap('first')
    if(width===1280){
      const rail=page.getByRole('navigation',{name:'運営のメニュー'})
      assert.equal(await rail.evaluate(el=>getComputedStyle(el).backgroundColor),'rgb(0, 0, 0)')
      await rail.getByRole('link',{name:'履歴'}).click()
      await page.getByRole('dialog').waitFor()
      await page.keyboard.press('Escape')
    }
    await click('次の画面')
    await inspect(1)
    await click('今の作業に戻る')
    await inspect(0)
    await click('次の画面')
    await click('前の画面')
    await inspect(0)
    await page.keyboard.press('ArrowRight')
    await inspect(1)
    await page.keyboard.press('ArrowLeft')
    await inspect(0)
    if(width===1280){
      const menu=page.getByRole('navigation',{name:'案件の流れ'})
      assert.equal(await menu.getByRole('button').count(),9)
      await menu.getByRole('button',{name:/価格提示/}).click()
    }else await choose('quote')
    await inspect(point('quote'))
    await click('旧版を開く')
    assert.equal(await button('見積を顧客に渡す').count(),0)
    assert.equal(await button('次の画面').isDisabled(),true)
    assert.match(await job.innerText(),/100個 × 1箱/)
    assert.match(await job.innerText(),/20個 × 5箱/)
    await click('最新の見積 Q-02 に戻る')
    await click('見積を顧客に渡す')
    await page.keyboard.press('ArrowRight')
    assert.equal(await page.getByRole('dialog').count(),1)
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog').count(),0)
    await choose('customerSpec')
    await click('修正を依頼')
    await click('戻る')
    await inspect(point('customerSpec'))
    await click('修正を依頼')
    const change=button('修正をまとめて依頼')
    assert.equal(await change.isDisabled(),true)
    assert.equal(await button('次の画面').isDisabled(),true)
    await page.getByLabel(/口径を90/).check()
    await page.getByLabel(/ロゴの印刷位置/).check()
    await change.click()
    await page.getByRole('heading',{name:'修正依頼を受け取りました'}).waitFor()
    assert.equal(await page.locator('.five-header .five-person').innerText(),'運営')
    assert.equal(await page.locator('.five-problem li').count(),2)
    await page.keyboard.press('ArrowRight')
    assert.equal(await button('次の画面').isDisabled(),true)
    assert.equal(await button('第一工場に見積を依頼する').count(),0)
    await assertFit()
    if(width===390)await snap('changes')
    await click('別の例を最初から試す')
    let actions=0
    const run=async (index:number)=>{
      const s=stepAt(index)
      await inspect(index)
      if(s.id==='quote'){
        assert.doesNotMatch(await job.innerText(),/100個 × 1箱/)
        assert.match(await job.innerText(),/20個入り × 5箱/)
      }
      if(s.id==='export'){
        await click('再開を試す')
        assert.equal(await button(s.action).count(),0)
        await click('第2便 D-02　20個を開く')
        assert.match(await job.innerText(),/第2便 D-02/)
      }
      if(s.id==='release'){
        await page.getByRole('checkbox',{name:/通信切れ/}).check()
        assert.deepEqual(await page.locator('.five-numbers dd').allTextContents(),['40個','10個','30個'])
      }
      if(width!==320&&['spec','customerSpec','invite','quote','rfq','export','release','direct','sign','handover','inbound'].includes(s.id)||
          width===320&&['report','make','direct','release'].includes(s.id)||s.id==='contract'){
        await waitCup()
        await snap(s.id.toLowerCase())
      }
      if(s.id==='contract'){
        const route=job.locator('summary').filter({hasText:'ログイン後の戻り先'})
        await route.click()
        const stages=job.locator('.five-return li')
        assert.equal(await stages.count(),3)
        assert.match(await stages.nth(0).innerText(),/顧客ポータルで支払条件を確認/)
        assert.match(await stages.nth(1).innerText(),/見積 I-07-Q.*本人が承認/)
        assert.match(await stages.nth(2).innerText(),/請求 I-07/)
        assert.equal(await job.locator('input[type=password],form').count(),0)
        await assertFit()
        await page.waitForFunction(()=>{
          const list=document.querySelector('.five-return')?.closest('details')
          const controls=document.querySelector('.five-command')
          if(!list||!controls)return false
          const {top,bottom}=list.getBoundingClientRect(),bar=controls.getBoundingClientRect()
          return top>=0 && bottom<=bar.top && bar.bottom<=innerHeight+1
        },undefined,{timeout:3000})
        await snap('return')
        await route.click()
      }
      if(s.id==='handover'){
        const detail=job.locator('summary').filter({hasText:'注文全体と倉庫の入庫予定'})
        await detail.click()
        const table=job.getByRole('table',{name:'入庫予定を登録した時点ごとの数量'})
        assert.deepEqual(await table.locator('tbody th').allTextContents(),['登録前','W-01 予定','W-01 入庫','W-02 予定','W-02 入庫'])
        assert.deepEqual(await table.locator('td').allTextContents(),[
          '0個','0個','40個','20個','0個','20個','20個','20個','20個','40個','20個','0個','40個','40個','0個',
        ])
        assert.ok(await button(s.action).isDisabled())
        await assertFit()
        await page.waitForFunction(()=>{
          const t=document.querySelector('.five-bookings')?.closest('details'),c=document.querySelector('.five-command')
          if(!t||!c)return false
          const {top,bottom}=t.getBoundingClientRect(),control=c.getBoundingClientRect()
          return top>=0&&bottom<control.top&&control.bottom<=innerHeight+1
        },undefined,{timeout:3000})
        const before=button('W-01 入庫前'),after=button('W-01 入庫後')
        const current=table.locator('tr[aria-current=step] th')
        const balance=job.locator('.five-balance')
        assert.equal(await before.getAttribute('aria-pressed'),'true')
        assert.equal(await current.innerText(),'W-01 予定')
        assert.match(await balance.innerText(),/輸送日は未確認/)
        assert.match(await balance.innerText(),/未割当 20個.*検品承認残 20個/)
        await snap('booked')
        await after.click()
        assert.equal(await after.getAttribute('aria-pressed'),'true')
        assert.equal(await current.innerText(),'W-01 入庫')
        assert.match(await balance.innerText(),/同じ品目で W-02/)
        assert.match(await balance.innerText(),/未割当 20個.*検品承認残 20個/)
        assert.match(await job.locator('.five-doc').innerText(),/第2便 D-02/)
        await assertFit()
        assert.ok(await button(s.action).isDisabled())
        await snap('received')
        await before.focus()
        await page.keyboard.press('Enter')
        assert.equal(await current.innerText(),'W-01 予定')
        await detail.click()
        assert.ok(await button(s.action).isDisabled())
      }else assert.equal(await job.locator('table.five-bookings').count(),0)
      const needsModal=['quote','agree','invoice','contract','report','bank','purchase','proof','sign','release'].includes(s.id)
      if(s.check&&!needsModal){
        assert.ok(await button(s.action).isDisabled())
        const consent=job.getByLabel(s.check)
        assert.equal(await consent.isChecked(),false)
        if(width<=390)assert.equal(await consent.evaluate(el=>{
          const box=el.getBoundingClientRect()
          return box.y>=0&&box.bottom<=innerHeight&&document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)===el
        }),true,'チェック欄 '+s.id)
        await consent.check()
        actions++
      }
      await click(s.action)
      const dialog=page.getByRole('dialog')
      actions++
      if(index<=point('rfq')){
        await page.getByRole('heading',{level:1,name:stepAt(index+1).title,exact:true}).waitFor()
        assert.equal(await dialog.count(),0)
        if(index===point('rfq'))assert.equal(actions,5)
      }
      if(needsModal){
        await dialog.waitFor()
        if(s.id==='contract')assert.match(await dialog.innerText(),/次はログインして見積 I-07-Q を最終確認/)
        const save=dialog.getByRole('button',{name:'見本で確定する'})
        if(s.check){
          assert.ok(await save.isDisabled())
          await dialog.getByLabel(s.check).check()
          actions++
        }
        await save.click()
        actions++
      }
      if(s.id==='release'){
        await page.getByRole('heading',{name:'出庫結果を確認する'}).waitFor()
        assert.equal(await button('出庫を記録する').count(),0)
        assert.equal(await button('次の画面').isDisabled(),true)
        await click('確認の履歴')
        assert.equal(await dialog.getByText('10個を出庫',{exact:true}).count(),0)
        await page.keyboard.press('Escape')
        if(width===390)await snap('recover')
        await click('同じ依頼の記録を照会する')
      }
    }
    for(let i=0;i<terminal;i++)await run(i)
    await inspect(terminal)
    assert.equal(actions,54)
    console.log('Five desks',width,'steps to factory 5, whole case primary + confirmations',actions)
    await click('前の画面')
    assert.equal(await button('出庫を記録する').count(),0)
    await click('次の作業を見る')
    await inspect(terminal)
    await choose('customerSpec')
    assert.equal(await button('この仕様で依頼する').count(),0)
    assert.equal(await button('修正を依頼').count(),0)
    assert.equal(await page.getByText('同じ内容をもう一度送る必要はありません。').count(),1)
    await click('次の作業を見る')
    await choose('holdProof')
    await inspect(terminal)
    assert.deepEqual(await page.locator('.five-numbers dd').allTextContents(),['30個','0個','30個'])
    await click('確認方法を見る')
    assert.match(await job.innerText(),/検収済みは直送の60個です/)
    assert.match(await job.innerText(),/再注文は保留/)
    await click('確認の履歴')
    assert.equal(await page.getByText('10個を出庫',{exact:true}).count(),1)
    await page.keyboard.press('Escape')
    await click('相談の受付に戻る')
    await inspect(0)
    // A file refresh starts the same fixed example, with no active
    // operation or retained receipt. The build-only harness uses setContent.
    if(process.env.BAO_HQ_FIVE_HTML){
      await click('画面一覧')
      await click('配送の通信切れと倉庫の分納を試す')
      await page.waitForURL(/#reopened$/)
      await page.reload()
      await scene.waitFor()
      await page.evaluate(()=>document.fonts.ready)
      await page.waitForFunction(()=>document.querySelector('.five-readback')?.textContent?.includes('保留中'))
      await panelFits()
      assert.match(await readback.innerText(),/第2便 D-02/)
      assert.doesNotMatch(await readback.innerText(),/記録済み|R-02/)
      assert.equal(await scene.locator('input,textarea,form').count(),0)
      await snap('reopened')
      await click('D-02 の履歴を見る')
      assert.match(await readback.innerText(),/元の受付が見つかりません/)
      assert.equal(await button('同じ発注の倉庫分を見る').count(),0)
      await page.keyboard.press('Escape')
      await scene.waitFor({state:'hidden'})
      assert.match(page.url(),/#reopened$/)
      assert.equal(await button('第2便を引き継ぐ').count(),0)
      assert.ok(await button('次の画面').isDisabled())
      assert.match(await page.locator('.five-incoming').innerText(),/D-02 は保留中/)
      await click('D-02 の記録を見る')
      await panelFits()
      assert.match(await readback.innerText(),/第2便の記録は保留中/)
      await click('D-02 の履歴を見る')
      await scene.getByRole('button',{name:'見本を最初から見る'}).click()
      await scene.waitFor({state:'hidden'})
      assert.doesNotMatch(page.url(),/#reopened$/)
      await inspect(0)
    }
  })
})
