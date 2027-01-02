import { createHash } from 'node:crypto'
import { expect, type Page } from '@playwright/test'
import { measureTask } from './hq-five-counts'

const app = 'http://127.0.0.1:3200'
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const startButton = /^(製造開始を記録する|登记开工)$/

// 呼び出し側が通常の工場ログインと発注の選択を済ませたページだけを使う。
function requireOrder(page: Page, orderId: string) {
  if (process.env.BAO_TEST_STACK !== 'isolated' || process.env.NEXT_PUBLIC_APP_URL !== app ||
      !/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT || '') ||
      !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') ||
      !uuid.test(orderId) || page.url() !== app + '/factory/orders/' + orderId) {
    throw Error('専用環境の工場発注画面を確認できません')
  }
}

// When the next action changes, the order page moves the same response
// under its history. Open the desk's own detail, including on re-entry.
async function proofHistory(page:Page){
  const link=page.locator('details.factory-history > summary').filter({hasText:/^(校正データと回答履歴|校样和答复记录)$/})
  await expect(link).toBeVisible({timeout:15000})
  await link.click()
  await expect(page.getByRole('region',{name:/^(入稿・校正|印刷校样)$/})).toBeVisible()
}

// The signed-in order desk switches language in place. The invitation
// shows two languages at once and cannot attest to this interaction.
async function checkProofLanguages(page: Page, orderId: string, revisedSha: string) {
  const desk = page.locator('.factory-order-work')
  const original = await desk.getAttribute('lang')
  if (original !== 'ja' && original !== 'zh-CN') throw Error()
  const other = original === 'ja' ? 'zh-CN' : 'ja'
  async function change(to: 'ja' | 'zh-CN') {
    requireOrder(page, orderId)
    const nav = desk.getByRole('navigation', { name: to === 'ja' ? '订单导航' : '発注の移動', exact: true })
    await nav.getByRole('button', { name: to === 'ja' ? '日本語' : '简体中文', exact: true }).click()
    await expect(desk).toHaveAttribute('lang', to)
  }
  async function read(language: 'ja' | 'zh-CN') {
    requireOrder(page, orderId)
    const ja = language === 'ja'
    const turn = desk.getByRole('region', {name: ja ? '工場発注の次の対応' : '订单下一步', exact: true})
    const summary = turn.locator(':scope > p').first()
    await expect(summary).toBeVisible()
    const [number, quantity, total] = (await summary.innerText()).split(' · ')
    if (!number || quantity !== (ja ? '100個' : '100件') || !total?.startsWith('USD ')) throw Error()
    const item = await turn.getByRole('heading', {level: 2}).innerText()
    if (!item.trim()) throw Error()
    const title = ja ? '入稿・校正' : '印刷校样'
    const panel = desk.getByRole('region', {name: title, exact: true})
    await expect(panel.getByRole('heading', {level: 3, name: title + ' · ' + item, exact: true})).toBeVisible()
    const download = {name: (ja ? '校正をダウンロード' : '下载校样') + ' · V2', exact: true}
    const latest = panel.locator(':scope > div').filter({has: page.getByRole('button', download)})
    await expect(latest.getByRole('button', download)).toBeVisible()
    await expect(latest).toContainText((ja ? '照合番号 ' : '核对编号 ') + revisedSha.slice(0, 12))
    return {number, item, total}
  }
  const before = await read(original)
  await change(other)
  try {
    expect(await read(other)).toEqual(before)
  } finally {
    await change(original)
  }
  expect(await read(original)).toEqual(before)
}

