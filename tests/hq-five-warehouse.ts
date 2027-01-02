import { expect, type Page } from '@playwright/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { randomUUID as uuid } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { checkedTarget } from '../scripts/local-supabase-target.cjs'
import { checkShipmentWidth, withShipmentViewport } from './hq-five-shipment'

type Inputs = {
  admin: SupabaseClient; staff: SupabaseClient; page: Page
  company: string; dealId: string; orderId: string
  access: { remember(name: string, email: string, password: string): void; role(name: string): Promise<void> }
}

async function read<T>(request: PromiseLike<{data: T; error: unknown}>, step: string) {
  const { data, error } = await request
  if (error || data == null) throw Error('Five warehouse: ' + step)
  return data
}

// Only the synthetic identity setup uses the fixture administrator. The
// assignment, receipts and dispatch all use the existing authenticated paths.
import {measureTask} from './hq-five-counts'

export async function fiveWarehouse({admin, staff, company, dealId, orderId, page, access}: Inputs) {
  const {url} = checkedTarget(process.env)
  const app = 'http://127.0.0.1:3200'
  const key = process.env.LOCAL_SUPABASE_ANON_KEY
  if (!key || url !== 'http://127.0.0.1:56081' || process.env.NEXT_PUBLIC_APP_URL !== app ||
      process.env.BAO_TEST_BUILT !== '1' || process.env.BAO_TEST_REVIEW !== 'fixture' ||
      process.env.BAO_TEST_STACK !== 'isolated' || !/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT || '') ||
      !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs') ||
      [admin, staff].some(db => (db as unknown as {supabaseUrl:string}).supabaseUrl.replace(/\/$/, '') !== url)) {
    throw Error('The isolated cup runner with local mail capture is required')
  }
  const sales = (await staff.auth.getUser()).data.user
  if (!sales?.email?.endsWith('@example.test')) throw Error('Synthetic sales session required')
  const customer = await read(staff.from('clients').select('company_name,email').eq('id', company).single(), 'customer')
  if (customer.email !== 'cup-' + company + '@example.test') throw Error('Synthetic cup customer required')
  await read(staff.from('deals').select('id').eq('id', dealId).eq('client_id', company)
    .eq('sales_user_id', sales.id).single(), 'assigned case')
  const purchase = await read(staff.from('factory_purchase_orders').select('snapshot').eq('id', orderId).eq('deal_id', dealId)
    .eq('quantity', 100).eq('status', 'ordered').single(), 'cup order')
  const itemName = purchase.snapshot?.item_name
  if (typeof itemName !== 'string' || !itemName.trim() || purchase.snapshot.quantity_unit !== '個')
    throw Error('Frozen item name and unit required')

  const partner = uuid(), warehouse = '合成日本倉庫 ' + partner.slice(0, 8)
  await read(admin.from('logistics_partners').insert({id: partner, company_name: warehouse,
    partner_kind: 'warehouse', is_active: true}).select('id').single(), 'warehouse fixture')
  async function person(role: 'admin' | 'logistics') {
    const name = role === 'logistics' ? '合成倉庫担当' : '合成倉庫管理者'
    const email = 'cup-' + uuid() + '@example.test', password = uuid() + uuid()
    const created = await admin.auth.admin.createUser({email, password, email_confirm: true})
    const id = created.data.user?.id
    if (created.error || !id) throw Error('Synthetic warehouse identity unavailable')
    await read(admin.from('profiles').update({role, display_name: name,
      logistics_partner_id: role === 'logistics' ? partner : null}).eq('id', id).eq('email', email)
      .select('id').single(), 'fixture profile')
    const db = createClient(url, key!, {auth:{persistSession:false, autoRefreshToken:false}})
    const login = await db.auth.signInWithPassword({email, password})
    if (login.error || login.data.user?.id !== id) throw Error('Synthetic warehouse sign-in failed')
    if (role === 'logistics') access.remember('warehouse', email, password)
    return {id, name, email, db}
  }
  const manager = await person('admin'), worker = await person('logistics')
  const grant = uuid()
  expect(await read(manager.db.rpc('phase1_warehouse_access', {p_request: grant, p_input: {
    operatorId: worker.id, operator: [worker.name, worker.email], partnerId: partner, partner: warehouse,
    clientId: company, client: customer.company_name, decision: 'allow', confirmed: true, previous: null,
    through: new Date(Date.now() + 86400000).toISOString().slice(0, 10), reason: '合成紙カップの入出庫検証',
  }}), 'warehouse assignment')).toBe(grant)

  async function open(tab: 'inbound' | 'requests') {
    const directory = await read(worker.db.rpc('phase1_warehouse_directory'), 'warehouse scope')
    expect(directory).toMatchObject({kind:'warehouse', clients:[{id:company, company_name:customer.company_name}]})
    await access.role('warehouse')
    await expect(page).toHaveURL(app + '/logistics')
    await expect(page.getByRole('heading', {name:'倉庫の入出庫', exact:true})).toBeVisible()
    const finish = measureTask(page, tab === 'inbound' ? 'warehouse-inbound' : 'warehouse-outbound')
    const tabs = page.getByRole('navigation', {name:'倉庫の表示'})
    const target = tabs.getByRole('button', {name:tab === 'inbound' ? '入庫予定 (1)' : '出荷依頼 (1)', exact:true})
    await checkShipmentWidth(tabs)
    if (await target.getAttribute('aria-pressed') !== 'true') await target.click()
    await expect(target).toHaveAttribute('aria-pressed', 'true')
    return finish
  }
  async function shared<T>(query: (db: SupabaseClient) => Promise<T>) {
    const [office, floor] = await Promise.all([query(staff), query(worker.db)])
    if (!isDeepStrictEqual(floor, office)) throw Error('Warehouse and office records differ')
    return floor
  }
  const receipts = new Set<string>()
  let item: string | null = null
  async function receive(shipmentId: string) {
    if (receipts.size >= 2 || receipts.has(shipmentId)) throw Error('Expected a new cup consignment')
    const shipment = () => shared(db => read(db.from('inbound_shipments')
      .select('id,shipment_no,status,received_by,inbound_shipment_items(id,item_id,item_name,quantity_unit,expected_quantity,expected_cartons,received_quantity,received_cartons)')
      .eq('id', shipmentId).eq('purchase_order_id', orderId).eq('deal_id', dealId).eq('client_id', company)
      .single(), 'assigned consignment'))
    const before = await shipment()
    expect(before).toMatchObject({status: 'in_transit', received_by: null, inbound_shipment_items: [
      {item_id: item, item_name: itemName, quantity_unit: '個', expected_quantity: 20, expected_cartons: 1, received_quantity: null},
    ]})
    const line = before.inbound_shipment_items[0]
    const finish = await open('inbound')
    const card = page.locator('.inbound-card').filter({has:page.getByText(before.shipment_no, {exact:true})})
    await expect(card).toContainText(customer.company_name)
    const detail = card.getByRole('list', {name:'入庫明細'}).getByRole('listitem')
    await expect(detail).toContainText(line.item_name)
    await expect(detail).toContainText(/予定\s*20個（1箱）/)
    await checkShipmentWidth(card)
    await card.getByRole('button', {name:'届いた → 検収して入庫'}).click()
    await expect(card.getByRole('spinbutton', {name:line.item_name + ' の受入数'})).toHaveValue('20')
    await card.getByRole('spinbutton', {name:line.item_name + ' の実箱数'}).fill('1')
    await checkShipmentWidth(card)
    await card.getByRole('button', {name:'この数で入庫を確定する'}).click()
    await expect(card).toContainText('入庫済み')
    // The received consignment moves under the completed list after saving.
    if (!await card.isVisible())
      await page.locator('summary').filter({hasText:'処理済みの入庫予定'}).click()
    await expect(detail).toContainText(/受入\s*20個/)
    await expect(detail).toContainText('実箱数 1箱')
    await checkShipmentWidth(card)
    await finish()
    const after = await shipment()
    expect(after).toMatchObject({status:'received', received_by:worker.id, inbound_shipment_items:[
      {id:line.id, item_id:item ?? expect.any(String), received_quantity:20, received_cartons:1, quantity_unit:'個'},
    ]})
    item = after.inbound_shipment_items[0].item_id
    receipts.add(shipmentId)
  }
  // The customer form has one quantity per item. The separate API journey
  // keeps its two lines (4 + 6) and the same single ten-unit movement.
  const requestRecord = () => read(staff.from('shipment_requests')
    .select('id,request_no,requested_by,status,confirmed_by,shipped_by,shipped_at,destination_name,destination_address,desired_date,note,shipment_request_items(id,item_id,quantity)')
    .eq('client_id', company).single(), 'one customer request')
  type Header = Awaited<ReturnType<typeof requestRecord>>
  let submitted = false, confirming = false
  let original: Header | undefined, confirmed: string | undefined
  async function requestUnits(buyerId: string, itemId: string) {
    if (submitted || !buyerId || buyerId === sales?.id || !item || item !== itemId || receipts.size !== 2)
      throw Error('Expected one buyer request after two verified receipts')
    submitted = true
    const inventory = await read(staff.from('inventory_items').select('item_name,unit,quantity_on_hand')
      .eq('id', itemId).eq('client_id', company).eq('deal_id', dealId).single(), 'cup stock')
    expect(inventory).toEqual({item_name:itemName, unit:'個', quantity_on_hand:40})
    expect(await read(staff.from('shipment_requests').select('id').eq('client_id', company).limit(1),
      'empty customer queue')).toEqual([])
    await access.role('client')
    await expect(page).toHaveURL(app + '/portal')
    await expect(page.getByRole('heading', {name:customer.company_name + ' さま', exact:true})).toBeVisible()
    const finish = measureTask(page, 'client-request-stock')
    const stock = page.getByRole('navigation', {name:'お客様の表示'}).getByRole('button', {name:/^在庫 \(1\)$/})
    if (await stock.getAttribute('aria-pressed') !== 'true') await stock.click()
    const list = page.getByRole('list', {name:'お預かり中の在庫'})
    await expect(list).toContainText(/40\s*個/)
    await list.getByRole('button', {name:itemName + ' の出荷を依頼', exact:true}).click()
    const units = page.getByRole('spinbutton', {name:itemName + ' の出荷数', exact:true})
    await expect(units).toHaveAttribute('id', 'order-' + itemId)
    await expect(units).toHaveAttribute('max', '40')
    await units.fill('10')
    const submit = page.getByRole('button', {name:'1品目をこの内容で出荷を依頼', exact:true})
    await expect(submit).toBeDisabled()
    await page.getByLabel('お届け先(店舗名・宛名)').fill('合成店舗')
    await expect(page.locator('#shipment-requirement')).toHaveText('営業の承認で在庫を確保し、倉庫が出荷します。')
    await submit.click()
    const number = page.getByText(/^SR-[0-9a-f]{32}$/)
    await expect(number).toBeVisible()
    const saved = await requestRecord()
    expect(saved).toMatchObject({request_no:await number.innerText(), requested_by:buyerId, status:'requested',
      confirmed_by:null, shipped_by:null, shipped_at:null, destination_name:'合成店舗', destination_address:null,
      desired_date:null, note:null, shipment_request_items:[{id:expect.any(String), item_id:itemId, quantity:10}]})
    const history = number.locator('../..')
    await expect(history).toContainText('依頼受付')
    await expect(history).toContainText('合成店舗')
    await expect(history).toContainText(itemName)
    await expect(history).toContainText(/×10\s*個/)
    await finish()
    original = structuredClone(saved)
    return saved
  }

  async function reserve(header: Header) {
    if (confirming || !original || !isDeepStrictEqual(header, original))
      throw Error('Expected the buyer’s unchanged request')
    confirming = true
    await access.role('staff')
    await expect(page).toHaveURL(app + '/')
    const finish = measureTask(page, 'staff-reserve-stock')
    const menu = page.getByRole('navigation', {name:'スマホメニュー'})
    if (await menu.isVisible()) await menu.getByRole('button', {name:'その他'}).click()
    else if (await page.getByRole('button', {name:'ナビを開く'}).isVisible())
      await page.getByRole('button', {name:'ナビを開く'}).click()
    await page.locator('.work-shortcuts').getByRole('link', {name:'出荷依頼', exact:true}).click()
    await expect(page).toHaveURL(app + '/inventory?tab=requests')
    const card = page.getByText(original.request_no, {exact:true}).locator('../..')
    await expect(card).toContainText(customer.company_name)
    await expect(card).toContainText('合成店舗')
    await expect(card).toContainText('依頼受付')
    const line = card.getByRole('list', {name:'出荷明細'}).getByRole('listitem')
    await expect(line).toContainText(itemName)
    await expect(line).toContainText(/出荷数\s*10\s*個/)
    await expect(line).toContainText(/現在庫\s*40\s*個/)
    expect(await requestRecord()).toEqual(original)
    await card.getByRole('button', {name:'内容OK → 確認済みにする', exact:true}).click()
    await expect(card.getByRole('button', {name:'出荷した → 在庫から引き落とす'})).toBeVisible()
    await expect(card.getByRole('link', {name:'出荷指示書 →'})).toHaveAttribute('href', '/print/request/' + original.id)
    expect(await requestRecord()).toEqual({...original, status:'confirmed', confirmed_by:sales?.id})
    await finish()
    confirmed = original.id
  }

  async function ship(requestId: string) {
    if (!item || receipts.size !== 2 || !original || !confirmed || confirmed !== requestId)
      throw Error('Two verified receipts and the confirmed buyer request required')
    const request = () => shared(db => read(db.from('shipment_requests')
      .select('id,request_no,status,shipped_by,shipment_request_items(id,item_id,quantity)')
      .eq('id', requestId).eq('client_id', company).order('id', {referencedTable:'shipment_request_items'})
      .single(), 'assigned dispatch'))
    const before = await request()
    expect(before).toMatchObject({status:'confirmed', shipped_by:null, request_no:original.request_no})
    const lines = before.shipment_request_items
    expect(lines).toEqual(original.shipment_request_items)
    expect(lines.length && lines.every(line => line.item_id === item && line.quantity > 0)).toBe(true)
    expect(lines.reduce((n, line) => n + line.quantity, 0)).toBe(10)
    const finish = await open('requests')
    const card = page.getByText(before.request_no, {exact:true}).locator('../..')
    await expect(card).toContainText(customer.company_name)
    await expect(card).toContainText(original.destination_name)
    const detail = card.getByRole('list', {name:'出荷明細'}).getByRole('listitem')
    await expect(detail).toContainText(itemName)
    await expect(detail).toContainText(/出荷数\s*10\s*個/)
    await expect(detail).toContainText(/現在庫\s*40\s*個/)
    await checkShipmentWidth(card)
    await card.getByRole('button', {name:'出荷した → 在庫から引き落とす'}).click()
    await expect(card.getByRole('button', {name:'届いた → 納品完了'})).toBeVisible()
    await checkShipmentWidth(card)
    expect(await request()).toEqual({...before, status:'shipped', shipped_by:worker.id})
    await finish()
  }
  return {
    receive: (id: string) => withShipmentViewport(page, receipts.size === 0, () => receive(id)),
    requestUnits, reserve,
    ship: (id: string) => withShipmentViewport(page, true, () => ship(id)),
  }
}
