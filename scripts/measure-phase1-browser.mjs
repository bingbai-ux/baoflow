import {chromium} from '@playwright/test'
import {spawn,spawnSync} from 'node:child_process'
import {existsSync} from 'node:fs'
import {once} from 'node:events'
import assert from 'node:assert/strict'
import {resolve} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {checkedTarget} from './local-supabase-target.cjs'

const origin='http://127.0.0.1:3200'
const cli=resolve('node_modules/next/dist/bin/next')
const matrix='.case-matrix-row:not(.case-matrix-head)'
const ready='form.case-tools input[type=search]:enabled'
const rows=async(page,n)=>{
  // Sample readiness on each frame. A locator's retry intervals would add
  // 100/500 ms plateaus to the render time we are trying to measure.
  await page.waitForFunction(({matrix,ready,n})=>document.querySelectorAll(matrix).length===n&&
    !!document.querySelector(ready),{matrix,ready,n})
}
const frame=page=>page.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(performance.now())))))
const cookie=session=>({name:'sb-127-auth-token',value:'base64-'+Buffer.from(JSON.stringify(session)).toString('base64url'),
  domain:'127.0.0.1',path:'/'})

// Measure the production rail/dock, not a direct goto. Both screens contain
// an identically sized table, so require the destination form, not just 100
// rows left over from the previous view. Feedback is separate from usability.
async function switchMenu(page,cohort,path) {
  const nav=cohort==='desktop'?'.work-rail':'.work-dock'
  const link=page.locator(nav+' a[href="'+path+'"]')
  assert.ok(await link.isVisible(),'Missing visible menu '+path)
  await link.focus()
  await link.evaluate((node,{path,matrix,ready})=>{
    window.__menuSample=null
    node.addEventListener('click',()=>{
      const start=performance.now()
      let feedback=null
      function frame() {
        const elapsed=performance.now()-start
        const complete=location.pathname===path&&document.querySelector('form.case-tools')?.getAttribute('action')===path&&
          document.querySelector(ready)&&document.querySelectorAll(matrix).length===100&&
          document.querySelector(matrix).getBoundingClientRect().height>0
        if(feedback===null&&(complete||node.querySelector('[role=status]')||document.querySelector('main .ux-busy')))feedback=elapsed
        if(complete){
          requestAnimationFrame(()=>{window.__menuSample={feedback,usable:performance.now()-start}})
        }else if(elapsed<19000)requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    },{once:true})
  },{path,matrix,ready})
  await link.press('Enter')
  await page.waitForFunction(()=>window.__menuSample!==null&&window.__menuSample!==undefined)
  if(await page.locator('main [role=alert]').count())throw Error('Menu destination reported an error')
  return page.evaluate(()=>window.__menuSample)
}

async function benchmark({page,cohort,events,round,report,full}){
  const byKind={}
  const reportRequests=(window,start)=>{
    const calls=events.slice(start)
    if(!calls.length||calls.some(c=>c.status>=400||!c.status))throw Error('REST failure during '+window)
    if(!round){
      const categories={}
      for(const c of calls){
        const item=categories[c.category]??={count:0,maxMs:0}
        item.count++
        item.maxMs=Math.max(item.maxMs,Math.round(c.ms))
      }
      report('requests',{cohort,window,count:calls.length,categories})
    }
    return calls
  }
  const begin=events.length
  // The cold measurement uses a new browser context (empty HTTP cache).
  // Warm is a full reload of the same document, not a client-side swap.
  for(const cycle of ['first','reload']){
    const r=await (cycle==='first'?page.goto(origin+'/deals',{waitUntil:'commit'}):page.reload({waitUntil:'commit'}))
    assert.equal(r?.status(),200)
    await page.waitForFunction(matrix=>document.querySelector(matrix)?.getBoundingClientRect().height>0,matrix)
    const visible=await frame(page)
    await rows(page,100)
    const usable=await frame(page)
    const perf=await page.evaluate(async()=>{
      await document.fonts.ready
      const n=performance.getEntriesByType('navigation')[0]
      const resources=performance.getEntriesByType('resource')
      return {ttfb:n.responseStart,transferred:n.transferSize+resources.reduce((s,r)=>s+r.transferSize,0),
        html:n.decodedBodySize,resources:resources.length,font:performance.now(),width:document.documentElement.scrollWidth-innerWidth}
    })
    assert.ok(perf.width<=1,'Layout extends outside viewport')
    if(await page.locator('main [role=alert]').count())throw Error('Case list reported an error')
    byKind[cycle]={usable,visible,ttfb:perf.ttfb,html:perf.html,kb:perf.transferred/1024,resources:perf.resources,font:perf.font}
  }
  const calls=reportRequests('first+reload',begin)
  if(!calls.length||!calls.some(c=>c.category==='phase1_handoff_summaries'))throw Error('Insufficient server measurement')
  if(calls.some(c=>c.category==='staff_client_finance_summary')||
    calls.filter(c=>c.category==='phase1_shared_finance').length!==2)throw Error('Finance must be read once per list')
  const search=page.locator(ready)
  await search.fill('PAPER-100')
  const measured=async(start,n)=>{
    await rows(page,n)
    return (await frame(page))-start
  }
  const before=events.length
  let t=await frame(page)
  await search.press('Enter')
  const filter=await measured(t,1)
  assert.match(await page.locator(matrix).innerText(),/PAPER-100/)
  const see=page.locator('[data-col=preview] button').first()
  t=await frame(page)
  await see.press('Enter')
  await page.waitForFunction(()=>document.querySelector('dialog[aria-label="案件の概要"]')?.open)
  const preview=(await frame(page))-t
  await page.keyboard.press('Escape')
  await page.locator('dialog[aria-label="案件の概要"]').waitFor({state:'hidden'})
  await search.fill('')
  t=await frame(page)
  await search.press('Enter')
  const clear=await measured(t,100)
  if(events.slice(before).some(c=>['deals','phase1_handoff_summaries','staff_client_finance_summary','phase1_shared_finance'].includes(c.category)))
    throw Error('List navigation refetched the same dataset')
  byKind.actions={filter,preview,clear}
  if(full){
    const item=page.locator(matrix+' [data-col=next] a').first()
    const action=await item.getAttribute('href')
    if(!action?.startsWith('/deals/'))throw Error('Missing next action')
    const detailStart=events.length
    await page.evaluate(()=>performance.clearResourceTimings())
    const beforeAction=performance.now()
    await item.press('Enter')
    await page.waitForFunction(()=>document.querySelector('#case-step-work')?.getBoundingClientRect().height>0&&
      !document.querySelector('#case-step-work [data-case-loading]'))
    assert.equal(new URL(page.url()).pathname,new URL(action,origin).pathname)
    await frame(page)
    byKind.actions.detail=performance.now()-beforeAction
    const detail=reportRequests('detail',detailStart)
    const resources=await page.evaluate(()=>performance.getEntriesByType('resource').map(r=>({
      latency:r.responseStart-r.startTime,size:r.transferSize,duration:r.duration,script:r.name.includes('/_next/static/')})))
    byKind.detail={rest:detail.length,auth:detail.filter(c=>c.category==='auth').length,
      profiles:detail.filter(c=>c.category==='profiles').length,
      kb:resources.reduce((s,r)=>s+r.size,0)/1024,scriptKb:resources.filter(r=>r.script).reduce((s,r)=>s+r.size,0)/1024,
      ttfb:Math.max(0,...resources.filter(r=>!r.script).map(r=>r.latency)),
      longest:Math.max(0,...resources.map(r=>r.duration))}
    // Real entry point (with inventory and history reads); warm assets.
    const homeStart=events.length
    const homeResponse=await page.goto(origin+'/',{waitUntil:'commit'})
    assert.equal(homeResponse?.status(),200)
    await rows(page,100)
    byKind.actions.home=await frame(page)
    reportRequests('home',homeStart)
    if(await page.locator('main [role=alert]').count())throw Error('Home reported a data error')
    const menuStart=events.length
    const toDeals=await switchMenu(page,cohort,'/deals')
    const toHome=await switchMenu(page,cohort,'/')
    const calls=events.slice(menuStart)
    if(calls.some(c=>c.status>=400||!c.status))throw Error('Menu data failure')
    Object.assign(byKind.actions,{menuDeals:toDeals.usable,menuHome:toHome.usable,
      feedbackDeals:toDeals.feedback,feedbackHome:toHome.feedback,menuRequests:calls.length})
    const opsStart=events.length
    const ops=await page.goto(origin+'/analytics/operations',{waitUntil:'commit'})
    assert.equal(ops?.status(),200)
    await page.waitForFunction(()=>document.querySelector('main [aria-label="日別の対応"] tbody tr')?.getBoundingClientRect().height>0)
    byKind.actions.operations=await frame(page)
    reportRequests('operations',opsStart)
    if(await page.locator('main [role=alert]').count())throw Error('Operation report reported a data error')
    if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))throw Error('Operation report overflow')
  }
  return byKind
}

