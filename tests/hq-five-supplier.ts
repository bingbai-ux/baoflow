import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import { expect, type Page } from '@playwright/test'
import { measureTask } from './hq-five-counts'
import { limitDesk } from './hq-five-login'

const home = 'http://127.0.0.1:3200/factory'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const amount = '10.0000'
type Context = {
  actor_role: string, factory_name: string, production: unknown,
  order: { id: string, status: string, factory_id: string, order_no: string, quantity: number, factory_total_usd: string,
    snapshot: { item_name: string, spec_revision: string, quantity_unit: string } },
  registered_bank: { factory_id: string, source: string, data: unknown },
  terms: { id: string, created_by: string, bank_snapshot: unknown }[],
  agreement: { order_id: string, terms_id: string, approved_at: string } | null,
  transfers: { id: string, reference: string, created_by: string }[],
  acknowledgments: { id: string }[],
}
type Read = () => Promise<Context>
// Carry only the IDs across the two normal sign-ins. The second visit must
// read its own approved version and the salesperson's pending report.
const proposed = new WeakMap<Page, { order: string, terms: string, actor: string }>()

async function ownOrder(page: Page, orderId: string, read: Read) {
  await limitDesk(page.context())
  if (!uuid.test(orderId) || page.url() !== home) throw Error()
  const context = await read()
  const { order, registered_bank: bank } = context
  if (context.actor_role !== 'factory' || context.factory_name !== '合成製造所 0' || context.production !== null ||
      order.id !== orderId || order.status !== 'ordered' || !order.order_no || !order.snapshot.item_name ||
      !uuid.test(order.factory_id) || !uuid.test(order.snapshot.spec_revision) || order.quantity !== 100 ||
      order.snapshot.quantity_unit !== '個' || !/^10(?:\.0{1,4})?$/.test(order.factory_total_usd) ||
      bank.factory_id !== order.factory_id || bank.source !== 'factories.bank_info' ||
      !same(bank.data, { raw: 'Synthetic factory bank original' }) || context.acknowledgments.length) throw Error()
  await expect(page.locator('header').getByText('合成 factory', { exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: context.factory_name, exact: true })).toBeVisible()
  const orders = page.getByRole('navigation', { name: '工厂工作台' }).locator('a[href="/factory?view=orders"]')
  await expect(orders).toHaveAttribute('aria-current', 'page')
  await expect(orders).toHaveText('订单 (1)')
  return context
}

async function openOrder(page: Page, { order }: Context, proposing: boolean) {
  const action = proposing ? '提交生产周期和付款条件' : '核对银行流水，登记实际到账'
  const link = page.getByRole('link', { name: action + ' →', exact: true })
  const path = '/factory/orders/' + order.id
  await expect(link).toHaveAttribute('href', path)
  await expect(link.locator('..')).toContainText(order.order_no + ' · ' + order.snapshot.item_name)
  const finish = measureTask(page, proposing ? 'factory-propose-terms' : 'factory-ack-receipt')
  await link.click()
  await expect(page).toHaveURL(home + '/orders/' + order.id)
  const desk = page.locator('.factory-order-work')
  await expect(desk).toHaveAttribute('lang', /^(ja|zh-CN)$/)
  const ja = await desk.getAttribute('lang') === 'ja'
  const turn = desk.getByRole('region', { name: ja ? '工場発注の次の対応' : '订单下一步', exact: true })
  await expect(turn.locator(':scope > p').first()).toHaveText(
    order.order_no + ' · 100' + (ja ? '個' : '件') + ' · USD ' + order.factory_total_usd)
  await expect(turn.getByRole('heading', { level: 2 })).toHaveText(order.snapshot.item_name)
  await expect(turn.locator('strong')).toHaveText(ja ? (proposing ? '製造日数と支払条件を提示' : '銀行明細を確認し着金を記録') : action)
  return { desk, turn, ja, finish }
}

function checkTerms(c: Context) {
  const [term] = c.terms
  if (c.terms.length !== 1 || !uuid.test(term.id) || !uuid.test(term.created_by) ||
      !same(term.bank_snapshot, c.registered_bank)) throw Error()
  expect(term).toMatchObject({
    order_id: c.order.id, version: 1, total_usd: amount, upfront_usd: amount, lead_days: 20,
    payment_mode: 'full_prepaid', balance_due: 'before_shipment',
  })
  return term
}

