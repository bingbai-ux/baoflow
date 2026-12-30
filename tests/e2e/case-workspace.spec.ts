import { randomUUID } from 'node:crypto'
import { fits, viewStage } from './process-fixture'
import { test, expect } from '@playwright/test'
import { mkdir } from 'node:fs/promises'

const fixture = 'http://127.0.0.1:55440'
const actor = '11111111-1111-4111-8111-111111111111'
const deal = '/deals/33333333-3333-4333-8333-333333333333'
const token = [{ alg: 'HS256', typ: 'JWT' }, { sub: actor, exp: 4102444800, iat: 1700000000, role: 'authenticated' }, 'fixture'].map(x => typeof x === 'string' ? x : Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')
test.beforeEach(async ({ context, request }) => {
  await context.route('**/*', r => ['127.0.0.1', 'localhost'].includes(new URL(r.request().url()).hostname) ? r.continue() : r.abort())
  await request.post(fixture + '/__reset')
  const session = { access_token: token, refresh_token: 'synthetic-refresh', expires_at: 4102444800, expires_in: 3600, token_type: 'bearer', user: { id: actor, role: 'authenticated', email: 'synthetic@example.test' } }
  await context.addCookies([{ name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'), domain: '127.0.0.1', path: '/' }])
})

test('capture the same synthetic case at desktop and mobile', async ({ page }) => {
  const phase = process.env.CASE_CAPTURE_PHASE === 'before' ? 'before' : 'after'
  const dir = `tmp/case-workspace/${phase}`
  await mkdir(dir, { recursive: true })
  for (const width of [1366, 390]) for (const [name, url] of [['list', '/deals'], ['case', deal + '?step=2'], ['new', '/deals/new']]) {
    await page.setViewportSize({ width, height: 900 })
    expect((await page.goto(url))?.status()).toBe(200)
    await expect(page.locator('body')).not.toContainText('画面を読み込めませんでした')
    await page.evaluate(() => document.fonts.ready)
    if (name === 'new') await expect(page.getByRole('button', { name: /既存の取引先/ })).toBeVisible() // 再設計 工程1: 新しい作成画面
    if (name === 'case' && phase === 'after') {
      const guide = page.getByRole('region', { name: '次の対応' })
      await expect(guide.getByRole('heading', { name: '価格を決めて提示', exact: true })).toBeVisible()
      const action = guide.getByRole('button', { name: '今の作業に戻る', exact: true })
      await expect(action).toBeVisible()
      const box = await action.boundingBox()
      expect(box).not.toBeNull()
      expect(box!.y + box!.height).toBeLessThanOrEqual(900)
      await expect(page.getByRole('button', { name: /次の作業.*戻る/ })).toHaveCount(0)
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await page.screenshot({ path: `${dir}/${name}-${width}.png`, fullPage: true })
  }
})

test('case entry searches directly, preserves filters and returns focus, and preview never updates status', async ({ page, request }) => {
  await page.goto('/deals')
  await expect(page.getByRole('table', { name: '案件一覧' })).toBeVisible()
  await page.getByRole('searchbox', { name: '案件名・番号・取引先で検索' }).fill('LOCAL-001')
  await page.getByRole('button', { name: '検索', exact: true }).click()
  await expect(page).toHaveURL(/q=LOCAL-001/)
  await page.getByRole('button', { name: '検証用パウチの概要', exact: true }).click()
  const preview = page.getByRole('region', { name: '案件の概要' })
  await expect(preview).toContainText('未採用')
  await expect(preview.getByRole('button', { name: /入金|見積依頼/ })).toHaveCount(0)
  await page.getByRole('button', { name: '概要を閉じる' }).click()
  await expect(preview).toHaveCount(0)
  await page.locator('#case-33333333-3333-4333-8333-333333333333').click() // 再設計: 一覧は1行=1件の表になり、番号は別の列
  await expect(page).toHaveURL(/step=6.*from=/)
  await page.getByRole('link', { name: '← 案件一覧へ戻る', exact: true }).click()
  await expect(page).toHaveURL(/q=LOCAL-001/)
  await expect(page.locator('#case-33333333-3333-4333-8333-333333333333')).toBeFocused()
  const state = await (await request.get(fixture + '/__state')).json()
  expect(state.deals[0].simple_status).toBe('quoting')
  expect(state.deal_status_history).toHaveLength(0)
})

test('legacy confirmed without adoption guides to adoption, not invoice or paid, and stage browsing is read-only', async ({ page, request }) => {
  await request.patch(fixture + '/rest/v1/deals?id=eq.33333333-3333-4333-8333-333333333333', { data: { simple_status: 'quote_confirmed' } })
  await page.goto(deal)
  await expect(page.getByRole('region', { name: '次の対応' })).toContainText('採用見積を確認')
  await expect(page.getByRole('region',{ name: '次の対応' })).toContainText('採用見積がありません')
  await page.getByRole('button', { name: '案件情報', exact: true }).click()
  await expect(page.getByText('未採用', { exact: true })).toBeVisible()
  await viewStage(page, 5)
  await page.getByText('以前の方式の請求書・支払条件').click()
  await expect(page.getByRole('button', { name: '請求書をつくる', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: '支払条件を確認した → 発注準備へ', exact: true })).toBeDisabled()
  const state = await (await request.get(fixture + '/__state')).json()
  expect(state.deals[0].simple_status).toBe('quote_confirmed')
  expect(state.deal_status_history).toHaveLength(0)
})

test('2商品に旧方式の別仕様を追加しても、各2仕様・各3数量の全12明細を保つ', async ({ page, request }) => {
  test.setTimeout(120000)
  const client = '22222222-2222-4222-8222-222222222222'
  const contact = await request.post(fixture + '/rest/v1/client_contacts', {
    data: { client_id:client, name:'検証担当', email:'tanto@example.test', is_primary:true },
  })
  expect(contact.ok()).toBe(true)
  await page.goto('/deals/new?client=' + client)
  await page.getByRole('button', { name: 'このプロジェクトをつくる' }).click()
  await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}$/)
  const newId = new URL(page.url()).pathname.split('/').pop()
  const cards = page.getByRole('list', { name:'登録した商品' }).getByRole('listitem')
  for (const width of [100, 120]) {
    await page.getByRole('button', { name:'＋ 商品を追加' }).first().click()
    const editor = page.locator('#product-editor')
    await editor.getByRole('group', {name:'種類', exact:true}).getByRole('button',{name:'パウチ'}).click()
    await editor.getByRole('group', {name:'素材', exact:true}).getByRole('button',{name:'PET'}).click()
    await editor.getByRole('button',{ name:'縦×横×奥行', exact:true }).click()
    await editor.getByLabel('横（幅）（mm）').fill(String(width))
    await editor.getByLabel('縦（高さ）（mm）').fill('150')
    await editor.getByRole('button', { name:/次へ.*数量・配送/ }).click()
    for (const q of ['1,000','3,000']) {
      await editor.getByRole('group',{name:'よく使う数量'}).getByRole('button',{name:q,exact:true}).click()
    }
    await editor.getByLabel('数量を手で入力').fill('2000')
    await editor.getByRole('button',{name:'この数量を追加'}).click()
    await editor.getByRole('button', {name:/次へ.*検査・備考/}).click()
    await editor.getByRole('button', {name:/次へ.*入力確認/}).click()
    await editor.getByRole('button', {name:'この内容で登録する'}).click()
    await expect(editor).toHaveCount(0)
    await expect(cards).toHaveCount(width === 100 ? 1 : 2)
  }
  // 現行フォームは商品ごとの先頭仕様を編集する。旧画面から残る別仕様は以前と同じ保存APIで用意する。
  const saved = await (await request.get(fixture + '/__state')).json()
  const products = saved.deal_products.filter((row: {deal_id:string}) => row.deal_id === newId)
  expect(products).toHaveLength(2)
  for (const [index, product] of products.entries()) {
    const payload = { deal_id:newId, product_id:product.id, category_l1:'パウチ', material:'PET',
      width_mm:110 + index * 20, height_mm:150, quantities:[1000,2000,3000] }
    const data = {p_request_id:randomUUID(), p_operation:'spec', p_payload:payload}
    const insert = () => request.post(fixture + '/rest/v1/rpc/wizard_atomic', { data })
    const added = await (await insert()).json()
    expect(added).toMatchObject({success:true, productId:product.id})
    expect(await (await insert()).json()).toEqual(added)
  }
  await page.reload()
  await expect(cards).toHaveCount(2)
  for (const index of [0,1]) {
    const card = cards.nth(index)
    await card.getByText('仕様案 2件を比較').click()
    await expect(card.getByText(/顧客確認の対象/)).toHaveCount(2)
    await expect(card.getByText('標準（顧客確認の対象）')).toBeVisible()
    await expect(card.getByText('B（顧客確認の対象）')).toBeVisible()
    await expect(card.getByText(/数量.*1,000個.*2,000個.*3,000個/)).toHaveCount(2)
    for (const width of [100 + 20 * index,110 + 20 * index]) {
      await expect(card.getByText(new RegExp('幅' + width + '.*高さ150.*PET'))).toBeVisible()
    }
  }
  for (const width of [1366,390]) {
    await page.setViewportSize({ width, height:900 })
    await fits(page)
  }
  const state = await (await request.get(fixture + '/__state')).json()
  const ps = state.deal_products.filter((p: { deal_id: string }) => p.deal_id === newId)
  expect(ps).toHaveLength(2)
  const vs = state.deal_product_variants.filter((v: { product_id: string }) => ps.some((p: { id: string }) => p.id === v.product_id))
  expect(vs).toHaveLength(4)
  const qs = state.deal_quotes.filter((q: { deal_id: string }) => q.deal_id === newId)
  expect(qs).toHaveLength(12)
  for (const v of vs) expect(qs.filter((q: { variant_id: string }) => q.variant_id === v.id).map((q: { quantity: number }) => q.quantity)).toEqual([1000, 2000, 3000])
  expect(state.rfq_requests).toHaveLength(0)
  expect(state.documents).toHaveLength(0)
})

test('keyboard search and return restore the case list scroll and focus', async ({ page, request }) => {
  const initial = await (await request.get(fixture + '/__state')).json()
  for (let i = 1; i <= 35; i++) await request.post(fixture + '/rest/v1/deals', { data: { ...initial.deals[0], id: `a0000000-0000-4000-8000-${String(i).padStart(12, '0')}`, deal_code: `LOCAL-${String(i + 1).padStart(3, '0')}`, deal_name: `合成案件${i}`, desired_delivery_date: '2027-01-01' } })
  await page.setViewportSize({ width: 1366, height: 900 })
  await page.goto('/deals?scope=todo')
  const row = page.locator('#case-a0000000-0000-4000-8000-000000000030')
  await row.scrollIntoViewIfNeeded()
  await row.focus()
  const top = await page.locator('#main-content').evaluate(e => e.scrollTop)
  expect(top).toBeGreaterThan(100)
  await row.press('Enter')
  await expect(page.getByRole('heading', { name: '合成案件30', exact: true })).toBeVisible()
  const back = page.getByRole('link', { name: '← 案件一覧へ戻る', exact: true })
  await expect(back).toHaveAttribute('href','/deals?scope=todo')
  await back.focus()
  await expect(back).toBeFocused()
  await back.press('Enter')
  await expect(page).toHaveURL(/scope=todo/)
  await expect(row).toBeFocused()
  await expect.poll(() => page.locator('#main-content').evaluate(e => e.scrollTop)).toBe(top)
  const search = page.getByRole('searchbox', { name: '案件名・番号・取引先で検索' })
  await search.focus(); await search.fill('LOCAL-031'); await search.press('Enter')
  await expect(page.getByRole('table', { name: '案件一覧' })).toContainText('合成案件30')
  await expect(page.getByRole('table', { name: '案件一覧' })).not.toContainText('合成案件29')
})

test('見積数量の小数と重複を説明し、案件を離れる操作を取り消すと未保存入力を保つ', async ({ page, request }) => {
  const before = await (await request.get(fixture + '/__state')).json()
  await page.goto(deal + '?step=2')
  await page.getByRole('button',{ name:'1番目の商品を編集' }).click()
  const editor = page.locator('#product-editor')
  await editor.getByRole('button',{ name:/次へ.*数量・配送/ }).click()
  const quantity = editor.getByLabel('数量を手で入力')
  const problem = editor.locator('#quantity-error')
  for (const [value, reason] of [['1.5','整数'],['1000','すでに選んでいます']]) {
    await quantity.fill(value)
    await quantity.press('Enter')
    await expect(problem).toContainText(reason)
    await expect(quantity).toHaveAttribute('aria-invalid','true')
    await editor.getByRole('button',{ name:/次へ.*検査・備考/ }).click()
    await expect(quantity).toBeFocused()
    await expect(quantity).toHaveValue(value)
    await expect(editor.getByRole('list',{ name:'選んだ数量' }).getByRole('listitem')).toHaveCount(1)
  }
  await quantity.fill('2500')
  await quantity.press('Enter')
  await quantity.fill('3200')
  const dialog = page.waitForEvent('dialog')
  const leave = page.getByRole('link', { name:'← 案件一覧へ戻る', exact:true }).click()
  const confirmation = await dialog
  const message = confirmation.message()
  await confirmation.dismiss()
  await leave
  expect(message).toContain('保存していない入力')
  await expect(page).toHaveURL(url => url.pathname === deal && url.searchParams.get('step') === '2')
  await expect(quantity).toHaveValue('3200')
  await expect(editor.getByRole('list',{name:'選んだ数量'})).toContainText('2,500')
  const after = await (await request.get(fixture + '/__state')).json()
  for (const key of ['deal_products','deal_product_variants','deal_quotes']) expect(after[key]).toEqual(before[key])
})

test('狭い画面で商品の未入力箇所へ戻り、トークとナビをキー操作で開閉できる', async ({ page, request }) => {
  const before = await (await request.get(fixture + '/__state')).json()
  await page.setViewportSize({ width:390, height:844 })
  await page.goto(deal + '?step=2')
  const cards = page.getByRole('list',{name:'登録した商品'})
  await expect(cards).toContainText('パウチ')
  await expect(cards).toContainText('1,000')
  await fits(page)
  await page.getByRole('button',{name:'＋ 商品を追加'}).first().press('Enter')
  const editor = page.locator('#product-editor')
  await editor.getByRole('button',{name:/次へ.*数量・配送/}).press('Enter')
  await editor.getByRole('button',{name:/次へ.*検査・備考/}).press('Enter')
  await expect(editor.getByRole('alert')).toContainText('数量を1つ以上')
  await expect(editor.getByLabel('数量を手で入力')).toBeFocused()
  await fits(page)
  await editor.getByRole('button',{name:'やめる'}).press('Enter')
  await expect(editor).toHaveCount(0)
  const open = page.getByRole('button',{name:'会話・連絡記録を開く',exact:true})
  await open.press('Enter')
  const talk = page.getByRole('complementary',{name:'案件の連絡記録'})
  await expect(talk).toBeVisible()
  await talk.getByRole('button',{name:'個別チャット'}).press('Enter')
  const chat = talk.getByRole('region',{name:'案件の会話'})
  await expect(chat.getByRole('combobox',{name:'会話相手'})).toBeVisible()
  await expect(chat).toContainText('選んだ相手だけ')
  await chat.getByRole('button',{name:'更新',exact:true}).press('Enter')
  await fits(page)
  await page.keyboard.press('Escape')
  await expect(talk).toBeHidden()
  await expect(open).toBeFocused()
  await page.setViewportSize({ width:1366, height:900 })
  await page.getByRole('button',{ name:'ナビを閉じる',exact:true }).press('Enter')
  await expect(page.getByRole('button',{ name:'ナビを開く',exact:true })).toHaveAttribute('aria-expanded','false')
  await page.getByRole('button',{ name:'ナビを開く',exact:true }).press('Enter')
  await expect(page.getByRole('button',{ name:'ナビを閉じる',exact:true })).toHaveAttribute('aria-expanded','true')
  const after = await (await request.get(fixture + '/__state')).json()
  expect(after.deal_products).toEqual(before.deal_products)
  expect(after.deal_quotes).toEqual(before.deal_quotes)
})

test('案件の取得が遅い時だけ読込状況を知らせ、ホームと一覧で再操作できる', async ({ page, request }) => {
  for (const path of ['/', '/deals']) {
    await request.post(fixture + '/__slowRead', { data: { table: 'deals' } })
    await page.goto(path, { waitUntil: 'commit' })
    const status = page.getByRole('status').filter({ hasText: '案件と次の対応を読み込んでいます' })
    await expect(status).toBeVisible()
    await expect(page.locator('form.case-tools input[type=search]')).toBeEnabled()
    await expect(status).toHaveCount(0)
    await expect(page.locator('.case-matrix-row:not(.case-matrix-head)')).toHaveCount(1)
  }
  for (const [path, table, caption, target] of [
    [deal, 'deals', '案件の進み具合と記録', '#case-step-work'],
    ['/deals/new', 'clients', '取引先と登録項目', 'main h1'],
  ]) {
    await request.post(fixture + '/__slowRead', { data: { table } })
    await page.goto(path, { waitUntil: 'commit' })
    const status = page.getByRole('status').filter({ hasText: caption + 'を読み込んでいます' })
    await expect(status).toBeVisible()
    await expect(page.locator(target).first()).toBeVisible()
    await expect(status).toHaveCount(0)
  }
})

test('速い表示から遅い再読込に移っても案件情報を閉じず、操作の位置を残す', async ({ page, request }) => {
  await page.goto(deal)
  const info = page.getByRole('button', { name: '案件情報', exact: true })
  await info.press('Enter')
  await expect(info).toHaveAttribute('aria-expanded', 'true')
  await request.post(fixture + '/__slowRead', { data: { table: 'deals' } })
  const refresh = page.getByRole('button', { name: '表示を更新', exact: true })
  await refresh.click()
  await expect(refresh).toBeDisabled()
  await expect(refresh).toBeEnabled({timeout:15000})
  await expect(info).toHaveAttribute('aria-expanded', 'true')
  await expect(page.locator('#case-info')).toBeVisible()
})
