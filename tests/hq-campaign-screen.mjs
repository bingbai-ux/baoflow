// Runs inside the existing isolated creative screen check. Use the ordinary
// case page and its owner-bound action. Never request a second copy of it.
import {existsSync,writeFileSync} from 'node:fs'
import {resolve} from 'node:path'

function check(ok){
  if(!ok)throw Error('Campaign screen mismatch')
}

export async function checkCampaignScreen({page,role,base,dealId,withdraw}){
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

    for(const person of ['writer','independent','director']){
      stage='open '+person
      await role(person)
      const response=await page.goto(target)
      check(response?.status()===200&&page.url()===target)
      await page.locator('button[aria-controls="case-info"]').click()
      const summary=page.locator('details.deal-ledger > summary')
      check((await summary.textContent())?.trim()==='業務台帳を開く')
      await summary.click()
      await ledger.getByRole('navigation',{name:'案件の業務台帳'}).waitFor()
      if(person!=='director'){
        stage='withheld '+person
        // Check the delivered HTML including the serialized server payload.
        // Do not print the response or any of the surrounding account data.
        check(await page.locator('.impact-case').count()===0)
        check(!/集客と採算|金額の内訳を見る|grossProfitJpy|acquisitionJpy|contributionJpy|inGrossJpy|additionalJpy|costIssue/.test(await response.text()))
      }
    }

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

    const consult=async()=>{
      const [response]=await Promise.all([page.waitForResponse(r=>r.url()===target&&
        r.request().method()==='POST'&&!!r.request().headers()['next-action']),button.click()])
      check(response.status()===200&&page.url()===target)
    }
    stage='current breakdown'
    await consult()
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

    stage='escape and focus'
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'detached'})
    await page.waitForFunction(()=>document.activeElement?.matches('.deal-ledger .impact-action button'))
    stage='withdrawn'
    withdraw()
    await consult()
    await section.getByRole('heading',{name:'金額を確認できません',exact:true}).waitFor()
    check(await section.locator('dialog,button,dl,.impact-value,.impact-track').count()===0)
    check(!(await section.innerText()).includes('円'))
    await layout(section)
    await page.setViewportSize(desktop)
    stage='save captures'
    if(capture)files.forEach((path,index)=>writeFileSync(path,images[index],{flag:'wx',mode:0o600}))
  }catch(error){
    const line=error?.stack?.match(/hq-campaign-screen\.mjs:(\d+):\d+/)?.[1]??'?'
    console.error('Campaign screen stopped at '+stage+' line '+line)
    throw Error('Campaign screen verification failed')
  }
}
