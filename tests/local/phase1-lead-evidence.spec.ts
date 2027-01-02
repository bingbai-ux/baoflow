import {expect,test} from '@playwright/test'
import {createClient} from '@supabase/supabase-js'
import {randomUUID as uuid} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole} from './local-session'
import type {Evidence,EvidenceState} from '../../src/lib/leads/evidence'

const {url}=checkedTarget(process.env)
if(!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')||
  !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200')
  throw Error('Disposable stack with local capture required')
const local=(key:string)=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})
const admin=local(process.env.LOCAL_SUPABASE_SERVICE_KEY!)
const anonymous=()=>local(process.env.LOCAL_SUPABASE_ANON_KEY!)
async function checked<T>(r:PromiseLike<{data:T;error:{message:string}|null}>) {
  const {data,error}=await r
  if(error)throw Error(error.message)
  return data
}
async function actor(role:string,client_id:string|null=null) {
  const email='evidence-'+uuid()+'@example.test',password=uuid()+uuid()
  const result=await admin.auth.admin.createUser({email,password,email_confirm:true,user_metadata:{display_name:'合成 '+role}})
  if(result.error||!result.data.user)throw Error('Synthetic account unavailable')
  const id=result.data.user.id
  await checked(admin.from('profiles').update({role,client_id}).eq('id',id))
  const db=anonymous(),login=await db.auth.signInWithPassword({email,password})
  if(login.error||!login.data.session)throw Error('Synthetic login unavailable')
  return {db,id,session:login.data.session}
}

