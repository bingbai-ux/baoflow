import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSync } from 'esbuild'
import { chromium } from '@playwright/test'
import type { CampaignSummaryView } from '../src/components/growth/campaign-summary'

type Matched=Extract<CampaignSummaryView,{state:'matched'}>&{displayForMs:number}
const from='2027-01-02',through='2027-01-04'
const current:Matched={
  state:'matched',displayForMs:60_000,period:{from,through},attribution:{basis:'signed',medium:'web',wonOn:'2027-01-03'},
  measurement:{executedOn:from,observedOn:through,impressions:28,clicks:2,visits:2,discussions:0},
  actual:{bookedJpy:2533,returnedNetJpy:118,caseMinutes:30,grossProfitJpy:733,acquisitionJpy:172,contributionJpy:561},
  estimate:null,costs:{media:{additionalJpy:100,inGrossJpy:0},production:{additionalJpy:12,inGrossJpy:8},
    referral:{additionalJpy:60,inGrossJpy:0}},
}
const corrected:Matched={...current,actual:{...current.actual,acquisitionJpy:124,contributionJpy:609},
  costs:{...current.costs,production:{additionalJpy:0,inGrossJpy:8},referral:{additionalJpy:0,inGrossJpy:60},
    appointment:{additionalJpy:20,inGrossJpy:0},closing:{additionalJpy:4,inGrossJpy:0}}}

