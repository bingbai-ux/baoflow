import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { expect, type Page } from '@playwright/test'
import { factoryProgress } from '../src/lib/factory-workflow/next-action'
import { usdUnits, type FactoryWorkflowContext } from '../src/lib/factory-workflow/types'
import { measureTask } from './hq-five-counts'
import { limitDesk } from './hq-five-login'

const origin = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const evidence = '合成原本を照合', note = '合成合意'
const production = (deal: string, order: string) => '/deals/' + deal + '/production?order=' + order

// factory_order_context includes agreement evidence only for the staff reader.
type Context = FactoryWorkflowContext
type StaffRead = () => Promise<Omit<Context, 'agreement' | 'transfers'> & {
  agreement: (NonNullable<Context['agreement']> & {
    order_id: string; approved_by: string; bank_evidence: string; note: string
  }) | null
  transfers: (Context['transfers'][number] & { order_id: string; terms_id: string; created_by: string })[]
}>

async function fixture(read: StaffRead, orderId: string, stage: 'agree' | 'transfer' | 'receipt') {
  const c = await read()
  const { order, registered_bank: bank, agreement } = c
  const t = c.terms[0]
  if (c.actor_role !== 'staff' || c.deal_status !== 'paid' || order.id !== orderId ||
      ![orderId, order.deal_id, order.factory_id, t.id].every(id => uuid.test(id)) ||
      order.status !== 'ordered' || !order.order_no || order.quantity !== 100 ||
      order.snapshot.quantity_unit !== '個' || order.snapshot.specification?.template !== 'cup' ||
      c.factory_name !== '合成製造所 0' || bank.factory_id !== order.factory_id ||
      bank.source !== 'factories.bank_info' || !bank.updated_at || !same(bank.data, { raw: 'Synthetic factory bank original' }) ||
      !same(t.bank_snapshot, bank) || c.terms.length !== 1 || t.version !== 1 ||
      t.lead_days !== 20 || t.payment_mode !== 'full_prepaid' || t.balance_due !== 'before_shipment' ||
      ![t.total_usd, t.upfront_usd, order.factory_total_usd].every(value => usdUnits(value) === usdUnits('10')) ||
      c.production || c.acknowledgments.length || c.transfers.length !== Number(stage === 'receipt') ||
      factoryProgress(c).next !== stage) throw Error()
  if (stage !== 'agree' && (!agreement || agreement.order_id !== orderId || agreement.terms_id !== t.id ||
      !uuid.test(agreement.approved_by) || agreement.bank_evidence !== evidence || agreement.note !== note)) throw Error()
  return c
}

