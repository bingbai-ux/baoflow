import { test, expect, type Page } from '@playwright/test'

// 再設計 工程1: ブラウザ → 実際の Next サーバーアクション → 代役DB の配線確認。
// SQL の正しさ（移行・採番・権限・履歴）は tests/process-stage1-sql.test.ts で別に検証している。

const fixture = 'http://127.0.0.1:55440'
const userId = '11111111-1111-4111-8111-111111111111'
const clientId = '22222222-2222-4222-8222-222222222222'
const jwt = [{ alg: 'HS256', typ: 'JWT' }, { sub: userId, exp: 4102444800, iat: 1700000000, role: 'authenticated' }, 'fixture']
  .map(x => typeof x === 'string' ? x : Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')
const shots = process.env.STAGE1_SHOTS
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) }
const day = (offset: number) => new Date(Date.now() + 9 * 3600000 + offset * 86400000).toISOString().slice(0, 10)

test.beforeEach(async ({ context, request }) => {
  await context.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort())
  await request.post(fixture + '/__reset')
  const session = { access_token: jwt, refresh_token: 'local-fixture-refresh', expires_at: 4102444800, expires_in: 3600, token_type: 'bearer', user: { id: userId, role: 'authenticated', email: 'local@example.test' } }
  await context.addCookies([{ name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'), domain: '127.0.0.1', path: '/' }])
})
const state = async (request: import('@playwright/test').APIRequestContext) => await (await request.get(fixture + '/__state')).json()
const post = (request: import('@playwright/test').APIRequestContext, table: string, data: object) => request.post(`${fixture}/rest/v1/${table}`, { data })

test('T1 既存取引先からクリックだけでプロジェクトが工程1で作られる', async ({ page, request }) => {
  await post(request, 'client_contacts', { id: 'c0000000-0000-4000-8000-000000000001', client_id: clientId, name: '佐藤', email: 'sato@example.test', is_primary: true })
  await page.goto('/deals/new')
  await shot(page, '01-new-choose')
  await page.getByRole('button', { name: /既存の取引先/ }).click()
  await shot(page, '02-new-pick-client')
  await page.getByRole('button', { name: /検証用カフェ/ }).click()
  await expect(page.getByRole('button', { name: /佐藤/ })).toHaveAttribute('aria-pressed', 'true') // 1人なら自動で選ばれる
  await page.getByRole('button', { name: '2か月後' }).click()
  await expect(page.getByRole('button', { name: '2か月後' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: '未定' })).toHaveAttribute('aria-pressed', 'false')
  await expect(page.getByText(/残り \d+日/)).toBeVisible()
  await shot(page, '03-new-details')
  await page.getByRole('button', { name: 'このプロジェクトをつくる' }).click()
  await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
  // 作成が済んだので、現在地は「2 商品登録」と表示される（開いただけでは保存値は書き換えない）
  await expect(page.getByText('2 / 9 商品登録')).toBeVisible()
  await expect(page.getByRole('button', { name: /全工程を表示/ })).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByRole('list', { name: '工程の進み具合', includeHidden: true })).toHaveCount(1) // 進み具合の表示は1本だけ
  await shot(page, '04-deal-header-new-project')
  const s = await state(request)
  expect(s.deals).toHaveLength(2)
  const created = s.deals[1]
  expect(created.client_id).toBe(clientId)
  expect(created.contact_id).toBe('c0000000-0000-4000-8000-000000000001')
  expect(created.desired_delivery_date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
})

test('T2 新規取引先を登録してそのまま作成でき、担当者を複数持てる', async ({ page, request }) => {
  await page.goto('/deals/new')
  await page.getByRole('button', { name: /新規の取引先/ }).click()
  await page.getByLabel('会社名（必須）').fill('（テスト）デモ商事')
  await page.getByLabel('担当者の名前').fill('田中')
  await page.getByLabel('メール').fill('tanaka@example.test')
  await shot(page, '05-new-client-form')
  await page.getByRole('button', { name: '登録して次へ' }).click()
  await expect(page.getByRole('button', { name: /田中/ })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '＋ 担当者を追加' }).click()
  await page.getByLabel('名前（必須）').fill('鈴木')
  await page.getByRole('button', { name: 'この担当者を追加' }).click()
  await expect(page.getByRole('button', { name: /鈴木/ })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'このプロジェクトをつくる' }).click()
  await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
  const s = await state(request)
  const client = s.clients.find((c: { company_name: string }) => c.company_name === '（テスト）デモ商事')
  const contacts = s.client_contacts.filter((c: { client_id: string }) => c.client_id === client.id)
  expect(contacts.map((c: { name: string }) => c.name).sort()).toEqual(['田中', '鈴木'].sort())
  expect(contacts.filter((c: { is_primary: boolean }) => c.is_primary)).toHaveLength(1)
  const deal = s.deals.at(-1)
  expect(deal.client_id).toBe(client.id)
  expect(deal.contact_id).toBe(contacts.find((c: { name: string }) => c.name === '鈴木').id)
})

