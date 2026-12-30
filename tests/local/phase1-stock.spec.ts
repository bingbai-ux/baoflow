import {expect,test} from '@playwright/test'
import {createClient,type Session} from '@supabase/supabase-js'
import {randomUUID as uuid} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole,watchRendering} from './local-session'

const {url}=checkedTarget(process.env)
if(url!=='http://127.0.0.1:56081'||!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')||
  !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs'))throw Error('Disposable stack and synthetic inbox required')
const db=(key:string)=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})
const admin=db(process.env.LOCAL_SUPABASE_SERVICE_KEY!)
async function ok<T>(result:PromiseLike<{data:T,error:{message:string}|null}>){
  const {data,error}=await result
  if(error)throw Error(error.message)
  return data
}

test('在庫 · 旧記録、通信失敗、狭い画面と役割別の照合',async({page,context},testInfo)=>{
  const verifyRender=watchRendering(page)
  test.setTimeout(120000)
  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  const company=uuid(),foreign=uuid(),item=uuid(),partner=uuid(),deal=uuid()
  const code='ST-'+item.slice(0,8),title='ロールフィルム '+code
  const shop='合成の洋菓子店 '+code,warehouse='合成の倉庫 '+code
  await ok(admin.from('clients').insert([{id:company,company_name:shop},{id:foreign,company_name:'別の店舗 '+code}]))
  await ok(admin.from('logistics_partners').insert({id:partner,company_name:warehouse,partner_kind:'warehouse'}))
  const sessions=new Map<string,Session>()
  const login=localRole(page,sessions)
  async function account(role:string){
    const email='stock-'+uuid()+'@example.test',password=uuid()+uuid()
    const result=await admin.auth.admin.createUser({email,password,email_confirm:true})
    const id=result.data.user?.id
    if(!id)throw Error('Missing synthetic actor')
    await ok(admin.from('profiles').update({role,display_name:'試験担当',client_id:role==='client'?company:null,
      logistics_partner_id:role==='logistics'?partner:null}).eq('id',id))
    const client=db(process.env.LOCAL_SUPABASE_ANON_KEY!)
    const session=(await client.auth.signInWithPassword({email,password})).data.session
    if(!session)throw Error('Missing synthetic session')
    sessions.set(role,session)
    return client
  }
  const staff=await account('sales')
  const sales=sessions.get('sales')!.user.id
  await ok(admin.from('deals').insert({id:deal,client_id:company,deal_name:title,deal_code:code,sales_user_id:sales}))
  await ok(admin.from('inventory_items').insert({id:item,client_id:company,deal_id:deal,item_code:code,
    item_name:title,unit:'巻',warehouse_name:warehouse}))
  await ok(admin.from('inventory_transactions').insert(Array.from({length:51},(_,i)=>({item_id:item,tx_type:'inbound',
    quantity_delta:1,occurred_on:i?'2026-12-01':'2026-11-01',note:i?'追加分 '+i:'一番古い記録',created_by:sales}))))
  const stock=()=>ok(staff.from('inventory_items').select('id,quantity_on_hand,cartons_on_hand,updated_at,client_id,deal_id,unit').eq('id',item).single())
  expect(await stock()).toMatchObject({quantity_on_hand:51})
  await login('sales')
  await page.setViewportSize({width:360,height:800})
  await page.goto('/inventory')
  const search=page.getByRole('searchbox',{name:'商品・クライアントで検索'})
  await search.fill(code)
  const toggle=page.getByRole('button',{name:title+'の入出庫と写真'})
  await expect(toggle).toBeVisible()
  await page.route('**/inventory',route=>route.abort(),{times:1})
  await toggle.press('Enter')
  await expect(page.getByRole('alert').filter({hasText:'入出庫の記録を確認できませんでした'})).toBeVisible()
  await expect(page.getByText('まだ記録がありません。')).toHaveCount(0)
  await page.getByRole('button',{name:'もう一度読み込む'}).press('Enter')
  await expect(page.getByRole('heading',{name:/入出庫の記録.*51件/})).toBeVisible()
  await expect(page.getByText('一番古い記録')).toHaveCount(0)
  await page.getByRole('button',{name:/前の記録を表示/}).press('Enter')
  await expect(page.getByText('一番古い記録')).toBeVisible()
  const narrow=async()=>expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  await narrow()
  await toggle.press('Enter')
  await page.evaluate(()=>scrollTo(0,0))
  await page.screenshot({path:testInfo.outputPath('stock-mobile.png')})
  await page.getByRole('button',{name:'新しい商品を登録して入庫'}).press('Enter')
  const related=page.getByRole('combobox',{name:'関連案件'})
  await related.selectOption(deal)
  const companyField=page.getByRole('combobox',{name:'クライアント'})
  await expect(companyField).toHaveValue(company)
  await companyField.selectOption(foreign)
  await expect(related).toHaveValue('')
  await expect(related.locator('option[value="'+deal+'"]')).toHaveCount(0)
  await narrow()
  await page.getByRole('button',{name:'入庫フォームを閉じる'}).press('Enter')
  const record=page.getByRole('button',{name:'入庫',exact:true})
  const inspect=page.getByRole('button',{name:'記録結果を照合',exact:true})
  const action=page.getByRole('button',{name:'この内容で入庫する',exact:true})
  await record.press('Enter')
  await expect(page.getByRole('button',{name:'記録を更新'})).toBeEnabled()
  const qty=page.getByRole('spinbutton',{name:'数量(巻)',exact:true})
  await qty.fill('5')
  await expect(page.getByText(/保存後.*56巻/)).toBeVisible()
  await narrow()
  // The server commits the entry, but the browser never receives the result.
  let dropped=false
  await page.route('**/inventory',async route=>{
    if(route.request().method()!=='POST'||!route.request().headers()['next-action'])return route.continue()
    const reply=await route.fetch()
    dropped=reply.status()===200
    await reply.dispose()
    await route.abort()
  })
  await action.press('Enter')
  await expect(inspect).toBeEnabled({timeout:16000})
  expect(dropped).toBe(true)
  await expect(action).toBeDisabled()
  expect(await stock()).toMatchObject({quantity_on_hand:56})
  const receipts=()=>page.evaluate(()=>Object.entries(sessionStorage).filter(([key])=>key.startsWith('bao/stock/')).map(([,v])=>v))
  const refs=await receipts()
  expect(refs).toHaveLength(1)
  expect(refs[0]).toMatch(/^[a-f0-9-]{36}$/)
  await page.unroute('**/inventory')
  await page.reload()
  await search.fill(code)
  await record.press('Enter')
  await expect(inspect).toBeVisible()
  await expect(action).toBeDisabled()
  await inspect.scrollIntoViewIfNeeded()
  await page.screenshot({path:testInfo.outputPath('stock-recovery.png')})
  await inspect.press('Enter')
  await expect(inspect).toHaveCount(0)
  await expect.poll(receipts).toHaveLength(0)
  expect(await stock()).toMatchObject({quantity_on_hand:56})
  await expect(page.getByRole('heading',{name:/入出庫の記録.*52件/})).toBeVisible()
  const lookup={p_request:refs[0],p_kind:'check',p_input:null,p_seen:null}
  const proof=await ok(staff.rpc('phase1_stock_entry',lookup))
  expect(proof).toMatchObject({state:'recorded',operation:'movement',itemId:item})
  expect(await ok(staff.from('inventory_transactions').select('id,quantity_delta').eq('item_id',item).eq('quantity_delta',5)))
    .toEqual([{id:proof.movementId,quantity_delta:5}])
  const manager=await account('admin'), worker=await account('logistics'),customer=await account('client')
  const op=sessions.get('logistics')!.user
  expect((await customer.rpc('phase1_stock_entry',lookup)).error?.message).toBe('STOCK_DENIED')
  expect(await ok(worker.rpc('phase1_stock_entry',lookup))).toEqual({state:'unconfirmed'})
  const grant=uuid()
  const access={operatorId:op.id,operator:['試験担当',op.email],partnerId:partner,partner:warehouse,clientId:company,
    client:shop,confirmed:true,reason:'合成データによる在庫入力の検証'}
  await ok(manager.rpc('phase1_warehouse_access',{p_request:grant,p_input:{...access,decision:'allow',
    previous:null,through:new Date(Date.now()+86400000*3).toISOString().slice(0,10)}}))
  await login('logistics')
  await page.goto('/logistics?tab=manual')
  const choose=page.getByRole('combobox',{name:/^クライアント/})
  const selectItem=page.getByRole('combobox',{name:/^商品.*登録済み/})
  await choose.selectOption(company)
  await selectItem.selectOption(item)
  const incoming=page.getByRole('spinbutton',{name:/入庫数量.*巻/})
  await incoming.fill('7')
  await page.getByRole('spinbutton',{name:'カートン数'}).fill('2')
  await narrow()
  await page.screenshot({path:testInfo.outputPath('warehouse-entry.png')})
  await action.press('Enter')
  await expect.poll(stock).toMatchObject({quantity_on_hand:63,cartons_on_hand:2})
  await expect(selectItem).toHaveValue('')
  const otherTitle='新規カップ '+code
  await page.getByRole('textbox',{name:'新規商品名'}).fill(otherTitle)
  await page.getByRole('textbox',{name:'単位'}).fill('個')
  await page.getByRole('spinbutton',{name:/入庫数量.*個/}).fill('100')
  await action.press('Enter')
  const created=()=>ok(staff.from('inventory_items').select('id,unit,quantity_on_hand').eq('client_id',company).eq('item_name',otherTitle))
  await expect.poll(created).toEqual([expect.objectContaining({unit:'個',quantity_on_hand:100})])
  await expect(page.getByRole('textbox',{name:'新規商品名'})).toHaveValue('')
  await page.goto('/logistics?tab=manual')
  await choose.selectOption(company)
  await selectItem.selectOption(item)
  await incoming.fill('4')
  await ok(manager.rpc('phase1_warehouse_access',{p_request:uuid(),p_input:{...access,decision:'revoke',previous:grant,through:null}}))
  await action.press('Enter')
  await expect(page.getByRole('heading',{name:'担当する顧客が未設定です'})).toBeVisible()
  await expect(page.locator('body')).not.toContainText(shop)
  await expect(page.locator('body')).not.toContainText(title)
  expect(await stock()).toMatchObject({quantity_on_hand:63})
  await login('sales')
  await page.goto('/inventory')
  await expect(page.getByText('63巻',{exact:false}).first()).toBeVisible()
  await narrow()
  verifyRender()
})
