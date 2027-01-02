import { expect, type Page } from '@playwright/test'
import { measureTask } from './hq-five-counts'
import { limitDesk } from './hq-five-login'

const app = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

// 運賃の記録後、同じ営業画面で審査する。ローカル受信と発行原本は呼出元で突合する。
export async function issueSalesOffer(
  page: Page, dealId: string, customerMail: string, verify: () => Promise<void>, fromHome = false,
): Promise<void> {
  await limitDesk(page.context())
  const target = app + '/deals/' + dealId + (fromHome ? '?step=6&from=%2F' : '?step=6')
  if (!uuid.test(dealId) || page.url() !== target ||
      !customerMail.startsWith('cup-') || !customerMail.endsWith('@example.test') ||
      !uuid.test(customerMail.slice(4, -'@example.test'.length)) ||
      !/@example\.test>?$/.test(process.env.RFQ_MAIL_FROM || '') ||
      !process.env.NODE_OPTIONS?.includes('/scripts/local-mailpit-fetch.cjs') ||
      typeof verify !== 'function') throw Error('専用の合成案件とローカル受信設定が必要です')

  let stage = '保存済みの数量・提示単価・税込額'
  try {
    const panel = page.getByRole('region', { name: '価格の提示', exact: true })
    const lines = panel.getByRole('group', { name: '提示する見積の金額' }).getByRole('listitem')
    await expect(lines).toHaveCount(1)
    await expect(lines).toBeVisible()
    await expect(lines).toContainText(/^100個/)
    await expect(lines).toContainText('単価 ¥25.33（税別）/ 個')
    await expect(lines).toContainText('税込 ¥2,787')

    stage = '初回の見積と合成宛先の確認'
    const finish = measureTask(page, 'staff-issue-offer')
    await panel.getByRole('button', { name: '第1回お見積を送る', exact: true }).click()
    const review = page.getByRole('dialog', { name: 'お見積を送る', exact: true })
    const confirm = review.getByRole('button', { name: '送る', exact: true })
    await expect(confirm).toBeEnabled()
    await expect(review.getByRole('status')).toHaveText('送付先　カップ係　' + customerMail)
    if (page.url() !== target) throw Error()

    stage = '隔離受信の受付記録'
    await confirm.click()
    await expect(panel.getByText(/^第1回 .+ メール送信受付$/)).toBeVisible({ timeout: 20000 })
    await finish()
    stage = '受信内容と発行原本の突合'
    await verify()
  } catch {
    // 宛先・確認用リンク・発行情報を出力しない。結果不明時に再送しない。
    throw Error('合成見積の確認を停止しました。' + stage)
  }
}
