// One file, no server. The review suites exercise exactly the same bytes.
// Any page error, extra window or attempted external request fails the exercise.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtemp,readFile,realpath,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import preview from './previews/preview.ts'

export async function offlineReview(t,{allowGenerated=false}={}){
  const {BAO_HQ_PREVIEW_HTML:file,BAO_TEST_STACK:stack}=process.env
  if(file||!allowGenerated)assert.ok(file&&stack==='isolated','Supply the pinned HTML in an isolated review snapshot')
  const html=await preview.previewHtml('handoff')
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
  t.diagnostic(JSON.stringify({source:file?'specified':'generated',isolated:stack==='isolated',
    bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}))
  const url=pathToFileURL(path).href
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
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
      if(route.request().url()===url)return route.continue()
      faults.push('off-page request: '+route.request().resourceType())
      return route.abort()
    })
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
    const reopen=async()=>{
      await page.close()
      context.off('page',unexpected)
      try{ page=await createPage() }
      finally{ context.on('page',unexpected) }
      await page.goto(url)
      return page
    }
    const close=async()=>{await context.close();assert.deepEqual(faults,[])}
    return {page,phone,url,faults,close,reopen}
  }
}
