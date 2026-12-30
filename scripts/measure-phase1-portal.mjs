import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {checkedTarget} from './local-supabase-target.cjs'

// Synthetic browser timings only. Never persist response bodies or session values.
export async function measurePortal({env,staff,buyer,firstClient,sql,origin,rounds,report,percentiles,browser,zones,observe,frame}){
  checkedTarget(env)
  if(env.NEXT_PUBLIC_APP_URL!==origin||origin!=='http://127.0.0.1:3200')throw Error('Unexpected portal host')
  for(const id of [firstClient,staff.id])assert.match(id,/^[0-9a-f-]{36}$/)
  const seed=readFileSync('tests/fixtures/phase1-portal-load.sql','utf8')
  assert.equal(sql(seed.replaceAll('__CLIENT__',firstClient).replaceAll('__ACTOR__',staff.id)),'1001|100')
  const summaries=await buyer.client.rpc('phase1_customer_documents',{p_active_only:true})
  assert.ok(!summaries.error&&summaries.data.length===100)
  assert.ok(summaries.data.every(d=>d.company_id===firstClient&&d.stage==='hold'))
  report('portalPlan',{cases:100,active:100,superseded:901,incomplete:1,rounds})
  for(const [cohort,width,height] of zones){
    const timings=[]
    for(let i=0;i<rounds;i++){
      const context=await browser.newContext({locale:'ja-JP',viewport:{width,height},serviceWorkers:'block'})
      try{
        const page=await observe(context,cohort,buyer.session)
        async function visit(path,expected){
          const r=await page.goto(origin+path,{waitUntil:'commit'})
          assert.equal(r?.status(),200)
          assert.equal(page.url(),origin+path)
          await page.waitForFunction(key=>document.querySelector(key)?.getBoundingClientRect().height>0,expected)
          const first=await frame(page)
          await page.waitForLoadState('load')
          const load=await frame(page)
          // Next uses role=alert in its route-announcer shadow root for
          // every navigation. It is not an error reported by the application.
          assert.equal(await page.locator('[role=alert]:not(#__next-route-announcer__)').count(),0)
          const {bytes,wire,ttfb}=await page.evaluate(()=>{
            const n=performance.getEntriesByType('navigation')[0]
            return {bytes:n.decodedBodySize,wire:n.encodedBodySize,ttfb:n.responseStart}
          })
          assert.ok(bytes>0&&wire>0&&ttfb>0)
          return {first,load,ttfb,kb:bytes/1024,wireKb:wire/1024}
        }
        const portal=await visit('/portal','nav[aria-label="お客様の表示"] button')
        const progress=page.getByRole('button',{name:/^案件の進捗 \(100\)/})
        await progress.focus()
        const t=await page.evaluate(()=>performance.now())
        await progress.press('Enter')
        await page.waitForFunction(()=>document.querySelectorAll('#customer-deals>li').length===100)
        const openCases=(await frame(page))-t
        assert.ok(await page.evaluate(()=>!document.body.innerText.includes('試験カフェ 02')&&
          !document.body.innerText.includes('PAPER-006')&&!document.body.innerText.includes('INTERNAL-TEST')&&
          document.documentElement.scrollWidth<=innerWidth+1))
        const documents=await visit('/portal/documents','input[placeholder="案件・帳票番号で検索"]')
        const target=page.getByRole('searchbox',{name:'案件・帳票番号で検索'})
        assert.equal(await page.locator('article').count(),30)
        assert.equal(await page.getByText('見積を確認して回答',{exact:false}).count(),0)
        assert.equal(await page.getByText(/番号未確認/).count(),1)
        await target.focus()
        const start=await page.evaluate(()=>performance.now())
        await target.fill('CHECK-1000')
        await page.waitForFunction(()=>document.querySelectorAll('article').length===1&&document.querySelector('article').textContent.includes('CHECK-1000'))
        const filter=(await frame(page))-start
        assert.ok(await page.evaluate(()=>document.querySelector('article').textContent.includes('旧版')&&document.documentElement.scrollWidth<=innerWidth+1))
        timings.push({portal,documents,actions:{openCases,filter}})
      }finally{await context.close()}
    }
    for(const label of ['portal','documents','actions']){
      report('portalTiming',{cohort,label,...Object.fromEntries(Object.keys(timings[0][label]).map(field=>
        [field,percentiles(timings.map(row=>row[label][field]))]))})
    }
  }
}
