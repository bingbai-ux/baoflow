import assert from 'node:assert/strict'
import {test} from 'node:test'
import {withPreview} from './previews/preview.ts'

if(process.env.BAO_TEST_STACK!=='isolated'||!process.env.BAO_HQ_OUTCOME_HTML?.endsWith('.html'))
  throw Error('Supply an offline case outcome sample')

test('only a matched sample shows acquisition costs, with the original charge counted once',async()=>{
  for(const width of [1280,390,320]){
    await withPreview('hq-outcome',width,async(page,snap)=>{
      const state=page.getByRole('combobox',{name:'見本の表示'})
      const read=page.getByRole('button',{name:'金額の内訳を見る'})
      const panel=page.getByRole('dialog',{name:'金額の内訳'})
      const summary=page.locator('article')
      const number=()=>page.locator('.impact-value').innerText()
      const displayed=()=>page.locator('main').innerText()
      await read.waitFor()
      assert.equal(await number(),'583円')
      assert.match(await summary.innerText(),/2,533円/)
      assert.match(await summary.innerText(),/2027年1月5日/)
      if(width===1280)await snap('matched')
      await read.press('Enter')
      await panel.waitFor()
      const text=await panel.innerText()
      assert.match(text,/制作費8円は全額、原価に含まれています/)
      const rows=()=>panel.locator('dd').allTextContents()
      assert.deepEqual(await rows(),['2,533円','−1,800円','733円','−150円','0円','583円'])
      if(width===390)await snap('breakdown')
      await page.keyboard.press('Escape')
      await page.waitForFunction(()=>document.activeElement?.getAttribute('aria-haspopup')==='dialog')
      await state.selectOption('original')
      assert.equal(await number(),'621円')
      await read.click()
      await panel.waitFor()
      assert.deepEqual(await rows(),['2,533円','−1,800円','733円','−100円','−12円','621円'])
      assert.match(await panel.innerText(),/制作費20円のうち8円は原価に含まれています/)
      await panel.getByRole('button',{name:'金額の内訳を閉じる'}).click()
      await state.selectOption('pending')
      assert.match(await displayed(),/金額を確認できません/)
      if(width===390)await snap('pending')
      for(const status of ['pending','hidden']){
        await state.selectOption(status)
        assert.equal(await read.count(),0)
        assert.doesNotMatch(await displayed(),/円|2,533|583|621|照合済み/)
        assert.equal(await page.locator('button,a,form,input,textarea,dialog').count(),0)
      }
      await state.selectOption('current')
      assert.equal(await number(),'583円')
      assert.equal(await page.locator('button').count(),1)
    })
  }
})
