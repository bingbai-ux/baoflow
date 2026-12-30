import { expect, type Locator, type Page } from '@playwright/test'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'

const origin='http://127.0.0.1:3200'
const source=(dealId:string)=>'合成資料・保存送料の照合 '+dealId.slice(0,8)
const invoice=(dealId:string)=>'TEST-FREIGHT-'+dealId

function target(dealId:string) {
  checkedTarget(process.env)
  if (!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'') ||
    !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') || process.env.NEXT_PUBLIC_APP_URL!==origin ||
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(dealId)) {
    throw Error('Freight checks require the disposable paper-cup fixture and local capture')
  }
  return origin+'/deals/'+dealId
}

async function fits(page:Page,panel:Locator,width:number) {
  expect(page.viewportSize()?.width).toBe(width)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  expect(await panel.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1)
  expect(await panel.evaluate(el=>Array.from(el.querySelectorAll('button,input,select,summary')).some(control=>{
    const b=control.getBoundingClientRect()
    return b.width>0 && (b.left< -1 || b.right>innerWidth+1)
  }))).toBe(false)
}

async function openPanel(page:Page,dealId:string,step:6|13) {
  const path=target(dealId)+'?step='+step
  await page.goto(path)
  await expect(page).toHaveURL(path)
  const summary=page.getByText('運賃の根拠・実費照合（社内専用）',{exact:true})
  await expect(summary).toBeVisible()
  const panel=summary.locator('..')
  const selector=panel.getByRole('combobox',{name:'商品・数量別の見積',exact:true})
  await expect(selector).toHaveCount(0)
  await summary.press('Enter')
  await expect(selector).toBeVisible({timeout:15000})
  // The product also has unpriced 100/200/300-unit alternatives.
  const option=selector.locator('option').filter({hasText:/100個\s*／\s*合成製造所 0\s+v\d+/})
  await expect(option).toHaveCount(1)
  const value=await option.getAttribute('value')
  if (!value) throw Error('Missing synthetic supplier quote')
  await selector.selectOption(value)
  await expect(selector).toHaveValue(value)
  await expect(panel.getByText(step===6?'保存送料 ／ 1 USD':'提示 第1回 ／ 1 USD',{exact:true})).toBeVisible()
  return panel
}

async function checkReference(panel:Locator,dealId:string) {
  await expect(panel.getByText('参考運賃 v1',{exact:true})).toBeVisible()
  const costs=panel.getByText('送料の内訳と適用条件',{exact:true})
  await costs.press('Enter')
  await expect(panel.getByText(source(dealId),{exact:true})).toBeVisible()
  for (const title of ['物流会社','課金重量','原資料の総額']) {
    const pair=panel.locator('dt').filter({hasText:new RegExp('^'+title+'$')}).locator('..')
    await expect(pair.locator('dd')).toHaveText('未確認')
  }
  await costs.press('Enter')
}

/** Called by the isolated staff session after saving the one priced line,
 * before the offer is issued. No supplier tariff or currency is inferred. */
export async function enterFreight(page:Page,dealId:string) {
  const panel=await openPanel(page,dealId,6)
  await expect(panel.getByText('運賃未確認',{exact:true})).toBeVisible()
  await panel.getByText('運賃の根拠を登録する',{exact:true}).press('Enter')
  await panel.getByRole('combobox',{name:'確認区分',exact:true}).selectOption('reference')
  for (const name of ['provider_id','method','currency']) await expect(panel.locator(`select[name="${name}"]`)).toHaveValue('')
  await panel.getByLabel('原資料名・版・確認日',{exact:true}).fill(source(dealId))
  await panel.getByRole('checkbox',{name:'根拠と未確認の項目を確認しました。',exact:true}).check()
  await fits(page,panel,390)
  await panel.getByRole('button',{name:'運賃の根拠を記録',exact:true}).click()
  await expect(panel.getByText('記録しました。',{exact:true})).toBeVisible()
  await expect(panel.getByText('参考運賃 v1',{exact:true})).toBeVisible()
  const saved=await openPanel(page,dealId,6)
  await checkReference(saved,dealId)
  await expect(saved.getByText('運賃の根拠を改訂する',{exact:true})).toBeVisible()
  await fits(page,saved,390)
}

