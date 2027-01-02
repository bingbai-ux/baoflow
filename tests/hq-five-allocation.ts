import {expect,type Page} from '@playwright/test'
import {segments,type Segment,type StaffOrder} from '../src/lib/fulfillment/model'
import {limitDesk} from './hq-five-login'
import {measureTask} from './hq-five-counts'

const app='http://127.0.0.1:3200'
const id=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
type Approval={
  lot_id:string;food_id:string;submission_id:string;label_id:string;quantity:number;cartons:number
  expected_revision:number;expected_remaining:number;shipping_ref:string;method:string
  pickup_on:string;china_address:string;destination_address:string;recipient:string;phone:string
  instruction_ref:string;legs:Record<Segment,Record<string,unknown>>
}

// The split leaves two cartons for separate warehouse bookings.
export function directLoads(mode:'split'|'direct'){
  if(mode!=='split'&&mode!=='direct')throw Error('合成直送の区分を確認できません')
  return mode==='direct'?[20,20,60]:[20,20,20]
}

// An approval does not report a dispatch, arrival or acceptance.
export async function approveCartons(page:Page,first:StaffOrder,release:(n:number,left:number)=>Approval,
  current:()=>Promise<StaffOrder>,mode:'split'|'direct'='split'){
  let stage='営業担当と発注'
  try{
    await limitDesk(page.context())
    const path='/deals/'+first.deal_id+'/shipping?order='+first.id,loads=directLoads(mode)
    if(![first.deal_id,first.id,first.spec_revision].every(value=>id.test(value))||
      first.plans.length||first.quantity!==100||first.unit!=='個'||first.production!==true||page.url()!==app+path)throw Error()
    const order=page.getByRole('navigation',{name:'発注を選択'}).locator('a[aria-current="page"]')
    const panel=page.getByRole('region',{name:'製造ロット・出荷・検収',exact:true})
    const button=(name:string)=>panel.getByRole('button',{name,exact:true})
    const form=panel.locator('form').filter({has:page.getByRole('button',{name:'この便の出荷を承認',exact:true})})
    const field=(name:string)=>form.locator('[name="'+name+'"]')
    const refs:string[]=[]
    const evidence='Synthetic verified custody record'
    let assigned=0
    for(const [index,quantity] of loads.entries()){
      const count=index+1,left=100-assigned,cartons=quantity/20,input=release(quantity,left)
      stage='第'+count+'便の数量と現在版'
      if(![input.lot_id,input.food_id,input.submission_id,input.label_id].every(value=>id.test(value))||
        input.expected_revision!==0||input.expected_remaining!==left||input.cartons!==cartons||input.quantity!==quantity||
        input.method!=='sea'||!input.shipping_ref.startsWith('SYN-')||!id.test(input.shipping_ref.slice(4))||
        refs.includes(input.shipping_ref))throw Error()
      const scope={id:first.id,deal_id:first.deal_id,deal_status:'in_production',production:true,spec_revision:first.spec_revision,
        submission_id:input.submission_id,qc_current:true,ship_ready:true,qc_version:1,quantity:100,unit:'個',approved:100,
        valid_labels:[input.label_id],food:{id:input.food_id,revision:1,approved:true}}
      const before=await current()
      expect(before).toMatchObject({...scope,reserved:assigned,lots:[{id:input.lot_id,quantity:100,remaining:left}]})
      const code=before.lots[0].code
      if(!code.startsWith('SYNTH-')||!id.test(code.slice(6)))throw Error()
      expect(before.plans.map(p=>p.shipping_ref)).toEqual(refs)
      await expect(page).toHaveURL(app+path)
      await expect(order).toHaveAttribute('href',path)
      await expect(page.locator('header.work-top summary[aria-label="アカウント"]')).toHaveAttribute('title','合成 staff')
      const finish=measureTask(page,'staff-release-'+count)
      if(index)await button('出荷承認').click()
      await expect(button('出荷承認')).toHaveAttribute('aria-pressed','true')
      await expect(panel).toContainText('検品 第1版・食品確認 第1版。倉庫分を除いた出荷可能数 '+left+'個。')
      stage='第'+count+'便のロットと配送先'
      await field('lot_id').selectOption(input.lot_id)
      await expect(field('lot_id').locator('option:checked')).toHaveText(code+'・残り '+left+'個')
      await expect(field('quantity')).toHaveAttribute('max',String(left))
      await field('method').selectOption(input.method)
      for(const name of ['quantity','shipping_ref','cartons','instruction_ref','pickup_on','china_address',
        'destination_address','recipient','phone'] as const)await field(name).fill(String(input[name]))
      stage='第'+count+'便の4区間とラベル'
      for(const part of segments){
        const {actor_id,partner_id,due_on,expires_at}=input.legs[part]
        const matches=before.actors.filter(a=>a.id===actor_id&&a.partner_id===partner_id)
        if(matches.length!==1||!matches[0].name.startsWith('Synthetic '+part+' / ')||typeof due_on!=='string'||
          typeof expires_at!=='string'||!expires_at.endsWith('T23:59:59+09:00'))throw Error()
        await field(part+'actor').selectOption(matches[0].id)
        await field(part+'due').fill(due_on)
        await field(part+'expires').fill(expires_at.slice(0,10))
      }
      await field('label_id').selectOption(input.label_id)
      await expect(form.getByRole('link',{name:'選択した写真を開く',exact:true})).toHaveAttribute('href','/api/factory-qc-assets/'+input.label_id)
      await field('evidence').fill(evidence)
      await field('confirmed').check()
      stage='第'+count+'便の承認と割当残'
      await button('この便の出荷を承認').click()
      await expect(button('配送・検収 '+count+'便')).toBeVisible({timeout:20000})
      assigned+=quantity
      await expect(panel).toContainText('発注 100個 ／ 検品承認 100個 ／ 配送・倉庫への割当 '+assigned+'個')
      const after=await current()
      expect(after).toMatchObject({...scope,reserved:assigned,lots:[{id:input.lot_id,code,quantity:100,remaining:left-quantity}]})
      refs.push(input.shipping_ref)
      expect(after.plans.map(p=>p.shipping_ref)).toEqual(refs)
      expect(after.plans.slice(0,index)).toEqual(before.plans)
      stage='第'+count+'便の便番号・担当・期限'
      const plan=after.plans[index]
      expect(plan).toMatchObject({quantity,cartons,lot_code:code,method:'sea',revision:1,accepted:0,dispatch_ready:true,
        lot_id:input.lot_id,label_id:input.label_id,pickup_on:input.pickup_on,china_address:input.china_address,
        destination_address:input.destination_address,recipient:input.recipient,phone:input.phone,
        instruction_ref:input.instruction_ref,evidence,reports:[]})
      expect(plan.legs).toHaveLength(segments.length)
      for(const part of segments){
        const {actor_id,due_on,expires_at}=input.legs[part]
        const actor=before.actors.find(a=>a.id===actor_id)
        const leg=plan.legs.find(l=>l.segment===part)
        if(!actor||!leg||!leg.live||leg.revoked||actor.name!==leg.actor+' ('+actor.id.slice(0,8)+')'||
          leg.due_on!==due_on||Date.parse(leg.expires_at)!==Date.parse(String(expires_at)))throw Error()
      }
      await finish()
    }
  }catch{throw Error('合成直送便の出荷承認を照合できません。'+stage)}
}
