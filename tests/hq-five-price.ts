import { isDeepStrictEqual } from 'node:util'
import { expect, type Page } from '@playwright/test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { measureTask } from './hq-five-counts'
import { limitDesk } from './hq-five-login'

const origin = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
type Scope = {
  dealId: string, supplier: string, quoteId: string, productId: string,
  variantId: string, revision: string, invitationId: string,
}

// 工場の回答・商品仕様は読むだけ。最初の売値だけを営業画面で保存する。
export async function saveFirstPrice(page: Page, staff: SupabaseClient, scope: Scope): Promise<void> {
  await limitDesk(page.context())
  const { dealId, supplier, quoteId, productId, variantId, revision, invitationId } = scope
  if (page.url() !== origin + '/' || (page.viewportSize()?.width ?? Infinity) >= 768 ||
      (staff as unknown as { supabaseUrl: string }).supabaseUrl.replace(/\/$/, '') !== 'http://127.0.0.1:56081' ||
      ![dealId, supplier, quoteId, productId, variantId, revision, invitationId].every(id => uuid.test(id))) {
    throw Error('専用の合成案件と営業の見積明細が必要です')
  }
  const read = async () => {
    const { data, error } = await staff.from('deal_quotes')
      .select('id,deal_id,variant_id,factory_id,spec_revision,quantity_unit,quantity,source_type,version,factory_response,factory_unit_price_usd,plate_fee_usd,china_freight_usd,exchange_rate,total_cost_usd,selling_price_jpy,total_billing_jpy,total_billing_tax_jpy')
      .eq('deal_id', dealId).eq('id', quoteId).eq('factory_id', supplier).single()
    if (error || !data) throw Error()
    expect(data).toMatchObject({
      id: quoteId, deal_id: dealId, variant_id: variantId, factory_id: supplier, spec_revision: revision,
      quantity: 100, quantity_unit: '個', source_type: 'rfq_response', factory_unit_price_usd: 0.1,
      factory_response: {
        invitation_id: invitationId,
        line: { product_id: productId, variant_id: variantId, spec_revision: revision, quantity_unit: '個',
          quantity: 100, unit_price_usd: 0.1, pcs_per_carton: 20 },
      },
    })
    return data
  }
  let stage = '営業本人と担当案件'
  try {
    const { data: { user }, error } = await staff.auth.getUser()
    if (error || !user?.email?.endsWith('@example.test')) throw Error()
    const assigned = await staff.from('deals').select('deal_name').eq('id', dealId).eq('sales_user_id', user.id).single()
    if (assigned.error || assigned.data?.deal_name !== 'コーヒースタンド 紙カップ') throw Error()
    stage = '初回の工場回答と仕様版'
    const before = await read()
    if (before.selling_price_jpy !== null) throw Error()
    stage = 'スマホのホームから担当案件を開く'
    const cases = page.getByRole('table', { name: '案件一覧', exact: true })
    const link = cases.locator('a#case-' + dealId)
    await expect(link).toHaveAccessibleName(assigned.data.deal_name)
    // The home list links to the next action. Preserve its return path
    // while reviewing the original factory response before pricing.
    const step = (n: number) => '/deals/' + dealId + '?step=' + n + '&from=%2F'
    const entry = await link.getAttribute('href')
    if (!entry || ![step(3), step(4), step(6)].includes(entry)) throw Error()
    const finish = measureTask(page, 'staff-price-first')
    await link.click()
    await expect(page).toHaveURL(origin + entry)
    stage = '案件の工程から工場回答へ移動'
    const route = page.getByRole('region', { name: '工程と納期', exact: true })
    const menu = route.locator('button[aria-controls="case-stages"]')
    if (entry === step(6)) {
      await menu.click()
      await route.getByRole('list', { name: '工程の進み具合' }).getByRole('button', { name: /工場見積/ }).click()
      await expect(page).toHaveURL(url => url.href === origin + step(3) || url.href === origin + step(4))
    }
    if (page.url() === origin + step(3)) {
      await menu.click()
      await route.getByRole('group', { name: 'この工程の作業' }).getByRole('button', { name: /^工場回答/ }).click()
    }
    await expect(page).toHaveURL(origin + step(4))
    await expect(page.locator('#factory-reply-' + variantId)).toBeVisible()
    await page.getByRole('button', { name: '価格提示を開く', exact: true }).click()
    await expect(page).toHaveURL(origin + step(6))

    stage = '工場単価と為替・費用の入力'
    const panel = page.getByRole('region', { name: '価格の提示', exact: true })
    const row = panel.locator('tr').filter({ has: page.locator('#offer-unit-' + quoteId) })
    await expect(row.locator('th')).toContainText('100個')
    await expect(row.locator('th')).toContainText('合成製造所 0')
    await expect(row.locator('#offer-unit-' + quoteId)).toHaveValue('0.1')
    await expect(panel.getByText('消費税 10%', { exact: true })).toBeVisible()
    await panel.getByLabel('為替（円 / $）', { exact: true }).fill('150')
    await row.locator('#offer-fees-' + quoteId).fill('2')
    await row.locator('#offer-freight-' + quoteId).fill('1')
    await row.locator('#offer-sell-' + quoteId).fill('25.33')
    stage = '原価と提示金額の計算'
    await expect(row.locator('td[data-label="原価 円/個"]')).toHaveText('¥19.5')
    await expect(row.locator('td[data-label="総額 円・税別（税込）"]')).toHaveText('¥2,533（¥2,787）')
    stage = '初回価格の保存'
    if (page.url() !== origin + step(6)) throw Error()
    await panel.getByRole('button', { name: '価格を保存する', exact: true }).click()
    const summary = panel.getByRole('group', { name: '提示する見積の金額' }).getByRole('listitem')
    await expect(summary).toHaveCount(1)
    await expect(summary).toContainText('単価 ¥25.33（税別）/ 個')
    await expect(summary).toContainText('税込 ¥2,787')
    await finish()
    stage = '保存した価格と工場原本の照合'
    const after = await read()
    if (before.version !== after.version || !isDeepStrictEqual(before.factory_response, after.factory_response)) throw Error()
    expect(after).toMatchObject({
      plate_fee_usd: 2, china_freight_usd: 1, total_cost_usd: 13, exchange_rate: 150,
      selling_price_jpy: 25.33, total_billing_jpy: 2533, total_billing_tax_jpy: 2787,
    })
  } catch {
    throw Error('合成見積の価格保存を確認できません。' + stage)
  }
}
