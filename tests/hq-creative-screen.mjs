// Called only by the creative-candidate overlay. The assigned writer and the
// independent reviewer use their existing logins on the verified local stack.
// One private channel, one original receipt, zero credentials in the messages.
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createServer} from 'node:net'
import {execFileSync,spawn,spawnSync} from 'node:child_process'
import {chmodSync,existsSync,readFileSync,realpathSync} from 'node:fs'
import {resolve} from 'node:path'
import {setTimeout as pause} from 'node:timers/promises'
import {createInterface} from 'node:readline'
import {chromium} from '@playwright/test'
import {checkCampaignScreen} from './hq-campaign-screen.mjs'
import {issuerPath} from './hq-portal-issuer.mjs'
import {localRole,watchRendering} from './local/local-session.ts'

const base='http://127.0.0.1:3200'
const gate='http://127.0.0.1:56081'
const stop=message=>{throw Error(message)}
const root=realpathSync(process.cwd())
const next=resolve('node_modules/next/dist/bin/next')
async function sign(login){
  const user=await login()
  assert.ok(user?.actor)
  const {data,error}=await user.db.auth.getSession()
  assert.ok(!error&&data.session?.user.id===user.actor)
  return data.session
}
async function ready(child){
  for(let i=0;i<130;i++){
    if(child.exitCode!==null||child.signalCode)stop('Preview terminated')
    try{
      const response=await fetch(base+'/login',{redirect:'manual',signal:AbortSignal.timeout(2500)})
      await response.body?.cancel()
      if(response.status===200)return
    }catch{ /* loopback is not ready yet */ }
    await pause(200)
  }
  stop('Preview unavailable')
}

const tested=new WeakMap()

export function exerciseCreativeScreen(config,dealId,desk,reviewer,manager,sales){
  return screenCase(config,dealId,reviewer,manager,sales,desk,null)
}

// Leave the browser open while the rollback-only documents are retired.
// The ordinary lookup is already disabled by the roster. Only the verified
// transfer on the separate #9 connection can release the UI notification.
// This local bridge is not a deployed subscription or a production SLA.
export async function exerciseCampaignScreen(config,dealId,reviewer,manager,sales,read,change){
  const opened=Promise.withResolvers(),transfer=Promise.withResolvers()
  const observe=async()=>{
    change('transferred')
    opened.resolve()
    assert.equal(await transfer.promise,true)
  }
  const pending=screenCase(config,dealId,reviewer,manager,sales,null,{read,change,observe})
  config.cancel=async()=>{
    transfer.resolve(false)
    await pending.catch(()=>{}) // preserve the original fixture failure during cleanup
  }
  await Promise.race([opened.promise,pending.then(()=>stop('Expected open breakdown'))])
  config.withdraw=async()=>{
    assert.ok(!config.finished)
    transfer.resolve(true)
    await pending
    config.finished=true
    delete config.cancel
  }
}