test('T3 ブランドは登録がある取引先でだけ選択肢が出て、その場で追加もできる', async ({ page, request }) => {
  await page.goto(`/deals/new?client=${clientId}`)
  await expect(page.getByRole('button', { name: '指定しない' })).toHaveCount(0)
  await page.getByRole('button', { name: '＋ ブランドを登録' }).click()
  await page.getByLabel('ブランド名').fill('TEST COFFEE')
  await page.getByRole('button', { name: 'このブランドを追加' }).click()
  await expect(page.getByRole('button', { name: 'TEST COFFEE' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: '指定しない' })).toBeVisible()
  await shot(page, '06-brand-selected')
  await page.getByRole('button', { name: 'このプロジェクトをつくる' }).click()
  await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
  const s = await state(request)
  expect(s.deals.at(-1).brand_text).toBe('TEST COFFEE')
  expect(s.deals.at(-1).deal_name).toMatch(/^TEST COFFEE /)
  // 登録済みの取引先では最初から選択肢が出る
  await page.goto(`/deals/new?client=${clientId}`)
  await expect(page.getByRole('button', { name: 'TEST COFFEE' })).toBeVisible()
})

test('読込の遅い端末でも最初の検索・並び替えを反映し、一覧の再取得をせず条件を復元する', async ({page}) => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const sort = page.getByLabel('並び順', {exact:true})
  const search = page.getByRole('searchbox', {name:'案件名・番号・取引先で検索'})
  await page.route(/\/_next\/static\/.+\.js(?:\?.*)?$/, async route => { await gate; await route.fallback() })
  try {
    await page.goto('/deals?scope=all', {waitUntil:'commit'})
    await expect(sort).toBeVisible()
    await expect(sort).toBeDisabled()
    await expect(search).toBeDisabled()
    await expect(page.getByLabel('工程で絞り込む')).toBeDisabled()
  } finally { release() }
  const requests: string[] = []
  page.on('request', req => {
    const url = new URL(req.url())
    if (url.pathname === '/deals' && url.searchParams.has('q')) requests.push(url.href)
  })
  await search.fill('LOCAL-001')
  await search.press('Enter')
  await expect(page).toHaveURL(/q=LOCAL-001/)
  await expect(page.getByRole('table',{name:'案件一覧'})).toContainText('LOCAL-001')
  await sort.selectOption('stage')
  await expect(page).toHaveURL(/sort=stage/)
  await page.getByLabel('工程で絞り込む').selectOption('4')
  await expect(page).toHaveURL(/stage=4/)
  await expect(sort).toHaveValue('stage')
  await expect(search).toHaveValue('LOCAL-001')
  await page.goBack()
  await expect(page.getByLabel('工程で絞り込む')).toHaveValue('')
  await expect(sort).toHaveValue('stage')
  await expect(search).toHaveValue('LOCAL-001')
  expect(requests).toEqual([])
})

test('T5 案件一覧に9工程と残り日数（7日以内・超過・未設定）が出て、並び替えられる', async ({ page, request }) => {
  const base = { client_id: clientId, client_name_text: '検証用カフェ', simple_status: 'quoting', waiting_on: 'us', sales_user_id: userId, last_activity_at: '2026-09-30T00:00:00Z', tags: [] }
  await post(request, 'deals', { ...base, deal_code: 'T-SOON', deal_name: '納期が近い案件', process_stage: 7, desired_delivery_date: day(5) })
  await post(request, 'deals', { ...base, deal_code: 'T-OVER', deal_name: '納期を過ぎた案件', process_stage: 4, desired_delivery_date: day(-3) })
  await post(request, 'deals', { ...base, deal_code: 'T-NONE', deal_name: '納期が未定の案件', process_stage: 1, desired_delivery_date: null })
  await post(request, 'deals', { ...base, deal_code: 'T-FAR', deal_name: '余裕のある案件', process_stage: 3, desired_delivery_date: day(40) })
  await page.goto('/deals?scope=all')
  const row = (name: string) => page.getByRole('row').filter({ hasText: name })
  await expect(row('納期が近い案件').getByText('残り 5日')).toBeVisible()
  await expect(row('納期が近い案件').getByText('7/9 製造')).toBeVisible()
  await expect(row('納期を過ぎた案件').getByText('3日 超過')).toBeVisible()
  await expect(row('納期が未定の案件').getByText('納期未設定')).toBeVisible()
  await expect(row('余裕のある案件').getByText('残り 40日')).toBeVisible()
  await shot(page, '07-deal-list')
  // 既定は納期が近い順（超過 → 近い → 余裕 → 未設定）。代役DBに元からある1件は比較から外す
  const mine = ['納期を過ぎた案件', '納期が近い案件', '余裕のある案件', '納期が未定の案件']
  const names = async () => (await page.getByRole('row').locator('a[id^="case-"] > span:first-child').allTextContents()).filter(n => mine.includes(n))
  expect(await names()).toEqual(mine)
  await page.getByLabel('並び順').selectOption('stage')
  await expect(page).toHaveURL(/sort=stage/)
  expect(await names()).toEqual(['納期が未定の案件', '余裕のある案件', '納期を過ぎた案件', '納期が近い案件'])
})

