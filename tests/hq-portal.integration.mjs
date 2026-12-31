// Run with node --test tests/hq-portal.integration.mjs. Everything is bundled
// in memory. No application route, real account, storage, or HTTP server.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'

async function preview() {
  const result = await build({
    stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client'
      import Portal from './tests/previews/hq-portal'
      const root=createRoot(document.getElementById('root'))
      let visits=0
      const shop=(...args)=>{
        if(args.length)throw Error('Unexpected order handoff')
        document.body.dataset.visits=String(++visits)
      }
      root.render(<Portal onShop={shop}/>)
      window.addEventListener('portal-alone',()=>root.render(<Portal/>),{once:true})
    `},
    bundle:true,write:false,platform:'browser',format:'iife',target:'es2020',jsx:'automatic',minify:true,metafile:true,
    define:{'process.env.NODE_ENV':'"production"'},
  })
  for(const file of Object.keys(result.metafile.inputs))
    assert.doesNotMatch(file,/(?:^|\/)src\/(?:app|lib\/(?:actions|supabase|ai))\/|(?:^|\/)node_modules\/(?:@supabase|resend|@anthropic-ai)\//)
  const files=['design-system/fc-tokens.css','src/styles/workspace.css','src/styles/task-guidance.css']
  const css=await Promise.all(files.map(file=>readFile(file,'utf8')))
  const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"
  return `<!doctype html><html lang="ja"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
    <meta name="viewport" content="width=device-width,initial-scale=1"><title>お客様のマイページ</title>
    <style>*{box-sizing:border-box}body,h1,h2,h3,p,ul,ol,dl,dd,figure{margin:0}button{font:inherit;color:inherit}
      svg,img{max-width:100%}${css.join('\n').replace(/<\/style/gi,'<\\/style')}</style>
    <body class="preview"><div id="root"></div>
    <script>${result.outputFiles[0].text.replace(/<\/script/gi,'<\\/script')}</script></body></html>`
}

const contents=preview()
for(const width of [320,1280]) test(`portal inspection, read-only recovery and separate sample at ${width}px`,async()=>{
  const mobile=width===320
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  try {
    const context=await browser.newContext({viewport:{width,height:mobile?760:900},isMobile:mobile,
      hasTouch:mobile,serviceWorkers:'block'})
    const failures=[]
    await context.route('**/*',r=>{failures.push('outbound '+r.request().resourceType());return r.abort()})
    const page=await context.newPage()
    page.setDefaultTimeout(6000)
    context.on('page',()=>failures.push('unexpected window'))
    page.on('pageerror',error=>failures.push(error.name))
    page.on('console',entry=>{if(entry.type()==='error')failures.push('browser error')})
    await page.clock.install({time:new Date('2027-01-05T00:00:00Z')})
    await page.clock.pauseAt(new Date('2027-01-05T00:01:00Z'))
    await page.setContent(await contents)
    const main=page.getByRole('main',{name:'お客様のマイページ'})
    const button=name=>page.getByRole('button',{name,exact:true})
    const action=locator=>mobile?locator.tap():locator.press('Enter')
    const primary=main.locator('.work-primary:visible')
    const check=button('届いた商品を確認')
    const standalone=button('別の見本を見る')
    const inspect=async (caption,photo)=>{
      assert.equal(await primary.count(),1)
      assert.equal(await primary.innerText(),caption)
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth))
      assert.equal(await main.locator('a,form,input,textarea').count(),0)
      const targets=await main.locator('button:visible,summary:visible').evaluateAll(nodes=>nodes.map(n=>{
        const r=n.getBoundingClientRect()
        return r.width>=44 && r.height>=44 && r.x>=0 && r.right<=innerWidth+1
      }))
      assert.ok(targets.every(Boolean))
      if(photo && process.env.BAO_PREVIEW_OUTPUT)
        await page.screenshot({path:join(process.env.BAO_PREVIEW_OUTPUT,`hq-portal-${width}-${photo}.png`),fullPage:true})
    }
    await check.waitFor()
    await inspect('届いた商品を確認','overview')
    const initial=await main.innerText()
    assert.match(initial,/コーヒースタンド[\s\S]*DEMO-0105[\s\S]*検収待ち[\s\S]*紙カップ 350ml[\s\S]*D1[\s\S]*100個（1箱）[\s\S]*2,787円/)
    assert.match(initial,/次の担当はお客様/)
    assert.doesNotMatch(initial,/工場|原価|承認済|製造済|検収済|受領済|https?:|@/)
    const progress=main.getByRole('list',{name:'お届けの進捗'})
    assert.equal(await progress.getByRole('listitem').count(),3)
    assert.match(await progress.locator('[aria-current=step]').innerText(),/検収[\s\S]*9 \/ 9/)
    const info=main.locator('summary').filter({hasText:'商品の仕様と納期'})
    await action(info)
    const dates=await main.locator('.hp-info').innerText()
    assert.match(dates,/口径 90 mm・高さ 110 mm[\s\S]*合意納品日[\s\S]*2027年1月5日[\s\S]*配達報告日[\s\S]*2027年1月5日[\s\S]*検収日[\s\S]*未記録/)
    assert.match(dates,/未確認の仕様で製造は始まりません/)
    await inspect('届いた商品を確認',mobile?'details':undefined)
    await action(info)
    await action(check)
    const review=main.getByRole('region',{name:'届いた商品の確認項目'})
    await review.waitFor()
    assert.match(await review.innerText(),/1箱に100個[\s\S]*デザイン D1[\s\S]*へこみ[\s\S]*記録・送信しません/)
    await inspect('注文の進捗に戻る',mobile?'inspection':undefined)
    assert.ok(await primary.evaluate(n=>n===document.activeElement))
    await action(primary)
    assert.equal(await main.innerText(),initial)
    assert.ok(await check.evaluate(n=>n===document.activeElement))
    await action(button('再読み込み'))
    await main.getByRole('status').waitFor()
    await page.clock.runFor(650)
    await check.waitFor()
    assert.equal(await main.innerText(),initial)
    for(const state of ['注文なし','読み込み失敗']){
      await action(main.locator('summary').filter({hasText:'表示例を切り替える'}))
      await action(button(state))
      await inspect('再読み込み',mobile && state==='読み込み失敗'?'failed':undefined)
      assert.doesNotMatch(await main.innerText(),/DEMO-0105|2,787|検収待ち/)
      if(state==='注文なし')await page.getByRole('heading',{name:'注文はまだありません'}).waitFor()
      else assert.match(await main.getByRole('alert').innerText(),/読み込めませんでした/)
      await action(primary)
      await main.getByRole('status').waitFor()
      assert.equal(await main.getByRole('button').count(),0)
      await page.clock.runFor(650)
      await check.waitFor()
      assert.equal(await main.innerText(),initial)
    }
    assert.equal(await page.locator('body').getAttribute('data-visits'),null)
    await action(standalone)
    assert.equal(await page.locator('body').getAttribute('data-visits'),'1')
    await page.evaluate(()=>window.dispatchEvent(new Event('portal-alone')))
    await standalone.waitFor({state:'detached'})
    await inspect('届いた商品を確認')
    assert.equal(page.url(),'about:blank')
    assert.deepEqual(await context.storageState(),{cookies:[],origins:[]})
    assert.deepEqual(failures,[])
  } finally {await browser.close()}
})
