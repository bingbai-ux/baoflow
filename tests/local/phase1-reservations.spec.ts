import { test, expect } from '@playwright/test'
import { createClient } from '@supabase/supabase-js'
import { randomUUID } from 'node:crypto'
import { checkedTarget } from '../../scripts/local-supabase-target.cjs'
import { localRole,watchRendering } from './local-session'

const {url}=checkedTarget(process.env)
// These tests must run on a brand-new disposable fixture only, never a persistent local DB.
if (!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')) throw Error('Run lead tests with --isolated')
const create=(key:string)=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})
const admin=create(process.env.LOCAL_SUPABASE_SERVICE_KEY!)
const sessionClient=()=>create(process.env.LOCAL_SUPABASE_ANON_KEY!)
async function account(role:'sales'|'admin'|'client'|'factory'|'logistics',clientId?:string) {
  const email=`res-${randomUUID()}@example.test`,password=randomUUID()+randomUUID()
  const created=await admin.auth.admin.createUser({email,password,email_confirm:true,user_metadata:{display_name:'検証 '+role}})
  if (created.error || !created.data.user) throw Error('Synthetic account unavailable')
  const id=created.data.user.id
  const saved=await admin.from('profiles').update({role,client_id:clientId ?? null}).eq('id',id)
  if (saved.error) throw Error('Synthetic role unavailable')
  const db=sessionClient()
  const login=await db.auth.signInWithPassword({email,password})
  if (login.error || !login.data.session) throw Error('Synthetic login unavailable')
  return {db,id,session:login.data.session}
}
async function customer() {
  const id=randomUUID(), name='架空カフェ '+id
  const result=await admin.from('clients').insert({id,company_name:name})
  if (result.error) throw Error('Synthetic customer unavailable')
  return {id,name}
}

