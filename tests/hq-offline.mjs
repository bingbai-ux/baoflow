// Exact local file(s), no server. The paired history test alone uses both.
// Any page error, extra window or attempted external request fails the exercise.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import preview from './previews/preview.ts'

export async function offlineReview(t,{allowGenerated=false,history=false,paired=false,engine='chrome',recipient=false}={}){
  assert.ok(typeof history==='boolean' && (engine==='chrome'||engine?.name?.()==='webkit'))
  const stack=process.env.BAO_TEST_STACK
  if(recipient)assert.ok(history && allowGenerated && !paired && stack==='isolated' && engine==='chrome')
  const file=recipient?undefined:history?process.env.BAO_HQ_HISTORY_HTML:process.env.BAO_HQ_PREVIEW_HTML
  if(file||!allowGenerated)assert.ok(file&&stack==='isolated','Supply the pinned HTML in an isolated review snapshot')
  const html=await preview.previewHtml(history?'hq-history':'handoff',recipient)
  let path
  if(file){
    assert.ok(file.endsWith('.html'))
    path=await realpath(file)
  }else{
    const dir=await mkdtemp(join(tmpdir(),'bao-offline-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    path=join(dir,'demo.html')
    await writeFile(path,html,{flag:'wx'})
  }
  const bytes=await readFile(path)
  assert.ok(bytes.equals(Buffer.from(html)),'Supplied file differs from the pinned mock')
  t.diagnostic(JSON.stringify({source:recipient?'test-recipient':file?'specified':'generated',isolated:stack==='isolated',
    bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}))
  const url=pathToFileURL(path).href
  let otherUrl
  if(paired){
    assert.ok(history && file && stack==='isolated' && engine==='chrome')
    const other=process.env.BAO_HQ_PREVIEW_HTML
    assert.ok(other?.endsWith('.html'))
    const source=await realpath(other)
    assert.notEqual(source,path)
    assert.ok((await readFile(source)).equals(Buffer.from(await preview.previewHtml('handoff'))),
      'The other file must exactly match the main mock')
    otherUrl=pathToFileURL(source).href
  }
  const browser=engine!=='chrome'?await engine.launch({headless:true}):await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  t.after(()=>browser.close())
  return async width=>{
    const phone=width<600
    const context=await browser.newContext({
      offline:true,serviceWorkers:'block',viewport:{width,height:phone?844:900},
      hasTouch:phone,isMobile:phone,reducedMotion:phone?'reduce':'no-preference',
    })
    const faults=[]
    await context.route('**/*',route=>{
      if(route.request().url()===url || (paired && route.request().url()===otherUrl))return route.continue()
      faults.push('off-page request: '+route.request().resourceType())
      return route.abort()
    })
    // WebKit 26.4 rejects even file: when starting a navigation with the
    // offline flag. Keep the exact-file request gate in force throughout, and
    // turn offline emulation back on before every interaction.
    const loadFile=async screen=>{
      if(engine==='chrome')return screen.goto(url)
      await context.setOffline(false)
      try{await screen.goto(url)}
      finally{await context.setOffline(true)}
    }
    const unexpected=()=>faults.push('new page')
    async function createPage(){
      const page=await context.newPage()
      page.on('pageerror',e=>faults.push(e.name))
      page.on('console',e=>{if(e.type()==='error')faults.push('console error')})
      page.setDefaultTimeout(8000)
      return page
    }
    let page=await createPage()
    context.on('page',unexpected)
    const another=async()=>{
      context.off('page',unexpected)
      let screen
      try{screen=await createPage()}
      finally{context.on('page',unexpected)}
      await loadFile(screen)
      return screen
    }
    const reopen=async()=>{
      await page.close()
      page=await another()
      return page
    }
    const close=async()=>{await context.close();assert.deepEqual(faults,[])}
    return {page,phone,url,faults,close,reopen,another,loadFile,otherUrl}
  }
}