export async function agreeSupplier(page: Page, dealId: string, orderId: string, termsId: string, read: StaffRead) {
  let stage = '営業ホームと合成発注'
  try {
    await limitDesk(page.context())
    if (page.url() !== origin + '/' || ![dealId, orderId, termsId].every(id => uuid.test(id))) throw Error()
    const before = await fixture(read, orderId, 'agree')
    const { order, registered_bank: bank } = before
    const t = before.terms[0]
    if (order.deal_id !== dealId || t.id !== termsId) throw Error()
    const entry = '/deals/' + dealId + '?step=9&from=%2F'
    const row = page.getByRole('table', { name: '案件一覧', exact: true }).locator('a#case-' + dealId)
    await expect(row).toHaveAccessibleName('コーヒースタンド 紙カップ')
    await expect(row).toHaveAttribute('href', entry)
    const finish = measureTask(page, 'staff-supplier-agree')
    await row.click()
    await expect(page).toHaveURL(origin + entry)
    stage = '同じ案件の工場発注を選択'
    const path = production(dealId, orderId)
    const card = page.getByRole('region', { name: '発注ごとの確認', exact: true })
      .locator(':scope > div').filter({ has: page.locator('a[href="' + path + '"]') })
    await expect(card).toContainText(before.factory_name + ' · ' + order.order_no)
    await expect(card).toContainText('運営が条件・口座を確認')
    const link = card.getByRole('link', { name: '条件と支払いを開く →', exact: true })
    await expect(link).toHaveAttribute('href', path)
    await link.click()
    await expect(page).toHaveURL(origin + path)
    stage = '提案版と登録情報の照合'
    const panel = page.locator('.factory-flow')
    const turn = panel.getByRole('region', { name: '工場発注の次の対応', exact: true })
    await expect(turn).toContainText(order.order_no + ' · 100個 · USD ' + order.factory_total_usd)
    await expect(turn).toContainText('営業が最終条件と振込先を確認')
    await expect(panel.getByRole('heading', { name: '営業確認待ち条件 第1版', exact: true })).toBeVisible()
    const terms = panel.locator('.factory-conditions')
    await expect(terms).toContainText('全額前払 · 前払 USD ' + t.upfront_usd + ' / 総額 USD ' + t.total_usd)
    await expect(terms).toContainText('残金期限 出荷前 · 製造 20暦日')
    const registration = panel.locator('details').filter({ hasText: '登録銀行情報・出所を確認' })
    await registration.locator('summary').click()
    const source = registration.locator('p')
    if (await source.nth(0).innerText() !== bank.source + ' / 工場登録情報更新 ' + bank.updated_at ||
        await source.nth(1).innerText() !== bank.data?.raw) throw Error()
    stage = '同意記録と前払待ちの照合'
    await panel.getByLabel('銀行登録元を照合した根拠（工場には非公開）', { exact: true }).fill(evidence)
    await panel.getByLabel('取引条件への同意根拠', { exact: true }).fill(note)
    await panel.getByRole('checkbox', { name: '登録銀行の原文・出所を照合した', exact: true }).check()
    await panel.getByRole('button', { name: 'この条件と銀行確認を記録する', exact: true }).click()
    await expect(turn).toContainText('営業が前払分の送金を記録')
    const after = await fixture(read, orderId, 'transfer')
    if (!same(after.terms, before.terms) || !same(after.order, order)) throw Error()
    await finish()
  } catch { throw Error('合成発注の条件確認で停止しました。' + stage) }
}

export async function reportSupplier(page: Page, orderId: string, day: string, read: StaffRead) {
  let stage = '同意日と同一発注の照合'
  try {
    await limitDesk(page.context())
    if (!uuid.test(orderId) || !/^\d{4}-\d{2}-\d{2}$/.test(day) || new URL(page.url()).origin !== origin) throw Error()
    const before = await fixture(read, orderId, 'transfer')
    const { order, agreement } = before
    if (!agreement || agreement.approved_at.slice(0, 10) !== day ||
        page.url() !== origin + production(order.deal_id, orderId)) throw Error()
    const panel = page.locator('.factory-flow')
    const turn = panel.getByRole('region', { name: '工場発注の次の対応', exact: true })
    await expect(turn).toContainText(order.order_no + ' · 100個 · USD ' + order.factory_total_usd)
    await expect(turn).toContainText('営業が前払分の送金を記録')
    await expect(panel.getByText('送金実施の記録だけを保存します。銀行への送金は行われません。', { exact: true })).toBeVisible()
    stage = '合成の実施記録'
    const finish = measureTask(page, 'staff-supplier-transfer')
    const reference = 'TEST-' + randomUUID()
    await panel.getByLabel('実施した送金額（USD）', { exact: true }).fill('10')
    await panel.getByLabel('送金実施日', { exact: true }).fill(day)
    await panel.getByLabel('送金証跡の一意な番号', { exact: true }).fill(reference)
    await panel.getByRole('checkbox', { name: '実際に手動送金を実施し証跡を確認した', exact: true }).check()
    await panel.getByRole('button', { name: '送金実施を記録する', exact: true }).click()
    stage = '工場の着金待ちと記録の照合'
    await expect(turn).toContainText('工場が銀行明細で着金を確認')
    const after = await fixture(read, orderId, 'receipt')
    const row = after.transfers[0]
    if (!same(after.order, order) || !same(after.agreement, agreement) || !same(after.terms, before.terms) ||
        !uuid.test(row.id) || row.order_id !== orderId || row.terms_id !== agreement.terms_id ||
        row.created_by !== agreement.approved_by || row.reference !== reference.toLowerCase() ||
        row.sent_on !== day || usdUnits(row.amount_usd) !== usdUnits('10')) throw Error()
    await expect(panel.locator('summary').filter({ hasText: '送金・着金履歴 （1 / 0）' })).toBeVisible()
    await finish()
    return { report_id: row.id }
  } catch { throw Error('合成発注の送金記録で停止しました。' + stage) }
}
