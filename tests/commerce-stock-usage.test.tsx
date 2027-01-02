import assert from 'node:assert/strict'
import test from 'node:test'
import {chromium,type Page} from '@playwright/test'
import {buildSync} from 'esbuild'
import type {BuyerUsageCommand} from '../src/lib/commerce/usage-owner'

// Two same-origin blank tabs. No server, external assets or persistence.
test('同じ保存版だけ再確認。入力した試算を残し、撤回前の遅い照会では復活しない',async()=>{
  const bundle=buildSync({bundle:true,write:false,jsx:'automatic',outdir:'memory',stdin:{
    resolveDir:process.cwd(),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client'
      import {StockUsage} from './src/lib/commerce/stock-usage'
      createRoot(document.getElementById('stock')).render(
        <StockUsage actorId="buyer" clientId="company" itemId="cup" product="カップ"
          unit="個" onHand={30} action={window.issue}/>)
    `,
  }})
  const browser=await chromium.launch({channel:'chrome',args:['--disable-background-networking']})
  try{
    const context=await browser.newContext()
    context.setDefaultTimeout(4000)
    await context.route('**/*',route=>route.abort())
    const a=await context.newPage()
    const [b]=await Promise.all([a.waitForEvent('popup'),a.evaluate(()=>{window.open('about:blank')})])
    const first='a'.repeat(64),second='b'.repeat(64),third='c'.repeat(64)
    let version=first,text='10',reads=0,writes=0
    let delay:Promise<void>|undefined
    async function open(page:Page,writer=false){
      await page.setContent('<div id="stock"></div>')
      await page.exposeFunction('issue',async(command:BuyerUsageCommand)=>{
        if(command.kind!=='read'){
          assert.ok(writer)
          assert.equal(command.version,version)
          writes++
          if(command.kind==='share'){
            version=second
            text=command.usage.text
            return {state:'recheck'}
          }
          version=third
          text=''
        }
        const reply={state:'read',unit:'個',version,usage:text?{period:'day',text}:null}
        if(!writer){reads++;await delay}
        return reply
      })
      for(const file of bundle.outputFiles){
        if(file.path.endsWith('.css'))await page.addStyleTag({content:file.text})
        if(file.path.endsWith('.js'))await page.addScriptTag({content:file.text})
      }
      const button=(name:string)=>page.getByRole('button',{name,exact:true})
      await button('使用量を設定・確認').click()
      await button('使用量を変更').waitFor()
      return async(name:string)=>button(name).click()
    }
    const edit=await open(b,true),view=await open(a)
    await a.evaluate(()=>{
      const probe=new BroadcastChannel('bao-stock-usage-recheck')
      probe.onmessage=event=>document.body.dataset.messages=(document.body.dataset.messages??'')+JSON.stringify(event.data)
    })
    await b.evaluate(()=>{
      const other=new BroadcastChannel('bao-stock-usage-recheck')
      other.postMessage('d'.repeat(64))
      other.close()
    })
    await a.waitForFunction(()=>document.body.dataset.messages)
    await view('使用量を変更')
    await a.getByRole('textbox').fill('12')
    await view('保存内容を確認')
    await edit('使用量を変更')
    await b.getByRole('textbox').fill('20')
    await edit('保存内容を確認')
    await edit('同意して変更')
    await a.getByRole('alert').waitFor()
    assert.equal(reads,1)
    assert.deepEqual(await a.locator('.su-use button').allTextContents(),['設定を確認'])
    await view('設定を確認')
    await a.getByText('現在の設定',{exact:false}).waitFor()
    assert.equal(await a.getByRole('textbox').inputValue(),'12')
    assert.match(await a.locator('.su-current').innerText(),/20 個/)
    await edit('設定を確認')
    let release!:()=>void
    delay=new Promise(resolve=>{release=resolve})
    await view('変更せずに戻る')
    await a.getByText('設定を確認しています').waitFor()
    await edit('利用をやめる')
    await edit('利用をやめる')
    await a.waitForFunction(v=>document.body.dataset.messages?.endsWith(JSON.stringify(v)),second)
    release()
    await a.getByRole('alert').waitFor()
    assert.equal(await a.locator('.su-rate,.su-math').count(),0)
    assert.equal(await a.evaluate(()=>document.body.dataset.messages),
      ['d'.repeat(64),first,second].map(v=>JSON.stringify(v)).join(''))
    await view('設定を確認')
    assert.equal(await a.getByRole('textbox').inputValue(),'')
    assert.deepEqual([reads,writes],[4,2])

    // Without messaging, returning to an open dialog requires a fresh read.
    const fallback=await context.newPage()
    await fallback.evaluate(()=>Object.defineProperty(window,'BroadcastChannel',{value:undefined})&&true)
    version='e'.repeat(64)
    text='7'
    const retry=await open(fallback)
    await fallback.evaluate(()=>window.dispatchEvent(new Event('focus')))
    await fallback.getByRole('alert').waitFor()
    await retry('設定を確認')
    await fallback.getByText('1日あたり 7 個').waitFor()
    assert.deepEqual([reads,writes],[6,2])
  }finally{await browser.close()}
})
