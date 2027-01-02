import {createHash} from 'node:crypto'
import {expect,type Page} from '@playwright/test'
import {limitDesk} from './hq-five-login'
import {measureTask} from './hq-five-counts'

const app='http://127.0.0.1:3200'
const id=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

// Only the isolated five-party run may use the local capture. The caller
// verifies the capture configuration and supplies a one-message reader.
export async function requestFiveSpec(page:Page,dealId:string,customerMail:string,
  receive:()=>Promise<{token:string}>){
  await limitDesk(page.context())
  const path=app+'/deals/'+dealId
  if(!id.test(dealId)||![path,path+'?step=2'].includes(page.url())||
    !customerMail.startsWith('cup-')||!customerMail.endsWith('@example.test')||
    !id.test(customerMail.slice(4,-'@example.test'.length))||
    process.env.RFQ_MAIL_FROM!=='Synthetic BAO <sender@example.test>'){
    throw Error('専用環境の合成案件・宛先を確認できません')
  }
  let stage='登録済みの図面'
  try{
    const finish=measureTask(page,'staff-request-cup-spec')
    const row=page.getByRole('list',{name:'登録した商品'}).locator('[data-product-id]')
    await expect(row).toHaveCount(1)
    await expect(row).toContainText('図面 CUP-350 · 本体正面')
    const [download]=await Promise.all([
      page.waitForEvent('download'),
      row.getByRole('button',{name:'図面をダウンロード · D1',exact:true}).click(),
    ])
    const file=download.suggestedFilename()
    const hash=createHash('sha256')
    try{
      for await(const chunk of await download.createReadStream())hash.update(chunk)
    }finally{await download.delete()}
    const drawing=file.slice(4,-4)
    if(!id.test(drawing)||file!=='BAO-'+drawing+'.png')throw Error()

    stage='案件・仕様・数量と送付先'
    await page.locator('button[aria-controls="case-stages"]').click()
    await page.getByRole('list',{name:'工程の進み具合'}).locator('button[data-stage="3"]').click()
    await expect(page).toHaveURL(path+'?step=3')
    const panel=page.getByRole('region',{name:'顧客の確認',exact:true})
    await panel.getByRole('button',{name:'確認メールを送る',exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'確認メールを送る',exact:true})
    const items=dialog.getByRole('list',{name:'現在の商品と見積数量'})
    await expect(items.getByRole('listitem')).toHaveCount(1)
    await expect(items).toContainText('紙カップ')
    await expect(items).toContainText('見積数量 100個 / 200個 / 300個')
    await items.getByText('仕様の内訳',{exact:true}).click()
    await expect(items.locator('details p')).toHaveText([
      '容量 350ml','口径 90mm','底径 55mm','高さ 110mm','紙厚 0.35mm','紙の坪量 320g/m²',
      'コーティング 片面PE','蓋の互換性・品番 90 mm','印刷色・加工 単色','食品接触 あり',
      '個装・梱包条件 20個箱入り','図面 CUP-350 / D1 / 本体正面',
    ])
    await expect(dialog.getByText(/^確認版\s+[a-f0-9]{8}$/)).toBeVisible()
    await expect(dialog.getByText('送付先 '+customerMail,{exact:true})).toBeVisible()
    await expect(dialog.getByRole('alert')).toHaveCount(0)
    if(page.url()!==path+'?step=3')throw Error()

    // Submit once. A missing acknowledgement is a hold, never a retry.
    stage='隔離受信箱への依頼と受付記録'
    await dialog.getByRole('button',{name:'送る',exact:true}).click()
    // Wait for the same post to finish its PDF and refresh, without sending again.
    stage='依頼画面の完了'
    await expect(dialog).toHaveCount(0,{timeout:20000})
    stage='依頼記録の表示'
    await expect(panel.getByRole('heading',{name:'依頼の記録'})).toBeVisible({timeout:20000})
    stage='送信受付の確認'
    await expect(panel.locator('b').filter({hasText:'メール送信受付'})).toBeVisible({timeout:20000})
    await expect(panel.getByRole('alert')).toHaveCount(0)
    stage='受信と発行原本の照合'
    const {token}=await receive()
    stage='受信した回答先と画面の照合'
    // Keep the link out of assertion diagnostics and locator strings.
    const link=panel.locator('a[href^="'+app+'/external/confirm/"]')
    if(!/^[a-f0-9]{64}$/.test(token)||await link.getAttribute('href')!==app+'/external/confirm/'+token)
      throw Error()

    stage='確認依頼に紐づいた図面原本'
    const original=await page.context().request.post(app+'/external/packaging-file',{
      headers:{'X-BAO-File':'read'},data:{id:drawing,token},maxRedirects:0,
    })
    try{
      if(original.status()!==200||original.headers()['x-bao-digest']!==hash.digest('hex')||
        createHash('sha256').update(await original.body()).digest('hex')!==original.headers()['x-bao-digest'])throw Error()
    }finally{await original.dispose()}
    await finish()
    return {token}
  }catch{
    throw Error('合成紙カップの仕様確認を保留しました（'+stage+'）。再依頼せず、元の受付を確認してください')
  }
}
