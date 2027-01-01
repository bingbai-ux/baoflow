// Runs inside the existing isolated creative screen check. Use the ordinary
// case page and the owner-bound action, including a real history return.
import {existsSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'

function check(ok){
  if(!ok)throw Error('Campaign screen mismatch')
}

export async function checkCampaignScreen({page,role,base,dealId,change,observe}){
  let stage='scope'
  try{
    check(base==='http://127.0.0.1:3200'&&/^[0-9a-f-]{36}$/.test(dealId))
    const target=base+'/deals/'+dealId
    const ledger=page.locator('details.deal-ledger')
    const section=ledger.locator('.impact-case')
    const button=section.getByRole('button',{name:'金額の内訳を見る',exact:true})
    const dialog=section.getByRole('dialog',{name:'金額の内訳',exact:true})
    const desktop={width:1280,height:948}
    const files=['wide','mobile','breakdown'].map(name=>resolve(process.cwd(),'campaign-'+name+'.png'))
    const capture=files.every(path=>!existsSync(path))
    check(capture||files.every(path=>existsSync(path)))
    const images=[]
    await page.setViewportSize(desktop)

    const summary=ledger.locator(':scope > summary')
    const privateFigures=/集客と採算|金額の内訳を見る|grossProfitJpy|acquisitionJpy|contributionJpy|inGrossJpy|additionalJpy|costIssue/
    // The server action is a streamed fetch. Read its clone in the same
    // browser, returning only the disclosure check, never the response body.
    await page.addInitScript(({target,pattern})=>{
      const fetchOriginal=window.fetch.bind(window)
      const forbidden=new RegExp(pattern)
      window.fetch=(input,init)=>{
        const url=new URL(input instanceof Request?input.url:input,location.href)
        const pending=fetchOriginal(input,init)
        const headers=new Headers(init?.headers??(input instanceof Request?input.headers:undefined))
        if(url.href===target&&headers.has('next-action')){
          window.caseRead=pending.then(async response=>{
            const text=await response.clone().text()
            return text.length>0?forbidden.test(text):null
          })
        }
        return pending
      }
    },{target,pattern:privateFigures.source})
    const consult=async(run=()=>button.click())=>{
      await page.evaluate(()=>{window.caseRead=null})
      const [response]=await Promise.all([page.waitForResponse(r=>r.url()===target&&
        r.request().method()==='POST'&&!!r.request().headers()['next-action']),run()])
      check(response.status()===200&&page.url()===target)
      const financial=await page.evaluate(()=>window.caseRead)
      check(typeof financial==='boolean')
      return financial
    }
    const reopen=()=>consult(()=>summary.click())
    for(const person of ['writer','independent','director']){
      stage='open '+person
      await role(person)
      const response=await page.goto(target)
      check(response?.status()===200&&page.url()===target)
      await page.locator('button[aria-controls="case-info"]').click()
      check((await summary.textContent())?.trim()==='業務台帳を開く')
      // This includes the prefetched server component data, even for
      // the assigned manager. Amounts belong to the open ledger only.
      check(!privateFigures.test(await response.text()))
      const result=await reopen()
      await ledger.getByRole('navigation',{name:'案件の業務台帳'}).waitFor()
      if(person!=='director'){
        stage='withheld '+person
        // Check the delivered HTML including the serialized server payload.
        // Do not print the response or any of the surrounding account data.
        check(await page.locator('.impact-case').count()===0)
        check(!result)
      }
    }

    stage='missing statement and re-open'
    await section.getByRole('heading',{name:'金額を確認できません',exact:true}).waitFor()
    check(await section.locator('dialog,button,dl,.impact-value,.impact-track').count()===0)
    check(!(await section.innerText()).includes('円'))
    await summary.click()
    await section.waitFor({state:'detached'})
    change('available')
    check(await reopen())
    const layout=async node=>{
      await page.evaluate(()=>document.fonts.ready)
      check(await node.evaluate(element=>{
        const box=element.getBoundingClientRect()
        return document.documentElement.scrollWidth<=innerWidth&&box.left>=0&&box.right<=innerWidth+1&&
          box.width>0&&box.height>0&&element.scrollWidth<=element.clientWidth+1
      }))
    }
    const visible=async node=>check(await node.evaluate(element=>{
      const r=element.getBoundingClientRect()
      return r.top>=0&&r.bottom<=innerHeight&&element.contains(document.elementFromPoint(
        r.left+r.width/2,r.top+r.height/2))
    }))
    const heading=section.getByRole('heading',{name:'集客と採算',exact:true})
    const frame=async()=>{
      await section.evaluate(element=>element.scrollIntoView({block:'center',behavior:'instant'}))
      await layout(section)
      await visible(heading)
      await visible(button)
    }
    stage='matched amounts'
    await heading.waitFor()
    check((await section.locator('.impact-period').innerText()).includes('照合済み'))
    check((await section.locator('.impact-metrics dd').last().textContent())==='2,533円')
    check((await section.locator('.impact-value').textContent())==='508円')
    check((await section.locator('.impact-formula b').allTextContents()).join('/')==='733円/225円')
    check(await section.locator('.impact-track').count()===1)
    stage='wide'
    await frame()
    if(capture)images.push(await section.screenshot({animations:'disabled'}))
    stage='mobile'
    await page.setViewportSize({width:390,height:844})
    await frame()
    if(capture)images.push(await page.screenshot({animations:'disabled'}))

    stage='current breakdown'
    check(await consult())
    await dialog.waitFor()
    const rows=await dialog.locator('.impact-lines dl>div').evaluateAll(nodes=>nodes.map(node=>[
      [...node.querySelector('dt').childNodes].filter(n=>n.nodeType===Node.TEXT_NODE).map(n=>n.textContent).join(''),
      node.querySelector('dd')?.textContent,node.querySelector('dt small')?.textContent,
    ]))
    for(const [name,amount] of [['売上（税別）','2,533円'],['原価','−1,800円'],['粗利','733円'],
      ['追加の広告費','−120円'],['追加の制作費','−105円'],['追加の紹介料','0円'],['集客費を引いた粗利','508円']]){
      const matched=rows.filter(([title])=>title===name)
      check(matched.length===1&&matched[0][1]===amount)
      if(name==='追加の紹介料')check(matched[0][2]==='原価に含む分 0円')
    }
    const detail=(await dialog.innerText()).replace(/\s/g,'')
    check(detail.includes('作業時間18分')&&detail.includes('この案件の成約日')&&
      detail.includes('合計225円')&&detail.includes('未確認'))
    stage='mobile breakdown'
    await layout(dialog)
    await visible(dialog.getByRole('button',{name:'金額の内訳を閉じる'}))
    if(capture)images.push(await page.screenshot({animations:'disabled'}))

    stage='transfer with open breakdown'
    await observe()
    check(await dialog.isVisible()&&await section.count()===1&&!await page.evaluate(()=>document.hidden))
    // The fixture host receives only a revocation, without an identifier
    // or any numbers. Opening the ledger again still requires a server read.
    await page.evaluate(()=>window.dispatchEvent(new Event('bao:campaign-invalidated')))
    check(await section.count()===0&&await dialog.count()===0)
    stage='page restored after transfer'
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})))
    check(await section.count()===0&&await dialog.count()===0)
    const resumed=await consult(()=>page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))))
    check(!resumed&&await section.count()===0)
    stage='browser back and re-entry'
    await page.goto('about:blank')
    const back=await page.goBack()
    check(page.url()===target&&(!back||!privateFigures.test(await back.text())))
    const info=page.locator('button[aria-controls="case-info"]')
    await info.waitFor()
    if(await info.getAttribute('aria-expanded')!=='true')await info.click()
    if(await ledger.evaluate(node=>node.open))await summary.click()
    check(!await reopen())
    check(await section.count()===0&&await dialog.count()===0)
    await page.setViewportSize(desktop)
    stage='save captures'
    if(capture)files.forEach((path,index)=>writeFileSync(path,images[index],{flag:'wx',mode:0o600}))
  }catch(error){
    const line=error?.stack?.match(/hq-campaign-screen\.mjs:(\d+):\d+/)?.[1]??'?'
    console.error('Campaign screen stopped at '+stage+' line '+line)
    throw Error('Campaign screen verification failed')
  }
}
