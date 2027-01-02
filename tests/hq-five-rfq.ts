import { expect, type Page } from '@playwright/test'
import type { RfqPreview } from '../src/lib/deals/rfq-preview'
import { measureTask } from './hq-five-counts'

const app = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
type Invitation = {
  invitation_id: string, form_token: string | null, form_status: string | null, responded_at: string | null,
}
type Form = {
  schema_version: number, stale: boolean,
  products: { id: string, variants: {
    id: string, spec_revision: string, quantity_unit: string, requested_quantities: number[],
    diagram: { id: string }, supply_terms_required: boolean,
  }[] }[],
}
type Reply = {
  product_id: string, variant_id: string, spec_revision: string, quantity_unit: string,
  quantity: number, unit_price_usd: number, moq: number, pcs_per_carton: number,
  carton_w_cm: number, carton_h_cm: number, carton_d_cm: number, gross_weight_kg: number,
  production_lead_days: number, supply_terms: { incoterm: string, named_place: string, valid_until: string },
}

function local(page: Page) {
  const env = process.env
  if (env.BAO_TEST_STACK !== 'isolated' || env.BAO_TEST_BUILT !== '1' || env.BAO_TEST_REVIEW !== 'fixture' ||
      env.NEXT_PUBLIC_APP_URL !== app || !env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') ||
      !/^bao-check-[a-f0-9]{12}$/.test(env.BAO_TEST_PROJECT || '') || new URL(page.url()).origin !== app) {
    throw Error('専用の合成見積試験に限ります')
  }
}

