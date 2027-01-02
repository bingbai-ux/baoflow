import {randomUUID} from 'node:crypto'
import {expect,type Page} from '@playwright/test'
import {factoryTask} from '../src/lib/factory-workflow/work'
import type {DeliveryPlan,StaffOrder} from '../src/lib/fulfillment/model'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'
import {directLoads} from './hq-five-allocation'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const source='Synthetic dispatch',evidence='Synthetic verified custody record'

// The signed-in factory records only the three direct consignments.
// Read back all plans after each save, including the ones not yet dispatched.
export async function dispatchPlans(page:Page,orderId:string,planned:readonly DeliveryPlan[],
  stamp:string,current:()=>Promise<StaffOrder>,mode:'split'|'direct'='split'){
  let stage='合成発注と出荷承認',index=0
  try{
    await limitDesk(page.context())
    const loads=directLoads(mode),reserved=mode==='direct'?100:60
    if(page.url()!==origin+'/factory'||!uuid.test(orderId)||planned.length!==3||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/.test(stamp)||
      new Set(planned.map(p=>p.id)).size!==3||new Set(planned.map(p=>p.shipping_ref)).size!==3||
      new Set(planned.map(p=>p.clearance_id)).size!==3)throw Error()
    for(const [i,p] of planned.entries()){
      if(!uuid.test(p.id)||!p.shipping_ref.startsWith('SYN-')||!uuid.test(p.shipping_ref.slice(4))||
        !p.clearance_id||!uuid.test(p.clearance_id)||p.revision!==1||!p.dispatch_ready||
        !p.lot_id||!uuid.test(p.lot_id)||!p.lot_code?.startsWith('SYNTH-')||!uuid.test(p.lot_code.slice(6))||
        !p.label_id||!uuid.test(p.label_id)||p.quantity!==loads[i]||p.cartons!==loads[i]/20||p.method!=='sea'||p.reports.length||
        p.china_address!=='Synthetic export depot'||p.recipient!=='Synthetic domestic recipient')throw Error()
    }
    const instant=await page.evaluate(local=>new Date(local).getTime(),stamp)
    if(!Number.isFinite(instant))throw Error()
    const recorded=new Map<string,string>()
    let edition:string[]|undefined
    async function verify(){
      const order=await current()
      if(order.id!==orderId||order.quantity!==100||order.unit!=='個'||order.deal_status!=='in_production'||
        order.production!==true||order.qc_version!==1||!order.submission_id||!order.food?.approved||order.food.revision!==1||
        order.plans.length!==3||!order.qc_current||!order.ship_ready||order.approved!==100||order.reserved!==reserved||
        order.valid_labels.length!==1||order.lots.length!==1||order.lots[0].quantity!==100||
        order.lots[0].remaining!==100-reserved)throw Error()
      const now=[order.deal_id,order.spec_revision,order.submission_id,order.food.id]
      if(!now.every(value=>uuid.test(value)))throw Error()
      edition??=now
      expect(now).toEqual(edition)
      for(const plan of planned){
        const p=order.plans.find(row=>row.id===plan.id)
        if(!p||p.clearance_id!==plan.clearance_id||p.revision!==plan.revision||p.shipping_ref!==plan.shipping_ref||
          p.lot_id!==order.lots[0].id||p.lot_code!==order.lots[0].code||p.lot_id!==plan.lot_id||p.lot_code!==plan.lot_code||
          p.label_id!==plan.label_id||p.label_id!==order.valid_labels[0]||p.quantity!==plan.quantity||p.cartons!==plan.cartons||
          p.method!=='sea'||p.accepted!==0||p.document)throw Error()
        const reference=recorded.get(p.id)
        if(!reference){
          if(p.reports.length||!p.dispatch_ready||!p.actions.some(a=>a.kind==='factory_dispatched'))throw Error()
        }else{
          const [r]=p.reports
          if(p.reports.length!==1||r.kind!=='factory_dispatched'||Date.parse(r.occurred_at)!==instant||
            r.source!==source||r.reference!==reference||r.evidence!==evidence||
            p.actions.some(a=>a.kind==='factory_dispatched'))throw Error()
        }
      }
    }
    await verify()
    stage='工場の発注一覧'
    const path='/factory/orders/'+orderId
    const link=page.getByRole('link',{name:factoryTask('dispatch').zh+' →',exact:true})
    await expect(link).toHaveAttribute('href',path)
    const finish=measureTask(page,'factory-dispatch-three')
    await link.click()
    await expect(page).toHaveURL(origin+path)
    const view=page.getByRole('region',{name:'出货与交接',exact:true})
    const select=view.getByLabel('选择批次')
    const submit=view.getByRole('button',{name:'提交发货记录',exact:true})
    await expect(select.locator('option')).toHaveCount(3)
    for(const p of planned){
      index++
      stage='便番号・箱数・工場の表示範囲'
      const heading=p.shipping_ref+'・'+p.quantity+'件・'+p.cartons+'箱 ／ 海运'
      await expect(select.locator(`option[value="${p.id}"]`)).toHaveText(p.shipping_ref+' ／ '+p.quantity+'件 ／ 请记录实际发货')
      if(await select.inputValue()!==p.id)await select.selectOption(p.id)
      async function selected(){
        await expect(page).toHaveURL(origin+path)
        await expect(select).toHaveValue(p.id)
        await expect(view.getByRole('heading',{name:heading,exact:true})).toBeVisible()
        await expect(view).toContainText('生产批号 '+p.lot_code+' ／ 发货许可 v1')
        await expect(view).toContainText('Synthetic export depot')
        await expect(view).not.toContainText(/Synthetic domestic|Synthetic manufacturer|Synthetic instructions|Synthetic food cert|000-0000/)
      }
      await selected()
      stage='工場の出荷記録'
      const reference='CN-'+randomUUID()
      const form=view.locator('form').filter({has:page.locator('input[name="occurred_at"]')})
      await form.getByLabel('实际发货时间（设备当地时间）').fill(stamp)
      await form.getByLabel('运单号').fill(reference)
      await form.getByLabel('信息来源或凭证名称').fill(source)
      await form.getByLabel('核对内容、凭证编号').fill(evidence)
      await form.getByRole('checkbox',{name:'我已核对此批货物的实际发货记录和凭证。',exact:true}).check()
      await submit.click()
      stage='保存した便と正本の照合'
      await expect(view.getByRole('status').filter({hasText:'已保存。'})).toBeVisible({timeout:20000})
      await expect(view.locator('li').filter({hasText:reference})).toContainText(' ／ 工厂发货')
      await selected()
      await expect(submit).toHaveCount(0)
      recorded.set(p.id,reference)
      await verify()
    }
    await finish()
  }catch{throw Error('合成直送の工場出荷を確認できません。'+stage+(index?'（'+index+'便目）':''))}
}
