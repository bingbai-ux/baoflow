// Render the actual customer portal with one in-process, synthetic recipient.
// Router and action transports are absent. Only the controlled document and
// its bundled local fonts can load. No API route, server or real login here.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFile} from 'node:fs/promises'
import {build} from 'esbuild'
import {chromium} from '@playwright/test'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import source from '../src/lib/commerce/reorder.ts'
import drafts from '../src/lib/commerce/draft.ts'
import model from '../src/lib/commerce/checkout.ts'
import {portalFixture} from './hq-history-read.mjs'

const url='http://127.0.0.1/portal?tab=deals'
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim()
const file='src/components/portal/client-portal.tsx'
const client=String.raw`
  import {createRoot} from 'react-dom/client'
  import {PortalShell} from './src/components/external/portal-shell'
  import {ClientPortal} from './src/components/portal/client-portal'
  import {CustomerOrders} from './src/components/commerce/reorder'
  import {Checkout} from './src/components/commerce/checkout'
  import {blankShape} from './tests/previews/product'
  import {cupOffer} from './tests/fixtures/standard-cup'
  import {selectLine,stableStamp} from './src/lib/commerce/checkout'
  import {emptyBasket,repeatSelection,saveBasket} from './src/lib/commerce/cart-store'
  import {sampleChoices} from './tests/fixtures/commerce'
  window.otherOpen=async()=>{
    const shop=sampleChoices[0],row=selectLine(shop,5000,null)
    if(row.state!=='line'||row.selection.design.revision!=='D1')throw Error('D1 basket required')
    await saveBasket(shop,{...emptyBasket,revision:1,lines:[row]},undefined,'OTHER')
  }
  window.otherConfirmed=async()=>{
    const shop=sampleChoices[0],row=selectLine(shop,100,null)
    if(row.state!=='line'||row.selection.design.revision!=='D1')throw Error('D1 basket required')
    const other=await repeatSelection('OTHER',[row.selection])
    await saveBasket(shop,{...emptyBasket,revision:1,accepted:[other]})
  }
  window.otherCart=async()=>{
    const shop=sampleChoices[1],row=selectLine(shop,100,null)
    if(row.state!=='line'||row.selection.design.revision!=='D2')throw Error('D2 basket required')
    await saveBasket(shop,{...emptyBasket,revision:1,lines:[row]})
  }
  const root=createRoot(document.getElementById('root'))
  const recipient={sourceId:'',inspect:window.inspectOrder,verify:window.verifyOrder,accept:window.acceptOrder,
    prepareRecovery:window.prepareOrder,recover:window.recoverOrder,status:window.orderStatus}
  const picture=blankShape()
  const shape=product=>stableStamp([product])===stableStamp([cupOffer.product])?picture(cupOffer.product):null
  let sibling
  window.renderPortal=({workspace,sourceId,peerId,mode})=>{
    if(mode==='assignedCart'){
      const {shop}=workspace
      root.render(<Checkout mode="approved" viewer={shop.scope} shop={shop} choices={[shop]} resume shape={shape}/>)
      return
    }
    if(mode==='standard'){
      const shop=sampleChoices[0]
      root.render(<Checkout mode="approved" viewer={shop.scope} shop={shop} choices={sampleChoices} resume shape={shape}/>)
      return
    }
    if(peerId && !sibling)sibling={sourceId:peerId,inspect:window.inspectPeer,
      verify:window.verifyPeer,accept:window.acceptPeer,prepareRecovery:window.prepareRecoveryPeer,
      recover:window.recoverPeer,status:window.statusPeer}
    if(sibling?.sourceId!==peerId)throw Error('Peer changed')
    if(!recipient.sourceId)recipient.sourceId=sourceId
    if(recipient.sourceId!==sourceId)throw Error('Source changed')
    const recipients=mode==='empty'?[]:mode==='duplicate'?[recipient,recipient]:sibling?[recipient,sibling]:[recipient]
    root.render(<PortalShell wide title="お客様ページ" loginPath="/portal/login" userLabel="動作確認">
      {mode==='original'?<ClientPortal {...workspace}/>:<CustomerOrders workspace={workspace}
        shape={shape} recipients={recipients}/>}
    </PortalShell>)
  }
`
const substitutes=new Map([
  ['next/link','export default function Link({prefetch,...props}){return <a {...props}/> }'],
  ['next/navigation',"export const usePathname=()=>'/portal',useRouter=()=>({refresh:stop,push:stop})"],
  ['@/lib/supabase/client','export const createClient=stop'],
  ['@/lib/actions/shipment-requests','export const createShipmentRequest=stop'],
  ['@/lib/actions/handoffs','export const getHandoffDetails=stop,saveHandoff=stop,handoffResponseRecords=stop'],
])
async function buildPage(){
  assert.equal(process.env.BAO_TEST_STACK,'isolated')
  assert.equal(git('hash-object',file),'0e8d89b4774d8d8a2e3b01987e05e5119709bd78','Use the dedicated --reorder-candidate checkout')
  const result=await build({
    absWorkingDir:process.cwd(),
    stdin:{resolveDir:process.cwd(),loader:'tsx',contents:client},
    bundle:true,write:false,outdir:'out',target:'es2020',platform:'browser',format:'iife',
    jsx:'automatic',minify:true,metafile:true,define:{'process.env.NODE_ENV':'"production"'},
    plugins:[{name:'portal-only',setup(b){
      b.onResolve({filter:/.*/},({path})=>substitutes.has(path)?{namespace:'inert',path}:undefined)
      b.onLoad({filter:/.*/,namespace:'inert'},({path})=>({contents:
        "function stop(){throw Error('Unexpected external operation')}\n"+substitutes.get(path),resolveDir:process.cwd(),loader:'tsx'}))
    }}],
  })
  const files=Object.keys(result.metafile.inputs)
  assert.ok(files.includes(file)&&files.includes('src/components/commerce/order-history.tsx'))
  for(const path of files.filter(f=>!f.startsWith('inert:')))assert.doesNotMatch(path,
    /(?:^|\/)src\/(?:app|lib\/(?:actions|supabase|ai|commerce\/(?:history|reorder)\.ts))\/?|(?:^|\/)node_modules\/(?:@supabase|resend|@anthropic-ai|@electric-sql)\//)
  const js=result.outputFiles.find(f=>f.path.endsWith('.js')).text
  const sheets=await Promise.all(['design-system/fc-tokens.css','src/styles/globals.css','src/styles/workspace.css',
    'src/styles/task-guidance.css'].map(f=>readFile(f,'utf8')))
  const css=await postcss([tailwindcss('./tailwind.config.ts')]).process(
    sheets.join('\n').replace("@import '../../design-system/fc-tokens.css';",''),{from:undefined})
  const skin=css.css+'\n'+result.outputFiles.find(f=>f.path.endsWith('.css')).text
  const policy="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src 'self' data:; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'"
  return '<!doctype html><html lang="ja"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="'+policy+
    '"><meta name="viewport" content="width=device-width,initial-scale=1"><title>BAO Connect · 注文履歴の確認</title><style>'+
    skin.replace(/<\/style/gi,'<\\/style')+'</style><body class="bg-[#EFEFEA] text-[#351E28] font-body"><div id="root"></div><script>'+
    js.replace(/<\/script/gi,'<\\/script')+'</script></body></html>'
}


// The outer transaction can still roll back after the receiver has returned
// a draft. Replay the same number via a separate review against real PGlite.
export async function checkCancelledReceipt(t){
  const data=await portalFixture(t)
  const {transact,buyer,sourceId,saved,verifyOriginal}=data
  let rolledBack=false
  const cancelled=source.bindReorder(run=>transact(async tx=>{
    const result=await run(tx)
    if(!rolledBack&&result?.state==='review'){
      rolledBack=true
      throw Error('Cancel before outer commit')
    }
    return result
  }),buyer,sourceId)
  const view=await cancelled.inspect()
  assert.equal(view.state,'ready')
  const line=model.selectLine(view.shop,100,null)
  assert.equal(line.state,'line')
  const summary=model.reviewCart(view.shop,[line],'transfer')
  assert.equal(summary.state,'summary')
  const id=crypto.randomUUID()
  const next=model.confirmCheckout(view.shop,[line],'transfer',summary.stamp,id)
  assert.equal(next.state,'review')
  const confirmation={payment:'transfer',fingerprint:await drafts.reviewFingerprint(summary)}
  assert.equal((await cancelled.verify(100)).state,'ready')
  await assert.rejects(cancelled.accept(next.intent,confirmation),/Cancel before outer commit/)
  assert.ok(rolledBack)
  assert.deepEqual(await saved(),[])
  assert.equal(await cancelled.status(id),null)
  const other=source.bindReorder(transact,buyer,sourceId)
  assert.deepEqual(await other.inspect(),view)
  assert.equal((await other.verify(100)).state,'ready')
  const reply=await other.accept(next.intent,confirmation)
  assert.equal(reply.state,'review')
  const records=await saved()
  assert.equal(records.length,1)
  assert.ok(drafts.requestNumber(records[0].draft.historyReview))
  assert.ok(!('historyReview' in reply))
  assert.deepEqual(await other.status(id),reply)
  assert.equal(await cancelled.status(id),null)
  assert.equal((await cancelled.accept(next.intent,confirmation)).state,'blocked')
  assert.deepEqual(await saved(),records)
  await verifyOriginal()
}

let contents
export async function launchPortal(t,fixture=portalFixture){
  contents??=buildPage()
  const html=await contents
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  t.after(()=>browser.close())
  return async(width,expired=false,paired=false)=>{
    const data=await fixture(t,expired,paired)
    let workspace=await data.workspace()
    const sourceId=data.sourceId
    const bind=()=>{
      if(Object.hasOwn(data,'bind')){
        assert.equal(typeof data.bind,'function')
        return data.bind()
      }
      assert.equal(typeof data.transact,'function')
      return source.bindReorder(data.transact,data.buyer,sourceId)
    }
    let handler=bind()
    const peerId=data.sibling?.sourceId
    const bindPeer=()=>data.sibling && source.bindReorder(data.sibling.transact,data.buyer,peerId)
    let sibling=bindPeer()
    assert.equal(handler.sourceId,sourceId)
    const phone=width<600
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width,height:phone?844:900},
      hasTouch:phone,isMobile:phone,reducedMotion:'reduce',offline:true})
    const faults=[],trace=[]
    const modes={}
    await context.route('**/*',async route=>{
      const req=route.request()
      if(req.url()===url && req.method()==='GET'&&req.resourceType()==='document')
        return route.fulfill({status:200,contentType:'text/html; charset=utf-8',body:html})
      const font=/^http:\/\/127\.0\.0\.1\/fonts\/(MPLUS2-(?:UI|Variable)\.woff2)$/.exec(req.url())
      if(font&&req.resourceType()==='font'&&req.method()==='GET')
        return route.fulfill({contentType:'font/woff2',body:await readFile('public/fonts/'+font[1])})
      faults.push('unexpected '+req.resourceType())
      return route.abort()
    })
    for(const [key,method] of Object.entries({inspectOrder:'inspect',verifyOrder:'verify',acceptOrder:'accept',
        prepareOrder:'prepareRecovery',recoverOrder:'recover',orderStatus:'status'})){
      if(sibling)await context.exposeFunction(method+'Peer',async(...args)=>{
        trace.push('peer.'+method)
        return sibling[method](...args)
      })
      await context.exposeFunction(key,async(...args)=>{
        trace.push(method)
        const next=await handler[method](...args)
        return modes[method]?modes[method](next):next
      })
    }
    // Track unrequested pages, including those that close before the next assertion.
    // Only tabs explicitly opened here may share the offline context and its cart.
    const extra=new Set()
    context.on('page',page=>extra.add(page))
    const clean=()=>{
      assert.equal(extra.size,0,'unexpected popup')
      assert.deepEqual(faults,[])
    }
    const openPage=async()=>{
      const page=await context.newPage()
      extra.delete(page)
      page.setDefaultTimeout(6000)
      page.on('console',msg=>{if(msg.type()==='error')faults.push('console '+msg.text().slice(0,160))})
      page.on('pageerror',err=>faults.push(err.message.slice(0,160)))
      const render=async(mode='normal',props=workspace)=>{
        await page.evaluate(input=>window.renderPortal(input),{workspace:props,sourceId,peerId,mode})
        await page.evaluate(()=>new Promise(ok=>requestAnimationFrame(()=>requestAnimationFrame(()=>ok()))))
        clean()
      }
      const button=name=>page.getByRole('button',{name,exact:true})
      const press=name=>phone?button(name).tap():button(name).click()
      const see=name=>page.getByRole('heading',{name,exact:true}).waitFor()
      const idle=()=>page.locator('main[aria-busy="false"]').waitFor()
      const fits=async()=>{
        await page.evaluate(()=>document.fonts.ready)
        assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),'horizontal overflow')
        clean()
      }
      return {page,render,button,press,see,idle,fits}
    }
    t.after(async()=>{await context.close();clean()})
    const main=await openPage()
    const boot=async()=>{await main.page.goto(url);await main.render()}
    const standardTab=async()=>{
      const tab=await openPage()
      await tab.page.goto(url)
      await tab.render('standard')
      return tab
    }
    const fresh=async()=>{
      workspace=await data.workspace()
      handler=bind()
      sibling=bindPeer()
      await boot()
    }
    await boot()
    return {data,...main,get workspace(){return workspace},sourceId,modes,trace,standardTab,fresh}
  }
}
