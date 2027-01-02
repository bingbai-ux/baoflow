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
  if (new URL(page.url()).origin !== origin ||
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
  let stage = '初回の工場回答と仕様版'
  try {
    const before = await read()
    if (before.selling_price_jpy !== null) throw Error()
    const path = origin + '/deals/' + dealId + '?step='
    stage = '商品登録から工場回答への移動'
    await page.goto(path + '2')
    await expect(page).toHaveURL(path + '2')
    const route = page.getByRole('region', { name: '工程と納期', exact: true })
    const menu = route.locator('button[aria-controls="case-stages"]')
    const finish = measureTask(page, 'staff-price-first')
    await menu.click()
    await route.getByRole('list', { name: '工程の進み具合' }).getByRole('button', { name: /工場見積/ }).click()
    // 工場見積は、現在の工程に応じて「確認・依頼」か「工場回答」が開く。
    await expect(page).toHaveURL(url => url.href === path + '3' || url.href === path + '4')
    if (page.url() === path + '3') {
      await menu.click()
      await route.getByRole('group', { name: 'この工程の作業' }).getByRole('button', { name: /^工場回答/ }).click()
    }
    await expect(page).toHaveURL(path + '4')
    await expect(page.locator('#factory-reply-' + variantId)).toBeVisible()
    await page.getByRole('button', { name: '価格提示を開く', exact: true }).click()
    await expect(page).toHaveURL(path + '6')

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
    if (page.url() !== path + '6') throw Error()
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
