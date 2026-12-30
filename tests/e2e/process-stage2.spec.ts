import { test, expect, type Page, type APIRequestContext } from '@playwright/test'

// 再設計 工程2（商品登録）: ブラウザ → 実際の Next サーバーアクション → 代役DB の配線確認。
// 検査・名前付け・数量の扱いの正しさ（SQL）は tests/process-stage2-sql.test.ts で別に検証している。

const fixture = 'http://127.0.0.1:55440'
const userId = '11111111-1111-4111-8111-111111111111'
const clientId = '22222222-2222-4222-8222-222222222222'
const seededDeal = '33333333-3333-4333-8333-333333333333' // 代役DBに元からある案件（工場の価格が入った商品1つ）
const newDeal = 'aaaaaaaa-0000-4000-8000-000000000001'
const jwt = [{ alg: 'HS256', typ: 'JWT' }, { sub: userId, exp: 4102444800, iat: 1700000000, role: 'authenticated' }, 'fixture']
  .map(x => typeof x === 'string' ? x : Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')
const shots = process.env.STAGE1_SHOTS
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png`, fullPage: true }) }
const state = async (request: APIRequestContext) => await (await request.get(fixture + '/__state')).json()
const group = (page: Page, name: string) => page.getByRole('group', { name, exact: true })
const pick = (page: Page, g: string, name: string | RegExp) => group(page, g).getByRole('button', { name, exact: typeof name === 'string' }).click()
// 既存の全入力・保存・並べ替えのテストは一覧入力で検証。段階入力と往復は別のシナリオで確認する。
const expand = (page: Page) => page.getByRole('button', { name: '全項目を開く' }).click()
const add = async (page: Page) => {
  await page.getByRole('button', { name: '＋ 商品を追加' }).first().click()
  await expand(page)
}
const cards = (page: Page) => page.getByRole('list', { name: '登録した商品' }).getByRole('listitem')

test.beforeEach(async ({ context, request }) => {
  await context.route('**/*', route => ['127.0.0.1', 'localhost'].includes(new URL(route.request().url()).hostname) ? route.continue() : route.abort())
  await request.post(fixture + '/__reset')
  const session = { access_token: jwt, refresh_token: 'local-fixture-refresh', expires_at: 4102444800, expires_in: 3600, token_type: 'bearer', user: { id: userId, role: 'authenticated', email: 'local@example.test' } }
  await context.addCookies([{ name: 'sb-127-auth-token', value: 'base64-' + Buffer.from(JSON.stringify(session)).toString('base64url'), domain: '127.0.0.1', path: '/' }])
  await request.post(`${fixture}/rest/v1/deals`, { data: { id: newDeal, deal_code: 'PF-TEST-001', deal_name: '商品登録の確認', client_id: clientId, client_name_text: '検証用カフェ', simple_status: 'quoting', waiting_on: 'us', sales_user_id: userId, process_stage: 1, tags: [], desired_delivery_date: null, last_activity_at: '2026-11-01T00:00:00Z' } })
})

async function registerStandPouch(page: Page) {
  await add(page)
  await pick(page, '種類', '袋'); await pick(page, '形状', 'スタンド袋'); await pick(page, 'ディテール', 'ジップ付きスタンド')
  await pick(page, '素材', 'クラフト紙'); await pick(page, '印刷の色数', '4色（フルカラー）')
  await pick(page, '付属品', 'ジップ'); await pick(page, '付属品', 'バルブ')
  await pick(page, '大きさの決め方', '縦×横×奥行')
  await page.getByLabel('横（幅）（mm）').fill('120'); await page.getByLabel('縦（高さ）（mm）').fill('200'); await page.getByLabel('奥行（マチ・深さ）（mm）').fill('40')
  await pick(page, 'よく使う数量', '1,000'); await pick(page, 'よく使う数量', '5,000')
  await pick(page, '配送方法', '船便'); await pick(page, '配送の手配', '提携の配送業者に頼む')
  await pick(page, 'サンプル', 'サンプルを頼む'); await pick(page, '食品検査', '必要')
}
const standName = 'ジップ付きスタンド / W120×H200×D40mm / クラフト紙 / 4色（フルカラー） / ジップ・バルブ'

test('商品を登録すると、名前が自動で付き、仕様・数量・配送・サンプル・食品検査が保存される', async ({ page, request }) => {
  await page.goto(`/deals/${newDeal}`)
  await expect(page.getByText('2 / 9 商品登録')).toBeVisible()
  await registerStandPouch(page)
  // 数量: スロットと手入力でも足せる
  await page.getByRole('button', { name: 'スロットで選ぶ' }).click()
  await page.getByRole('listbox', { name: '数量のスロット' }).getByRole('option', { name: '20,000' }).click()
  await page.getByRole('button', { name: '20,000 を追加' }).click()
  await page.getByLabel('数量を手で入力').fill('12000'); await page.getByRole('button', { name: 'この数量を追加' }).click()
  await page.getByPlaceholder('備考', { exact: true }).fill('マット仕上げ希望')
  await expect(page.getByTestId('product-name-preview')).toHaveText(standName)
  await expect(page.getByRole('list', { name: '選んだ数量' }).getByRole('listitem')).toHaveCount(4)
  await shot(page, '20-product-form')
  await page.getByRole('button', { name: 'この内容で登録する' }).click()
  const card = cards(page).first()
  await expect(card).toContainText(standName)
  for (const t of ['袋 › スタンド袋 › ジップ付きスタンド', '船便・提携業者', 'サンプルあり', '食品検査あり', '1,000', '5,000', '12,000', '20,000', 'マット仕上げ希望']) await expect(card).toContainText(t)
  await shot(page, '21-product-list-one')
  const s = await state(request)
  const product = s.deal_products.find((p: { deal_id: string }) => p.deal_id === newDeal)
  expect(product).toMatchObject({ description: standName, category_l1: '袋', category_l2: 'スタンド袋', category_l3: 'ジップ付きスタンド', shipping_mode: 'sea', shipping_arranger: 'partner', sample_required: true, food_inspection_required: true, product_memo: 'マット仕上げ希望' })
  const variant = s.deal_product_variants.find((v: { product_id: string }) => v.product_id === product.id)
  expect(variant).toMatchObject({ size_mode: 'box', width_mm: 120, height_mm: 200, depth_mm: 40, material: 'クラフト紙', print_color_count: '4色（フルカラー）', accessories: ['ジップ', 'バルブ'] })
  expect(s.deal_quotes.filter((q: { variant_id: string }) => q.variant_id === variant.id).map((q: { quantity: number }) => q.quantity).sort((a: number, b: number) => a - b)).toEqual([1000, 5000, 12000, 20000])
  expect(s.deals.find((d: { id: string }) => d.id === newDeal).process_stage).toBe(2)
  const next=page.getByRole('region',{name:'次の対応',exact:true})
  await expect(next.getByRole('heading')).toHaveText('仕様・数量の確認を依頼')
  await expect(page.getByRole('button',{name:'顧客確認・工場見積を開く'})).toHaveCount(0)
  await next.getByRole('button',{name:'次の作業へ'}).press('Enter')
  await expect(page).toHaveURL(/step=3/)
  await expect(page.getByRole('list',{name:'現在の商品と見積数量'})).toContainText('1,000個 / 5,000個 / 12,000個 / 20,000個')
  await expect(page.getByRole('button',{name:'確認メールを送る'})).toBeEnabled()
  expect((await state(request)).customer_confirmations).toEqual(s.customer_confirmations)
})

test('キーボードなし（押すだけ）で登録でき、大きさ未定でも登録できる。数量なしは理由つきで止まる', async ({ page, request }) => {
  await page.goto(`/deals/${newDeal}?step=2`)
  await add(page)
  await pick(page, '種類', '袋'); await pick(page, '形状', '平袋')
  await expect(group(page, 'ディテール')).toHaveCount(0) // 下の階層がなければ出さない
  await page.getByRole('button', { name: 'この内容で登録する' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '数量を1つ以上' })).toBeVisible()
  expect((await state(request)).deal_products.filter((p: { deal_id: string }) => p.deal_id === newDeal)).toHaveLength(0)
  await pick(page, 'よく使う数量', '3,000')
  await page.getByRole('button', { name: 'この内容で登録する' }).click()
  await expect(cards(page).first()).toContainText('平袋 / サイズ未定')
  await expect(cards(page).first()).toContainText('配送方法 未定')
  const s = await state(request)
  const product = s.deal_products.find((p: { deal_id: string }) => p.deal_id === newDeal)
  expect(s.deal_product_variants.find((v: { product_id: string }) => v.product_id === product.id)).toMatchObject({ size_mode: 'undecided', width_mm: null, material: null })
})

test('数量の重複・桁区切り・上限と追加忘れをその場で知らせ、未保存の入力を消さない', async ({page,request})=>{
  await page.goto(`/deals/${newDeal}?step=2`)
  await add(page)
  await pick(page,'種類','袋')
  await pick(page,'形状','平袋')
  await pick(page,'よく使う数量','1,000')
  const manual=page.getByLabel('数量を手で入力')
  const warning=page.locator('#quantity-error')
  for(const q of ['1.2','1e4','1,5','100000001','0']){
    await manual.fill(q)
    await page.getByRole('button',{name:'この数量を追加'}).click()
    await expect(warning).toContainText('整数')
    await expect(manual).toHaveValue(q)
  }
  await manual.fill('１，０００')
  await manual.press('Enter')
  await expect(warning).toContainText('すでに選んでいます')
  await manual.fill('２，５００')
  await page.getByRole('button',{name:'この内容で登録する'}).click()
  await expect(warning).toContainText('未追加')
  await expect(manual).toBeFocused()
  expect((await state(request)).deal_products.filter((p:{deal_id:string})=>p.deal_id===newDeal)).toHaveLength(0)
  await manual.press('Enter')
  await expect(warning).toHaveCount(0)
  await page.getByRole('button',{name:'この内容で登録する'}).click()
  await expect(cards(page).first()).toContainText('2,500')
  expect((await state(request)).deal_quotes.filter((q:{deal_id:string})=>q.deal_id===newDeal)
    .map((q:{quantity:number})=>q.quantity)).toEqual([1000,2500])
})

test('複数仕様を必要なときだけ比較でき、別の容量の数量を上書き・自動依頼しない', async ({ page, request }) => {
  const other = 'bbbbbbbb-0000-4000-8000-000000000010'
  const first = (await state(request)).deal_product_variants[0]
  await request.post(fixture + '/rest/v1/deal_product_variants', { data: {
    id: other, variant_label: '250g', variant_order: 2, product_id: first.product_id, deal_products: { deal_id: seededDeal },
    width_mm: 150, height_mm: 230, material: 'クラフト紙',
  } })
  await request.post(fixture + '/rest/v1/deal_quotes', { data: {
    id: 'bbbbbbbb-0000-4000-8000-000000000011', variant_id: other, deal_id: seededDeal, quantity: 2500,
  } })
  await page.setViewportSize({ width: 390, height: 820 })
  await page.goto(`/deals/${seededDeal}?step=2`)
  const card = cards(page).first()
  await expect(card.getByText('250g')).toBeHidden()
  await card.getByText('仕様案 2件を比較').click()
  await expect(card.getByText('100g（顧客確認の対象）')).toBeVisible()
  await expect(card.getByText('250g')).toBeVisible()
  await expect(card.getByText(/幅150.*高さ230.*クラフト紙/)).toBeVisible()
  await expect(card.getByText('数量 2,500')).toBeVisible()
  await page.getByRole('button', { name: '1番目の商品を編集' }).click()
  await expand(page)
  await pick(page, 'よく使う数量', '3,000')
  await page.getByRole('button', { name: 'この内容で保存する' }).click()
  await expect(card).toContainText('3,000')
  expect((await state(request)).deal_quotes.filter((q: {variant_id: string}) => q.variant_id === other))
    .toMatchObject([{ quantity: 2500 }])
  await page.getByRole('button', { name: '1番目の商品を削除' }).click()
  await expect(page.getByRole('dialog', { name: '削除の確認' })).toContainText('仕様案 2件がすべて削除')
  await page.keyboard.press('Escape')
  await page.goto(`/deals/${seededDeal}?step=3`)
  await expect(page.getByRole('link', { name: '仕様案を見比べる' })).toBeVisible()
  await page.getByRole('button', { name: '工場に見積を依頼する', exact: true }).click()
  await expect(page.getByRole('checkbox', {name: /仕様100g 3000個/})).toBeChecked()
  const additional = page.getByRole('checkbox', {name: /仕様250g 2500個/})
  await expect(additional).not.toBeChecked()
  await additional.check()
  await expect(additional).toBeChecked()
})

test('コピーして一部だけ変える・並べ替え（上下ボタンとドラッグ）・削除は確認を挟む', async ({ page, request }) => {
  await page.goto(`/deals/${newDeal}?step=2`)
  await registerStandPouch(page)
  await page.getByRole('button', { name: 'この内容で登録する' }).click()
  await expect(cards(page)).toHaveCount(1)
  // コピー → ジップを外して登録
  await page.getByRole('button', { name: '1番目の商品をコピー' }).click()
  await expand(page)
  await expect(page.getByTestId('product-name-preview')).toHaveText(standName)
  await pick(page, '付属品', 'ジップ')
  await page.getByRole('button', { name: 'この内容で登録する' }).click()
  await expect(cards(page)).toHaveCount(2)
  const noZip = 'ジップ付きスタンド / W120×H200×D40mm / クラフト紙 / 4色（フルカラー） / バルブ'
  await expect(cards(page).nth(1)).toContainText(noZip)
  // 3つ目
  await add(page); await pick(page, '種類', 'パウチ'); await pick(page, 'よく使う数量', '500')
  await page.getByRole('button', { name: 'この内容で登録する' }).click()
  await expect(cards(page)).toHaveCount(3)
  await shot(page, '22-product-list-three')
  const names = async () => (await state(request)).deal_products.filter((p: { deal_id: string }) => p.deal_id === newDeal).sort((a: { sort_order: number }, b: { sort_order: number }) => a.sort_order - b.sort_order).map((p: { description: string }) => p.description)
  expect(await names()).toEqual([standName, noZip, 'パウチ / サイズ未定'])
  // 上下ボタン
  await page.getByRole('button', { name: '1番目の商品を下へ' }).click()
  await expect.poll(names).toEqual([noZip, standName, 'パウチ / サイズ未定'])
  // ドラッグ: 3番目を先頭へ
  await cards(page).nth(2).dragTo(cards(page).nth(0))
  await expect.poll(names).toEqual(['パウチ / サイズ未定', noZip, standName])
  await page.reload()
  await expect(cards(page).first()).toContainText('パウチ / サイズ未定') // 読み直しても順番が残る
  // 削除: 確認を挟み、やめると残る
  await page.getByRole('button', { name: '1番目の商品を削除' }).click()
  const dialog = page.getByRole('dialog', { name: '削除の確認' })
  await expect(dialog).toContainText('パウチ / サイズ未定')
  await shot(page, '23-product-delete-confirm')
  await dialog.getByRole('button', { name: 'やめる' }).click()
  await expect(cards(page)).toHaveCount(3)
  await page.getByRole('button', { name: '1番目の商品を削除' }).click()
  await dialog.getByRole('button', { name: '削除する' }).click()
  await expect(cards(page)).toHaveCount(2)
  expect(await names()).toEqual([noZip, standName])
})

test('編集: 以前の画面で登録した商品も開ける。価格のある数量は外せず、価格のある商品は削除できない（黙って消さない）', async ({ page, request }) => {
  await page.goto(`/deals/${seededDeal}?step=2`)
  await expect(cards(page).first()).toContainText('パウチ')
  await page.getByRole('button', { name: '1番目の商品を編集' }).click()
  await expand(page)
  await expect(group(page, '大きさの決め方').getByRole('button', { name: '縦×横×奥行' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByLabel('横（幅）（mm）')).toHaveValue('100')
  await expect(group(page, '素材').getByRole('button', { name: 'PET' })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: '数量 1,000 を外す' }).click()
  await pick(page, 'よく使う数量', '3,000')
  await page.getByRole('button', { name: 'この内容で保存する' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '数量 1000 には工場の価格や見積の記録があるため外せません' })).toBeVisible()
  expect((await state(request)).deal_quotes.map((q: { quantity: number }) => q.quantity)).toEqual([1000])
  // 数量を戻して足すだけなら保存できる
  await pick(page, 'よく使う数量', '1,000')
  await page.getByRole('button', { name: 'この内容で保存する' }).click()
  await expect(page.getByRole('heading', { name: '1番目の商品を編集' })).toHaveCount(0) // 保存が済むと入力欄が閉じる
  await expect(cards(page).first()).toContainText('3,000')
  expect((await state(request)).deal_quotes.map((q: { quantity: number }) => q.quantity).sort((a: number, b: number) => a - b)).toEqual([1000, 3000])
  await page.getByRole('button', { name: '1番目の商品を削除' }).click()
  await page.getByRole('dialog', { name: '削除の確認' }).getByRole('button', { name: '削除する' }).click()
  await expect(page.getByRole('alert').filter({ hasText: '工場の価格や見積の記録があるため削除できません' })).toBeVisible()
  expect((await state(request)).deal_products).toHaveLength(1)
})

test('商品マスター: 足した選択肢がすぐ商品登録で選べ、削除は確認を挟む', async ({ page, request }) => {
  await page.goto('/settings')
  await page.getByRole('link', { name: /商品マスター/ }).click()
  await expect(page.getByRole('heading', { name: '商品マスター' })).toBeVisible()
  await page.waitForLoadState('networkidle') // 画面の準備（ハイドレーション）を待ってから入力する
  await page.getByLabel('新しい素材').fill('和紙'); await page.getByRole('button', { name: '素材を追加' }).click()
  await expect(page.getByRole('region', { name: '素材' })).toContainText('和紙')
  // 種類 › 形状 › ディテール
  const tree = page.getByRole('region', { name: '種類・形状・ディテール' })
  await tree.getByRole('button', { name: /^袋/ }).click()
  await tree.getByRole('button', { name: /^平袋/ }).click()
  await page.getByLabel('新しいディテール').fill('三方シール'); await page.getByRole('button', { name: 'ディテールを追加' }).click()
  await expect(tree.getByRole('list', { name: 'ディテール' })).toContainText('三方シール')
  await shot(page, '24-product-master')
  await page.getByRole('button', { name: 'バルブ を削除' }).click()
  await expect(page.getByRole('dialog', { name: '削除の確認' })).toBeVisible()
  await page.getByRole('button', { name: '削除する' }).click()
  await expect.poll(async () => (await state(request)).product_option_items.map((o: { name: string }) => o.name)).not.toContain('バルブ')
  // 商品登録に反映
  await page.goto(`/deals/${newDeal}?step=2`)
  await add(page)
  await expect(group(page, '素材').getByRole('button', { name: '和紙' })).toBeVisible()
  await expect(group(page, '付属品').getByRole('button', { name: 'バルブ' })).toHaveCount(0)
  await pick(page, '種類', '袋'); await pick(page, '形状', '平袋')
  await expect(group(page, 'ディテール').getByRole('button', { name: '三方シール' })).toBeVisible()
})

test('入力の途中で別の工程へ移ろうとすると確認が出て、やめれば入力が残る', async ({ page }) => {
  await page.goto(`/deals/${newDeal}?step=2`)
  await add(page)
  await pick(page, '種類', '袋'); await pick(page, 'よく使う数量', '1,000')
  let asked = ''
  page.once('dialog', d => { asked = d.message(); d.dismiss() })
  await page.getByRole('button', { name: /全工程を表示/ }).click()
  await page.getByRole('list', { name: '工程の進み具合' }).getByRole('button', { name: /3 工場見積/ }).click()
  expect(asked).toContain('未保存')
  await expect(page).toHaveURL(/step=2/)
  await expect(group(page, '種類').getByRole('button', { name: '袋', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('list', { name: '選んだ数量' }).getByRole('listitem')).toHaveCount(1)
})

test('スマホ幅(390px)で商品登録と商品マスターが横にはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(`/deals/${seededDeal}?step=2`)
  await add(page)
  await pick(page, '大きさの決め方', '縦×横×奥行')
  await page.getByRole('button', { name: 'スロットで選ぶ' }).click()
  for (const check of ['deal', 'master'] as const) {
    if (check === 'master') await page.goto('/settings/product-master')
    await page.waitForLoadState('networkidle')
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), check).toBeLessThanOrEqual(0)
    await shot(page, check === 'deal' ? '25-mobile-product-form' : '26-mobile-product-master')
  }
})


test('数量比較セットの重複を除き、選択した数量候補だけを保存する', async ({page,request})=>{
  await page.goto('/deals/'+newDeal+'?step=2')
  await add(page)
  await pick(page,'種類','袋')
  await pick(page,'形状','平袋')
  await pick(page,'よく使う数量','5,000')
  const preset = group(page,'数量比較セット').getByRole('button',{name:/標準比較/})
  await preset.click()
  await expect(preset).toBeDisabled()
  await expect(page.getByRole('list',{name:'選んだ数量'}).getByRole('listitem')).toHaveCount(3)
  await page.getByRole('button',{name:'数量 10,000 を外す'}).click()
  await expect(preset).toBeEnabled()
  await preset.click()
  await page.getByRole('button',{name:'この内容で登録する'}).click()
  await expect(cards(page).first()).toContainText('20,000')
  const s=await state(request)
  const product=s.deal_products.find((p:{deal_id:string})=>p.deal_id===newDeal)
  const variant=s.deal_product_variants.find((v:{product_id:string})=>v.product_id===product.id)
  expect(s.deal_quotes.filter((q:{variant_id:string})=>q.variant_id===variant.id).map((q:{quantity:number})=>q.quantity).sort((a:number,b:number)=>a-b)).toEqual([5000,10000,20000])
})


test('roll film specification notes survive save and preserve other size notes', async ({page,request}) => {
  await page.goto('/deals/' + newDeal)
  await add(page)
  await page.getByLabel('大きさの自由記入', {exact:true}).fill('既存の寸法補足')
  await page.getByRole('button',{name:'ロールフィルム仕様を設定'}).click()
  const roll = page.getByRole('region',{name:'ロールフィルム仕様'})
  await roll.getByLabel('原反幅（mm）',{exact:true}).fill('300')
  await roll.getByRole('group',{name:'紙管内径（mm）',exact:true}).getByRole('button',{name:'76.2',exact:true}).click()
  await roll.getByRole('group',{name:'印刷面',exact:true}).getByRole('button',{name:'外巻き',exact:true}).click()
  await roll.getByLabel('継ぎ目許容数（1巻）',{exact:true}).fill('0')
  await pick(page,'見積数量の単位','巻')
  await pick(page,'よく使う数量','1,000')
  await page.getByRole('button',{name:'この内容で登録する'}).click()
  const card=cards(page).first()
  await expect(card).toContainText('既存の寸法補足')
  await expect(card).not.toContainText('【ロール仕様】')
  await card.getByText('製造仕様を確認',{exact:false}).press('Enter')
  await expect(card.getByText('原反幅',{exact:true})).toBeVisible()
  await expect(card.getByText('300 mm',{exact:true})).toBeVisible()
  const s = await state(request)
  const p = s.deal_products.find((p:{deal_id:string}) => p.deal_id === newDeal)
  const v = s.deal_product_variants.find((v:{product_id:string}) => v.product_id === p.id)
  expect(v.size_note).toContain('既存の寸法補足')
  expect(v.size_note).toContain('紙管内径（mm）：76.2')
  expect(v.size_note).toContain('印刷面：外巻き')
  expect(v.size_note).toContain('継ぎ目許容数（1巻）：0')
})

test('仕様比較は変更点と未確認を優先し、旧メモを守りながら横方向だけで3案を比べる',async({page,request},info)=>{
  const item=(await state(request)).deal_product_variants[0]
  const variants=fixture+'/rest/v1/deal_product_variants'
  for(const [i,width] of [320,350,380].entries()){
    const row={variant_label:['標準','重量見積','幅広'][i],variant_order:i+1,product_id:item.product_id,
      requested_quantities:[12,24,36],quantity_unit:i===1?'kg':'巻',size_note:'【ロール仕様】原反幅（mm）：'+(i===2?390:width),
      specification:{template:'film',schema_version:1,fields:{width,layers:'PET / PE',pitch:165,thickness:60,
        length:500,weight:i===1?9:8,core:76.2,splice:0},extra:[],drawing:null}}
    const response=i===0?await request.patch(variants+'?id=eq.'+item.id,{data:row}):
      await request.post(variants,{data:{...row,id:'bbbbbbbb-0000-4000-8000-00000000000'+i,deal_products:item.deal_products}})
    expect(response.ok()).toBe(true)
  }
  await page.setViewportSize({width:360,height:800})
  await page.goto('/deals/'+seededDeal+'?step=2')
  const card=cards(page).first()
  const summary=card.getByText('仕様案 3件を比較')
  await summary.press('Enter')
  const table=card.getByRole('table',{name:'仕様と見積数量の比較'})
  await expect(table.getByText('製造までに確認',{exact:true})).toBeVisible()
  const common=table.getByText(/全案共通.*項目/)
  await expect(common).toHaveCount(1)
  await common.press('Enter')
  await expect(table.getByText('ロール外径（mm）',{exact:true})).toBeVisible()
  await common.press('Enter')
  await expect(table.getByText('320 mm',{exact:true})).toBeVisible()
  await expect(table).not.toContainText('【ロール仕様】原反幅（mm）：320')
  await expect(table).toContainText('【ロール仕様】原反幅（mm）：390')
  await expect(table).not.toContainText('PET / PE')
  await expect(table).toContainText('数量 12kg ／ 24kg ／ 36kg')
  const box=card.getByRole('checkbox',{name:'共通の項目も表示'})
  await box.press('Space')
  await expect(table.getByText('PET / PE')).toHaveCount(3)
  await box.press('Space')
  const region=card.getByRole('region',{name:/の比較表$/})
  await region.focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(()=>region.evaluate(r=>r.scrollLeft)).toBeGreaterThan(0)
  await region.evaluate(r=>{r.scrollLeft=0})
  expect(await page.locator('main').evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1)
  await summary.evaluate(e=>e.scrollIntoView({block:'start'}))
  await page.screenshot({path:info.outputPath('compare-small.png'),animations:'disabled'})
  await page.setViewportSize({width:1280,height:880})
  await expect.poll(()=>region.evaluate(r=>r.scrollWidth-r.clientWidth)).toBeLessThanOrEqual(1)
  await expect(card.getByRole('button',{name:'この仕様を複製',exact:true})).toHaveCount(3)
  await page.screenshot({path:info.outputPath('compare-wide.png'),animations:'disabled'})
})