// Mount only the component and its existing dialog. No dev server, account
// or API. Keep each read pending until we have inspected the intervening DOM.
test('案件別の採算は照会中に古い金額を隠し、内訳と本体を同じ照合結果に切り替える',async t=>{
  const bundle=buildSync({bundle:true,write:false,jsx:'automatic',outdir:'memory',stdin:{
    resolveDir:process.cwd(),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client'
      import {flushSync} from 'react-dom'
      import {CampaignLedger,CampaignSummary} from './src/components/growth/campaign-summary'
      const root=createRoot(document.querySelector('#case'))
      const lookup=()=>new Promise((resolve,reject)=>{
        window.addEventListener('answer',e=>e.detail==='error'?reject(Error()):resolve(e.detail),{once:true})
      })
      let reads=0
      const read=()=>new Promise(resolve=>{
        const n=++reads
        document.body.dataset.reads=String(n)
        window.addEventListener('reply-'+n,e=>resolve(e.detail),{once:true})
      })
      window.addEventListener('ledger',e=>flushSync(()=>root.render(
        <div id="case-info"><details open><summary>案件情報</summary><CampaignLedger lookupAction={e.detail==='switch'?()=>read():read}/></details></div>
      )))
      window.addEventListener('display',e=>flushSync(()=>root.render(
        <CampaignSummary initial={e.detail} lookupAction={lookup}/>
      )))
    `,
  }})
  const browser=await chromium.launch({channel:'chrome',args:['--disable-background-networking']})
  try{
    const page=await browser.newPage()
    page.setDefaultTimeout(3000)
    await page.route('**/*',route=>route.abort())
    await page.setContent('<div id="case"></div>')
    for(const file of bundle.outputFiles){
      if(file.path.endsWith('.css'))await page.addStyleTag({content:file.text})
      if(file.path.endsWith('.js'))await page.addScriptTag({content:file.text})
    }
    const send=(name:string,detail:unknown)=>page.evaluate(({name,detail})=>{
      window.dispatchEvent(new CustomEvent(name,{detail}))
    },{name,detail})
    const display=(view:CampaignSummaryView)=>send('display',view)
    const section=page.locator('#case'),dialog=page.getByRole('dialog')
    const button=page.getByRole('button',{name:'金額の内訳を見る'})
    const pending=async()=>{
      await button.click()
      await page.getByText('最新の金額を確認しています').waitFor()
      assert.doesNotMatch(await section.innerText(),/円|照合済み/)
    }
    await display({state:'hidden'})
    assert.equal(await section.innerHTML(),'')
    await display({state:'hold'})
    assert.match(await section.innerText(),/金額を確認できません/)
    assert.doesNotMatch(await section.innerText(),/円|未計測/)
    await display({...current,actual:{...current.actual,bookedJpy:null}})
    assert.doesNotMatch(await section.innerText(),/円|照合済み/)
    await display(current)
    assert.match(await section.innerText(),/2027年1月2日〜2027年1月4日/)
    assert.deepEqual(await section.locator('.impact-metrics dd').allTextContents(),['2回','0件','2,533円'])
    assert.equal(await section.locator('.impact-track').count(),1)
    await pending()
    await send('answer',corrected)
    await dialog.waitFor()
    assert.equal(await section.locator('.impact-value').textContent(),'609円')
    assert.deepEqual(await dialog.locator('dd').allTextContents(),
      ['2,533円','−1,800円','733円','−100円','0円','0円','−20円','−4円','609円'])
    const text=await dialog.innerText()
    assert.match(text,/返品 118円 を反映済み/)
    assert.match(text,/成約日\s*2027年1月3日/)
    assert.match(text,/原価に含む分 60円/)
    assert.match(text,/合計 124円/)
    assert.doesNotMatch(text,/561円|−0円/)
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    for(const result of [{state:'hidden'},{state:'hold'},'error'] as const){
      await display(current)
      await pending()
      await send('answer',result)
      await section.locator('[aria-busy=true]').waitFor({state:'detached'})
      assert.doesNotMatch(await section.innerText(),/円|照合済み/)
      if(typeof result!=='string'&&result.state==='hidden')assert.equal(await section.innerHTML(),'')
    }
    for(const grossProfitJpy of [0,-50,100]){
      await display({...current,actual:{...current.actual,grossProfitJpy,contributionJpy:grossProfitJpy-172}})
      assert.equal(await section.locator('.impact-track').count(),0)
      assert.equal(await section.locator('.impact-value').textContent(),'−'+(172-grossProfitJpy)+'円')
    }
    await send('display',{...current,measurement:{...current.measurement,visits:null}})
    assert.equal(await section.locator('.impact-metrics dd').first().textContent(),'未計測')
    await pending()
    await display({state:'hidden'})
    await send('answer',corrected)
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())))
    assert.equal(await section.innerHTML(),'')

    await t.test('開いたままの任命失効で内訳と金額を消し、再入場後も前の照会応答を使わない',async()=>{
      const heading=section.locator('summary')
      const reads=()=>page.locator('body').getAttribute('data-reads')
      const reopen=async()=>{await heading.click();await heading.click()}
      const reply=async(n:number,data:CampaignSummaryView)=>{
        await send('reply-'+n,data)
        await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>resolve())))
      }
      const invalidate=async()=>{
        // Even a fabricated payload can only hide the section. Removal must
        // be synchronous, including the modal rendered inside the ledger.
        const absent=await page.evaluate(detail=>{
          window.dispatchEvent(new CustomEvent('bao:campaign-invalidated',{detail}))
          return !document.querySelector('.impact-case,dialog')&&document.querySelector('details')?.open
        },corrected)
        assert.equal(absent,true)
      }
      await send('ledger',null)
      await heading.waitFor()
      assert.equal(await reads(),'1')
      await invalidate()
      await send('pageshow',null)
      assert.equal(await reads(),'1')
      await reopen()
      assert.equal(await reads(),'2')
      await reply(1,corrected)
      assert.equal(await section.locator('.impact-case').count(),0)
      await reply(2,current)
      await pending()
      await reply(3,corrected)
      await dialog.waitFor()
      assert.equal(await section.locator('.impact-value').textContent(),'609円')
      await invalidate()
      assert.equal(await reads(),'3')
      await reopen()
      await reply(4,current)
      await pending()
      await invalidate()
      await reopen()
      await reply(6,current)
      await button.waitFor()
      await reply(5,corrected)
      assert.equal(await dialog.count(),0)
      assert.equal(await section.locator('.impact-value').textContent(),'561円')
      await send('pagehide',null)
      assert.equal(await section.locator('.impact-case').count(),0)
      await send('pageshow',null)
      assert.equal(await reads(),'7')
      await reply(7,{state:'hidden'})
      assert.equal(await section.locator('.impact-case').count(),0)
    })
    await t.test('閲覧期限は照会待ちを含み、内訳でも延長しない。失効と案件切替後に旧応答は戻らない',async()=>{
      // Simulate elapsed time in this isolated page only.
      await page.clock.install({time:'2027-01-02T01:00:00Z'})
      await page.clock.pauseAt('2027-01-02T01:01:00Z')
      const reads=async()=>Number(await page.locator('body').getAttribute('data-reads'))
      const enter=async()=>{
        const id=await reads()+1
        await send('pagehide',null)
        await send('pageshow',null)
        assert.equal(await reads(),id)
        return id
      }
      const absent=async()=>{
        assert.equal(await page.locator('.impact-case,dialog').count(),0)
        assert.doesNotMatch(await section.innerText(),/円|照合済み/)
      }
      const details=async()=>{
        await button.evaluate(node=>(node as HTMLButtonElement).click())
        return reads()
      }
      const start=await enter()
      await page.clock.runFor(300)
      await send('reply-'+start,{...current,displayForMs:1000})
      await button.waitFor()
      const detail=await details()
      await send('reply-'+detail,corrected)
      await dialog.waitFor()
      await page.clock.runFor(699)
      assert.equal(await section.locator('.impact-value').textContent(),'609円')
      await page.clock.runFor(1)
      await absent()
      await send('pageshow',null)
      assert.equal(await reads(),detail)

      await send('reply-'+await enter(),current)
      await button.waitFor()
      const shorter=await details()
      await page.clock.runFor(40)
      await send('reply-'+shorter,{...corrected,displayForMs:100})
      await dialog.waitFor()
      await page.clock.runFor(60)
      await absent()

      await send('reply-'+await enter(),{...current,displayForMs:100})
      await button.waitFor()
      const late=await details()
      await page.clock.runFor(100)
      await absent()
      await send('reply-'+late,corrected)
      await absent()
      assert.equal(await reads(),late)

      const previous=await enter()
      await send('ledger','switch')
      assert.equal(await reads(),previous+1)
      await send('reply-'+previous,corrected)
      await absent()
      await page.clock.runFor(100)
      await send('reply-'+(previous+1),{...current,displayForMs:100})
      await absent()
      for(const displayForMs of [undefined,0,2_147_483_648]){
        await send('reply-'+await enter(),{...current,displayForMs})
        await absent()
      }
      await send('ledger',null)
      const original=await reads()
      await send('reply-'+original,current)
      await button.waitFor()
      await send('ledger','switch')
      await absent()
      await send('ledger',null)
      assert.equal(await reads(),original+2)
      await send('reply-'+(original+1),corrected)
      await absent()
      await send('reply-'+(original+2),current)
      await button.waitFor()
    })
  }finally{await browser.close()}
})
