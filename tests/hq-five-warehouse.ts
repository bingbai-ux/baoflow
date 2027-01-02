import { expect, type Page } from '@playwright/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { randomUUID as uuid } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { checkedTarget } from '../scripts/local-supabase-target.cjs'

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
  await read(staff.from('factory_purchase_orders').select('id').eq('id', orderId).eq('deal_id', dealId)
    .eq('quantity', 100).eq('status', 'ordered').single(), 'cup order')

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
    await page.goto(app + '/logistics?tab=' + tab)
    await expect(page.getByRole('heading', {name:'倉庫の入出庫', exact:true})).toBeVisible()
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
      {item_id: item, quantity_unit: '個', expected_quantity: 20, expected_cartons: 1, received_quantity: null},
    ]})
    const line = before.inbound_shipment_items[0]
    await open('inbound')
    const finish=measureTask(page,'warehouse-inbound')
    const card = page.locator('.inbound-card').filter({has:page.getByText(before.shipment_no, {exact:true})})
    await expect(card).toContainText(customer.company_name)
    await card.getByRole('button', {name:'届いた → 検収して入庫'}).click()
    await expect(card.getByRole('spinbutton', {name:line.item_name + ' の受入数'})).toHaveValue('20')
    await card.getByRole('spinbutton', {name:line.item_name + ' の実箱数'}).fill('1')
    await card.getByRole('button', {name:'この数で入庫を確定する'}).click()
    await expect(card).toContainText('入庫済み')
    await finish()
    const after = await shipment()
    expect(after).toMatchObject({status:'received', received_by:worker.id, inbound_shipment_items:[
      {id:line.id, item_id:item ?? expect.any(String), received_quantity:20, received_cartons:1, quantity_unit:'個'},
    ]})
    item = after.inbound_shipment_items[0].item_id
    receipts.add(shipmentId)
  }
  async function ship(requestId: string) {
    if (!item || receipts.size !== 2) throw Error('Two verified receipts required')
    const request = () => shared(db => read(db.from('shipment_requests')
      .select('id,request_no,status,shipped_by,shipment_request_items(id,item_id,quantity)')
      .eq('id', requestId).eq('client_id', company).order('id', {referencedTable:'shipment_request_items'})
      .single(), 'assigned dispatch'))
    const before = await request()
    expect(before).toMatchObject({status:'confirmed', shipped_by:null})
    const lines = before.shipment_request_items
    expect(lines.length && lines.every(line => line.item_id === item && line.quantity > 0)).toBe(true)
    expect(lines.reduce((n, line) => n + line.quantity, 0)).toBe(10)
    await open('requests')
    const finish=measureTask(page,'warehouse-outbound')
    const card = page.getByText(before.request_no, {exact:true}).locator('../..')
    await expect(card).toContainText(customer.company_name)
    await expect(card).toContainText(/出荷数\s*10\s*個/)
    await card.getByRole('button', {name:'出荷した → 在庫から引き落とす'}).click()
    await expect(card.getByRole('button', {name:'届いた → 納品完了'})).toBeVisible()
    expect(await request()).toEqual({...before, status:'shipped', shipped_by:worker.id})
    await finish()
  }
  return {receive, ship}
}
