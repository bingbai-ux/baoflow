import { test,expect } from '@playwright/test'
import {prepareProcess,deal,fixture,state,post,clientId,userId} from './e2e/process-fixture'

// Exercise the existing attachment screen with synthetic files on loopback.
// The order in which storage accepts two uploads does not identify a file.
for (const slowFirst of [false,true]) test('取消後は正しいファイルだけを開ける '+(slowFirst?'最初の転送を遅延':'通常順'),async({context,page,request})=>{
  if(process.env.BAO_TEST_STACK!=='isolated'||fixture!=='http://127.0.0.1:55440')throw Error('Local mock required')
  await prepareProcess({context,request})
  const product='aaaaaaaa-0000-4000-8000-0000000006b1'
  const variant='aaaaaaaa-0000-4000-8000-0000000006c1'
  const seed=async(table:string,row:object)=>expect((await post(request,table,row)).ok()).toBe(true)
  await seed('deals',{id:deal,deal_code:'TEST-INTAKE',deal_name:'入稿ファイルの合成例',client_id:clientId,
    client_name_text:'検証用カフェ',simple_status:'quote_confirmed',waiting_on:'us',sales_user_id:userId,
    process_stage:6,tags:[],desired_delivery_date:null,last_activity_at:'2026-11-01T00:00:00Z'})
  await seed('deal_products',{id:product,deal_id:deal,product_no:1,sort_order:1,description:'平袋',is_selected:false})
  await seed('deal_product_variants',{id:variant,product_id:product,variant_label:'標準',variant_order:0,deal_products:{deal_id:deal}})
  await seed('deal_quotes',{deal_id:deal,variant_id:variant,quantity:5000,status:'approved',version:1,
    factory_unit_price_usd:0.2,total_cost_usd:1025,exchange_rate:150,cost_ratio:0.5,
    selling_price_jpy:60,total_billing_jpy:300000,total_billing_tax_jpy:330000})
  await seed('order_agreements',{deal_id:deal,seq:1,invoice_number:'TEST-INTAKE-I1',status:'agreed',
    issue_date:'2026-11-20',due_date:'2026-12-20',created_at:'2026-11-20T00:00:00Z',
    snapshot:{lines:[],subtotal_jpy:300000,total_jpy:330000,issuer:{name:'見本包装株式会社'}}})
  await page.goto('/deals/'+deal+'?step=9')
  const panel=page.getByRole('region',{name:'入稿と前払い'})
  await panel.getByRole('button',{name:'工場の雛形を使う'}).click()
  const input=panel.getByLabel('雛形のファイルを選ぶ')
  const attach=(name:string)=>input.setInputFiles({name,mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4 '+name)})
  const items=panel.getByRole('list',{name:'雛形のファイル'}).getByRole('listitem')
  if (slowFirst) {
    // Same two consecutive setInputFiles calls as the legacy test. A local
    // response barrier gives the second request a known completion order.
    let release!:()=>void
    const ready=new Promise<void>(resolve=>{release=resolve})
    const uploads=fixture+'/storage/v1/object/bao-work-files/'
    let held=false
    await page.route(uploads+'**',async route=>{
      if(held||route.request().method()!=='POST')return route.continue()
      held=true
      await ready
      await route.continue()
    })
    try {
      await attach('template.ai')
      await expect.poll(()=>held,{timeout:8000}).toBe(true)
      await attach('wrong.ai')
      await expect(items).toHaveCount(1,{timeout:8000})
      await expect(items).toContainText('wrong.ai')
    }finally{release()}
  } else {
    await attach('template.ai')
    await expect(items).toHaveCount(1)
    await attach('wrong.ai')
  }
  await expect(items).toHaveCount(2)
  const before=await state(request)
  const find=(name:string)=>before.deal_design_files.find((row:{file_name:string})=>row.file_name===name)
  const retained=find('template.ai'),removed=find('wrong.ai')
  expect(retained.id).not.toBe(removed.id)
  expect(removed.file_url).toBe('/api/case-files/'+removed.id)
  expect(retained.file_url).toBe('/api/case-files/'+retained.id)
  expect(before.storage_objects).toHaveLength(2)
  // A stale or never-retrievable URL must not pass the withdrawal check.
  for(const row of [retained,removed]){
    const original=await page.request.get(row.file_url)
    expect(original.status()).toBe(200)
    expect((await original.body()).toString()).toBe('%PDF-1.4 '+row.file_name)
  }
  const positional=before.storage_objects[1].split('/').pop()
  expect(positional).toBe(slowFirst?retained.id:removed.id)
  await panel.getByRole('button',{name:'wrong.ai を削除'}).click()
  await expect(items).toHaveCount(1)
  await expect(items).toContainText('template.ai')
  const after=await state(request)
  expect(after.deal_design_files.map((row:{id:string})=>row.id)).toEqual([retained.id])
  expect(after.storage_objects).toEqual(before.storage_objects)
  const active=await page.request.get(retained.file_url)
  expect(active.status()).toBe(200)
  expect((await active.body()).toString()).toBe('%PDF-1.4 template.ai')
  expect((await page.request.get(removed.file_url)).status()).toBe(404)
  console.log('Attachment check',slowFirst?'reversed':'regular','second storage item',slowFirst?'retained':'withdrawn',
    'both initially 200, active 200, withdrawn 404')
})