test('出荷依頼の二重送信・承認競合・確保中の出庫・取消・一度だけの出荷',async({page,context},testInfo)=>{
  test.setTimeout(120000)
  const verify=watchRendering(page)
  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  const {id}=await customer()
  const elsewhere=await customer()
  const staff=await account('sales'),buyer=await account('client',id),other=await account('client',elsewhere.id)
  const login=localRole(page,new Map([['sales',staff.session],['client',buyer.session]]))
  const item=randomUUID(),film=randomUUID()
  expect((await admin.from('inventory_items').insert([
    {id:item,client_id:id,item_name:'検証用 紙カップ',unit:'個',cartons_on_hand:88},
    {id:film,client_id:id,item_name:'検証用 フィルム',unit:'巻'},
  ])).error).toBeNull()
  expect((await admin.from('inventory_transactions').insert([
    {item_id:item,tx_type:'inbound',quantity_delta:10,created_by:staff.id},
    {item_id:film,tx_type:'inbound',quantity_delta:2,created_by:staff.id},
  ])).error).toBeNull()
  const key=randomUUID()
  const payload={client_id:id,destination_name:'合成店舗',items:[{item_id:item,quantity:3},{item_id:item,quantity:5}]}
  const send=(rid:string,who=buyer,data=payload)=>who.db.rpc('phase1_request_shipment',{p_request_id:rid,p_input:data})
  const early=await Promise.all([send(key),send(key)])
  for(const x of early)expect(x.data?.requestNo,x.error?.message).toBe('SR-'+key.replaceAll('-',''))
  expect(early.filter(x=>x.data?.replayed)).toHaveLength(1)
  expect((await send(key,buyer,{...payload,destination_name:'別の宛先'})).error?.message).toContain('一致しません')
  expect((await send(key,other)).error).toBeTruthy()
  expect((await send(randomUUID(),other)).error).toBeTruthy()
  expect((await send(randomUUID(),buyer,{...payload,destination_name:'合成店舗B'})).error).toBeNull()
  const read=async()=>{
    const {data,error}=await staff.db.from('shipment_requests')
      .select('id,status,request_no,destination_name,shipment_request_items(id,item_id,quantity)').eq('client_id',id)
    expect(error).toBeNull()
    expect(data).toHaveLength(2)
    return data!
  }
  const rows=await read()
  const params=(row:typeof rows[number])=>({p_id:row.id,p_lines:row.shipment_request_items.map(l=>[l.id,l.item_id,l.quantity])})
  const confirm=(row:typeof rows[number],who=staff)=>who.db.rpc('phase1_confirm_shipment',params(row))
  expect((await confirm(rows[0],buyer)).error).toBeTruthy()
  expect((await staff.db.rpc('phase1_confirm_shipment',{...params(rows[0]),p_lines:params(rows[0]).p_lines.slice(0,1)})).error).toBeTruthy()
  const pair=await Promise.all(rows.map(r=>confirm(r)))
  expect(pair.filter(r=>r.data?.success)).toHaveLength(1)
  expect(pair.find(r=>r.error)?.error?.message).toContain('在庫が不足')
  const after=await read()
  const reserved=after.find(r=>r.status==='confirmed')!,pending=after.find(r=>r.status==='requested')!
  expect((await buyer.db.from('shipment_request_items').insert({request_id:reserved.id,item_id:item,quantity:1})).error).toBeTruthy()
  expect((await staff.db.from('shipment_requests').update({status:'shipped',shipped_by:staff.id,shipped_at:new Date().toISOString()}).eq('id',reserved.id)).error).toBeTruthy()
  const outbound=await staff.db.rpc('record_inventory_transaction_atomic',{p_input:{item_id:item,tx_type:'outbound',quantity:3}})
  expect(outbound.error?.message).toContain('出荷承認済み')
  const balance=async()=> (await staff.db.from('inventory_items').select('quantity_on_hand').eq('id',item).single()).data?.quantity_on_hand
  expect(await balance()).toBe(10)
  await login('client')
  await page.setViewportSize({width:390,height:844})
  await page.goto('/portal')
  await expect(page.getByText(/うち確保済み 8 個 ・ 依頼可能 2 個/)).toBeVisible()
  await expect(page.getByText('88 箱')).toHaveCount(0)
  await page.getByRole('button',{name:'検証用 紙カップ の出荷を依頼'}).press('Enter')
  const qty=page.getByLabel('検証用 紙カップ の出荷数')
  await expect(qty).toBeFocused()
  await qty.fill('3')
  await expect(page.locator('#shipment-errors')).toContainText('確保済み分')
  await page.screenshot({path:testInfo.outputPath('reserve-customer.png')})
  await login('sales')
  await page.goto('/inventory?tab=requests')
  const search=page.getByLabel('依頼番号・商品・届け先で検索')
  await search.fill(pending.request_no)
  await expect(page.getByText(/他の依頼で 8 個 確保済み/)).toBeVisible()
  await expect(page.getByText(/紙カップ は 6 個 不足/)).toBeVisible()
  await expect(page.getByRole('button',{name:'内容OK → 確認済みにする'})).toBeDisabled()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
  await page.screenshot({path:testInfo.outputPath('reserve-staff.png')})
  await page.goto('/print/stock/'+id)
  const totals=page.locator('tfoot')
  for(const label of ['10 個','2 巻','未確認'])await expect(totals).toContainText(label)
  await expect(totals).not.toContainText('12')
  expect((await staff.db.from('shipment_requests').update({status:'cancelled'}).eq('id',reserved.id)).error).toBeNull()
  await page.goto('/print/request/'+reserved.id)
  await expect(page.getByRole('alert').filter({hasText:'取消済み'})).toBeVisible()
  expect((await confirm(pending)).data?.success).toBe(true)
  const ship=()=>staff.db.rpc('ship_shipment_request_atomic',{p_request_id:pending.id})
  for(const result of await Promise.all([ship(),ship()]))expect(result.data?.success,result.error?.message).toBe(true)
  expect(await balance()).toBe(2)
  const log=await staff.db.from('inventory_transactions').select('quantity_delta').eq('item_id',item).eq('tx_type','outbound')
  expect(log.data).toEqual([{quantity_delta:-8}])
  expect((await send(key)).data?.replayed).toBe(true)
  expect((await read()).map(r=>r.status).sort()).toEqual(['cancelled','shipped'])
  await login('client')
  await page.goto('/portal')
  await expect(page.getByText(/うち確保済み/)).toHaveCount(0)
  await page.getByRole('button',{name:'検証用 紙カップ の出荷を依頼'}).click()
  await expect(qty).toHaveAttribute('max','2')
  verify()
})
