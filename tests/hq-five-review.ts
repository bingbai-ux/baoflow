import { expect, type Page } from '@playwright/test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { measureTask } from './hq-five-counts'
import { limitDesk } from './hq-five-login'

const origin = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const name = '合成製造所 0'

// Only the split-delivery exercise starts with a clean assessment history.
// Keep the existing blocked PO check, then use the staff menu for the first review.
export async function recordFiveReview(page: Page, staff: SupabaseClient, dealId: string, supplier: string,
  quoteId: string, image: (name: string) => Promise<void>) {
  let stage = '合成案件と営業本人'
  try {
    await limitDesk(page.context())
    if (![dealId, supplier, quoteId].every(id => uuid.test(id)) ||
        (staff as unknown as {supabaseUrl: string}).supabaseUrl.replace(/\/$/, '') !== 'http://127.0.0.1:56081' ||
        page.url() !== origin + '/deals/' + dealId + '/settlement') throw Error()
    const { data: { user }, error } = await staff.auth.getUser()
    if (error || !user?.email?.startsWith('cup-') || !user.email.endsWith('@example.test') ||
        !uuid.test(user.email.slice(4, -'@example.test'.length))) throw Error()
    const [profile, deal, quote, factory] = await Promise.all([
      staff.from('profiles').select('role,display_name').eq('id', user.id).single(),
      staff.from('deals').select('deal_name,simple_status').eq('id', dealId).eq('sales_user_id', user.id).single(),
      staff.from('deal_quotes').select('quantity,quantity_unit').eq('deal_id', dealId)
        .eq('id', quoteId).eq('factory_id', supplier).single(),
      staff.from('factories').select('factory_name,contact_email').eq('id', supplier).single(),
    ])
    if (profile.error || profile.data.role !== 'sales' || profile.data.display_name !== '合成 staff' ||
        deal.error || deal.data.deal_name !== 'コーヒースタンド 紙カップ' || deal.data.simple_status !== 'paid' ||
        quote.error || quote.data.quantity !== 100 || quote.data.quantity_unit !== '個' ||
        factory.error || factory.data.factory_name !== name || factory.data.contact_email !== 'cup-' + supplier + '@example.test') throw Error()

    const now = Date.now()
    const day = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' })
    const through = new Date(now + 30 * 86400000).toISOString().slice(0, 10)
    const review = {
      kind: 'cup', decision: 'approved', reviewed_on: day, valid_through: through, unit: '個', capacity: 1200,
      equipment: '合成カップ工場 1号成形機', checks: '合成350ml・漏れの検査',
      evidence: 'INTERNAL-ASSESSMENT', action: '検証用の監査を確認',
    }
    async function read() {
      const result = await staff.rpc('phase1_factory_review_history', {
        p_factory: supplier, p_before: null, p_from: day, p_through: day,
      })
      if (result.error || !result.data) throw Error()
      return result.data
    }
    stage = '未評価の工場と発注保留'
    expect(await read()).toMatchObject({ revision: 0, history: [] })
    const finish = measureTask(page, 'staff-factory-review')
    const back = page.getByRole('link', { name: '案件へ戻る', exact: true })
    await expect(back).toHaveAttribute('href','/deals/' + dealId)
    await back.click()
    await expect(page).toHaveURL(origin + '/deals/' + dealId)
    await expect(page.getByRole('button', { name: 'この内容で工場に発注する', exact: true })).toBeDisabled()
    stage = '案件から同じ工場の評価へ'
    const path = '/master?tab=factories&id=' + supplier + '&review=1'
    const selected = origin + path
    const link = page.getByRole('link', { name: /工場の評価を確認/ })
    await expect(link).toHaveAttribute('href',path)
    await link.click()
    await expect(page).toHaveURL(selected)
    const panel = page.getByRole('dialog', { name: '工場評価・検収実績', exact: true })
    const owned = panel.getByText(name + ' · 社内専用', { exact: true })
    async function close() {
      await page.keyboard.press('Escape')
      await expect(panel).toHaveCount(0)
    }
    await expect(owned).toBeVisible()
    await expect(panel).toContainText('評価が未登録です。')
    stage = '紙カップの初回承認'
    await panel.getByRole('button', { name: '評価を記録', exact: true }).click()
    await panel.getByLabel('評価対象').selectOption(review.kind)
    await panel.getByLabel('発注の判断').selectOption(review.decision)
    await expect(panel.getByLabel('確認日', { exact: true })).toHaveValue(day)
    await panel.getByLabel('有効期限').fill(through)
    await panel.getByLabel('製造所・設備').fill(review.equipment)
    await panel.getByLabel('対象の規格・用途・検査範囲').fill(review.checks)
    await panel.getByLabel('確認した日産能力').fill(String(review.capacity))
    await panel.getByLabel('数量単位').selectOption(review.unit)
    await panel.getByLabel('根拠資料の名称・版・保管先').fill(review.evidence)
    await panel.getByLabel('判断の理由・是正内容').fill(review.action)
    if (page.url() !== selected) throw Error()
    await Promise.all([
      page.waitForEvent('dialog').then(async dialog => {
        if (dialog.type() !== 'confirm' || dialog.message() !== name + 'の紙カップを「承認」で記録しますか？ 新規の発注判断に反映されます。') {
          await dialog.dismiss()
          throw Error()
        }
        await dialog.accept()
      }),
      panel.getByRole('button', { name: '評価を確認して保存', exact: true }).click(),
    ])
    await expect(panel).toContainText('評価を記録しました（第1版）')
    await expect(panel).toContainText('検収実績はまだありません。')
    await close()

    stage = '工場を再照会し適用前の第1版を照合'
    await page.getByRole('button', { name: '製品別の工場評価・検収実績', exact: true }).click()
    await expect(owned).toBeVisible()
    const current = panel.getByRole('listitem')
    await expect(current).toHaveCount(1)
    await expect(current).toContainText('日産 1,200個')
    await expect(current).toContainText(through + ' まで')
    await panel.getByText('根拠・是正の履歴（1件）', { exact: true }).click()
    const article = panel.getByRole('article')
    await expect(article).toHaveCount(1)
    await expect(article.getByRole('heading')).toHaveText('第1版 · 紙カップ · 承認')
    for (const text of [day + ' 確認 ／ ' + through + ' まで', review.equipment, review.checks,
      '日産 1,200個', review.evidence, review.action, profile.data.display_name + ' が', '適用 0件']) {
      await expect(article).toContainText(text)
    }
    const saved = await read()
    expect(saved).toMatchObject({
      revision: 1, history: [{ ...review, revision: 1, reviewer: profile.data.display_name, orders: 0 }],
    })
    expect(saved.current).toEqual({ cup: { revision: 1, decision: 'approved', through, unit: '個', capacity: 1200 } })
    await image('factory-review')
    await close()
    stage = '承認された工場の案件へ戻る'
    const menu = page.getByRole('navigation', { name: 'メインメニュー', exact: true })
    await menu.getByRole('link', { name: 'ホーム', exact: true }).click()
    await expect(page).toHaveURL(origin + '/')
    const cases = page.getByRole('table', { name: '案件一覧', exact: true })
    const row = cases.locator('a#case-' + dealId)
    const next = '/deals/' + dealId + '?step=9&from=%2F'
    await expect(row).toHaveAccessibleName(deal.data.deal_name)
    await expect(row).toHaveAttribute('href', next)
    await row.click()
    await expect(page).toHaveURL(origin + next)
    await finish()
  } catch {
    throw Error('合成工場の初回評価を確認できません。' + stage)
  }
}
