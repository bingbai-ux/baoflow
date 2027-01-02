// Browser harness for isolated review. No application route, server, account or .env file.
import { build, type Plugin } from 'esbuild'
import { chromium, type Page } from '@playwright/test'
import assert from 'node:assert/strict'
import { readFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export type Preview = 'product' | 'commerce' | 'finance' | 'growth' | 'handoff' | 'hq-history' | 'hq-sales' | 'hq-creative' | 'hq-outcome' | 'hq-usage' | 'hq-five'
const styles = ['design-system/fc-tokens.css', 'src/styles/workspace.css', 'src/styles/task-guidance.css']
const reset = `*{box-sizing:border-box}body,h1,h2,h3,p,ul,ol,dl,dd,figure{margin:0}
  button,select,input,textarea{font:inherit;color:inherit}button:enabled,summary{cursor:pointer}
  button:disabled{opacity:.6;cursor:not-allowed}svg,img{max-width:100%}
  .preview-bar{display:flex;align-items:center;gap:9px;border-bottom:var(--rule);padding:10px 4%;background:white}
  .preview-bar strong{font-size:15px}.preview-bar span:last-child{margin-left:auto;color:var(--muted);font-size:12px}
  @media(max-width:460px){.preview-bar{gap:6px}.preview-bar span:last-child{max-width:54%;text-align:right;font-size:11px;white-space:nowrap}}`

// The separately reviewed history example can never join the regular file's cart.
// Scope this change to its browser build and stop if the upstream storage contract moves.
function separateCart(): Plugin {
  const file=join(process.cwd(),'src/lib/commerce/cart-store.ts')
  const opening="indexedDB.open('bao-commerce-exercise-v1', 1)"
  return {name:'separate-history-cart',setup(build){
    build.onLoad({filter:/[\\/]commerce[\\/]cart-store\.ts$/},async ({path})=>{
      assert.equal(path,file)
      const src=await readFile(path,'utf8')
      assert.equal(src.split(opening).length,2,'Check the offline cart version')
      return {contents:src.replace(opening,"indexedDB.open('bao-history-exercise-v1', 1)"),loader:'ts'}
    })
  }}
}

// Only the in-process test opts in to the existing DraftClient seam.
// The normal builder emits the original script with no browser callbacks.
async function historyScreen(withRecipient=false){
  // Only the isolated combined worktree contains the stock and commerce fixtures.
  const file='./hq-history-data.mjs'
  const {prepareHistory}=await import(file)
  const encoded=JSON.stringify(prepareHistory())
  const original=`import {makeHistory} from './tests/previews/hq-history-shop.mjs'
    const screens=makeHistory(${encoded})`
  if(!withRecipient)return original
  assert.equal(process.env.BAO_TEST_STACK,'isolated')
  return original+`
    import {cloneElement} from 'react'
    const inspect=screens.inspect
    screens.inspect=async expired=>{
      const choice=await inspect(expired)
      if(expired || !choice.open)return choice
      return {...choice,open:async()=>{
        const cart=await choice.open()
        const {acceptHistory:accept,readHistory:status}=window
        if(!cart.props.resume || typeof cart.props.onReview!=='function' || cart.props.draftClient ||
          typeof accept!=='function' || typeof status!=='function')throw Error('Expected the isolated history recipient')
        return cloneElement(cart,{onReview:undefined,draftClient:{accept,status}})
      }}
    }`
}

// Only the combined workspace owns the synthetic director exercise.
async function outcomeScreen(){
  const path='../fixtures/growth-campaign-records.ts'
  const {outcomeSample}=await import(path)
  const data=JSON.stringify(await outcomeSample())
  assert.ok(data&&!/[<>&]/.test(data))
  return 'const screens={sample:'+data+'}'
}

export async function previewHtml(name: Preview, recipient=false) {
  if(recipient)assert.equal(name,'hq-history')
  if (!['product','commerce','finance','growth','handoff','hq-history','hq-sales','hq-creative','hq-outcome','hq-usage','hq-five'].includes(name)) throw Error('Unknown exercise')
  // Only the explicit integration run needs the five independent review branches.
  const history=name==='hq-history'
  const screens = name==='hq-five' ? `import {paintD1} from './tests/previews/hq-usage-sample.mjs'
    import {sampleLogo} from './tests/previews/product.logo.mjs'
    const screens={cup:{paint:paintD1,mark:sampleLogo}}` : name==='hq-usage' ? `import {usageSample} from './tests/previews/hq-usage-sample.mjs'
    const screens=usageSample()` : name==='hq-outcome' ? await outcomeScreen() : history ? await historyScreen(recipient) : name === 'handoff' ? `import Product,{blankShape} from './tests/previews/product'
    import {MaterialStudy} from './tests/previews/product.materials'
    import CheckoutDemo,{ReceiptCheck} from './tests/previews/commerce'
    const shape=blankShape()
    const Commerce=props=><CheckoutDemo {...props} shape={shape}/>
    import Finance from './tests/previews/finance'
    import Overview from './tests/previews/finance-overview'
    import Growth from './tests/previews/growth'
    import {prepareSites} from './tests/previews/hq-orders.mjs'
    import {Enterprise} from './tests/previews/hq-enterprise'
    import {sampleUsageDirectory} from './tests/fixtures/commerce-usage'
    import {sampleShop} from './tests/fixtures/commerce'
    function makeUsage(){
      const usageFor=sampleUsageDirectory()
      const book=usageFor(sampleShop)
      if(!book)throw Error('対象の使用量を照合できません')
      return {usageFor,readUsage:()=>book.read().current}
    }
    const screens={Product,Materials:MaterialStudy,Commerce,ReceiptCheck,Finance,Overview,Growth,makeUsage,Sites:()=> <Enterprise prepare={prepareSites}/>}` : 'const screens={}'
  const start = `import {createRoot} from 'react-dom/client'
    import View from './tests/previews/${name==='hq-sales'?'growth-sales':name==='hq-creative'?'growth-creative':name}'
    ${screens}
    createRoot(document.getElementById('root')).render(<View {...screens}/>)`
  const result = await build({
    stdin:{contents:start,resolveDir:process.cwd(),loader:'tsx'}, bundle:true, write:false, outdir:'out',
    plugins:history ? [separateCart()] : [],
    platform:'browser', format:'iife', target:'es2020', jsx:'automatic', minify:true, legalComments:'inline',
    define:{'process.env.NODE_ENV':'"production"'}, metafile:true,
  })
  for (const file of Object.keys(result.metafile.inputs)) {
    if (/(?:^|\/)src\/(?:app|lib\/(?:actions|supabase|ai))\/|(?:^|\/)node_modules\/(?:@supabase|resend|@anthropic-ai)\//.test(file))
      throw Error('Exercise cannot import live application adapters')
  }
  const script=result.outputFiles.find(file=>file.path.endsWith('.js'))
  assert.ok(script)
  if(history){
    for(const binding of ['acceptHistory','readHistory'])assert.equal(script.text.includes(binding),recipient)
    assert.ok(script.text.includes('bao-history-exercise-v1') && !script.text.includes('bao-commerce-exercise-v1'))
    assert.ok(!Object.keys(result.metafile.inputs).some(p=>p.includes('finance/')||p.includes('hq-history-data.')))
  }
  const extra=result.outputFiles.filter(file=>file.path.endsWith('.css')).map(f=>f.text)
  const sheets=await Promise.all(styles.map(file=>readFile(file,'utf8')))
  const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"
  if(name==='hq-five'){
    // Reuse the application's bundled local fonts without any network requests.
    for(const [face,file] of [['Manrope','Manrope-Variable'],['M PLUS 2','MPLUS2-UI']]){
      const font=await readFile('public/fonts/'+file+'.woff2')
      assert.equal(font.toString('ascii',0,4),'wOF2')
      sheets.push(`@font-face{font-family:"${face}";src:url(data:font/woff2;base64,${font.toString('base64')}) format("woff2");font-weight:100 900;font-display:swap}`)
    }
  }
  const mark=name==='hq-five'||name==='handoff'||history||name==='hq-usage'?'':`<header class="preview-bar"><span aria-hidden="true" class="login-mark">B</span><strong>BAO Connect</strong>
  <span>模擬データ · 外部送信なし</span></header>`
  return `<!doctype html><html lang="ja"><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${policy}">
  <meta name="viewport" content="width=device-width,initial-scale=1"><title>BAO Connect · ${history?'再注文の見本':name==='hq-sales'?'営業の引取と次の対応':name==='hq-creative'?'原稿の再審査':name==='hq-outcome'?'集客と採算の確認':name==='hq-five'?'ひとつの案件を5者で引き継ぐ':name==='hq-usage'?'紙カップの在庫と使用量':'検証用'}</title>
  <style>${[reset,...sheets,...extra].join('\n').replace(/<\/style/gi,'<\\/style')}</style>
  <body class="preview">${mark}<div id="root"></div>
  <script>${script.text.replace(/<\/script/gi,'<\\/script')}</script></body></html>`
}

type Snapshot = (suffix:string, fullPage?:boolean)=>Promise<void>
export async function withPreview(name: Preview, width: number, run:(page:Page,snap:Snapshot)=>Promise<void>) {
  const html = await previewHtml(name)
  // Capture the distributed file itself when producing the joint sign-off images.
  const file=name==='hq-five'?process.env.BAO_HQ_FIVE_HTML:name==='handoff'?process.env.BAO_HQ_PREVIEW_HTML:name==='hq-creative'?process.env.BAO_HQ_CREATIVE_HTML:
    name==='hq-outcome'?process.env.BAO_HQ_OUTCOME_HTML:name==='hq-sales'?process.env.BAO_HQ_SALES_HTML:
    name==='hq-usage'?process.env.BAO_HQ_USAGE_HTML:undefined
  if(file)assert.ok(file.endsWith('.html')&&await readFile(file,'utf8')===html,'Unexpected preview file')
  const local=file?pathToFileURL(file).href:null
  const browser = await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  try {
    const context=await browser.newContext({offline:true,viewport:{width,height:width<600?844:900},serviceWorkers:'block'})
    const failures:string[]=[]
    await context.route('**/*',r=>{
      if(local!==null&&r.request().url()===local)return r.continue()
      failures.push('outbound '+r.request().resourceType())
      return r.abort()
    })
    const page=await context.newPage()
    context.on('page',()=>failures.push('unexpected navigation'))
    page.on('pageerror',e=>failures.push('page '+e.name))
    page.on('console',e=>{if(e.type()==='error')failures.push('console error')})
    page.setDefaultTimeout(7500)
    if(local)await page.goto(local)
    else await page.setContent(html)
    await page.locator('#root > *:visible').first().waitFor()
    const fits=()=>page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)
    assert.ok(await fits(),'page overflows on entry')
    await run(page,async(suffix,fullPage=false)=>{
      assert.match(suffix,/^[a-z0-9-]+$/)
      assert.ok(await fits(),'page overflows at '+suffix)
      const dir=process.env.BAO_PREVIEW_OUTPUT
      if (!dir) return
      await mkdir(dir,{recursive:true})
      await page.screenshot({path:join(dir,`${name}-${width}-${suffix}.png`),fullPage,animations:'disabled'})
    })
    assert.ok(await fits(),'page overflows after operation')
    assert.deepEqual(failures,[])
  } finally { await browser.close() }
}