async function screenCase(config,dealId,reviewer,manager,sales,desk,campaign){
  const {project,status,testEnv,outcome}=config
  const adopt=outcome==='adopted'
  assert.ok((adopt||outcome==='held')&&testEnv.DOCKER_CONTEXT==='colima-bao-phase1'&&
    testEnv.BAO_TEST_STACK==='isolated'&&status.API_URL===gate&&status.ANON_KEY&&
    /^bao-check-[0-9a-f]{12}$/.test(project)&&/^[a-f0-9-]{36}$/.test(dealId))
  assert.ok(!['.env','.env.local','.env.production','.env.production.local'].some(p=>existsSync(p)))
  assert.ok(campaign?tested.has(config)&&adopt:!existsSync('.next'))
  const git=(...args)=>execFileSync('git',args,{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim()
  assert.ok(root===git('rev-parse','--show-toplevel')&&git('log','-1','--format=%s')==='Ephemeral offline BAO review only'&&
    !git('diff','--name-only','HEAD')&&git('hash-object','src/app/(main)/deals/[id]/page.tsx')==='85bc887a2bca8be7e3fa64f0fade72e81d65bb48'&&
    git('hash-object','src/lib/growth/case-publication-panels.tsx')==='7258b42511b941b2b113a4f910322093e49565b9'&&
    git('hash-object','src/lib/growth/case-publications.ts')==='fd32558e224088e2ad4133a81ccbdbb72c63ed2f'&&
    git('hash-object','tests/growth-postgres.integration.mjs')==='a7f38a7f69301356351fb1c2460fd72c51a947cf')
  const runtime={
    BAO_TEST_PROJECT:project,BAO_TEST_REVIEW:'fixture',BAO_TEST_BUILT:'1',LOCAL_SUPABASE_URL:gate,
    NEXT_PUBLIC_APP_URL:base,NEXT_PUBLIC_SUPABASE_URL:gate,RESEND_API_KEY:'local-capture-only-no-provider-key',
  }
  const env={...testEnv,...runtime,NEXT_PUBLIC_SUPABASE_ANON_KEY:status.ANON_KEY,
    NODE_OPTIONS:'--require='+JSON.stringify(resolve('scripts/local-mailpit-fetch.cjs')),
    NEXT_TELEMETRY_DISABLED:'1',RESEND_API_BASE:'http://127.0.0.1:1/mail-fixture'}
  Object.assign(process.env,runtime)
  const path=issuerPath()
  assert.ok(!existsSync(path)&&Buffer.byteLength(path)<104)
  const users=new Map([['independent',await sign(reviewer)],['director',await sign(manager)],['writer',await sign(sales)]])
  const principal=users.get('independent').user.id
  assert.equal(new Set([...users.values()].map(x=>x.user.id)).size,3)
  const actors=[...users.values()].map(u=>u.user.id)
  const buildId=()=>readFileSync('.next/BUILD_ID','utf8').trim()
  if(campaign){
    // Reopen only the verified build from the preceding review. No session
    // or cached monetary result is carried over to the accounting lookup.
    assert.deepEqual(tested.get(config),{project,dealId,build:buildId(),actors})
    tested.delete(config)
  }else{
    const build=spawnSync(process.execPath,[next,'build'],{env,timeout:240000,encoding:'utf8',maxBuffer:8*1024*1024})
    if(build.status!==0){
      const issue=[build.stdout,build.stderr].join('\n').match(/(?:Type error|Module not found|SyntaxError|Error compiling|[A-Za-z0-9_-]+\.tsx?:\d+:\d+)/)
      console.error('Recheck build stopped',issue?.[0]??'see isolated type check')
      stop('Isolated build')
    }
    assert.ok(existsSync('.next/BUILD_ID'))
  }
  let writes=0,reads=0,interrupted=0,bad=0,denied=0
  const server=createServer(async socket=>{
    socket.setTimeout(25000,()=>socket.destroy())
    socket.on('error',()=>{bad++})
    const input=createInterface({input:socket})
    try{
      const line=await input[Symbol.asyncIterator]().next()
      assert.ok(!line.done&&line.value.length<=8192)
      const req=JSON.parse(line.value)
      assert.ok(req.dealId===dealId&&actors.includes(req.actor))
      // Both readers are mounted on the ledger. Supply no approval during
      // accounting or money during the review, even for a valid session.
      if((campaign&&req.command===null)||(!campaign&&req.command==='campaign')){
        socket.end(JSON.stringify({ok:true,value:{state:campaign?'blocked':'hidden'}})+'\n')
        return
      }
      if(campaign){
        assert.ok(req.command==='campaign')
        const value=await campaign.read(req.actor)
        if(req.actor===users.get('director').user.id)reads++
        else assert.equal(value.state,'hidden')
        socket.end(JSON.stringify({ok:true,value})+'\n')
        return
      }
      const login=await reviewer()
      let value={state:'blocked'}
      if(req.dealId!==dealId||req.actor!==principal||login?.actor!==principal){
        denied++
      }else if(req.command===null){
        reads++
        value=await desk().recheck(dealId)
      }else{
        const {stamp,version,review}=req.command
        writes++
        value=await desk().decideRevision(dealId,stamp,version,review)
        if(adopt&&writes===1&&value.state==='adopted'){
          // Suppress the acknowledgement only, after the real verdict.
          value={state:'unknown'}
          interrupted++
        }
      }
      socket.end(JSON.stringify({ok:true,value})+'\n')
    }catch(error){
      if(campaign){
        const origin=error?.stack?.match(/(?:growth-outcome-pg\.ts|hq-creative-screen\.mjs):\d+:\d+/)?.[0]
        console.error('Campaign read stopped',origin??'private lookup')
      }
      bad++
      socket.destroy()
    }finally{input.close()}
  })
  await new Promise((accept,reject)=>server.once('error',reject).listen(path,accept))
  let web,browser,stage='launch'
  try{
    chmodSync(path,0o600)
    web=spawn(process.execPath,[next,'start','--hostname','127.0.0.1','--port','3200'],{env,stdio:'ignore'})
    await ready(web)
    browser=await chromium.launch({headless:true})
    const context=await browser.newContext({viewport:{width:1280,height:948},locale:'ja-JP',reducedMotion:'reduce',serviceWorkers:'block'})
    const outside=[]
    await context.route('**/*',route=>{
      const url=new URL(route.request().url())
      if([base,gate].includes(url.origin))return route.continue()
      outside.push(url.protocol)
      return route.abort()
    })
    const page=await context.newPage()
    page.setDefaultTimeout(22500)
    const clean=watchRendering(page)
    const role=localRole(page,users)
    if(campaign){
      stage='campaign'
      await checkCampaignScreen({page,role,base,dealId,change:campaign.change,observe:campaign.observe})
      assert.deepEqual([reads,writes,bad,outside.length],[5,0,0,0])
      clean()
      console.log('PASS HQ campaign screen / same ledger reopened after hold, second connection closed assignment, open figures removed before navigation, no revival.')
      return
    }
    const section=page.locator('.creative-recheck')
    const target=base+'/deals/'+dealId+'?check=creative'
    const see=name=>section.getByRole('heading',{name,exact:true}).waitFor()
    const press=name=>section.getByRole('button',{name,exact:true}).click()
    const note=section.getByLabel('集客への申し送り')
    const screen=async name=>{
      await page.evaluate(()=>document.fonts.ready)
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
      const path=resolve(root,'creative-'+name+'.png')
      assert.ok(!existsSync(path))
      if(name==='active-wide'){
        await section.screenshot({path,animations:'disabled'})
        return
      }
      // The case shell has its own scroll area. A viewport capture keeps the
      // summary and its actual controls on screen without stitching hidden rows.
      if(name==='active-breakdown')await section.locator('details.review-values').evaluate(node=>
        node.scrollIntoView({block:'start',behavior:'instant'}))
      const visible=await section.locator('.review-values summary').evaluate(node=>{
        const r=node.getBoundingClientRect()
        return r.top>=0&&r.bottom<=innerHeight&&node.contains(document.elementFromPoint(r.left+8,r.top+8))
      })
      assert.ok(visible)
      await page.screenshot({path,animations:'disabled'})
    }
    for(const who of ['writer','director','independent']){
      stage='read '+who
      await role(who)
      const home=base+'/deals/'+dealId
      const response=await page.goto(home)
      assert.ok(response?.status()===200&&page.url()===home)
      assert.doesNotMatch(await response.text(),/最初に飲み物の量を確かめ|adoptedSeal|draftRevision|draftStamp/)
      await page.locator('button[aria-controls="case-info"]').click()
      const ledger=page.locator('details.deal-ledger')
      await ledger.locator(':scope > summary').click()
      const nav=ledger.getByRole('navigation',{name:'案件の業務台帳'})
      await nav.waitFor()
      const link=nav.getByRole('link',{name:'原稿の再審査',exact:true})
      if(who==='independent'){
        await link.waitFor()
        assert.equal(await link.count(),1)
        assert.equal(await link.getAttribute('href'),'/deals/'+dealId+'?check=creative')
        if(adopt)await nav.screenshot({path:resolve(root,'creative-entry.png'),animations:'disabled'})
        await link.click()
        await page.waitForURL(target)
      }else{
        assert.equal(await link.count(),0)
        const r=await page.goto(target)
        assert.ok(r?.status()===200&&page.url()===target)
        await see('審査の条件を確認できません')
        assert.equal(await section.locator('article,form,aside').count(),0)
      }
    }
    stage='active copy'
    await see('修正した原稿が届きました')
    assert.ok((await section.innerText()).includes('最初に飲み物の量を確かめ、数量別の見積を案内してください。'))
    assert.equal(await section.locator('aside li').count(),4)
    if(adopt)await screen('active-wide')
    await press('第2稿を審査する')
    await see('第2稿を審査')
    const checks=section.locator('form input[type=checkbox]')
    const scores=section.getByRole('combobox')
    const reason=adopt?'飲み物の量と数量別の見積について、修正を確認しました。':'素材の利用範囲をもう一度確認してください。'
    stage='review and edit'
    assert.equal(await checks.count(),5)
    assert.equal(await scores.count(),0)
    for(let i=0;i<(adopt?5:1);i++)await checks.nth(i).check()
    assert.equal(await scores.count(),adopt?5:0)
    if(adopt)for(const score of await scores.all())await score.selectOption('4')
    await note.fill(reason)
    const review=()=>press(adopt?'確認結果を集客に戻す':'保留する')
    await review()
    await see('審査結果の確認')
    await press('審査を見直す')
    await see('第2稿を審査')
    stage='input retention'
    assert.equal(await note.inputValue(),reason)
    assert.equal(await section.locator('form input[type=checkbox]:checked').count(),adopt?5:1)
    if(adopt){
      assert.deepEqual(await scores.evaluateAll(rows=>rows.map(row=>row.value)),['4','4','4','4','4'])
      await scores.nth(3).selectOption('5')
    }
    await page.setViewportSize({width:390,height:844})
    await review()
    await see('審査結果の確認')
    stage='breakdown'
    const title=await section.locator('#creative-status').boundingBox()
    assert.ok(title&&title.y>0&&title.y<400)
    const details=section.locator('.review-values')
    const summary=details.locator('summary')
    assert.equal((await summary.textContent()).replace(/\s/g,''),adopt?'必須確認5/5件評価入力5/5件内訳':'必須確認1/5件評価入力0/5件内訳')
    if(adopt)await screen('active-mobile')
    await summary.click()
    assert.equal(await details.locator('dl>div').count(),10)
    assert.deepEqual((await details.locator('dd').allTextContents()).slice(5),
      adopt?['4 / 5','4 / 5','4 / 5','5 / 5','4 / 5']:Array(5).fill('未評価'))
    if(adopt)await screen('active-breakdown')
    stage='decide once'
    await summary.click()
    await press(adopt?'第2稿を社内で採用':'保留を記録する')
    if(adopt){
      await see('記録の結果を確認してください')
      assert.equal(await section.locator('form,article').count(),0)
      await press('元の受付を確認')
    }
    const latest=adopt?'第2稿を社内で採用しました':'第2稿を保留にしました'
    await see(latest)
    assert.equal(await section.locator('aside li').count(),5)
    assert.equal(await section.locator('form,article').count(),0)
    stage='reopen'
    await page.reload()
    await see(latest)
    assert.equal(await section.locator('button').count(),0)
    assert.ok(reads>=5&&denied>=1)
    assert.deepEqual([writes,interrupted,bad,outside.length],[1,Number(adopt),0,0])
    clean()
    console.log('PASS HQ creative screen / three logins, ledger link for assigned reviewer only, returned copy, retained review, private outcome '+outcome+', no distribution.')
    if(adopt)tested.set(config,{project,dealId,build:buildId(),actors})
    return outcome
  }catch(error){
    const line=error?.stack?.match(/hq-creative-screen\.mjs:(\d+):\d+/)?.[1]??'?'
    console.error('Creative browser stopped at '+stage+' line '+line+' / '+(error?.name==='TimeoutError'?'pending':error?.name==='AssertionError'?'assertion':'runtime'))
    throw Error('Creative screen verification failed')
  }finally{
    await browser?.close()
    if(web&&web.exitCode===null&&!web.signalCode){
      const exited=once(web,'exit')
      web.kill('SIGTERM')
      await exited
    }
    await new Promise(resolve=>server.close(resolve))
  }
}
