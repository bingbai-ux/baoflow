import {test,expect} from '@playwright/test'
import {createClient} from '@supabase/supabase-js'
import {randomUUID as uuid} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'

const {url,mailpit}=checkedTarget(process.env)
if(url!=='http://127.0.0.1:56081'||!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')||
  !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs'))throw Error('Disposable stack and synthetic inbox required')
const client=(key:string)=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})
const admin=client(process.env.LOCAL_SUPABASE_SERVICE_KEY!)
const guest=client(process.env.LOCAL_SUPABASE_ANON_KEY!)
const staff=client(process.env.LOCAL_SUPABASE_ANON_KEY!)
async function checked<T>(call:PromiseLike<{data:T;error:{message:string}|null}>){
  const result=await call
  if(result.error)throw Error(result.error.message)
  return result.data
}

test('旧受領リンク · 取消・別タブ同時確認・納品書と送付の一意性・担当変更後の非開示',async({page,context},testInfo)=>{
  test.setTimeout(90000)
  await context.route('**/*',route=>['127.0.0.1','localhost'].includes(new URL(route.request().url()).hostname)
    ?route.continue():route.abort())
  const company=uuid(),person=uuid(),deal=uuid(),product=uuid(),variant=uuid(),factory=uuid()
  const email='sales-'+deal+'@example.test',password=uuid()+uuid(),buyer='receipt-'+deal+'@example.test'
  const account=await admin.auth.admin.createUser({email,password,email_confirm:true})
  const actor=account.data.user?.id
  if(account.error||!actor)throw Error('Missing synthetic salesperson')
  await checked(admin.from('profiles').update({role:'sales',display_name:'受領テスト'}).eq('id',actor))
  if((await staff.auth.signInWithPassword({email,password})).error)throw Error('Missing isolated session')
  await checked(admin.from('clients').insert({id:company,company_name:'納品書テスト'}))
  await checked(admin.from('client_contacts').insert({id:person,client_id:company,name:'受領担当',email:buyer,is_primary:true}))
  await checked(admin.from('factories').insert({id:factory,factory_name:'受領検証工場',contact_email:'factory-'+deal+'@example.test',basic_info_completed:true}))
  await checked(admin.from('deals').insert({id:deal,client_id:company,client_name_text:'納品書テスト',contact_id:person,
    deal_name:'検収用紙カップ',deal_code:'NOTE-'+deal.slice(0,8),sales_user_id:actor,waiting_on:'client'}))
  await checked(admin.from('deal_products').insert({id:product,deal_id:deal,product_no:1,description:'受領検証カップ'}))
  await checked(admin.from('deal_product_variants').insert({id:variant,product_id:product,variant_label:'合成仕様',variant_order:0}))
  await checked(admin.from('deal_quotes').insert({deal_id:deal,variant_id:variant,factory_id:factory,quantity:100,status:'approved'}))
  await checked(admin.from('deal_shipments').insert({deal_id:deal,shipped_on:'2026-01-01',ship_to_name:'受領検証先',
    ship_to_address:'非公開の検証住所',tracking_number:'SYNTHETIC'}))
  const issue=async()=>{
    const input={p_deal_id:deal,p_kind:'receipt',p_input:{p_arrived_on:'2026-01-02',p_mail_ready:true}}
    const review=await checked(staff.rpc('phase1_document_review',input))
    return checked(staff.rpc('phase1_issue_reviewed_document',{...input,p_review_key:review.reviewKey}))
  }
  const old=await issue()
  await checked(staff.rpc('phase1_decide_reviewed_document',{p_deal_id:deal,p_kind:'receipt',p_document_id:old.id,p_decision:'cancel'}))
  expect(await checked(guest.rpc('deal_receipt_by_token',{p_token:old.token}))).toEqual({found:true,status:'cancelled'})
  const receipt=await issue()
  const lookup=()=>checked(guest.rpc('deal_receipt_by_token',{p_token:receipt.token}))
  expect((await lookup()).stamp).toBeNull()
  expect((await guest.rpc('phase1_receipt_delivery_review')).error).toBeTruthy()
  expect((await staff.rpc('phase1_receipt_note',{p_token:receipt.token,p_actor:null,p_receipt:null,p_proof:null})).error).toBeTruthy()
  const path='/external/receipt/'+receipt.token
  const second=await context.newPage()
  await page.setViewportSize({width:360,height:800})
  await Promise.all([page,second].map(async p=>{
    await p.goto(path)
    await p.waitForLoadState('networkidle')
    await expect(p.getByRole('button',{name:'受領しました'})).toBeVisible()
    await expect(p.getByText('受領検証カップ',{exact:true})).toBeVisible()
  }))
  await Promise.all([page,second].map(p=>p.getByRole('button',{name:'受領しました'}).press('Enter')))
  for(const p of [page,second]) await expect(p.getByRole('link',{name:'納品書を開く'})).toBeVisible({timeout:30000})
  const states=async()=>await checked(staff.rpc('phase1_receipt_delivery_review').eq('receipt_id',receipt.id))
  await expect.poll(async()=>(await states()).map((r:{status:string})=>r.status)).toEqual(['accepted'])
  const pending=await checked(staff.rpc('phase1_delivery_review',{p_filter:'pending',p_offset:0}))
  expect(pending.rows.filter((row:{kind:string;dealId:string})=>row.kind==='delivery_note'&&row.dealId===deal)).toHaveLength(0)
  await page.screenshot({path:testInfo.outputPath('receipt-complete.png')})
  const inbox=await fetch(mailpit+'/api/v1/messages')
  expect(inbox.ok).toBe(true)
  const items=await inbox.json()
  const notes=items.messages.filter((m:{To:{Address:string}[]})=>m.To.some(t=>t.Address===buyer))
  expect(notes).toHaveLength(1)
  expect(notes[0].Subject).toContain('納品書')
  expect((await page.request.get(path+'/delivery-note')).status()).toBe(200)
  await checked(admin.from('client_contacts').update({email:'different-'+deal+'@example.test'}).eq('id',person))
  expect(await lookup()).toEqual({found:false})
  expect((await guest.rpc('confirm_deal_receipt',{p_token:receipt.token})).error).toBeTruthy()
  expect((await page.request.get(path+'/delivery-note')).status()).toBe(404)
  await page.reload()
  await expect(page.locator('body')).not.toContainText('非公開の検証住所')
  await checked(admin.from('client_contacts').update({email:buyer}).eq('id',person))
  expect(await lookup()).toEqual({found:false})
  expect((await states())).toHaveLength(1)
})
