import { randomUUID } from 'node:crypto'
import {shipmentTimestamp} from './local/production-dates'
import {measureTask} from './hq-five-counts'
import { expect, type Page } from '@playwright/test'

const origin = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const steps = [
  ['import', 'food_filed', '食品届出の提出'],
  ['export', 'china_received', '中国物流拠点で受領'],
  ['export', 'export_cleared', '輸出許可'],
  ['international', 'international_departed', '国際輸送出発'],
  ['international', 'japan_arrived', '日本到着'],
  ['import', 'food_cleared', '食品届出の審査通過'],
  ['import', 'import_permit', '輸入許可'],
  ['domestic', 'out_for_delivery', '顧客への配送中'],
  ['domestic', 'carrier_delivered', '配送会社の配達完了'],
] as const

// 第一便の成功操作だけを通常の担当画面で行う。権限・順序違反の確認は元の通し試験が担う。
export async function recordShipment(
  page: Page, role: (name: string) => Promise<void>, orderId: string,
  plan: { id: string, shipping_ref: string }, actor: string, kind: string, dispatchedAt: string,
): Promise<void> {
  const step = steps.find(([owner, event]) => actor === owner && kind === event)
  if (!step || process.env.BAO_TEST_STACK !== 'isolated' || process.env.NEXT_PUBLIC_APP_URL !== origin ||
      !/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT || '') ||
      !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') || new URL(page.url()).origin !== origin ||
      !uuid.test(orderId) || !uuid.test(plan.id) || !plan.shipping_ref.startsWith('SYN-') ||
      !uuid.test(plan.shipping_ref.slice(4))) throw Error('専用環境の合成便と担当区間を確認できません')

  const title = step[2]
  let stage = '担当者のログイン'
  try {
    await role(actor)
    if (new URL(page.url()).origin !== origin) throw Error('専用環境外')
    stage = '担当便の選択'
    const list = '/logistics/shipments'
    const path = `${list}/${orderId}?plan=${plan.id}`
    await expect(page).toHaveURL(origin + list)
    const finish=measureTask(page,actor+'-'+kind)
    const link = page.locator(`a.partner-order[href="${path}"]`).filter({ hasText: plan.shipping_ref })
    await link.click()
    await expect(page).toHaveURL(origin + path)
    const view = page.getByRole('region', { name: '担当便の進み方', exact: true })
    const selected = view.getByLabel('便を選択')
    await expect(selected).toHaveValue(plan.id)
    await expect(view.getByRole('heading').filter({ hasText: plan.shipping_ref })).toBeVisible()

    stage = '担当ごとの表示範囲'
    for (const [owner, marker] of [
      ['export', 'Synthetic export depot'], ['import', 'Synthetic manufacturer'],
      ['domestic', 'Synthetic domestic recipient'],
    ]) {
      if (actor === owner) await expect(view).toContainText(marker)
      else await expect(view).not.toContainText(marker)
    }

    stage = '実績の入力'
    const button = page.getByRole('button', { name: title + 'を記録', exact: true })
    const form = view.locator('form').filter({ has: button })
    await expect(form).toBeVisible()
    // Use the same isolated clock and browser timezone as the factory.
    const stamp = await shipmentTimestamp(page, dispatchedAt)
    const reference = 'REF-' + randomUUID()
    await form.getByLabel('実際の日時（この端末の現地時間）').fill(stamp)
    await form.getByLabel('追跡番号・便名・許可番号など').fill(reference)
    await form.getByLabel('情報源・書類名').fill('Synthetic logistics proof')
    await form.getByLabel('確認した内容・証拠の管理番号').fill('Synthetic verified custody record')
    await form.getByRole('checkbox', { name: '予定ではなく、担当する便の実績を証拠と照合しました。' }).check()
    stage = '記録の保存'
    await form.getByRole('button', { name: title + 'を記録', exact: true }).click()
    await expect(view.getByRole('status').filter({hasText:'記録しました。'})).toBeVisible({timeout:15000})

    stage = '保存した便の選択状態'
    await expect(selected).toHaveValue(plan.id)
    stage = '同じ実績を二度入力できないこと'
    await expect(button).toHaveCount(0)
    stage = '実績の履歴を表示'
    const history = view.locator('details').filter({has: page.locator('summary').filter({hasText:'確認した実績'})})
    await history.locator('summary').click()
    stage = '本人が入力した証拠番号'
    const report = history.locator('li').filter({has:page.getByText(reference,{exact:true})})
    await expect(report).toBeVisible()
    stage = '同じ便の実績名'
    await expect(report).toContainText(' ／ ' + title)
    stage = '画面操作数'
    await finish()
  } catch {
    // Playwright のエラーにログイン時の入力や配送先を含めない。
    const desk=page.getByRole('region',{name:'担当便の進み方',exact:true})
    const signals=await desk.evaluateAll(nodes=>nodes.map(el=>{
      const text=el.textContent||''
      return [el.querySelectorAll('form :invalid').length,el.querySelectorAll('[role=alert]').length,
        ...['記録しました','実績日時','実際の日時','先に必要','結果が不明','できません','有効な担当','期限'].map(v=>Number(text.includes(v)))]
    }))
    throw Error(`${title}で「${stage}」を確認できません (${signals.join('/')})`)
  }
}
