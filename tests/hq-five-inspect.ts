import {expect,type Page} from '@playwright/test'
import type {DeliveryPlan,Order} from '../src/lib/fulfillment/model'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'
import {matchesShipment,matchesShipmentSet,type ShipmentMode} from './hq-five-shipment'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const damaged='Synthetic damaged rim',rechecked='Synthetic rim rechecked',normal='Synthetic verified custody record'
type Inspection={id:string;plan_id:string;created_by:string;received_on:string;accepted:number;defective:number;
  resolves:string|null;evidence:string}

// The customer context supplies only this order's visible consignments.
// Staff can read the private inspection IDs and the original resolution FK.
// Both writes are on the signed-in customer's ordinary inspection form.
export async function inspectShipment(page:Page,role:(name:string)=>Promise<void>,orderId:string,
  plan:DeliveryPlan,index:number,day:string,buyer:string|undefined,
  read:()=>Promise<Order>,records:()=>Promise<Inspection[]|null>,mode:ShipmentMode='split'){
  let stage='専用の合成便と顧客'
  try{
    await limitDesk(page.context())
    if(new URL(page.url()).origin!==origin||!buyer||![buyer,orderId].every(id=>uuid.test(id))||
      !matchesShipment(plan,index,mode)||plan.method!=='sea'||plan.revision!==1||
      !plan.clearance_id||!uuid.test(plan.clearance_id)||!/^\d{4}-\d\d-\d\d$/.test(day))throw Error()
    const {quantity,cartons}=plan
    const first=index===0,detail='/portal/shipments/'+orderId+'?plan='+plan.id
    const view=page.getByRole('region',{name:'お届けと検収',exact:true})
    const selection=view.getByLabel('便を選択')
    async function selected(){
      if(page.url()!==origin+detail)throw Error()
      await expect(selection).toHaveValue(plan.id)
      const label=plan.shipping_ref+'・'+quantity+'個・'+cartons+'箱 ／ 船便'
      await expect(view.getByRole('heading',{name:label,exact:true})).toBeVisible()
    }
    async function current(){
      const order=await read()
      const p=order.plans[index]
      if(order.id!==orderId||order.unit!=='個'||!matchesShipmentSet(order.plans,mode)||
        !p||p.id!==plan.id||p.shipping_ref!==plan.shipping_ref||p.quantity!==quantity||p.cartons!==cartons||
        p.recipient!=='Synthetic domestic recipient'||!p.reports.some(item=>item.kind==='carrier_delivered')||
        !p.open||!p.inspections||p.document)throw Error()
      return {...p,open:p.open,inspections:p.inspections}
    }
    stage='顧客のログインと対象便の選択'
    await role('client')
    await expect(page).toHaveURL(origin+'/portal')
    const finish=measureTask(page,'client-inspect-'+(index+1))
    await page.getByRole('navigation',{name:'作業メニュー'}).locator('a[href="/portal/shipments"]').click()
    await expect(page).toHaveURL(origin+'/portal/shipments')
    const link=page.locator(`a.partner-order[href="${detail}"]`).filter({hasText:plan.shipping_ref})
    await expect(link).toContainText('・ '+quantity+'個')
    await link.click()
    await expect(page).toHaveURL(origin+detail)
    await selected()
    stage='配達済み・未検収の'+quantity+'個'
    const before=await current()
    if(before.accepted!==0||before.open.length||before.inspections.length||(await records())?.length!==0)throw Error()
    await expect(view).toContainText('未確認 '+quantity+'個')
    const expected:Inspection[]=[]
    async function save(recheck:boolean){
      const attempt='第'+(index+1)+'便 '+(recheck?'再検収':'検収')
      stage=attempt+' 対象の入力欄'
      const accepted=recheck?1:first?19:quantity,defective=first&&!recheck?1:0
      const evidence=recheck?rechecked:first?damaged:normal
      const total=quantity-defective
      const action=recheck?'再検収を記録':'確認した数量を記録'
      if(recheck)await view.getByText('交換・修正分の再検収',{exact:true}).click()
      // has is relative to each candidate form. Including the whole region
      // in that locator would search for a nested delivery screen.
      const form=view.locator('form').filter({has:page.getByRole('button',{name:action,exact:true})})
      const submit=form.getByRole('button',{name:action,exact:true})
      await expect(form).toHaveCount(1)
      await form.getByLabel(recheck?'再検収日':'実際の受領日').fill(day)
      if(!recheck){
        await form.getByLabel('良品（個）').fill(String(accepted))
        await form.getByLabel('不良（個）').fill(String(defective))
      }
      await form.getByLabel(recheck?'交換・修正の確認内容':'確認した内容・不良の詳細').fill(evidence)
      await form.getByRole('checkbox',{name:recheck?/該当の1個すべての解消/:/今回の受領日/}).check()
      stage=attempt+' 保存直前の便'
      await selected()
      stage=attempt+' 確定'
      await submit.click()
      stage=attempt+' 保存直後の検収済み数量'
      await expect(view.getByRole('heading',{name:`検収済み ${total} / ${quantity}個`,exact:true})).toBeVisible({timeout:20000})
      stage=attempt+' 記録の受付表示'
      await expect(view.getByRole('status').filter({hasText:'記録しました。'})).toBeVisible()
      stage=attempt+' 記録済みの便と操作欄'
      await selected()
      await expect(submit).toHaveCount(0)
      stage=attempt+' 本人の処理と記録'
      const p=await current(),rows=await records()
      const item=rows?.find(r=>r.evidence===evidence)
      if(!item||!uuid.test(item.id)||expected.some(row=>row.id===item.id))throw Error()
      expected.push({id:item.id,created_by:buyer!,plan_id:plan.id,received_on:day,accepted,defective,evidence,
        resolves:recheck?expected[0].id:null})
      stage=attempt+' 保持した検収の内容'
      expect(rows).toHaveLength(expected.length)
      expect(rows).toEqual(expect.arrayContaining(expected))
      stage=attempt+' 検収と発注の対応'
      expect(p.accepted).toBe(total)
      expect(p.inspections).toEqual(expected.map(r=>({accepted:r.accepted,defective:r.defective,
        received_on:day,evidence:r.evidence,recheck:r.resolves!==null})))
      stage=attempt+' 不良の解消元'
      expect(p.open).toEqual(defective?[{id:item.id,defective,evidence,received_on:day}]:[])
      stage=attempt+' 処理後の表示'
      if(defective)await expect(view).toContainText('不良保留中 1個')
      else await expect(view).toContainText('全数検収済み')
    }
    stage='初回の検収記録'
    await save(false)
    await finish()
    if(first){
      stage='同じ便の保留1個を再検収'
      const done=measureTask(page,'client-recheck-defect')
      await save(true)
      await done()
    }
    stage='再読込後の数量と検収履歴'
    await page.reload()
    await selected()
    await expect(view).toContainText(`検収済み ${quantity} / ${quantity}個`)
    await expect(view).not.toContainText('不良保留中')
    await view.getByText('検収履歴',{exact:true}).click()
    for(const item of expected){
      const history=view.locator('details > div').filter({has:page.getByText(item.evidence,{exact:true})})
      await expect(history).toBeVisible()
      await expect(history).toContainText(day+'・'+(item.resolves?'再検収':'検収'))
      await expect(history).toContainText(`良品 ${item.accepted}個 ／ 不良 ${item.defective}個`)
    }
  }catch{
    // No customer names, links or original records in test failure logs.
    const content=await page.getByRole('region',{name:'お届けと検収',exact:true}).innerText().catch(()=>'')
    const flags=['記録しました。','不良保留中','全数検収済み','確認した数量を記録','検収済み 19','検収済み 20','検収済み 60']
    throw Error('合成直送便の検収を確認できません。'+stage+' '+flags.filter(flag=>content.includes(flag)).join(' / '))
  }
}