export async function approveFactoryProof(page: Page, orderId: string, proofId: string, revisedSha: string) {
  requireOrder(page, orderId)
  if (!uuid.test(proofId) || !/^[a-f0-9]{64}$/.test(revisedSha)) throw Error('合成校正の指定が不正です')
  let stage = '工場の回答前'
  try {
    const panel = page.getByRole('region', { name: /^(入稿・校正|印刷校样)$/ })
    const approve = panel.getByRole('button', { name: /^(この版を承認|批准此版)$/ })
    await expect(panel.getByText(/^(顧客・工場の確認待ち|客户・工厂待确认)$/)).toBeVisible()
    await expect(approve).toHaveCount(0)
    stage = '同一発注・数量単位・第2版の日本語と簡体字の切替'
    await checkProofLanguages(page, orderId, revisedSha)
    stage = '工場が取得した第2版の照合'
    const finish = measureTask(page, 'factory-approve-v2')
    const [file] = await Promise.all([
      page.waitForEvent('download', { timeout: 12000 }),
      panel.getByRole('button', { name: /^(校正をダウンロード|下载校样) · V2$/ }).click(),
    ])
    if (file.suggestedFilename() !== 'BAO-' + proofId + '.png') throw Error()
    const hash = createHash('sha256')
    for await (const bytes of await file.createReadStream()) hash.update(bytes)
    if (hash.digest('hex') !== revisedSha) throw Error()

    stage = '工場の承認'
    await approve.click()
    // 元の再送検査と同一の回答を使う。顧客の承認は別のログインで行う。
    await panel.getByLabel(/^(確認した点|已核对项目)$/).fill('確認')
    requireOrder(page, orderId)
    await panel.getByRole('button', { name: /^V2 · (承認を確定|确认批准)$/ }).click()
    stage = '回答後に折りたたまれた履歴を開く'
    await proofHistory(page)
    stage = '工場の回答と顧客の確認待ち'
    await expect(panel.locator('p.font-semibold')).toHaveText(/^(顧客の確認待ち|客户待确认)$/, { timeout: 12000 })
    stage = '回答者と判断'
    const decision = panel.locator('b').filter({hasText:/工場|工厂/})
    await expect(decision).toHaveText(/^(工場\s*·\s*承認|工厂\s*·\s*已批准)$/)
    stage = '両者承認前は製造不可'
    await expect(page.getByRole('button', { name: startButton })).toHaveCount(0)
    stage = '操作の記録'
    await finish()
  } catch {
    const scope=page.getByRole('region',{name:/^(入稿・校正|印刷校样)$/})
    const status=await scope.locator('p.font-semibold').allTextContents()
    const state=status.map(text=>/顧客・工場|客户・工厂/.test(text)?'both':/顧客|客户/.test(text)?'client':
      /工場|工厂/.test(text)?'factory':'other').join(',')
    throw Error('合成校正の確認に失敗しました。'+stage+' ('+state+', alerts '+await scope.getByRole('alert').count()+')')
  }
}

export async function startFactoryProduction(page: Page, orderId: string, day: string) {
  requireOrder(page, orderId)
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw Error('合成製造の開始日が不正です')
  let stage = '両者の承認と開始画面'
  try {
    await proofHistory(page)
    await expect(page.getByText(/^(同じ校正版を顧客と工場が承認済みです。|客户与工厂已批准同一版校样。)$/))
      .toBeVisible({ timeout: 12000 })
    const form = page.locator('form').filter({ has: page.getByRole('button', { name: startButton }) })
    await expect(form).toBeVisible()
    stage = '合意済みの開始日と確認根拠'
    const finish = measureTask(page, 'factory-start-production')
    await form.getByLabel(/^(実際の製造開始日|实际开工日期)$/).fill(day)
    await form.getByLabel(/^(開始の確認根拠|开工凭据说明)$/).fill('合成製造開始の報告')
    requireOrder(page, orderId)
    await form.getByRole('button', { name: startButton }).click()
    stage = '開始日の履歴と検品への移行'
    await expect(page.getByRole('region', { name: /^(製造期限・QC・出荷条件|完工期限、质检及发货条件)$/ }))
      .toBeVisible({ timeout: 20000 })
    const terms=page.locator('details#factory-finance > summary')
    await expect(terms).toBeVisible()
    await terms.click()
    await page.locator('#factory-finance details > summary').filter({hasText:/送金・着金履歴|汇款与到账记录/}).click()
    await expect(page.getByText(new RegExp('^(製造開始日|开工日期) ' + day + '$'))).toBeVisible()
    await expect(form).toHaveCount(0)
    await finish()
  } catch {
    throw Error('合成製造の確認に失敗しました。' + stage)
  }
}
