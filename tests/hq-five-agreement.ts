import {createRequire} from 'node:module'
import {expect,test,type Page} from '@playwright/test'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {measureTask} from './hq-five-counts'
import {limitDesk} from './hq-five-login'

const origin='http://127.0.0.1:3200'
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const timing='半額を発注前に、残額を納品後に支払う'
const freight='指定納品先までの送料を含む'
const schedule='校正承認後に製造、納期を双方で合意'
type Contract={p_deal_id:string;p_issue_date:string;p_due_date:string;p_issuer_id:string}

// The runner preloads this same local capture adapter in the app and the test.
// An inactive adapter or an unrecognised recipient must stop before issue.
function local(page:Page,address:string){
  const env=process.env,loader=createRequire(test.info().file)
  const adapter=loader.resolve('../../scripts/local-mailpit-fetch.cjs')
  if(new URL(page.url()).origin!==origin||checkedTarget(env).mailpit!=='http://127.0.0.1:56084'||
    !loader.cache[adapter]?.loaded||!env.NODE_OPTIONS?.includes(adapter)||
    env.RESEND_API_BASE!=='http://127.0.0.1:1/mail-fixture'||env.RFQ_MAIL_FROM!=='Synthetic BAO <sender@example.test>'||
    !/^cup-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}@example\.test$/.test(address))throw Error()
}

// The caller reads back the single captured message and its original agreement.
// Never expose a document link, a review key or a recipient in the task output.
export async function issueAgreement(page:Page,dealId:string,customerMail:string,contract:Contract,
  verify:()=>Promise<void>){
  let stage='専用の合成案件と受取先'
  try{
    await limitDesk(page.context())
    local(page,customerMail)
    const {p_issuer_id:issuer,p_issue_date:issued,p_due_date:due}=contract
    if(contract.p_deal_id!==dealId||!uuid.test(dealId)||!uuid.test(issuer)||
      ![issued,due].every(d=>/^\d{4}-\d\d-\d\d$/.test(d)&&new Date(d).toISOString().slice(0,10)===d)||
      Date.parse(due)-Date.parse(issued)!==30*86400000)throw Error()
    const url=origin+'/deals/'+dealId+'?step=8'
    stage='見積回答通知の案件と見積版'
    if(page.url()!==origin+'/deals/'+dealId+'?step=6')throw Error()
    const approved=page.getByRole('region',{name:'価格の提示',exact:true})
    const first=approved.getByRole('heading',{level:3}).filter({hasText:'第1回 承認済み'})
    await expect(first).toBeVisible()
    await expect(first).not.toContainText('営業が記録')
    // A reply opens the original quotation. Invoicing is now the current task.
    stage='営業の次の対応'
    const next=page.getByRole('region',{name:'次の対応',exact:true})
    await expect(next.getByRole('heading',{level:2})).toContainText('請求書を発行')
    stage='承認済み見積からの再開'
    const resume=measureTask(page,'staff-resume-invoice')
    await next.getByRole('button',{name:'今の作業に戻る',exact:true}).click({timeout:8000})
    await resume()
    stage='承認済みの請求明細'
    await expect(page).toHaveURL(url)
    const panel=page.getByRole('region',{name:'請求書と契約',exact:true})
    await expect(panel.getByText('未発行',{exact:true})).toBeVisible({timeout:20000})
    const rows=panel.getByRole('table',{name:'請求の明細'}).locator('tbody tr')
    await expect(rows).toHaveCount(2)
    await expect(rows.first().locator('td')).toHaveText([/./,'100個','¥25.33/個','¥2,533'])
    await expect(rows.last().locator('td')).toHaveText(['小計 ¥2,533 ・ 消費税 ¥254 ・ 合計（税込）','¥2,787'])
    stage='発行元・支払時期・送料・納期'
    const finish=measureTask(page,'staff-issue-agreement')
    const terms=panel.locator('#contract-terms'),company=panel.locator('#invoice-issuer')
    const start=panel.locator('#invoice-date'),end=panel.locator('#invoice-due')
    await terms.selectOption({label:timing})
    await panel.locator('#contract-freight').fill(freight)
    await panel.locator('#contract-schedule').fill(schedule)
    await company.selectOption(issuer)
    await start.fill(issued)
    await end.fill(due)
    await expect(terms).toHaveValue('later')
    await expect(company).toHaveValue(issuer)
    await expect(company.locator('option:checked')).toHaveText('試験用発行元')
    await expect(start).toHaveValue(issued)
    await expect(end).toHaveValue(due)
    stage='発行前の金額・送付先の照合'
    const title='請求書を発行して送る'
    await panel.getByRole('button',{name:title,exact:true}).click()
    const dialog=page.getByRole('dialog',{name:title,exact:true})
    const date=due.replaceAll('-','/')
    await expect(dialog).toContainText('試験用発行元 ・ 合計 ¥2,787 ・ 振込期限 '+date)
    await expect(dialog).toContainText('支払条件　'+timing)
    await expect(dialog).toContainText('発注前 1,394円 ／ 出荷前の累計 1,394円')
    await expect(dialog).toContainText('送料　'+freight)
    await expect(dialog).toContainText('納期　'+schedule)
    const review=await dialog.innerText()
    const total=review.match(/合計 ¥([\d,]+)/),upfront=review.match(/発注前 ([\d,]+)円/)
    if(!total||!upfront||Number(total[1].replaceAll(',',''))-Number(upfront[1].replaceAll(',',''))!==1393)throw Error()
    const recipient=dialog.getByRole('status')
    await expect(recipient).toHaveText('送付先　カップ係　'+customerMail,{timeout:20000})
    const send=dialog.getByRole('button',{name:'発行して送る',exact:true})
    await expect(send).toBeEnabled()
    local(page,customerMail)
    if(page.url()!==url||await recipient.textContent()!=='送付先　カップ係　'+customerMail)throw Error()
    stage='合成受取への発行'
    await send.click()
    await expect(panel.locator('h3')).toContainText('メール送信受付',{timeout:20000})
    await expect(panel.locator('h3')).toContainText(
      '試験用発行元 ・ 発行日 '+issued.replaceAll('-','/')+' ・ 振込期限 '+date)
    stage='合成受取と発行原本の照合'
    await verify()
    await finish()
  }catch{throw Error('合成契約の確認に失敗しました。'+stage)}
}
