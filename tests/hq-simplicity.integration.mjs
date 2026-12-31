// Local reviewer exercise only. Count the default route and an intentional
// back-and-correct route separately. No claims about human speed or error rates.
import assert from 'node:assert/strict'
import {readFile,realpath} from 'node:fs/promises'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {chromium} from 'playwright'
import preview from './previews/preview.ts'

const percentile=(a,p)=>[...a].sort((x,y)=>x-y)[Math.ceil(a.length*p)-1]
test('repeat the local review and quantity correction without optional disclosure',async t=>{
  const {BAO_HQ_PREVIEW_HTML:file,BAO_TEST_STACK:stack}=process.env
  assert.ok(file&&file.endsWith('.html')&&stack==='isolated','Use the matching offline sample in a review snapshot')
  const path=await realpath(file)
  assert.ok((await readFile(path,'utf8'))===await preview.previewHtml('handoff'),'Unexpected file')
  const url=pathToFileURL(path).href
  const browser=await chromium.launch({channel:'chrome',headless:true,args:[
    '--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND',
  ]})
  t.after(()=>browser.close())
  const errors=[]
  for(const width of [390,1280]){
    const phone=width===390
    const batches={direct:[],corrected:[]}
    let denied=0
    for(let i=0;i<20;i++){
      const context=await browser.newContext({offline:true,serviceWorkers:'block',viewport:{width,height:phone?844:900},
        hasTouch:phone,isMobile:phone,reducedMotion:phone?'reduce':'no-preference'})
      await context.route('**/*',route=>{
        if(route.request().url()===url)return route.continue()
        errors.push('external request')
        return route.abort()
      })
      const page=await context.newPage()
      page.on('pageerror',e=>errors.push(e.name))
      page.on('console',e=>{if(e.type()==='error')errors.push('console error')})
      context.on('page',()=>errors.push('unexpected page'))
      page.setDefaultTimeout(8000)
      await page.addInitScript(()=>{
        window.reviewActions=[]
        for(const kind of ['click','input'])document.addEventListener(kind,()=>{
          window.reviewActions.push({kind,at:performance.now()})
        },{capture:true})
      })
      const heading=name=>page.getByRole('heading',{name,exact:true}).waitFor()
      const click=async name=>{
        const target=page.getByRole('button',{name,exact:typeof name==='string'})
        if(phone)await target.tap()
        else await target.click()
      }
      const total=()=>page.locator('.co-total strong').innerText()
      await page.goto(url)
      // One new browser context per pair. The confirmation history intentionally
      // survives a reload. Alternate the direct and corrected paths.
      for(const edit of [i%2===1,i%2===0]){
        await page.reload()
        await heading('紙カップ 350ml')
        await click('別の審査済み見本で数量を選ぶ')
        assert.equal(await page.getByRole('textbox',{name:/全拠点/}).inputValue(),'')
        await click(/^100個/)
        await click('カートに入れる')
        await heading('カート')
        assert.equal(await total(),'¥2,787')
        await click('注文内容を確認')
        await heading('注文内容の確認')
        if(edit){
          await click('カートに戻る')
          await click('数量変更')
          await click(/^5,000個/)
          await click('変更を反映')
          await heading('カート')
          assert.equal(await page.locator('.co-item').count(),1)
          assert.equal(await total(),'¥132,000')
          await click('注文内容を確認')
          await heading('注文内容の確認')
        }
        assert.equal(await total(),edit?'¥132,000':'¥2,787')
        await click('確認を完了')
        await heading('注文内容を確認しました')
        const observed=await page.evaluate(()=>({
          elapsed:Math.round(performance.now()-window.reviewActions[0].at),
          clicks:window.reviewActions.filter(a=>a.kind==='click').length,
          inputs:window.reviewActions.filter(a=>a.kind==='input').length,
          overflow:document.documentElement.scrollWidth-innerWidth,
        }))
        assert.equal(observed.clicks,edit?10:5)
        assert.equal(observed.inputs,0)
        assert.ok(observed.overflow<=1)
        assert.deepEqual(errors,[])
        batches[edit?'corrected':'direct'].push(observed.elapsed)
      }
      // A repeat of the first quantity by this same reviewer must be stopped.
      await page.reload()
      await heading('紙カップ 350ml')
      await click('別の審査済み見本で数量を選ぶ')
      await click(/^100個/)
      await click('カートに入れる')
      await click('注文内容を確認')
      await click('確認を完了')
      await page.getByRole('alert').filter({hasText:'この内容は確認済みです'}).waitFor()
      assert.ok(await page.getByRole('button',{name:'確認を完了',exact:true}).isDisabled())
      assert.deepEqual(errors,[])
      denied++
      await context.close()
    }
    assert.equal(denied,20)
    console.log('Blocked duplicate reviews',width,denied)
    for(const [name,times] of Object.entries(batches)){
      assert.equal(times.length,20)
      console.log('Automated review',width,name,'n',times.length,'p50',percentile(times,.5),'p95',percentile(times,.95))
    }
  }
})