test('工程バーは1本で、押すと作業欄が切り替わる。手直しは履歴に残り、記録より前には戻せない', async ({ page, request }) => {
  await page.goto('/deals/33333333-3333-4333-8333-333333333333')
  const toggle = page.getByRole('button', { name: /全工程を表示/ })
  const bar = page.getByRole('list', { name: '工程の進み具合' })
  await expect(bar).toBeHidden()
  await toggle.click()
  await expect(bar).toHaveCount(1)
  // 代役DBの案件は工場の価格まで入っている → 記録から「4 価格提示」が現在地と分かる（表示だけ。保存値は書き換えない）
  await expect(page.getByText('4 / 9 価格提示')).toBeVisible()
  expect((await state(request)).deals[0].process_stage).toBe(2)
  expect((await state(request)).deal_status_history).toHaveLength(0)
  // 工程を押すと、その工程の作業欄へ
  await bar.getByRole('button', { name: /2 商品/ }).click()
  await expect(page).toHaveURL(/step=2/)
  const sub = page.getByRole('group', { name: 'この工程の作業' })
  await toggle.click()
  await expect(sub).toHaveCount(0) // 作業が1つだけの工程では出さない
  await bar.getByRole('button', { name: /3 工場見積/ }).click()
  await expect(page).toHaveURL(/step=3/)
  await toggle.click()
  await expect(sub.getByRole('button')).toHaveCount(2) // RFQ・工場回答
  await bar.getByRole('button', { name: /4 価格提示/ }).click()
  await expect(page).toHaveURL(/step=6/) // 工程4は「価格を決めて提示」の1画面
  await expect(sub).toHaveCount(0)
  await expect(page.getByRole('region', { name: '価格の提示' })).toBeVisible()
  await shot(page, '08-deal-single-bar')
  // 手直し: 先へは進められ、記録より前(1,2)には戻せない
  await toggle.click()
  await page.getByText('工程を手で直す').click()
  const pick = page.getByRole('group', { name: '工程を選ぶ' })
  await expect(pick.getByRole('button', { name: /3 工場見積/ })).toBeDisabled()
  await pick.getByRole('button', { name: /5 請求・契約/ }).click()
  await expect(page.getByText('5 / 9 請求・契約')).toBeVisible()
  const s = await state(request)
  expect(s.deals[0].process_stage).toBe(5)
  expect(s.deal_status_history.filter((h: { note?: string }) => h.note?.includes('工程を'))).toHaveLength(1) // 手直しの1件だけ
})

test('取引先マスター: 一覧 → 詳細で担当者とブランドを管理できる', async ({ page, request }) => {
  await post(request, 'client_contacts', { id: 'c0000000-0000-4000-8000-000000000001', client_id: clientId, name: '佐藤', email: 'sato@example.test', is_primary: true })
  await page.goto('/clients')
  await expect(page.getByRole('heading', { name: '取引先' })).toBeVisible()
  await shot(page, '09-clients-list')
  await page.getByRole('link', { name: '検証用カフェ' }).click()
  await expect(page).toHaveURL(new RegExp(`/clients/${clientId}$`))
  await page.getByRole('button', { name: '＋ 担当者を追加' }).click()
  await page.getByLabel('名前（必須）').fill('高橋')
  await page.getByRole('button', { name: 'この内容で保存する' }).click()
  await expect(page.getByText('高橋')).toBeVisible()
  await page.getByRole('button', { name: '主担当にする' }).click()
  await expect.poll(async () => (await state(request)).client_contacts.filter((c: { is_primary: boolean }) => c.is_primary).map((c: { name: string }) => c.name)).toEqual(['高橋'])
  await page.getByLabel('新しいブランド名').fill('TEST BRAND')
  await page.getByRole('button', { name: 'ブランドを追加' }).click()
  await expect(page.getByText('TEST BRAND')).toBeVisible()
  await shot(page, '10-client-detail')
  // 削除は確認ポップアップを挟む
  await page.getByRole('button', { name: 'TEST BRAND を削除' }).click()
  await expect(page.getByRole('dialog', { name: '削除の確認' })).toBeVisible()
  await page.getByRole('button', { name: '削除する' }).click()
  await expect.poll(async () => (await state(request)).brands.length).toBe(0)
})

test('スマホ幅(390px)で横にはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  for (const path of ['/deals', '/deals/new', `/deals/new?client=${clientId}`, '/clients', `/clients/${clientId}`, '/deals/33333333-3333-4333-8333-333333333333']) {
    await page.goto(path)
    await page.waitForLoadState('networkidle')
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
    expect(overflow, path).toBeLessThanOrEqual(0)
  }
  await page.goto('/deals'); await shot(page, '11-mobile-deal-list')
  await page.goto(`/deals/new?client=${clientId}`); await shot(page, '12-mobile-new-details')
})
