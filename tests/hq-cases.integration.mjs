// node --test tests/hq-cases.integration.mjs
// A single in-memory page. No server, account, database, or live application route.
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { build } from 'esbuild'
import { chromium, expect } from '@playwright/test'

const bundle = await build({
  stdin:{loader:'tsx', resolveDir:process.cwd(), contents:`
    import {createRoot} from 'react-dom/client'
    import Cases from './tests/previews/hq-cases'
    createRoot(document.getElementById('root')).render(<Cases/>)
  `},
  format:'iife', bundle:true, platform:'browser', write:false, minify:true, metafile:true,
  jsx:'automatic', target:'es2020', define:{'process.env.NODE_ENV':'"production"'},
})
for (const file of Object.keys(bundle.metafile.inputs)) {
  assert.doesNotMatch(file, /(?:^|\/)src\/(?:app|lib\/(?:actions|supabase|ai))\/|node_modules\/(?:@supabase|resend|@anthropic-ai)\//)
}
assert.equal(bundle.outputFiles.length,1)
const sheets = await Promise.all(['design-system/fc-tokens.css','src/styles/workspace.css','src/styles/task-guidance.css']
  .map(path=>readFile(path,'utf8')))
const html = `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>*{box-sizing:border-box}body,h1,h2,h3,p,ul,ol,dl,dd,figure{margin:0}button,select{font:inherit;color:inherit}
  button:enabled,summary{cursor:pointer}svg,img{max-width:100%}
  ${sheets.join('\n').replace(/<\/style/gi,'<\\/style')}</style>
<body class="preview"><div id="root"></div>
<script>${bundle.outputFiles[0].text.replace(/<\/script/gi,'<\\/script')}</script></body></html>`

for (const width of [1280,320]) test(`案件進行 ${width}px　数量・版・保留・閲覧・復帰`, async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  try {
    const context=await browser.newContext({viewport:{width,height:width===320?740:900},offline:true,serviceWorkers:'block'})
    const issues=[]
    await context.route('**/*',route=>{issues.push('outbound');return route.abort()})
    const page=await context.newPage()
    context.on('page',()=>issues.push('navigation'))
    page.on('pageerror',err=>issues.push(err.message))
    page.on('console',msg=>{if(msg.type()==='error')issues.push(msg.text())})
    page.setDefaultTimeout(4500)
    await page.setContent(html)

    const title=page.locator('h2').first()
    const action=page.locator('.hq-case-body .work-primary')
    const examples=page.getByRole('combobox',{name:'表示例'})
    const stages=page.getByRole('button',{name:/3\/9.*工場見積/})
    const comparison=page.locator('.hq-case-compare')
    const check=async(suffix)=>{
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth &&
        Array.from(document.querySelectorAll('dialog,button,select,dd')).every(el=>el.scrollWidth<=el.clientWidth+1)),
      'overflow at '+suffix)
      const dialog=page.getByRole('dialog')
      const surface=await dialog.count()?dialog:page
      await expect(surface.locator('.work-primary')).toHaveCount(1)
      await expect(surface.locator('.work-primary')).toBeEnabled()
      if (process.env.BAO_PREVIEW_OUTPUT && ['entry','request','revised'].includes(suffix))
        await page.screenshot({path:join(process.env.BAO_PREVIEW_OUTPUT,`hq-cases-${width}-${suffix}.png`),fullPage:true,animations:'disabled'})
    }

    await expect(title).toHaveText('箱の入数が違います')
    await expect(page.locator('h1')).toHaveText(/紙カップ 350ml.*図面 D1/)
    await expect(page.locator('.hq-case-head')).toContainText('コーヒースタンド')
    await expect(page.locator('.hq-case-total')).toContainText('希望総数100個')
    await expect(comparison.locator('dd')).toHaveText(['100個入 × 1箱','20個入 × 5箱'])
    await expect(comparison.locator('svg')).toHaveCount(6)
    await expect(page.locator('.hq-case-dates')).toHaveText(/希望納期 2\/19.*到着見込み 2\/22.*希望＋3日/)
    await expect(stages).toHaveAttribute('aria-expanded','false')
    const owner=page.locator('.hq-case-status > span')
    await expect(owner).toHaveText('営業担当')
    await expect(action).toHaveText('再確認の内容を見る')
    await check('entry')

    // Viewing any past or future step must not change the active step.
    for (const [index,label] of ['プロジェクト作成','商品登録','工場見積','価格提示','請求・契約','入稿','製造','発送','検収'].entries()) {
      await stages.click()
      const bar=page.getByRole('list',{name:'工程の進み具合'})
      await expect(bar.getByRole('button')).toHaveCount(9)
      await expect(bar.locator('[aria-current="step"]')).toHaveText(/工場見積/)
      if (!index) await check('stages')
      await bar.getByRole('button').nth(index).click()
      if (index!==2) {
        await expect(title).toHaveText(label)
        await expect(action).toHaveText('今の作業に戻る')
        await action.click()
      }
      await expect(title).toHaveText('箱の入数が違います')
    }

    await action.focus()
    await page.keyboard.press('Enter')
    const dialog=page.getByRole('dialog')
    await expect(dialog).toContainText('工場への送信はありません')
    await check('request')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(action).toBeFocused()
    await expect(examples).toHaveValue('mismatch')
    await action.click()
    // Pressing the next control immediately must not lose focus to a
    // callback left over from the previous dialog on the next paint.
    const nextControl=await dialog.getByRole('button',{name:'回答待ちを試す'}).evaluate(async button=>{
      button.click()
      await Promise.resolve()
      const title=document.querySelector('.hq-case-body h2')
      const titleFocused=document.activeElement===title
      const action=document.querySelector('.hq-case-body .work-primary')
      action.focus()
      await new Promise(requestAnimationFrame)
      return [title.textContent,titleFocused,document.activeElement===action]
    })
    assert.deepEqual(nextControl,['工場の再回答待ちです',true,true])
    await expect(title).toHaveText('工場の再回答待ちです')
    await expect(comparison).toContainText('工場回答 第1版')
    await expect(owner).toHaveText('工場')
    await expect(action).toHaveText('再回答の例を見る')
    await check('waiting')
    await action.click()
    await expect(title).toHaveText('第2版でも入数が違います')
    await expect(comparison).toContainText('工場回答 第2版')
    await expect(page.locator('.hq-case-status')).toContainText('再注文は保留中')
    await expect(owner).toHaveText('営業担当')
    await expect(action).toHaveText('回答の変更点を見る')
    await check('revised')
    await action.click()
    await expect(dialog).toContainText(/第1版.*第2版.*再注文は保留/)
    await dialog.getByRole('button',{name:'案件に戻る'}).click()
    await expect(examples).toHaveValue('revised')
    // Recover the same reply. A failed read must not fall back to edition 1.
    await examples.selectOption('failed')
    await expect(comparison).toHaveCount(0)
    await action.click()
    await expect(comparison).toContainText('工場回答 第2版')
    await expect(examples).toHaveValue('revised')
    for(const mode of ['empty','failed']) {
      await examples.selectOption(mode)
      await expect(comparison).toHaveCount(0)
      await expect(page.locator('.hq-case-dates')).toContainText('未確認')
      await expect(page.locator('.hq-case-dates')).not.toContainText('2/22')
      if(mode==='failed') await expect(page.getByRole('alert')).toContainText('最新の入数と納期は未確認')
      else await expect(title).toHaveText('工場の回答はまだありません')
      await expect(owner).toHaveText(mode==='empty'?'工場':'営業担当')
      await expect(action).toHaveText(mode==='empty'?'最初の回答例を見る':'もう一度読み込む')
      await check(mode)
      await action.click()
      await expect(title).toHaveText('箱の入数が違います')
    }
    assert.deepEqual(issues,[])
    assert.deepEqual(await page.evaluate(()=>performance.getEntriesByType('resource').map(entry=>entry.name)),[])
  } finally { await browser.close() }
})
