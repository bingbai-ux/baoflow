import assert from 'node:assert/strict'
import { readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'

// No application route, environment reader, database, credentials or server.
const entry=`
  import { useState } from 'react'
  import { createRoot } from 'react-dom/client'
  import Overview from './tests/previews/finance-overview'
  import Settlement from './tests/previews/finance'
  function Example(){
    const [open,setOpen]=useState(false)
    const visit=document.body.hasAttribute('data-linked')?()=>setOpen(true):undefined
    return open?<Settlement/>:<Overview onSettlement={visit}/>
  }
  createRoot(document.getElementById('root')).render(<Example/>)
`
const bundle=await build({
  stdin:{contents:entry,resolveDir:process.cwd(),loader:'tsx'},bundle:true,platform:'browser',target:'es2020',
  format:'iife',write:false,outdir:'out',metafile:true,jsx:'automatic',minify:true,legalComments:'inline',
  define:{'process.env.NODE_ENV':'"production"'},
})
for(const path of Object.keys(bundle.metafile.inputs)){
  assert.doesNotMatch(path,/(?:^|\/)src\/(?:app|lib\/(?:actions|supabase|ai))\/|node_modules\/(?:@supabase|resend|@anthropic-ai)\//)
}
const tokenFiles=['design-system/fc-tokens.css','src/styles/workspace.css','src/styles/task-guidance.css']
const styles=await Promise.all(tokenFiles.map(path=>readFile(path,'utf8')))
const css=bundle.outputFiles.filter(f=>f.path.endsWith('.css')).map(f=>f.text)
const reset='*{box-sizing:border-box}body,h1,h2,h3,p,dl,dd{margin:0}button,select{font:inherit}button:enabled,summary{cursor:pointer}'
const script=bundle.outputFiles.find(f=>f.path.endsWith('.js')).text.replace(/<\/script/gi,'<\\/script')
const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'"
const html=linked=>`<!doctype html><html lang="ja"><meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${policy}">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <style>${[reset,...styles,...css].join('\n').replace(/<\/style/gi,'<\\/style')}</style>
  <body class="preview" ${linked?'data-linked':''}><div id="root"></div><script>${script}</script></body></html>`

for(const width of [320,1280])test('経営の入金確認 '+width+'px',async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  try{
    const failures=[]
    const context=await browser.newContext({viewport:{width,height:width<600?844:900},serviceWorkers:'block'})
    await context.route('**/*',route=>{failures.push('outbound request');return route.abort()})
    const page=await context.newPage()
    page.setDefaultTimeout(5000)
    context.on('page',()=>failures.push('navigation'))
    page.on('pageerror',err=>failures.push(err.name))
    page.on('console',msg=>{if(msg.type()==='error')failures.push('console error')})
    await page.clock.install({time:new Date('2027-01-05T00:00:00Z')})
    await page.clock.pauseAt(new Date('2027-01-05T00:01:00Z'))
    await page.setContent(html(true))
    const heading=page.getByRole('heading',{name:'入金と売上'})
    await heading.waitFor()
    const select=page.getByRole('combobox',{name:'表示例'})
    const action=page.getByRole('button')
    const status=page.getByRole('heading',{level:2})
    const guidance=page.locator('.fo-decision p')
    const summary=page.locator('summary')
    const values=()=>page.locator('dl dd').allTextContents()
    const snapshot=async name=>{
      assert.equal(await action.count(),1)
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1))
      assert.ok(await action.evaluate(btn=>btn.getBoundingClientRect().bottom<=innerHeight))
      const text=page.locator('.fo-decision :is(h2,p,button),.fo-ledger dd,.fo-compare dd')
      assert.deepEqual(await text.evaluateAll(nodes=>nodes.filter(el=>
        el.scrollWidth>el.clientWidth+1 || el.scrollHeight>el.clientHeight+1).map(el=>el.innerText)),[])
      assert.match(await page.locator('.fo-note').innerText(),/操作見本.*保存や取引、帳簿への登録は行いません/)
      if(name!=='empty'){
        const sales=page.getByText('会計上の売上',{exact:true}).locator('..').locator('dd')
        assert.equal(await sales.innerText(),'帳簿未確認')
        assert.doesNotMatch(await guidance.innerText(),/権限確認済み|承認済み|帳簿登録済み/)
      }
      const dir=process.env.BAO_PREVIEW_OUTPUT
      if(dir){
        await mkdir(dir,{recursive:true})
        await page.screenshot({path:join(dir,'finance-overview-'+width+'-'+name+'.png'),fullPage:true})
      }
    }
    const advance=async label=>{
      assert.equal(await action.innerText(),label)
      await action.focus()
      await page.keyboard.press('Enter')
      assert.ok(await action.isDisabled())
      assert.ok(await select.isDisabled())
      assert.equal(await status.innerText(),'明細を照合しています')
      assert.equal(await guidance.innerText(),'経理が同じ注文の記録を確認しています。')
      if(label==='銀行明細と照合')await snapshot('waiting')
      await page.keyboard.press('Enter')
      await page.clock.fastForward(550)
      await page.getByRole('button',{disabled:false}).waitFor()
      assert.ok(await action.evaluate(el=>el===document.activeElement))
    }
    const contract=['2,787円','1,394円','1,393円']
    const unknown=['未確認','未照合','帳簿未確認']
    assert.deepEqual(await values(),['1,352円','未確認','未照合',...contract,'42円','未照合','帳簿未確認'])
    assert.equal(await summary.evaluate(el=>el.parentElement.open),false)
    await snapshot('initial')
    await summary.press('Enter')
    assert.match(await page.locator('details').innerText(),/2,533円と税254円/)
    await snapshot('evidence')
    await advance('銀行明細と照合')
    assert.match(await page.getByRole('alert').innerText(),/1円の差/)
    assert.deepEqual(await values(),['1,352円','1,351円','照合保留',...contract,...unknown])
    assert.equal(await summary.evaluate(el=>el.parentElement.open),false)
    await snapshot('hold')
    await advance('最新の記録で再照合')
    assert.equal(await guidance.innerText(),'全便の検収後、経理が残額の入金を確認。')
    assert.deepEqual(await values(),['1,352円','1,352円','0円',...contract,'42円','1,393円','帳簿未確認'])
    await snapshot('advance')
    await advance('納品後の入金を照合')
    const final=['2,745円','2,745円','0円',...contract,'42円','0円','帳簿未確認']
    assert.deepEqual(await values(),final)
    await snapshot('balance')
    await select.selectOption('empty')
    assert.deepEqual(await values(),[])
    assert.doesNotMatch(await page.locator('body').innerText(),/円/)
    await snapshot('empty')
    await action.click()
    assert.equal(await select.inputValue(),'pending')
    await select.selectOption('error')
    assert.match(await page.getByRole('alert').innerText(),/読み取れません/)
    assert.equal(await guidance.innerText(),'経理が明細を読み直すまで金額は保留です。')
    assert.deepEqual(await values(),['未確認','未確認','未照合',...contract,...unknown])
    await snapshot('error')
    await summary.press('Enter')
    assert.match(await page.locator('details').innerText(),/明細を読み取れないため/)
    await advance('明細を読み直す')
    assert.equal(await select.inputValue(),'pending')
    assert.deepEqual(await values(),['1,352円','未確認','未照合',...contract,'42円','未照合','帳簿未確認'])

    // The shared preview keeps inactive screens mounted under a hidden parent.
    await action.press('Enter')
    assert.ok(await action.isDisabled())
    await action.evaluate(button=>{
      document.getElementById('root').hidden=true
      const other=document.createElement('div')
      other.id='other-screen'
      other.tabIndex=-1
      document.body.append(other)
      other.focus()
      // Hidden elements normally ignore focus(). Detect the attempted call too.
      button.focus=()=>{button.dataset.focusRequested='true'}
    })
    await page.clock.fastForward(550)
    await page.locator('#root button:enabled').waitFor({state:'attached'})
    assert.equal(await page.evaluate(()=>document.activeElement.id),'other-screen')
    assert.equal(await page.locator('#root button').getAttribute('data-focus-requested'),null)
    await page.evaluate(()=>{
      delete document.querySelector('#root button').focus
      document.getElementById('root').hidden=false
      document.getElementById('other-screen').remove()
    })
    assert.equal(await select.inputValue(),'mismatch')
    assert.equal(await action.innerText(),'最新の記録で再照合')
    await select.selectOption('balance')
    assert.deepEqual(await values(),final)
    await page.getByRole('button',{name:'前受金の見本を開く'}).click()
    await page.getByRole('heading',{name:'前受金の照合'}).waitFor()
    assert.equal(await heading.count(),0)
    await page.setContent(html(false))
    await heading.waitFor()
    await select.selectOption('balance')
    await page.getByRole('button',{name:'最初の状態に戻る'}).click()
    assert.equal(await select.inputValue(),'pending')
    assert.deepEqual(failures,[])
    assert.deepEqual(await context.cookies(),[])
  }finally{await browser.close()}
})
