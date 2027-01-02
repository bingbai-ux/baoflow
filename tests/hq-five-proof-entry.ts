import {expect,type Page} from '@playwright/test'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

async function select(page:Page,dealId:string,orderId:string,step:9|10,name:string){
  await limitDesk(page.context())
  if(page.url()!==origin+'/'||!uuid.test(dealId)||!uuid.test(orderId)||dealId===orderId)throw Error()
  const staff='合成 staff'
  await expect(page.locator('header.work-top summary[aria-label="アカウント"]')).toHaveAttribute('title',staff)
  const cases=page.getByRole('table',{name:'案件一覧',exact:true})
  const link=cases.locator('a#case-'+dealId)
  const deal='/deals/'+dealId,entry=deal+'?step='+step+'&from=%2F'
  await expect(link).toHaveAccessibleName('コーヒースタンド 紙カップ')
  await expect(link).toHaveAttribute('href',entry)
  const finish=measureTask(page,name)
  await link.click()
  await expect(page).toHaveURL(origin+entry)
  await expect(page.getByText('Application error:',{exact:false})).toHaveCount(0)
  return {staff,deal,finish}
}

export async function continueProduction(page:Page,dealId:string,orderId:string,step:9|10){
  const {deal,finish}=await select(page,dealId,orderId,step,step===9?'staff-proof-release':'staff-apply-production')
  const orders=page.getByRole('region',{name:'発注ごとの確認',exact:true})
  const target=orders.locator('a[href="'+deal+'/production?order='+orderId+'"]')
  await expect(target).toHaveCount(1)
  await expect(orders).toContainText('100個')
  await expect(orders.getByRole('button',{name:step===9?'製造準備へ引き継ぐ':'製造開始を案件に反映',exact:true})).toBeEnabled()
  return finish
}

export async function openManufacture(page:Page,orderId:string){
  await limitDesk(page.context())
  if(page.url()!==origin+'/factory'||!uuid.test(orderId))throw Error('合成発注の工場トップを確認できません')
  const link=page.getByRole('link',{name:'登记实际开工日期 →',exact:true})
  const path='/factory/orders/'+orderId
  await expect(link).toHaveAttribute('href',path)
  await link.click()
  await expect(page).toHaveURL(origin+path)
}

// Called immediately after role('staff'). The original submitVersion uses
// page-wide fields, so require the single order and its single editable proof.
export async function openProofDesk(page:Page,dealId:string,orderId:string,edition:'V1'|'V2'){
  let stage='合成営業のホーム'
  try{
    if(edition!=='V1'&&edition!=='V2')throw Error()
    const {staff,deal,finish}=await select(page,dealId,orderId,9,'staff-open-proof-'+edition.toLowerCase())
    stage='営業担当と発注別の支払条件'
    const next=page.getByRole('region',{name:'次の対応',exact:true})
    await expect(next.locator('.case-owner[data-party="us"] strong')).toHaveText(staff)
    const work=page.getByRole('group',{name:'工場発注と校正の承認',exact:true})
    const orders=work.getByRole('region',{name:'発注ごとの確認',exact:true})
    const terms=orders.getByRole('link',{name:/^条件と支払いを開く/})
    await expect(terms).toHaveCount(1)
    await expect(terms).toHaveAttribute('href',deal+'/production?order='+orderId)
    await expect(orders.getByText('支払条件を充足',{exact:true})).toBeVisible()
    await expect(orders).toContainText('100個')
    await expect(orders.getByRole('button',{name:'製造準備へ引き継ぐ',exact:true})).toHaveCount(0)

    stage='発注の図面と校正履歴'
    const proof=orders.getByRole('region',{name:'入稿・校正',exact:true})
    await expect(proof).toBeVisible({timeout:12000})
    await expect(proof.getByRole('button',{name:'図面をダウンロード · D1',exact:true})).toBeVisible()
    await expect(proof.locator('details')).toHaveCount(0)
    const previous=proof.getByRole('button',{name:/^校正をダウンロード/})
    if(edition==='V1'){
      await expect(proof).toContainText('顧客・工場で確認する校正版を登録してください。')
      await expect(previous).toHaveCount(0)
    }else{
      await expect(previous).toHaveAccessibleName('校正をダウンロード · V1')
      await expect(proof).toContainText('差し戻し済み。修正版を登録してください。')
      await expect(proof.locator('p').filter({hasText:'顧客 · 差し戻し'})).toContainText('口径の位置を確認')
    }
    stage='同じ発注の登録欄'
    const version=proof.getByLabel('校正版番号',{exact:true})
    await expect(version).toBeEditable()
    await expect(version).toHaveValue('')
    await expect(proof.getByLabel('校正ファイル',{exact:true})).toBeEnabled()
    await expect(proof.getByRole('button',{name:'校正版を登録',exact:true})).toBeEnabled()
    await finish()
  }catch{throw Error('合成校正の登録画面を確認できません。'+stage)}
}