export async function measureBrowser({env,staff,buyer,actor,rounds,report,percentiles}){
  const {url}=checkedTarget(env)
  if(url!=='http://127.0.0.1:56081'||env.NEXT_PUBLIC_APP_URL!==origin||existsSync('.next'))throw Error('Clean isolated build required')
  const pidEnv={...env,NODE_OPTIONS:'--require='+JSON.stringify(resolve('scripts/measure-phase1-observe.cjs'))}
  const build=spawnSync(process.execPath,[cli,'build'],{env:pidEnv,timeout:240000,encoding:'utf8'})
  if(build.status!==0)throw Error('Isolated application build failed. Verify the same revision with npm run build.')
  const server=spawn(process.execPath,[cli,'start','--hostname','127.0.0.1','--port','3200'],{
    stdio:['ignore','ignore','ignore','ipc'],env:pidEnv})
  const events=[]
  server.on('message',entry=>{if(entry.kind==='phase1-local-rest')events.push(entry)})
  let browser
  try{
    let ready=false
    for(let i=0;i<160&&!ready;i++){
      if(server.exitCode!==null)throw Error('Local server stopped')
      try{ready=(await fetch(origin+'/login',{redirect:'error',signal:AbortSignal.timeout(2000)})).ok}
      catch(err){if(err.cause?.code!=='ECONNREFUSED')throw Error('Local server preflight failed')}
      if(!ready)await delay(100)
    }
    assert.ok(ready)
    browser=await chromium.launch({channel:'chrome',headless:true,args:[
      '--disable-background-networking','--disable-component-update','--disable-sync',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      '--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=localhost;127.0.0.1',
    ]})
    report('runtime',{chrome:browser.version(),node:process.versions.node,rounds})
    const zones=[['desktop',1366,860],['mobile',390,844]]
    const violations=[]
    for(const [cohort,width,height] of zones){
      const data=[]
      for(let round=0;round<rounds;round++){
        const context=await browser.newContext({locale:'ja-JP',viewport:{width,height},serviceWorkers:'block'})
        try{
          await context.addCookies([cookie(staff.session)])
          const page=await context.newPage()
          page.setDefaultTimeout(20000)
          page.on('pageerror',()=>violations.push('browser error'))
          page.on('request',r=>{if(![origin,url,'null'].includes(new URL(r.url()).origin))violations.push('unexpected origin')})
          page.on('response',r=>{if(r.status()>=500)violations.push('server failure')})
          if(cohort==='mobile'){
            const network=await context.newCDPSession(page)
            await network.send('Network.enable')
            await network.send('Network.emulateNetworkConditions',{offline:false,latency:60,
              downloadThroughput:10e6/8,uploadThroughput:3e6/8})
          }
          const sample=await benchmark({page,cohort,events,round,report,full:true})
          data.push(sample)
        }finally{await context.close()}
      }
      for(const label of ['first','reload','actions','detail']){
        report('timing',{cohort,label,...Object.fromEntries(Object.keys(data[0][label]).map(field=>
          [field,percentiles(data.map(r=>r[label][field]))]))})
      }
    }
    assert.deepEqual(violations,[])
    const roles=[['client',buyer,'/portal'],['factory',await actor('factory'),'/factory'],
      ['logistics',await actor('logistics'),'/logistics']]
    for(const [role,session,home] of roles)for(const route of ['/deals','/analytics/operations']){
      const result=await fetch(origin+route,{redirect:'manual',headers:{cookie:'sb-127-auth-token='+cookie(session.session).value}})
      if(![302,303,307,308].includes(result.status)||new URL(result.headers.get('location'),origin).pathname!==home)
        throw Error('Role routing failed: '+role)
    }
    report('roles',{externalRedirects:roles.length*2,customerOwnCases:5})
  }finally{
    if(browser)await browser.close()
    if(server.exitCode===null){
      const stopped=once(server,'exit')
      server.kill('SIGTERM')
      const shutdown=setTimeout(()=>server.kill('SIGKILL'),8000)
      try{await stopped}finally{clearTimeout(shutdown)}
    }
  }
}