test('社内の取得情報を狭い画面で記録し、連絡停止・別会社・同時更新と履歴を照合する',async({page,context},testInfo)=>{
  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  await page.setViewportSize({width:390,height:844})
  const a=uuid(),b=uuid(),company_name='合成法人 '+a,contact=uuid(),brand=uuid(),site=uuid()
  const other=uuid(),otherBrand=uuid(),otherSite=uuid(),email='shared-'+uuid()+'@example.test'
  await checked(admin.from('clients').insert([{id:a,company_name},{id:b,company_name:'別法人 '+b}]))
  await checked(admin.from('client_contacts').insert([
    {id:contact,client_id:a,name:'合成担当',email},{id:other,client_id:b,name:'別の会社の担当',email},
  ]))
  await checked(admin.from('brands').insert([{id:brand,client_id:a,name:'合成銘柄'},{id:otherBrand,client_id:b,name:'別銘柄'}]))
  await checked(admin.from('client_addresses').insert([
    {id:site,client_id:a,label:'合成店舗',address_line1:'合成住所'},{id:otherSite,client_id:b,label:'別店舗',address_line1:'合成別住所'},
  ]))
  const staff=await actor('sales'),manager=await actor('admin'),customer=await actor('client',a),factory=await actor('factory')
  const open=async(title:string,client_id=a)=>(await checked(staff.db.rpc('save_sales_lead_v1',{
    p_request_id:uuid(),p_input:{action:'open',client_id,company_name:client_id===a?company_name:'別法人 '+b,title,
      source:'sales',owner_id:staff.id,next_action:'利用範囲の照合',due_on:'2027-01-10'},
  }))).lead_id as string
  const lead=await open('合成の包装相談'),sibling=await open('別の包装相談'),across=await open('別法人の包装相談',b)
  const scope={p_lead_id:lead,p_client_id:a}
  const read=async()=>await checked(staff.db.rpc('phase1_lead_evidence',scope)) as EvidenceState
  const decide=(id=lead,company=a,person=contact)=>checked(staff.db.rpc('phase1_lead_growth',{
    p_lead_id:id,p_client_id:company,p_contact_id:person,
  }))
  expect(await decide()).toBe('unknown')
  expect((await read()).contacts.map(c=>c.id)).toEqual([contact])
  await localRole(page,new Map([['sales',staff.session]]))('sales')
  await page.goto('/leads/'+lead)
  const summary=page.locator('summary',{hasText:'顧客情報の根拠と利用範囲'})
  await summary.click()
  const dialog=page.getByRole('dialog',{name:'顧客情報と連絡の可否'})
  const edit=()=>page.getByRole('button',{name:'根拠・利用範囲を更新',exact:true}).click()
  const save=()=>dialog.getByRole('button',{name:'利用範囲を記録',exact:true}).click()
  const choice=(name:string)=>dialog.getByRole('combobox',{name,exact:true})
  await page.getByRole('button',{name:'取得情報を記録',exact:true}).click()
  await dialog.getByLabel('取得元・提供者').fill('合成窓口')
  await dialog.getByLabel('取得日',{exact:true}).fill('2020-02-29')
  await dialog.getByLabel('取得・確認の根拠').fill('合成面談・利用許諾票A')
  await choice('情報の確度').selectOption('verified')
  await choice('取引先の担当者').selectOption(contact)
  await choice('対象ブランド').selectOption(brand)
  await choice('納品先・拠点').selectOption(site)
  await choice('本人の同意').selectOption('granted')
  await choice('利用できる範囲').selectOption('growth')
  await expect(dialog).not.toContainText('別の会社の担当')
  await page.screenshot({path:testInfo.outputPath('lead-evidence.png')})
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true)
  await save()
  await expect(summary).toContainText('選択した担当者へ営業案内可')
  expect(await decide()).toBe('allowed')
  await page.reload()
  await expect(summary).toContainText('選択した担当者へ営業案内可')
  await summary.press('Enter')
  await edit()
  await expect(choice('取引先の担当者')).toHaveValue(contact)
  await expect(choice('対象ブランド')).toHaveValue(brand)
  await expect(choice('納品先・拠点')).toHaveValue(site)
  await expect(dialog.getByLabel('取得・確認の根拠')).toHaveValue('合成面談・利用許諾票A')
  await dialog.getByLabel('連絡を停止する').check()
  await dialog.getByLabel('取得・確認の根拠').fill('合成の連絡停止希望')
  await save()
  await expect(summary).toContainText('連絡停止中')
  for(const result of [await decide(),await decide(sibling),await decide(across,b,other)])expect(result).toBe('stopped')
  const current=await read()
  const args={...scope,p_actor_id:staff.id,p_request_id:uuid(),p_revision:current.revision,
    p_lead_version:current.leadVersion,p_data:current.history[0].data}
  const write=(patch:Partial<Evidence>)=>staff.db.rpc('phase1_save_lead_evidence',{...args,p_request_id:uuid(),p_data:{...args.p_data,...patch}})
  for(const patch of [{contact_id:other},{brand_id:otherBrand},{address_id:otherSite},{stopped:false}])
    expect((await write(patch)).error).toBeTruthy()
  expect((await staff.db.rpc('phase1_lead_evidence',{...scope,p_client_id:b})).error).toBeTruthy()
  for(const db of [customer.db,factory.db,anonymous()]) {
    expect((await db.rpc('phase1_lead_evidence',scope)).error).toBeTruthy()
    expect((await db.rpc('phase1_save_lead_evidence',args)).error).toBeTruthy()
    expect((await db.rpc('phase1_lead_growth',{...scope,p_contact_id:contact})).error).toBeTruthy()
  }
  await edit()
  await dialog.getByLabel('連絡を停止する').uncheck()
  await dialog.getByLabel('停止解除の根拠').fill('合成の再確認票B')
  await dialog.getByRole('button',{name:'解除理由を記録して停止を解除',exact:true}).click()
  await expect(summary).toContainText('営業案内は保留')
  expect(await decide()).toBe('unknown')
  expect(await decide(sibling)).toBe('unknown')
  await page.getByText('以前の記録',{exact:true}).click()
  await expect(page.getByText('合成面談・利用許諾票A',{exact:true})).toBeVisible()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true)
  const next=await read()
  const payload={...args,p_request_id:uuid(),p_revision:next.revision,
    p_data:{...next.history[0].data,resume_reason:null,consent:'granted',restriction:'既存取引のみ'}}
  const submit=()=>staff.db.rpc('phase1_save_lead_evidence',payload)
  const both=await Promise.all([checked(submit()),checked(submit())])
  expect(both).toEqual([4,4])
  expect(await decide()).toBe('unknown')
  expect((await staff.db.rpc('phase1_save_lead_evidence',{...payload,p_data:{...payload.p_data,restriction:null}})).error).toBeTruthy()
  const change=(who:typeof staff)=>who.db.rpc('phase1_save_lead_evidence',{...payload,p_actor_id:who.id,
    p_request_id:uuid(),p_revision:4,p_data:{...payload.p_data,basis:'合成の更新 '+who.id}})
  const race=await Promise.all([change(staff),change(manager)])
  expect(race.filter(row=>row.error===null)).toHaveLength(1)
  expect(race.find(row=>row.error)?.error?.message).toMatch(/別の変更/)
  expect((await read()).history.map(row=>row.revision)).toEqual([5,4,3,2,1])
})