async function assignedCarrier(page:Page,dealId:string) {
  const path=target(dealId)+'/shipping'
  await page.goto(path)
  await expect(page).toHaveURL(path)
  const shipment=page.getByRole('region',{name:'製造ロット・出荷・検収',exact:true})
  await shipment.getByRole('button',{name:'配送・検収 3便',exact:true}).click()
  await shipment.getByText('区間別の担当・期限・引継ぎ',{exact:true}).press('Enter')
  const domestic=shipment.locator('summary').filter({hasText:/^国内配送\s*／/})
  await expect(domestic).toHaveCount(1)
  const ref=(await domestic.innerText()).match(/Synthetic domestic\s*\/\s*Synthetic domestic ([a-f0-9]{6})\s*／/)
  if (!ref) throw Error('A carrier assigned to this synthetic shipment is required')
  return 'Synthetic domestic '+ref[1]+'（'+ref[1]+'）'
}

async function fillLine(panel:Locator,index:number,carrier:string,dealId:string) {
  const group=panel.getByRole('group',{name:'明細 '+index,exact:true})
  await group.getByRole('combobox',{name:'物流会社',exact:true}).selectOption({label:carrier})
  await group.getByLabel('請求書番号',{exact:true}).fill(invoice(dealId))
  await group.getByLabel('明細番号・配賦番号',{exact:true}).fill('L1')
  // Synthetic USD invoice for this quote's three deliveries combined.
  await group.getByRole('combobox',{name:'請求通貨',exact:true}).selectOption('USD')
  await group.getByLabel('請求総額（追加料金込み）',{exact:true}).fill('1.25')
  await group.getByLabel('うち追加料金（不明は空欄）',{exact:true}).fill('0.25')
}

async function checkTotals(panel:Locator) {
  await expect(panel.getByText('実費照合 v1 ／ 1.25 USD',{exact:true})).toBeVisible()
  await expect(panel.getByText('参考差額（実費 − 保存送料） 0.25 USD',{exact:true})).toBeVisible()
}

/** Called in the same staff session once all three plans have been accepted. */
export async function reconcileFreight(page:Page,dealId:string) {
  const carrier=await assignedCarrier(page,dealId)
  const panel=await openPanel(page,dealId,13)
  await checkReference(panel,dealId)
  await expect(panel.getByText(/^検収済み 3便/)).toBeVisible()
  await expect(panel.getByText('運賃の根拠を改訂する',{exact:true})).toHaveCount(0)
  await panel.getByText('納品済みの実費を照合する',{exact:true}).press('Enter')
  await fillLine(panel,1,carrier,dealId)
  await panel.getByRole('button',{name:'明細を追加',exact:true}).click()
  await fillLine(panel,2,carrier,dealId)
  await panel.getByRole('checkbox',{name:/全便の請求明細/}).check()
  const submit=panel.getByRole('button',{name:'照合結果を記録',exact:true})
  await submit.click()
  await expect(panel.getByRole('alert')).toHaveText('同じ請求明細が重複しています。')
  await expect(panel.getByText(/^実費照合 v/)).toHaveCount(0)
  await panel.getByRole('button',{name:'明細 2 を外す',exact:true}).click()
  await submit.click()
  await expect(panel.getByText('記録しました。',{exact:true})).toBeVisible()
  await checkTotals(panel)
  const saved=await openPanel(page,dealId,13)
  await checkReference(saved,dealId)
  await checkTotals(saved)
  await saved.getByText('照合した請求明細',{exact:true}).press('Enter')
  await expect(saved.getByText(invoice(dealId)+'・L1',{exact:false})).toHaveCount(1)
  await expect(saved.getByText('総額 1.25 USD ／ うち追加分 0.25 USD',{exact:true})).toBeVisible()
  await fits(page,saved,1366)
}
