import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildSync } from 'esbuild'
import { chromium } from '@playwright/test'
import type { CampaignSummaryView } from '../src/components/growth/campaign-summary'

type Matched=Extract<CampaignSummaryView,{state:'matched'}>
const from='2027-01-02',through='2027-01-04'
const current:Matched={
  state:'matched',period:{from,through},attribution:{basis:'signed',medium:'web',wonOn:'2027-01-03'},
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
test('案件別の採算は照会中に古い金額を隠し、内訳と本体を同じ照合結果に切り替える',async()=>{
  const bundle=buildSync({bundle:true,write:false,jsx:'automatic',outdir:'memory',stdin:{
    resolveDir:process.cwd(),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client'
      import {flushSync} from 'react-dom'
      import {CampaignSummary} from './src/components/growth/campaign-summary'
      const root=createRoot(document.querySelector('#case'))
      const lookup=()=>new Promise((resolve,reject)=>{
        window.addEventListener('answer',e=>e.detail==='error'?reject(Error()):resolve(e.detail),{once:true})
      })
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
  }finally{await browser.close()}
})