export async function proposeSupplier(page: Page, orderId: string, read: Read) {
  let stage = '本人の未提案発注'
  try {
    const before = await ownOrder(page, orderId, read)
    if (proposed.has(page) || before.terms.length || before.agreement !== null || before.transfers.length) throw Error()
    stage = '工場ホームから製造条件へ'
    const { desk, turn, ja, finish } = await openOrder(page, before, true)
    const submit = page.getByRole('button', { name: /^(この最終条件を営業へ提示する|提交最终条款给 BAO)$/ })
    const form = desk.locator('form').filter({ has: submit })
    await form.getByRole('combobox', { name: /^(支払方法|付款方式)$/ }).selectOption('full_prepaid')
    await form.getByLabel(/^(製造前に必要な着金額|开工前应到账金额)/).fill('10')
    await form.getByRole('combobox', { name: /^(残金の支払時期|尾款支付时间)$/ }).selectOption('before_shipment')
    await form.getByLabel(/^(製造に必要な日数|生产周期)/).fill('20')
    stage = '全額前払い・20暦日の初回提案'
    if (page.url() !== home + '/orders/' + orderId) throw Error()
    await submit.click()
    await expect(turn.locator('strong')).toHaveText(ja ? 'BAOが条件と振込先を確認中' : '等待 BAO 确认条款和收款账户')
    const panel = desk.locator('section.factory-terms')
    await expect(panel.getByRole('heading')).toHaveText(ja ? '営業確認待ち条件 第1版' : '第 1 版条款，等待 BAO 确认')
    await expect(panel).toContainText(ja ? '全額前払 · 前払 USD 10.0000 / 総額 USD 10.0000' : '全额预付 · 预付 USD 10.0000 / 总额 USD 10.0000')
    await expect(panel).toContainText(ja ? '出荷前 · 製造 20暦日' : '发货前 · 生产周期 20个自然日')
    stage = '保存された条件版と発注原本'
    const after = await read()
    const term = checkTerms(after)
    if (!same(after, { ...before, terms: after.terms })) throw Error()
    await finish()
    proposed.set(page, { order: orderId, terms: term.id, actor: term.created_by })
    return { terms_id: term.id }
  } catch {
    throw Error('合成工場の条件提案を確認できません。' + stage)
  }
}

export async function ackSupplier(page: Page, orderId: string, reportId: string, day: string, read: Read) {
  let stage = '本人の提案・営業の合意と未確認の報告'
  try {
    const saved = proposed.get(page)
    if (saved?.order !== orderId || !uuid.test(reportId) || !/^\d{4}-\d\d-\d\d$/.test(day)) throw Error()
    const before = await ownOrder(page, orderId, read)
    const term = checkTerms(before)
    const [report] = before.transfers
    if (term.id !== saved.terms || term.created_by !== saved.actor || before.agreement?.order_id !== orderId ||
        before.agreement.terms_id !== term.id || before.agreement.approved_at.slice(0, 10) !== day ||
        before.transfers.length !== 1 || !uuid.test(report.created_by) || report.created_by === saved.actor ||
        !report.reference.startsWith('test-') || !uuid.test(report.reference.slice(5))) throw Error()
    expect(report).toMatchObject({ id: reportId, order_id: orderId, terms_id: term.id, amount_usd: amount, sent_on: day })
    stage = '同一注文・送金番号と未確認額'
    const { desk, turn, ja, finish } = await openOrder(page, before, false)
    const choice = page.getByRole('combobox', { name: /^(営業の送金記録|BAO 汇款记录)$/ })
    const form = desk.locator('form').filter({ has: choice })
    await expect(choice.locator('option')).toHaveCount(2)
    await expect(choice.locator('option[value="' + reportId + '"]')).toHaveText(day + ' · USD ' + amount)
    await choice.selectOption(reportId)
    await expect(form.locator('#receipt-remaining span')).toHaveText((ja ? '送金番号 ' : '汇款编号 ') + report.reference)
    await expect(form.locator('#receipt-remaining strong')).toHaveText('USD ' + amount)
    const reference = 'test-' + randomUUID()
    await form.getByLabel(/^(銀行で確認した着金額|银行实际到账金额)/).fill('10')
    await form.getByLabel(/^(銀行着金日|银行到账日期)$/).fill(day)
    await form.getByLabel(/^(着金明細の一意な番号|到账流水号)/).fill(reference)
    const confirm = form.getByRole('button', { name: /^(銀行着金を確認して記録する|确认并登记到账)$/ })
    await expect(confirm).toBeDisabled()
    await form.getByRole('checkbox', { name: /^(自社銀行明細で実際の着金を確認した|已在本厂银行流水中核实实际到账)$/ }).check()
    stage = '合成受取記録と校正待ち'
    await expect(choice).toHaveValue(reportId)
    if (page.url() !== home + '/orders/' + orderId) throw Error()
    await confirm.click()
    await expect(turn.locator('strong')).toHaveText(ja ? 'BAOの校正データ登録待ち' : '等待 BAO 上传校样')
    await expect(choice).toHaveCount(0)
    const history = desk.locator('details.factory-history').filter({ has: page.locator('summary').filter({
      hasText: /^(送金・着金履歴|汇款与到账记录) （1 \/ 1）$/,
    }) })
    await history.locator('summary').click()
    await expect(history.getByText((ja ? '工場着金確認 ' : '工厂到账 ') + day + ' · USD ' + amount + ' · ' + reference, { exact: true })).toBeVisible()
    stage = '受取原本の本人・報告ID・金額・日付'
    const after = await read()
    if (!same(after, { ...before, acknowledgments: after.acknowledgments }) ||
        after.acknowledgments.length !== 1 || !uuid.test(after.acknowledgments[0].id)) throw Error()
    expect(after.acknowledgments[0]).toMatchObject({ order_id: orderId, report_id: reportId, amount_usd: amount,
      received_on: day, bank_reference: reference, created_by: saved.actor })
    await finish()
    proposed.delete(page)
  } catch {
    throw Error('合成工場の受取を確認できません。' + stage)
  }
}
