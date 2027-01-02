import {expect,type Page} from '@playwright/test'
import type {DeliveryPlan,StaffOrder} from '../src/lib/fulfillment/model'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const title='コーヒースタンド 紙カップ'

// Open the existing order from the assigned staff member's own queue.
// Reuse the same route when checking a report during a split delivery.
export async function visitStaffShipment(page:Page,first:StaffOrder,company:string,index:number,mode:'ship'|'note'|'review'){
  const {deal_id:deal,id:orderId,number,item_name:item}=first
  const ship=mode!=='note',target=first.plans[index],pid=target.id
  if(page.url()!==origin+'/'||![deal,orderId,company,pid].every(id=>uuid.test(id)))throw Error('営業入口')
  const account=page.locator('header.work-top summary[aria-label="アカウント"]')
  await expect(account).toHaveAttribute('title','合成 staff')
  const row=page.getByRole('table',{name:'案件一覧',exact:true}).locator('a#case-'+deal)
  const entry='/deals/'+deal+'?step='+(ship?11:12)+'&from=%2F'
  await expect(row).toHaveAccessibleName(title)
  await expect(row).toHaveAttribute('href',entry)
  if(!(await row.getAttribute('title'))?.startsWith(title+' ・ 合成カフェ '+company.slice(0,6)+' ・ '))throw Error()
  const finish=measureTask(page,mode==='review'?'staff-check-d02':ship?'staff-ship-three':'staff-delivery-entry-'+(index+1))
  await row.click()
  await expect(page).toHaveURL(origin+entry)
  const path='/deals/'+deal+'/shipping?order='+orderId
  const work=page.getByRole('group',{name:ship?'発注ごとに検品・出荷を確認':'便ごとの検収・納品書',exact:true})
  const card=work.getByRole('article').filter({has:page.locator('a[href="'+path+'"]')})
  await expect(card.getByText(number+' · '+item,{exact:true})).toBeVisible()
  await expect(card.getByText('100個 · 合成製造所 0',{exact:true})).toBeVisible()
  const link=card.getByRole('link',{name:'出荷条件・便・検収を開く',exact:true})
  await expect(link).toHaveAttribute('href',path)
  await link.click()
  await expect(page).toHaveURL(origin+path)
  await expect(account).toHaveAttribute('title','合成 staff')
  const selected=page.getByRole('navigation',{name:'発注を選択',exact:true}).locator('a[aria-current="page"]')
  await expect(selected).toHaveAttribute('href',path)
  await expect(selected).toHaveText(number+'・'+item)

  const panel=page.getByRole('region',{name:'製造ロット・出荷・検収',exact:true})
  const tab=panel.getByRole('button',{name:'配送・検収 3便',exact:true})
  await expect(tab).toBeVisible()
  if(await tab.getAttribute('aria-pressed')!=='true')await tab.click()
  const choice=panel.getByRole('combobox',{name:'便を選択',exact:true})
  await expect(choice.locator('option')).toHaveCount(3)
  for(const p of first.plans)await expect(choice.locator('option[value="'+p.id+'"]')).toContainText(
    p.shipping_ref+' ／ '+p.quantity+'個 ／')
  const defaultPlan=await choice.inputValue()
  if(defaultPlan!==pid)await choice.selectOption(pid)
  await expect(choice).toHaveValue(pid)
  await expect(panel.getByRole('heading',{name:target.shipping_ref+'・'+target.quantity+'個・'+target.cartons+'箱 ／ 船便',exact:true})).toBeVisible()
  return {panel,finish,defaultPlan}
}

// Start each visit at the signed-in sales home. The caller retains the
// original document issue, local mailbox, PDF and final receipt checks.
export function directDelivery(page:Page,initial:StaffOrder,company:string,planned:readonly DeliveryPlan[],
  current:()=>Promise<StaffOrder>){
  const {deal_id:deal,id:orderId,spec_revision:version,number,item_name:item}=initial
  async function open(mode:'ship'|'note',pid:string){
    const ship=mode==='ship'
    let stage='営業本人と同一案件の3便'
    try{
      await limitDesk(page.context())
      const ids=[deal,orderId,version,company,...planned.map(p=>p.id)]
      const index=planned.findIndex(p=>p.id===pid)
      if(page.url()!==origin+'/'||!number||!item||!ids.every(id=>uuid.test(id))||new Set(ids).size!==ids.length||
        planned.length!==3||new Set(planned.map(p=>p.shipping_ref)).size!==3||index<0||ship&&index!==0)throw Error()
      const first=await current()
      expect(first).toMatchObject({id:orderId,deal_id:deal,spec_revision:version,number,item_name:item,
        quantity:100,approved:100,reserved:100,unit:'個',qc_current:true,deal_status:ship?'in_production':'shipped'})
      expect(first.plans.map(p=>p.id)).toEqual(planned.map(p=>p.id))
      for(const [i,p] of first.plans.entries()){
        const original=planned[i],quantity=i===2?60:20
        if(!original.shipping_ref.startsWith('SYN-')||!uuid.test(original.shipping_ref.slice(4))||
          !original.clearance_id||!uuid.test(original.clearance_id)||original.quantity!==quantity||
          original.cartons!==quantity/20||p.reports.filter(r=>r.kind==='factory_dispatched').length!==1)throw Error()
        expect(p).toMatchObject({quantity,cartons:quantity/20,method:'sea',shipping_ref:original.shipping_ref,
          clearance_id:original.clearance_id,revision:1,recipient:'Synthetic domestic recipient',
          accepted:!ship&&i<=index?quantity:0,open:[]})
        if((!ship&&i<index)?p.document?.status!=='accepted':!!p.document)throw Error()
      }
      const target=first.plans[index]
      if(!ship&&!target.reports.some(r=>r.kind==='carrier_delivered'))throw Error()

      stage='営業ホームから対象発注の便番号・数量・箱数を照合'
      const {panel,finish}=await visitStaffShipment(page,first,company,index,mode)
      if(ship){
        stage='全便の実出荷と案件への反映'
        const button=panel.getByRole('button',{name:'全便の出荷を案件に反映',exact:true})
        await panel.getByRole('checkbox',{name:'他の発注も含む全便の実出荷を確認しました。',exact:true}).check()
        await button.click()
        stage='出荷記録を保存した後の再読込'
        // The saved notice and the reload status are shown together.
        await expect(panel.getByRole('status').filter({hasText:/^記録しました。$/})).toBeVisible({timeout:20000})
        await expect(panel.getByRole('button',{name:'最新に更新',exact:true})).toBeVisible()
        await expect(panel.getByRole('alert')).toHaveCount(0)
        await expect(button).toHaveCount(0)
        stage='保存した3便と発注の照合'
        expect(await current()).toMatchObject({id:orderId,deal_id:deal,spec_revision:version,deal_status:'shipped',
          plans:first.plans.map(p=>({id:p.id,quantity:p.quantity,shipping_ref:p.shipping_ref}))})
      }else{
        stage='全数検収と納品書の発行前'
        await expect(panel.getByRole('heading',{name:'検収済み '+target.quantity+' / '+target.quantity+'個',exact:true})).toBeVisible()
        await expect(panel.getByRole('checkbox',{name:/顧客が全数を検収/})).not.toBeChecked()
        await expect(panel.getByRole('button',{name:'この便の納品書を発行',exact:true})).toBeVisible()
      }
      await finish()
    }catch{throw Error('合成の全量直送を確認できません。'+stage)}
  }
  return {ship:()=>open('ship',planned[0]?.id),note:(pid:string)=>open('note',pid)}
}