// 営業が回答通知から開いた案件をそのまま使い、営業の代理記録と顧客回答を区別する。
// 工場の一覧は既存の portal_factory_rfqs を読み、招待IDと回答リンクを照合するだけ。
export async function factoryRfq(
  desk: Page, role: (name: string) => Promise<void>, preview: RfqPreview,
  read: () => Promise<Invitation[]>, returned: {next:Page;check:()=>void},
) {
  const {next:page}=returned
  if(desk===page||page.context()!==desk.context())throw Error('営業の通知から同じ担当の案件を開いてください')
  local(page)
  let stage = '合成案件の依頼内容'
  try {
    const recipient = preview.recipients[0], line = preview.requested_lines[0]
    if (preview.schema_version !== 2 || !uuid.test(preview.deal_id) || preview.recipients.length !== 1 ||
        !recipient.factory_id || !uuid.test(recipient.factory_id) || recipient.name !== '合成製造所 0' ||
        recipient.email !== 'cup-' + recipient.factory_id + '@example.test' || preview.requested_lines.length !== 1 ||
        line.quantities.length !== 1 || line.quantities[0] !== 100 || line.quantity_unit !== '個' ||
        !line.spec_revision || !line.diagram || line.diagram.version !== 'D1') throw Error()
    const revision = line.spec_revision, drawing = line.diagram.id
    stage = '回答通知の案件と顧客による最新仕様の確認'
    const path = app + '/deals/' + preview.deal_id + '?step=3'
    await expect(page).toHaveURL(path)
    const customer = page.getByRole('region', { name: '顧客の確認', exact: true })
    await expect(customer.locator('summary').filter({ hasText: /^商品確認済み\s+\d.+（顧客がリンクで確認）$/ })).toBeVisible()
    await expect(customer.getByRole('alert')).toHaveCount(0)
    const create = page.getByRole('region', { name: '工場への見積依頼', exact: true })
      .getByRole('button', { name: '工場に見積を依頼する', exact: true })
    await expect(create).toBeVisible()
    await expect(create).toBeEnabled()
    stage = '営業の工場・数量選択'
    const finish = measureTask(page, 'staff-create-rfq')
    await create.click()
    const dialog = page.getByRole('dialog', { name: '見積依頼を作成', exact: true })
    await expect(dialog.getByRole('checkbox', { name: / 100個$/ })).toBeChecked()
    for (const name of [/ 200個$/, / 300個$/]) await dialog.getByRole('checkbox', { name }).uncheck()
    await dialog.getByLabel(recipient.name).check()
    await dialog.getByRole('button', { name: '依頼内容を確認', exact: true }).click()

    stage = '宛先と固定版の確認'
    const review = page.getByRole('dialog', { name: '工場別の依頼内容を確認', exact: true })
    const shown = review.getByRole('region', { name: '相手に見える依頼内容' })
    await expect(shown.getByRole('heading', { name: recipient.name, exact: true })).toBeVisible()
    await expect(shown).toContainText(recipient.email)
    await expect(shown.getByText('依頼数量: 100 個', { exact: true })).toBeVisible()
    await expect(shown).toContainText('固定する仕様版 ' + revision.slice(0, 8) + ' ・ 図面 D1')
    stage = '送信を伴わない回答リンク作成'
    await review.getByRole('button', { name: 'この内容で回答リンクを作成', exact: true }).click()
    const result = page.getByRole('dialog', { name: '見積依頼を作成しました', exact: true })
    const url = new URL(await result.getByLabel(recipient.name + ' の回答リンク').inputValue())
    if (url.origin !== app || !/^\/external\/[a-f0-9]{64}$/.test(url.pathname) || url.search || url.hash) throw Error()
    const formToken = url.pathname.slice('/external/'.length)
    await result.getByRole('button', { name: '見積依頼を閉じる', exact: true }).click()
    await expect(result).toHaveCount(0)
    await finish()

    stage = '工場側の未回答の招待'
    const matches = (await read()).filter(r => r.form_token === formToken)
    if (matches.length !== 1 || matches[0].form_status !== 'pending' || matches[0].responded_at ||
        !uuid.test(matches[0].invitation_id)) throw Error()
    const invitationId = matches[0].invitation_id

    returned.check()
    await page.close()
    async function answer(form: Form, reply: Reply) {
      const page=desk
      let step = '招待の仕様版・図面・数量・取引条件'
      try {
        local(page)
        const product = form.products[0], variant = product.variants[0], terms = reply.supply_terms
        if (form.schema_version !== 2 || form.stale !== false || form.products.length !== 1 ||
            product.variants.length !== 1 || product.id !== line.product_id || product.id !== reply.product_id ||
            variant.id !== line.variant_id || variant.id !== reply.variant_id || variant.diagram.id !== drawing ||
            variant.spec_revision !== revision || reply.spec_revision !== revision || !variant.supply_terms_required ||
            variant.requested_quantities.length !== 1 || variant.requested_quantities[0] !== reply.quantity ||
            reply.quantity !== 100 || variant.quantity_unit !== '個' || reply.quantity_unit !== '個' ||
            terms.incoterm !== 'FCA' || terms.named_place !== '合成工場A・出荷口') throw Error()

        step = '工場ログインと依頼一覧'
        await role('factory')
        await expect(page).toHaveURL(app + '/factory')
        await expect(page.getByRole('heading', { level: 1 })).toContainText(recipient.name)
        const nav = page.getByRole('navigation', { name: '工厂工作台', exact: true })
        const quotes = nav.getByRole('link', { name: '询价 (1)', exact: true })
        await expect(quotes).toHaveAttribute('href', '/factory?view=rfqs')
        const done = measureTask(page, 'factory-rfq-invitation')
        // 未回答の依頼が既に開いていれば、そのまま回答する。注文が先に開く場合だけ一覧を切り替える。
        if (await quotes.getAttribute('aria-current') !== 'page') {
          await expect(nav.locator('[aria-current="page"]')).toHaveAttribute('href', '/factory?view=orders')
          await quotes.click()
          await expect(page).toHaveURL(app + '/factory?view=rfqs')
        }
        await expect(quotes).toHaveAttribute('aria-current', 'page')
        await expect(page.getByRole('heading', { name: 'Open RFQs / 待回复询价 (1)', exact: true })).toBeVisible()
        const link = page.getByRole('link', { name: 'Submit quotation / 提交报价 →', exact: true })
        await expect(link).toHaveAttribute('href', url.pathname)
        // 一覧は工場アカウント用。回答は一覧から開く招待専用のフォームで行う。
        await link.click()
        step = '招待フォームの版と回答'
        await expect(page.getByText('Quantity / 数量: 100 pcs', { exact: true })).toBeVisible()
        await expect(page.getByText('版本 ' + revision.slice(0, 8), { exact: true })).toBeVisible()
        const target = app + '/external/rfq-response/' + formToken
        if (page.url() !== target) throw Error()
        for (const [name, value] of [
          ['Unit USD / 单价 (pcs)', reply.unit_price_usd], ['MOQ (pcs)', reply.moq],
          ['PCS/CTN', reply.pcs_per_carton], ['Lead days / 交期', reply.production_lead_days],
          ['Carton W cm', reply.carton_w_cm], ['Carton H cm', reply.carton_h_cm],
          ['Carton D cm', reply.carton_d_cm], ['G.W kg', reply.gross_weight_kg],
        ] as const) {
          const field = page.getByLabel(name, { exact: true })
          await field.fill(String(value))
          await expect(field).toHaveValue(String(value))
        }
        const row = page.locator('[data-supply-row]')
        await row.getByRole('combobox').selectOption(terms.incoterm)
        await row.getByLabel(/Named place/).fill(terms.named_place)
        await row.getByLabel(/Valid through/).fill(terms.valid_until)
        if (page.url() !== target) throw Error()
        await page.getByRole('button', { name: 'Submit quotation / 提交报价', exact: true }).click()
        step = '同じ招待への回答記録'
        await expect(page.getByText('Thank you for your quotation.', { exact: false })).toBeVisible()
        await done()
        const saved = (await read()).filter(r => r.invitation_id === invitationId)
        if (saved.length !== 1 || !saved[0].responded_at) throw Error()
        step = '営業に戻る'
        await role('staff')
      } catch {
        throw Error('合成見積の回答を確認できません。' + step)
      }
    }
    return { invitations: [{ invitationId, formToken }], answer }
  } catch {
    throw Error('合成見積の依頼を確認できません。' + stage)
  }
}
