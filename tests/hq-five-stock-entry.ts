import {expect,type Page} from '@playwright/test'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const title='コーヒースタンド 紙カップ'
// The same page signs back in for each split delivery. Keep the company
// shown on the selected staff row for comparison with the customer's home.
const selected=new WeakMap<Page,{dealId:string;orderId:string;company:string}>()

export async function openSupply(page:Page,dealId:string,orderId:string){
  let stage='営業ホームの担当案件'
  try{
    await limitDesk(page.context())
    if(page.url()!==origin+'/'||!uuid.test(dealId)||!uuid.test(orderId)||dealId===orderId)throw Error()
    await expect(page.locator('header.work-top summary[aria-label="アカウント"]')).toHaveAttribute('title','合成 staff')
    const row=page.getByRole('table',{name:'案件一覧',exact:true}).locator('a#case-'+dealId)
    const deal='/deals/'+dealId, entry=deal+'?step=11&from=%2F'
    await expect(row).toHaveAccessibleName(title)
    await expect(row).toHaveAttribute('href',entry)
    const [name,company,code]=(await row.getAttribute('title')||'').split(' ・ ')
    const prior=selected.get(page)
    if(name!==title||!/^合成カフェ [a-f0-9]{6}$/.test(company)||!code||
        prior&&(prior.company!==company||prior.dealId!==dealId||prior.orderId!==orderId))throw Error()
    const finish=measureTask(page,'staff-stock-entry')
    await row.click()
    await expect(page).toHaveURL(origin+entry)
    stage='発注ごとの製造・検品'
    const path=deal+'/production?order='+orderId
    const work=page.getByRole('group',{name:'発注ごとに検品・出荷を確認',exact:true})
    const card=work.getByRole('article').filter({has:page.locator('a[href="'+path+'"]')})
    await expect(card.getByText('100個 · 合成製造所 0',{exact:true})).toBeVisible()
    const link=card.getByRole('link',{name:'製造・検品を確認',exact:true})
    await expect(link).toHaveAttribute('href',path)
    await link.click()
    await expect(page).toHaveURL(origin+path)
    stage='対象発注の在庫・保管料への入口'
    await expect(page.getByText(code+' · '+title,{exact:true})).toBeVisible()
    const stock=page.getByRole('link',{name:'在庫・保管料を確認',exact:true})
    await expect(stock).toHaveAttribute('href',path+'&check=stock#company-stock')
    await expect(stock).toBeVisible()
    await finish()
    selected.set(page,{dealId,orderId,company})
  }catch{throw Error('合成の分納案件を開けません。'+stage)}
}

export async function openMyStock(page:Page,itemName:string){
  if(typeof itemName!=='string'||!itemName.trim())throw Error('発注時の品名が必要です')
  let stage='顧客ホームと分納先の一致'
  try{
    await limitDesk(page.context())
    const prior=selected.get(page)
    if(!prior||page.url()!==origin+'/portal')throw Error()
    const main=page.locator('main#portal-content')
    await expect(main.getByRole('heading',{level:1,name:prior.company+' さま',exact:true})).toBeVisible()
    const stock=main.getByRole('navigation',{name:'お客様の表示',exact:true})
      .getByRole('button',{name:'在庫 (1)',exact:true})
    stage='出庫後の自社在庫'
    const finish=measureTask(page,'client-stock-entry')
    // Selecting the default tab also sets the URL used by the second-tab check.
    await stock.click()
    await expect(page).toHaveURL(origin+'/portal?tab=stock')
    await expect(stock).toHaveAttribute('aria-pressed','true')
    const item=main.getByRole('list',{name:'お預かり中の在庫',exact:true}).getByRole('listitem')
    await expect(item).toHaveCount(1)
    await expect(item.getByText(itemName,{exact:true})).toBeVisible()
    await expect(item.locator('.stock-units')).toContainText('30 個')
    await expect(item.getByRole('button',{name:'使用量を設定・確認',exact:true})).toBeVisible()
    await finish()
  }catch{throw Error('合成顧客の在庫を確認できません。'+stage)}
}
