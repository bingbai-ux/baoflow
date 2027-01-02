import {expect,type Page} from '@playwright/test'
import type {StaffOrder} from '../src/lib/fulfillment/model'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const evidence='Synthetic verified custody record'
type Input={submission_id:string;lot_code:string;quantity:number;expected_allocated:number}

// A missing SQL composite may arrive as null or a record of null fields.
// A hold or a prior decision must never be overwritten in this first run.
function expectNoFood(order:StaffOrder){
  const food=order.food
  if(food!==null&&(!('id' in food)||Object.values(food).some(value=>value!==null)))throw Error()
}

export async function openLotDesk(page:Page,deal:string,orderId:string,lot:Input,current:()=>Promise<StaffOrder>){
  let stage='合成営業と検品承認済みの100個'
  try{
    await limitDesk(page.context())
    const ids=[deal,orderId,lot.submission_id]
    if(page.url()!==origin+'/'||!ids.every(id=>uuid.test(id))||new Set(ids).size!==3||
      lot.quantity!==100||lot.expected_allocated!==0||!lot.lot_code.startsWith('SYNTH-')||
      !uuid.test(lot.lot_code.slice(6)))throw Error()
    const first=await current()
    const target={id:orderId,deal_id:deal,deal_status:'in_production',production:true,quantity:100,unit:'個',
      spec_revision:first.spec_revision,submission_id:lot.submission_id,qc_version:1,qc_current:true,
      approved:100,reserved:0,inspection_required:true,plans:[],ship_ready:true,valid_labels:first.valid_labels}
    if(!uuid.test(first.spec_revision)||!first.number||!first.item_name||
      first.valid_labels.length!==1||!uuid.test(first.valid_labels[0]))throw Error()
    expect(first).toMatchObject({...target,lots:[]})
    expectNoFood(first)

    stage='営業ホームから対象発注の出荷条件へ'
    const staff='合成 staff'
    const account=page.locator('header.work-top summary[aria-label="アカウント"]')
    await expect(account).toHaveAttribute('title',staff)
    const entry='/deals/'+deal+'?step=11&from=%2F',path='/deals/'+deal+'/shipping?order='+orderId
    const row=page.getByRole('table',{name:'案件一覧',exact:true}).locator('a#case-'+deal)
    await expect(row).toHaveAccessibleName('コーヒースタンド 紙カップ')
    await expect(row).toHaveAttribute('href',entry)
    const finish=measureTask(page,'staff-register-lot')
    await row.click()
    await expect(page).toHaveURL(origin+entry)
    await expect(page.getByRole('region',{name:'次の対応',exact:true})
      .locator('.case-owner[data-party="us"] strong')).toHaveText(staff)
    const work=page.getByRole('group',{name:'発注ごとに検品・出荷を確認',exact:true})
    const link=work.getByRole('link',{name:'出荷条件・便・検収を開く',exact:true})
    await expect(link).toHaveAttribute('href',path)
    await link.click()
    const selected=page.getByRole('navigation',{name:'発注を選択',exact:true}).locator('a[aria-current="page"]')
    const panel=page.getByRole('region',{name:'製造ロット・出荷・検収',exact:true})
    const button=(name:string)=>panel.getByRole('button',{name,exact:true})
    const field=(name:string)=>panel.getByLabel(name,{exact:true})
    const choice=(name:string)=>panel.getByRole('combobox',{name,exact:true})
    async function sameOrder(){
      await expect(page).toHaveURL(origin+path)
      await expect(account).toHaveAttribute('title',staff)
      await expect(selected).toHaveAttribute('href',path)
      await expect(selected).toHaveText(first.number+'・'+first.item_name)
      await expect(panel).toContainText('発注 100個 ／ 検品承認 100個 ／ 配送・倉庫への割当 0個')
    }
    await sameOrder()
    stage='ロット登録と未割当数の照合'
    await button('ロット 0件').click()
    await expect(panel).toContainText('承認済み 100個 ／ ロット登録済み 0個')
    await field('工場のロット番号').fill(lot.lot_code)
    await field('今回の登録数（個）').fill(String(lot.quantity))
    await field('現物検査の記録・判定根拠と検査者').fill(evidence)
    await field('第1版の検品結果、現物、数量と梱包を照合しました。').check()
    await button('ロットを登録').click()
    await expect(button('ロット 1件')).toBeVisible({timeout:20000})
    await expect(button('食品確認')).toHaveAttribute('aria-pressed','true')
    const recorded=await current()
    expectNoFood(recorded)
    const lotId=recorded.lots[0].id
    if(!uuid.test(lotId)||ids.includes(lotId))throw Error()
    const registered={...target,lots:[{id:lotId,code:lot.lot_code,quantity:100,remaining:100,physical_check:evidence}]}
    expect(recorded).toMatchObject(registered)
    await finish()

    // The caller checks release rejection and prepares the synthetic carriers
    // between these forms. The food record must still be absent afterwards.
    async function food(){
      let step='案件と未登録の原本'
      try{
        await limitDesk(page.context())
        await sameOrder()
        const before=await current()
        expectNoFood(before)
        expect(before).toMatchObject(registered)
        const check={examiner:'Synthetic examiner',manufacturer:'Synthetic manufacturer',
          material_scope:'Cup and coating',certificate:'Synthetic food cert 1'}
        // The #9 reader can return a composite with null attributes. The
        // form derives its caption from the object, not the record ID.
        const action=before.food===null?'確認結果を記録':'新しい確認結果を記録'
        step='食品判定と原本の入力'
        const done=measureTask(page,'staff-food-check')
        await choice('確認結果').selectOption('clear')
        await field('確認者と所属').fill(check.examiner)
        await field('製造所').fill(check.manufacturer)
        await field('対象素材・色・使用条件').fill(check.material_scope)
        await field('証明書の管理番号・版').fill(check.certificate)
        step='検査と届出の要否'
        await choice('食品検査').selectOption('yes')
        await choice('正式な食品届出').selectOption('yes')
        await field('検査結果または不要の根拠と届出判断の記録').fill(evidence)
        await field('担当者の判断と証拠を照合しました。変更後、未出荷の便は再承認が必要です。').check()
        step='初回登録ボタン'
        await button(action).click()
        step='食品確認の保存'
        await expect(button('食品確認済み')).toBeVisible({timeout:20000})
        step='出荷可能数'
        await sameOrder()
        await expect(button('出荷承認')).toHaveAttribute('aria-pressed','true')
        await expect(panel).toContainText('検品 第1版・食品確認 第1版。倉庫分を除いた出荷可能数 100個。')
        step='保存内容と発注・仕様版'
        const saved=await current()
        expect(saved).toMatchObject({...registered,food:{...check,evidence,order_id:orderId,
          spec_revision:first.spec_revision,approved_by:expect.stringMatching(uuid),revision:1,
          approved:true,inspection_required:true,filing_required:true}})
        const id=saved.food?.id
        if(!id||!uuid.test(id)||ids.includes(id)||id===lotId)throw Error()
        await done()
        console.log('PASS HQ food first record /',action, 'revision 1')
        return id
      }catch{throw Error('合成食品確認の初版と検査・届出の要否を照合できません。'+step)}
    }
    return {lotId,food}
  }catch{throw Error('合成製造ロットを確認できません。'+stage)}
}
