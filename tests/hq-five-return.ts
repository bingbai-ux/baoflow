import {expect,type Locator,type Page} from '@playwright/test'
import type {DeliveryPlan,StaffOrder} from '../src/lib/fulfillment/model'
import {measureTask,observeDesk} from './hq-five-counts'
import {visitStaffShipment} from './hq-five-delivery'
import {limitDesk} from './hq-five-login'
import {matchesShipmentSet,withShipmentViewport} from './hq-five-shipment'
import {watchRendering} from './local/local-session'

const origin='http://127.0.0.1:3200'
const list='/logistics/shipments'
const result=/保存結果は未確認|運営の配送担当に確認|元の受付は未確認|再入力は保留中/
const progress=(tab:Page)=>tab.getByRole('region',{name:'担当便の進み方',exact:true})

async function checkReport(view:Locator,reference:string|undefined){
  const page=view.page()
  const history=view.locator('details').filter({has:page.locator('summary').filter({hasText:'確認した実績'})})
  await history.locator('summary').click()
  if(!reference){
    await expect(history.locator('ol')).toBeVisible()
    await expect(history.locator('li').filter({hasText:' ／ 中国物流拠点で受領'})).toHaveCount(0)
    return
  }
  const report=history.locator('li').filter({has:page.getByText(reference,{exact:true})})
  await expect(report).toBeVisible()
  await expect(report).toContainText(' ／ 中国物流拠点で受領')
}

// Observe the limits of the current route. A known case and reference are
// test oracles, never evidence of a handoff to staff or authority to resume.
export async function observeDeliveryHold(page:Page,role:(name:string,destination:Page)=>Promise<void>,
  initial:StaffOrder,company:string,planned:readonly DeliveryPlan[],current:()=>Promise<StaffOrder>,saved:boolean){
  const browser=page.context().browser()
  if(!browser)throw Error('独立した確認画面が必要です')
  let stage='確認先の隔離'
  const desk=await browser.newContext({viewport:{width:1280,height:900},serviceWorkers:'block'})
  try{
    await limitDesk(desk)
    stage='初便検収と第2便の元実績'
    const before=await current()
    expect(before).toMatchObject({id:initial.id,deal_id:initial.deal_id,spec_revision:initial.spec_revision,
      quantity:100,unit:'個',approved:100,reserved:60,qc_current:true,deal_status:'in_production'})
    if(!matchesShipmentSet(before.plans,'split'))throw Error()
    expect(before.plans.map(p=>[p.id,p.shipping_ref,p.accepted])).toEqual(
      planned.map((p,i)=>[p.id,p.shipping_ref,i===0?20:0]))
    const target=before.plans[1]
    const records=target.reports.filter(r=>r.kind==='china_received')
    const reference=records[0]?.reference
    if(typeof saved!=='boolean'||records.length!==(saved?1:0)||target.reports.some(r=>r.kind==='export_cleared'))throw Error()
    if(saved&&(!reference||!/^REF-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(reference)||
      before.plans.some(p=>p!==target&&p.reports.some(r=>r.reference===reference))))throw Error()
    const held=async()=>{
      const view=progress(page)
      await expect(page).toHaveURL(origin+list+'/'+initial.id+'?plan='+planned[0].id)
      await expect(view.getByLabel('便を選択')).toHaveValue(target.id)
      await expect(view.getByLabel('便を選択')).toBeDisabled()
      await expect(view.getByRole('alert')).toContainText('元の受付は未確認です。再入力は保留中です。運営の配送担当に確認してください。')
      await expect(view.locator('form :enabled')).toHaveCount(0)
    }
    stage='照会前の輸出担当の保留'
    await held()

    const tab=await desk.newPage()
    const check=watchRendering(tab)
    await observeDesk(tab)
    stage='営業の通常ログインと案件一覧'
    await role('staff',tab)
    await expect(tab.getByRole('table',{name:'案件一覧',exact:true})).not.toContainText(result)
    stage='営業本人の案件・発注・第2便'
    const {panel,finish,defaultPlan}=await visitStaffShipment(tab,before,company,1,'review')
    const position=before.plans.findIndex(p=>p.id===defaultPlan)+1
    if(!position)throw Error()
    stage='営業の第2便の実績番号'
    await checkReport(panel,reference)
    await expect(panel).not.toContainText(result)
    await finish()
    await held()
    console.log('PASS HQ handback / staff opened known case, default plan',position,saved?'same ref':'no receipt', 'no matching hold text in table or panel')

    // Deliberately sign in again through the normal form. The original
    // phone remains on its own page with an independent session.
    stage='輸出担当の再ログイン'
    await tab.setViewportSize({width:390,height:844})
    await role('export',tab)
    await expect(tab).toHaveURL(origin+list)
    const path=list+'/'+initial.id+'?plan='+target.id
    const link=tab.locator('a.partner-order[href="'+path+'"]').filter({hasText:target.shipping_ref})
    await expect(link).toContainText('・ 20個')
    const again=measureTask(tab,'export-revisit-d02')
    await link.click()
    stage='再訪した輸出担当の同じ実績番号'
    await expect(tab).toHaveURL(origin+path)
    const fresh=progress(tab)
    await expect(fresh.getByLabel('便を選択')).toHaveValue(target.id)
    await expect(fresh).toContainText('Synthetic export depot')
    await expect(fresh).not.toContainText('Synthetic domestic recipient')
    await checkReport(fresh,reference)
    stage='再訪時の保留と次の操作の表示'
    await expect(fresh).not.toContainText(result)
    const receive=fresh.getByRole('button',{name:'中国物流拠点で受領を記録',exact:true})
    const clearance=fresh.getByRole('button',{name:'輸出許可を記録',exact:true})
    // Observe availability. Never enter data or submit from this session.
    await expect(saved?receive:clearance).toHaveCount(0)
    await expect(saved?clearance:receive).toBeEnabled()
    await again()
    check()
    stage='元画面の保留と3便の原本不変'
    await withShipmentViewport(page,true,held)
    expect((await current()).plans).toEqual(before.plans)
    console.log('PASS HQ handback / fresh export',saved?'same ref, clearance enabled':'no receipt, entry enabled',
      'original still held, 3 plans unchanged, no release')
  }catch{throw Error('合成の第2便を照合できません。'+stage)}
  finally{await desk.close()}
}
