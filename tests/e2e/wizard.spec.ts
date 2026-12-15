import { test, expect } from '@playwright/test'
const fixture='http://127.0.0.1:55440'
const userId='11111111-1111-4111-8111-111111111111'
const jwt=[{alg:'HS256',typ:'JWT'},{sub:userId,exp:4102444800,iat:1700000000,role:'authenticated'},'fixture'].map(x=>typeof x==='string'?x:Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')
test.beforeEach(async({context,request})=>{
 await context.route('**/*',route=>['127.0.0.1','localhost'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort())
 await request.post(fixture+'/__reset')
 const session={access_token:jwt,refresh_token:'local-fixture-refresh',expires_at:4102444800,expires_in:3600,token_type:'bearer',user:{id:userId,role:'authenticated',email:'local@example.test'}}
 await context.addCookies([{name:'sb-127-auth-token',value:'base64-'+Buffer.from(JSON.stringify(session)).toString('base64url'),domain:'127.0.0.1',path:'/'}])
})
// This verifies browser -> actual Next server action -> synthetic RPC wiring.
// PostgreSQL transaction semantics are verified by verify-wizard-atomic.mjs.
test('wizard retries save once, creates specification and adds a quantity through server actions',async({page,request})=>{
 // 再設計 工程1: 新規作成は「取引先を選んでつくる」画面(create_project_v1)に置き換わった。
 await page.goto('/deals/new?client=22222222-2222-4222-8222-222222222222')
 const create=page.getByRole('button',{name:'このプロジェクトをつくる'})
 await expect(create).toBeEnabled()
 await request.post(fixture+'/__fail',{data:{table:'create_project_v1'}})
 const isCreate=(req:import('@playwright/test').Request)=>req.method()==='POST'&&!!req.headers()['next-action']&&(req.postData()||'').includes('request_id')
 const failedActionPromise=page.waitForRequest(isCreate)
 await create.click()
 const failedAction=await failedActionPromise
 await expect(page.getByText('Local simulated database failure',{exact:true})).toBeVisible()
 const actionPromise=page.waitForRequest(isCreate)
 await create.click()
 const action=await actionPromise
 expect(action.postData()).toBe(failedAction.postData())
 await expect(page).toHaveURL(/\/deals\/[0-9a-f-]{36}(?:\?.*)?$/)
 const state=async()=>await(await request.get(fixture+'/__state')).json()
 expect((await state()).deals).toHaveLength(2)
 // Replay exactly the request whose response could have been lost in transit.
 await page.request.post('/deals/new',{headers:{'next-action':action.headers()['next-action'],'content-type':action.headers()['content-type'],'next-router-state-tree':action.headers()['next-router-state-tree'],origin:'http://127.0.0.1:3100',accept:'text/x-component'},data:action.postData()!})
 expect((await state()).deals).toHaveLength(2)
 expect((await state()).wizard_requests).toHaveLength(1)
 await page.getByRole('button',{name:'＋ 商品を追加'}).first().click()
 await page.getByRole('group',{name:'種類',exact:true}).getByRole('button',{name:'袋',exact:true}).click()
 await page.getByRole('group',{name:'形状',exact:true}).getByRole('button',{name:'平袋',exact:true}).click()
 await page.getByRole('button',{name:/次へ.*数量・配送/}).click()
 await page.getByRole('group',{name:'よく使う数量'}).getByRole('button',{name:'1,000',exact:true}).click()
 await page.getByLabel('数量を手で入力').fill('2000')
 await page.getByRole('button',{name:'この数量を追加'}).click()
 await page.getByRole('button',{name:/次へ.*検査・備考/}).click()
 await page.getByRole('button',{name:/次へ.*入力確認/}).click()
 await page.getByRole('button',{name:'この内容で登録する',exact:true}).click()
 await expect(page.getByRole('list',{name:'登録した商品'})).toContainText('1,000')
 const afterSpec=await state()
 const newDeal=afterSpec.deals.find((d:{id:string})=>d.id!=='33333333-3333-4333-8333-333333333333')
 expect(afterSpec.deal_quotes.filter((q:{deal_id:string})=>q.deal_id===newDeal.id)).toHaveLength(2)
 await page.goto(new URL(page.url()).pathname+'?step=2')
 await page.getByRole('button',{name:'1番目の商品を編集'}).click()
 await page.getByRole('button',{name:/次へ.*数量・配送/}).click()
 await page.getByRole('group',{name:'よく使う数量'}).getByRole('button',{name:'3,000',exact:true}).click()
 await page.getByRole('navigation',{name:'商品入力の手順'}).getByRole('button',{name:/入力確認/}).click()
 await page.getByRole('button',{name:'この内容で保存する'}).click()
 await expect(page.locator('#product-editor')).toHaveCount(0)
 await expect(page.getByRole('list',{name:'登録した商品'})).toContainText('3,000')
 expect((await state()).deal_quotes.filter((q:{deal_id:string})=>q.deal_id===newDeal.id).map((q:{quantity:number})=>q.quantity)).toEqual([1000,2000,3000])
})
