import assert from 'node:assert/strict'
import {test} from 'node:test'
import {previewHtml,withPreview} from './previews/preview.ts'
import {readFile} from 'node:fs/promises'

const file=process.env.BAO_HQ_SALES_HTML
if(process.env.BAO_TEST_STACK!=='isolated'||!file?.endsWith('.html'))throw Error('Supply an isolated sales preview')

test('salesperson takes the reviewed copy and records a plan without a sale',async()=>{
  assert.equal(await readFile(file,'utf8'),await previewHtml('hq-sales'))
  for(const width of [390,1280]){
    await withPreview('hq-sales',width,async(page,snap)=>{
      const press=name=>page.getByRole('button',{name,exact:true}).press('Enter')
      const see=name=>page.getByRole('heading',{name,exact:true}).waitFor()
      const text=()=>page.locator('main').innerText()
      const stop=async()=>{
        await press('連絡を停止')
        await see('連絡を停止しました')
        assert.equal(await page.locator('article').count(),0)
        assert.doesNotMatch(await text(),/引き取る|記録する|営業案内の同意あり/)
      }
      await see('原稿の審査が終わりました')
      assert.match(await text(),/第1版・未送信/)
      await snap('review')
      if(width===390){
        await stop()
        await snap('stopped')
        await press('見本を最初から試す')
      }
      await press('原稿を引き取る')
      await see('次の対応を決める')
      assert.equal(await page.locator('h2:focus').count(),1)
      await snap('plan')
      const field=page.getByLabel('次の対応',{exact:true})
      await field.fill('')
      await press('相談に記録する')
      await page.getByRole('alert').waitFor()
      await field.fill('紙カップの希望納期を確認する')
      const deadline=page.getByLabel('対応期限',{exact:true})
      await deadline.fill('2027-01-08')
      if(width===390){
        await page.getByText('応答がない場合を試す',{exact:true}).click()
        await page.getByRole('checkbox').check()
      }
      await press('相談に記録する')
      if(width===390){
        await see('記録の結果を確認してください')
        assert.equal(await page.getByRole('button',{name:'相談に記録する'}).count(),0)
        await snap('unknown')
        await press('元の受付を確認')
      }
      await see('相談に記録しました')
      assert.match(await text(),/1月8日[\s\S]*引取済み・未送信[\s\S]*紙カップの希望納期を確認する/)
      assert.equal(await page.locator('form,a[href]').count(),0)
      await snap('saved')
    })
  }
})
