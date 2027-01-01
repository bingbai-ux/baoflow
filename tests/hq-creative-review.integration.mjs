import assert from 'node:assert/strict'
import {test} from 'node:test'
import {withPreview} from './previews/preview.ts'

const file=process.env.BAO_HQ_CREATIVE_HTML
if(process.env.BAO_TEST_STACK!=='isolated'||!file?.endsWith('.html'))throw Error('Supply an isolated review preview')

test('reconsider the submitted copy, keep notes private and look up a lost reply',async()=>{
  for(const width of [1280,390,320]){
    await withPreview('hq-creative',width,async(page,snap)=>{
      const button=name=>page.getByRole('button',{name,exact:true})
      const press=name=>button(name).press('Enter')
      const see=name=>page.getByRole('heading',{name,exact:true}).waitFor()
      const tools=()=>page.getByText('見本の操作',{exact:true}).click()
      const note=page.getByLabel('集客への申し送り')
      const start=()=>press('第2稿を審査する')
      const details=page.locator('details.review-values')
      const breakdown=async(checks,ratings)=>{
        const summary=details.locator('summary')
        assert.equal((await summary.textContent()).replace(/\s/g,''),
          '必須確認'+checks.filter(Boolean).length+'/5件評価入力'+ratings.filter(Boolean).length+'/5件内訳')
        await summary.press('Enter')
        const labels=await details.locator('dt').allTextContents()
        assert.deepEqual(labels,['相談内容と商品の事実が一致','利用許諾と表現の条件を確認','素材の利用権を確認',
          'ブランド基準に適合','未確定の価格・納期・製造を約束していない','提案の目的','顧客の理解','独自性','伝わりやすさ','次の行動'])
        assert.deepEqual(await details.locator('dd').allTextContents(),[
          ...checks.map(ok=>ok?'確認済み':'未確認'),...ratings.map(score=>score?score+' / 5':'未評価')])
        assert.equal(await details.locator('input,select,textarea,button').count(),0)
      }
      const history=page.getByRole('complementary')
      const recommendation='飲み物の量を先に確かめる表現に修正済み。'
      await see('修正した原稿が届きました')
      assert.equal(await history.getByRole('listitem').count(),4)
      assert.doesNotMatch(await history.innerText(),/前回の指摘|飲み物の量/)
      await snap('review')
      if(width===320){
        await start()
        await note.fill('写真の権利を調べる')
        await page.locator('form input[type=checkbox]').first().check()
        await press('保留する')
        await see('審査結果の確認')
        await breakdown([true,false,false,false,false],[null,null,null,null,null])
        await press('保留を記録する')
        await see('第2稿を保留にしました')
        await snap('hold')
        await press('見本を最初から試す')
        await tools()
        await press('利用許可の取消を試す')
        await see('利用許可が取り消されました')
        assert.equal(await page.locator('article,form,aside').count(),0)
        return
      }
      if(width===390){
        await tools()
        await page.getByLabel('記録時に応答を中断').check()
        await tools()
      }
      await start()
      assert.ok(await button('確認結果を集客に戻す').isDisabled())
      assert.equal(await button('修正を依頼').count(),0)
      for(const field of await page.locator('form input[type=checkbox]').all())await field.check()
      assert.equal(await page.getByRole('combobox').count(),5)
      for(const field of await page.getByRole('combobox').all())await field.selectOption('4')
      await note.fill(recommendation)
      await press('確認結果を集客に戻す')
      await see('審査結果の確認')
      const checked=[true,true,true,true,true]
      await breakdown(checked,[4,4,4,4,4])
      await press('審査を見直す')
      assert.equal(await note.inputValue(),recommendation)
      assert.equal(await page.locator('form input[type=checkbox]:checked').count(),5)
      const ratings=page.getByRole('combobox')
      assert.deepEqual(await ratings.evaluateAll(rows=>rows.map(row=>row.value)),['4','4','4','4','4'])
      await page.getByRole('combobox',{name:'伝わりやすさ'}).selectOption('5')
      await press('確認結果を集客に戻す')
      await see('審査結果の確認')
      await snap('decision')
      await breakdown(checked,[4,4,4,5,4])
      await snap('breakdown',true)
      await details.locator('summary').press('Enter')
      await press('第2稿を社内で採用')
      if(width===390){
        await see('記録の結果を確認してください')
        assert.equal(await button('第2稿を社内で採用').count(),0)
        await press('元の受付を確認')
      }
      await see('第2稿を社内で採用しました')
      assert.equal(await history.getByRole('listitem').count(),5)
      assert.equal(await page.locator('article,form,a[href],details.review-values').count(),0)
      assert.doesNotMatch(await page.locator('main').innerText(),/前回の指摘|飲み物の量/)
    })
  }
})
