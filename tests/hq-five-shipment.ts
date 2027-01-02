import { randomUUID } from 'node:crypto'
import type {DeliveryPlan} from '../src/lib/fulfillment/model'
import {shipmentTimestamp} from './local/production-dates'
import {measureTask} from './hq-five-counts'
import { expect, type Locator, type Page } from '@playwright/test'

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

// Use the same page and identity. A change of width must never replay a write.
export async function withShipmentViewport(page: Page, phone: boolean, operation: () => Promise<void>) {
  if (!phone) return operation()
  const prior = page.viewportSize()
  if (!prior) throw Error('元の画面サイズを確認できません')
  const size = {width:390, height:844}
  try {
    await page.setViewportSize(size)
    expect(page.viewportSize()).toEqual(size)
    await operation()
  } finally {
    await page.setViewportSize(prior)
  }
}

export async function checkShipmentWidth(surface: Locator) {
  await expect(surface).toBeVisible()
  const fits = await surface.evaluate(el => {
    const visible = [el,...el.querySelectorAll('button,input,select,textarea,summary,a[href]')]
    return document.documentElement.scrollWidth <= innerWidth + 1 && el.scrollWidth <= el.clientWidth + 1 &&
      visible.every(node => {
        const box = node.getBoundingClientRect()
        return !box.width || (box.left >= -1 && box.right <= innerWidth + 1)
      })
  })
  expect(fits, '一覧・操作欄が画面の横幅に収まること').toBe(true)
}

type Plan = { id: string, shipping_ref: string, quantity: number, cartons: number }
type Report = {
  id: string, plan_id: string, leg_id: string, created_by: string, kind: string,
  occurred_at: string, reference: string, source: string, evidence: string
}
type Split = {
  index: number, planned: readonly DeliveryPlan[], actorId: string | undefined,
  records: () => Promise<Report[] | null>
}

// Every split carton has the same quantity. Resolve by the original plan
// and leg IDs, never by quantity, display order or a shared destination.
async function reports(split: Split, actor: string, kind: string, count: number) {
  const {planned,actorId} = split
  const rows = await split.records()
  if (!rows || rows.length !== count || new Set(rows.map(r => r.id)).size !== count) throw Error()
  return planned.slice(0,count).map(p => {
    const leg = p.legs.filter(l => l.segment === actor)
    const row = rows.find(r => r.plan_id === p.id)
    if (!row || !uuid.test(row.id) || leg.length !== 1 || !leg[0].live || leg[0].revoked ||
        !uuid.test(leg[0].id) || row.leg_id !== leg[0].id || row.kind !== kind || row.created_by !== actorId ||
        row.source !== 'Synthetic logistics proof' || row.evidence !== 'Synthetic verified custody record') throw Error()
    return row
  })
}

// 全量直送は代表の1便、分納は全3便を各担当の通常画面で記録する。
export async function recordShipment(
  page: Page, role: (name: string) => Promise<void>, orderId: string,
  plan: Plan, actor: string, kind: string, dispatchedAt: string, split?: Split,
): Promise<void> {
  const step = steps.find(([owner, event]) => actor === owner && kind === event)
  if (!step || process.env.BAO_TEST_STACK !== 'isolated' || process.env.NEXT_PUBLIC_APP_URL !== origin ||
      !/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT || '') ||
      !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') || new URL(page.url()).origin !== origin ||
      !uuid.test(orderId) || !uuid.test(plan.id) || !plan.shipping_ref.startsWith('SYN-') ||
      !uuid.test(plan.shipping_ref.slice(4)) || plan.quantity !== 20 || plan.cartons !== 1)
    throw Error('専用環境の合成便と担当区間を確認できません')
  if (split) {
    const {planned,index,actorId} = split
    if (!actorId || !uuid.test(actorId) || ![0,1,2].includes(index) || planned.length !== 3 ||
        planned[index].id !== plan.id || planned[index].shipping_ref !== plan.shipping_ref ||
        new Set(planned.map(p => p.id)).size !== 3 || new Set(planned.map(p => p.shipping_ref)).size !== 3 ||
        planned.some(p => !uuid.test(p.id) || p.quantity !== 20 || p.cartons !== 1 ||
          !p.shipping_ref.startsWith('SYN-') || !uuid.test(p.shipping_ref.slice(4)) ||
          p.legs.filter(l => l.segment === actor && l.live && !l.revoked).length !== 1))
      throw Error('分納の3便と担当者を確認できません')
  }

  return withShipmentViewport(page, actor === 'export', () =>
    recordEvent(page, role, orderId, plan, step, dispatchedAt, split))
}

async function recordEvent(page: Page, role: (name: string) => Promise<void>, orderId: string,
  plan: Plan, [actor, kind, title]: typeof steps[number], dispatchedAt: string, split?: Split) {
  let stage = '担当者のログイン'
  try {
    await role(actor)
    if (new URL(page.url()).origin !== origin) throw Error('専用環境外')
    stage = '担当便の選択'
    const list = '/logistics/shipments'
    const path = `${list}/${orderId}?plan=${plan.id}`
    await expect(page).toHaveURL(origin + list)
    const finish=measureTask(page,actor+'-'+kind+(split?'-'+(split.index+1):''))
    const link = page.locator(`a.partner-order[href="${path}"]`).filter({ hasText: plan.shipping_ref })
    await expect(link).toContainText('・ ' + plan.quantity + '個')
    await checkShipmentWidth(link)
    await link.click()
    await expect(page).toHaveURL(origin + path)
    const view = page.getByRole('region', { name: '担当便の進み方', exact: true })
    const selected = view.getByLabel('便を選択')
    await expect(selected).toHaveValue(plan.id)
    await expect(view.getByRole('heading').filter({ hasText: plan.shipping_ref }))
      .toContainText(plan.shipping_ref + '・' + plan.quantity + '個・' + plan.cartons + '箱')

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
    stage = '同じ実績の未登録と他便の原本'
    const prior = split ? await reports(split, actor, kind, split.index) : []
    // Use the same isolated clock and browser timezone as the factory.
    const stamp = await shipmentTimestamp(page, dispatchedAt)
    const reference = 'REF-' + randomUUID()
    await form.getByLabel('実際の日時（この端末の現地時間）').fill(stamp)
    await form.getByLabel('追跡番号・便名・許可番号など').fill(reference)
    await form.getByLabel('情報源・書類名').fill('Synthetic logistics proof')
    await form.getByLabel('確認した内容・証拠の管理番号').fill('Synthetic verified custody record')
    await form.getByRole('checkbox', { name: '予定ではなく、担当する便の実績を証拠と照合しました。' }).check()
    stage = '実績の入力欄の横幅'
    await checkShipmentWidth(view)
    stage = '記録の保存'
    if (page.url() !== origin + path) throw Error()
    await expect(selected).toHaveValue(plan.id)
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
    if (split) {
      stage = '原本の便・担当区間・記録者・実績日時と他便の不変'
      const saved = await reports(split, actor, kind, split.index + 1)
      expect(saved.slice(0,split.index)).toEqual(prior)
      const actual = saved[split.index]
      const when = await page.evaluate(local => new Date(local).getTime(), stamp)
      if (actual.plan_id !== plan.id || actual.reference !== reference || Date.parse(actual.occurred_at) !== when)
        throw Error()
    }
    stage = '履歴の横幅'
    await checkShipmentWidth(view)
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
