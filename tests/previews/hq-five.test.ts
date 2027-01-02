import assert from 'node:assert/strict'
import test from 'node:test'
import {withPreview} from './preview'
import {display,jumps,move,openScene,point,stepAt,terminal} from './hq-five-example'

test('担当・版・便・出庫結果を越えて作業できない',()=>{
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
    const button=(name:string)=>page.getByRole('button',{name,exact:true})
    const click=async(name:string)=>button(name).click()
    const job=page.locator('.five-work')
    const choose=async(id:string)=>page.getByLabel('場面を選んで見本をやり直す').selectOption(id)
    const see=async (part:string)=>page.locator('main').getByText(part,{exact:true}).first().waitFor({state:'visible'})
    const assertFit=async()=>assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
    const waitCup=async()=>{
      await page.evaluate(()=>document.fonts.ready)
      await page.waitForFunction(()=>{
        const canvas=document.querySelector('canvas')
        return !!canvas&&canvas.getContext('2d')?.getImageData(0,0,canvas.width,canvas.height).data.some(value=>value!==0)
      })
    }
    await waitCup()
    await see('100個 × 1箱')
    await see('20個 × 5箱')
    for(const control of await page.locator('button:visible,select:visible,summary:visible').all()){
      const box=await control.boundingBox()
      assert.ok(box&&box.height>=44)
    }
    const bounds=await job.locator('.five-primary').boundingBox()
    assert.ok(bounds&&bounds.y+bounds.height<=(page.viewportSize()?.height??0))
    if(width!==320)await snap('quote')
    await click('旧版を開く')
    assert.equal(await button('見積を顧客に渡す').count(),0)
    await click('最新の見積 Q-02 に戻る')
    await page.locator('.five-crumb').getByRole('button',{name:'担当の作業'}).click()
    await click('この作業を開く')
    await click('見積を顧客に渡す')
    await page.keyboard.press('Escape')
    assert.equal(await page.getByRole('dialog').count(),0)
    await click('進行状況')
    assert.equal(await page.locator('.five-progress li').count(),9)
    await click('作業に戻る')
    await page.getByLabel('見本の担当').selectOption('日本ロジ')
    await see('今、あなたの作業はありません')
    assert.doesNotMatch(await page.locator('main').innerText(),/2,787|青葉珈琲|Q-02/)
    await click('運営の見本を見る')
    await choose(jumps[0].id)
    const run=async(i:number)=>{
      const step=stepAt(i)
      await see(step.title)
      const actor=await page.getByLabel('見本の担当').inputValue()
      assert.equal(actor,step.owner)
      if(['工場','輸出業者','日本ロジ'].includes(actor))assert.doesNotMatch(await job.innerText(),/青葉珈琲|2,787|1,394/)
      if(step.id==='export'){
        await click('中断からの再開を試す')
        assert.equal(await button(step.action).count(),0)
        await click('第2便 D-02　20個を開く')
        await see('第2便 D-02')
      }
      if(step.id==='release'){
        await page.getByRole('checkbox',{name:/通信切れ/}).check()
        assert.deepEqual(await page.locator('.five-numbers dd').allTextContents(),['40個','10個','30個'])
        await waitCup()
        if(width===390)await snap('release')
      }
      await assertFit()
      await click(step.action)
      const dialog=page.getByRole('dialog')
      await dialog.waitFor()
      const save=dialog.getByRole('button',{name:'見本で確定する'})
      if(step.check){
        assert.ok(await save.isDisabled())
        await dialog.getByLabel(step.check).check()
      }
      await save.click()
      if(step.id==='release'){
        await see('結果が不明です')
        assert.equal(await button('出庫を記録する').count(),0)
        if(width===390)await snap('recover')
        await click('同じ依頼の記録を照会する')
      }
      await see(step.done)
      await page.locator('.five-wait .five-primary').click()
    }
    if(width===1280||width===390){
      for(let i=0;i<terminal;i++)await run(i)
    }else{
      for(const id of ['quote','export','release']){
        await choose(id)
        await run(point(id))
      }
    }
    await see('倉庫からの納品を照合')
    assert.deepEqual(await page.locator('.five-numbers dd').allTextContents(),['30個','0個','30個'])
    await click('確認方法を見る')
    assert.match(await job.innerText(),/再注文は保留/)
    await click('確認の履歴')
    assert.equal(await page.getByText('10個を出庫',{exact:true}).count(),1)
    await click('リセット')
    await see('梱包の変更を確認')
  })
})
