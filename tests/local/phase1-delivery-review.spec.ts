import {test,expect} from '@playwright/test'
import {createClient,type Session} from '@supabase/supabase-js'
import {randomUUID as uuid} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole} from './local-session'

const {url}=checkedTarget(process.env)
if(url!=='http://127.0.0.1:56081'||!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||''))throw Error('Disposable stack required')
const auth={persistSession:false,autoRefreshToken:false}
const admin=createClient(url,process.env.LOCAL_SUPABASE_SERVICE_KEY!,{auth})
const anonymous=()=>createClient(url,process.env.LOCAL_SUPABASE_ANON_KEY!,{auth})
async function value<T>(query:PromiseLike<{data:T;error:{message:string}|null}>){
  const {error,data}=await query
  if(error)throw Error(error.message)
  return data
}

test('送付結果を照合 · 3状態と受付済みを分離し、開いた請求書の原記録と権限を維持する',async({page,context},info)=>{
  await context.route('**/*',route=>['127.0.0.1','localhost'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort())
  const client=uuid(),sessions=new Map<string,Session>()
  await value(admin.from('clients').insert({id:client,company_name:'確認用のベーカリー'}))
  const settings=await value(admin.from('system_settings').select('id,company_info_phase1').limit(1).maybeSingle())
  const company_info_phase1={name:'送付確認テスト',address:'テスト住所',registration_number:'T0000000000000'}
  if(!settings)await value(admin.from('system_settings').insert({company_info_phase1}))
  else if(!settings.company_info_phase1?.name)await value(admin.from('system_settings').update({company_info_phase1}).eq('id',settings.id))
  async function account(role:string){
    const email='dispatch-'+uuid()+'@example.test',password=uuid()+uuid()
    const create=await admin.auth.admin.createUser({email,password,email_confirm:true})
    const id=create.data.user?.id
    if(create.error||!id)throw Error('Unable to create an isolated user')
    await value(admin.from('profiles').update({role,display_name:'送付確認担当',client_id:role==='client'?client:null}).eq('id',id))
    const db=anonymous()
    const session=(await db.auth.signInWithPassword({email,password})).data.session
    if(!session)throw Error('Test authentication failed')
    sessions.set(role,session)
    return db
  }
  const staff=await account('sales'),manager=await account('admin')
  const denied=[await account('client'),await account('logistics'),await account('factory'),anonymous()]
  const review=(db:typeof staff,filter='all',offset=0)=>db.rpc('phase1_delivery_review',{p_filter:filter,p_offset:offset})
  const counts=(await value(review(manager))).counts
  const bills:{invoice_document_id:string;snapshot:{document_number:string}}[]=[]
  const states=['unknown','rejected','attempting','accepted']
  for(const [i,state] of states.entries()){
    const bill=await value(staff.rpc('issue_storage_invoice',{p_request_id:uuid(),p_client_id:client,p_input:{
      confirmed:true,basis:'SYNTHETIC-STORAGE-EVIDENCE',method:'end_of_month',recipient:'dispatch-private@example.test',
      payment_details:'SYNTHETIC-INTERNAL-BANK',month:'2025-0'+(i+1),issue_date:'2025-05-01',due_date:'2025-06-01',
      cartons:10,monthly_rate:250,in_count:2,in_rate:300,out_count:1,out_rate:500,tax_rate:10,
    }}))
    bills.push(bill)
    const {attemptId,claimed}=await value(staff.rpc('claim_storage_invoice_email',{p_document_id:bill.invoice_document_id}))
    expect(claimed).toBe(true)
    if(state!=='attempting')await value(staff.rpc('finish_storage_invoice_email',{
      p_document_id:bill.invoice_document_id,p_attempt_id:attemptId,p_status:state,
      p_provider_id:state==='accepted'?'SYNTHETIC-PRIVATE-RECEIPT':null}))
  }
  const check=await value(review(staff))
  expect(check.counts).toEqual({all:counts.all+3,unknown:counts.unknown+1,rejected:counts.rejected+1,pending:counts.pending+1})
  expect(JSON.stringify(check)).not.toMatch(/SYNTHETIC|dispatch-private|@example|attempt_id|actor_id/)
  for(const db of denied)expect((await review(db)).error).toBeTruthy()
  for(const invalid of [review(staff,'sent'),review(staff,'all',-1),review(staff,'all',3)])expect((await invalid).error).toBeTruthy()
  const dbRows=async()=>value(admin.from('document_email_receipts').select('*')
    .in('document_id',bills.map(b=>b.invoice_document_id)).order('document_id'))
  const before=await dbRows()
  const login=localRole(page,sessions)
  await login('sales')
  await page.goto('/analytics/operations')
  await page.getByRole('link',{name:'送付結果を確認'}).press('Enter')
  const list=page.getByRole('list',{name:'照合する送付記録'})
  await expect(list).toBeVisible()
  for(const b of bills.slice(0,3))await expect(list).toContainText(b.snapshot.document_number)
  await expect(list).not.toContainText(bills[3].snapshot.document_number)
  await expect(list.getByRole('button')).toHaveCount(0)
  await page.screenshot({path:info.outputPath('mail-review.png'),animations:'disabled'})
  await page.setViewportSize({width:320,height:700})
  await page.getByRole('link',{name:/結果不明/}).press('Enter')
  await expect(list).not.toContainText(bills[1].snapshot.document_number)
  await expect(list).not.toContainText(bills[2].snapshot.document_number)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  await list.getByRole('link',{name:bills[0].snapshot.document_number+' の記録を開く'}).press('Enter')
  const row=page.getByRole('listitem',{name:bills[0].snapshot.document_number,exact:true})
  await expect(row).toContainText('送信結果不明・再送停止')
  await expect(row.getByRole('button',{name:'送付先を確認'})).toHaveCount(0)
  await expect(page.getByRole('list',{name:'保管請求履歴'}).getByRole('listitem')).toHaveCount(1)
  await row.getByRole('button',{name:'送付履歴を再確認'}).press('Enter')
  await expect(row).toContainText('送信結果不明・再送停止')
  await login('client')
  // Next dev normalizes the redirect hostname to localhost. Session cookies
  // are intentionally limited to 127.0.0.1. Check the original 307 first.
  const blocked=await context.request.get('/analytics/operations/delivery',{maxRedirects:0})
  expect(blocked.status()).toBe(307)
  const home=new URL(blocked.headers().location)
  expect(['http://127.0.0.1:3200','http://localhost:3200']).toContain(home.origin)
  expect(home.pathname+home.search+home.hash).toBe('/portal')
  await page.goto(home.pathname)
  await expect(page.getByRole('heading',{name:'確認用のベーカリー さま'})).toBeVisible()
  await expect(page.getByRole('heading',{name:'送付結果の確認'})).toHaveCount(0)
  expect(await dbRows()).toEqual(before)
})
