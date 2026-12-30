import {test,expect} from '@playwright/test'
import {createClient,type Session} from '@supabase/supabase-js'
import {randomUUID as uuid, createHash} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole} from './local-session'
import {recoverFixture} from './phase1-file-recovery'

const {url}=checkedTarget(process.env)
if(url!=='http://127.0.0.1:56081'||!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||''))
  throw Error('A disposable stack is required')
const auth={persistSession:false,autoRefreshToken:false}
const admin=createClient(url,process.env.LOCAL_SUPABASE_SERVICE_KEY!,{auth})
const anonymous=()=>createClient(url,process.env.LOCAL_SUPABASE_ANON_KEY!,{auth})
async function checked<T>(query:PromiseLike<{data:T;error:{message:string}|null}>){
  const {error,data}=await query
  if(error)throw Error(error.message)
  return data
}
const bucket='bao-work-files'
const sum=(b:Buffer)=>createHash('sha256').update(b).digest('hex')
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64')

test('社内添付 · 非公開、通信断、同時操作、権限失効、取り消し・復元、原本入替',async({page,request,context},info)=>{
  await context.route('**/*',route=>['127.0.0.1','localhost'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort())
  const deal=uuid(),other=uuid(),client=uuid(),foreign=uuid(),sessions=new Map<string,Session>()
  await checked(admin.from('clients').insert([client,foreign].map(id=>({id,company_name:'検証用の紙容器メーカー '+id.slice(0,4)}))))
  async function account(role:string){
    const email='work-'+uuid()+'@example.test',password=uuid()+uuid()
    const create=await admin.auth.admin.createUser({email,password,email_confirm:true})
    const id=create.data.user?.id
    if(create.error||!id)throw Error('Unable to create an isolated user')
    await checked(admin.from('profiles').update({role,display_name:'検証担当',client_id:role==='client'?client:null}).eq('id',id))
    const db=anonymous()
    const session=(await db.auth.signInWithPassword({email,password})).data.session
    if(!session)throw Error('Test authentication failed')
    sessions.set(role,session)
    return db
  }
  const sales=await account('sales'),manager=await account('admin'),customer=await account('client')
  const outside=[customer,await account('factory'),await account('logistics'),anonymous()]
  const owner=sessions.get('sales')!.user.id
  await checked(admin.from('deals').insert([deal,other].map((id,i)=>({id,deal_code:'F-'+id.slice(0,8),
    client_id:i?foreign:client,deal_name:'二重紙カップのデザイン',sales_user_id:owner,waiting_on:'us'}))))
  const login=localRole(page,sessions)
  await login('sales')
  await page.setViewportSize({width:390,height:844})
  const route='/deals/'+deal+'?step=2'
  const gallery=page.locator('details').filter({has:page.getByText('補足メモ・参考資料',{exact:true})}).last()
  const add=gallery.locator('input[type=file]')
  const files=async()=> (await checked(admin.from('deal_design_files').select('*').eq('deal_id',deal)))!
  const objects=async()=> (await checked(admin.storage.from(bucket).list(deal+'/work')))!
  const packet={name:'紙カップ 校正画像.png',mimeType:'image/png',buffer:png}
  async function show(){
    await page.goto(route)
    const summary=gallery.getByText('補足メモ・参考資料',{exact:true})
    await expect(summary).toBeVisible({timeout:30000})
    if(!(await gallery.evaluate(el=>el.hasAttribute('open'))))await summary.press('Enter')
    await expect(gallery.getByRole('button',{name:'選択',exact:true})).toBeEnabled()
  }
  await show()
  let dropped=false
  const pattern='**/deals/'+deal+'*'
  await page.route(pattern,async r=>{
    if(r.request().method()!=='POST'||dropped)return r.fallback()
    const response=await r.fetch()
    if((await files()).length===1){dropped=true;return r.abort('failed')}
    return r.fulfill({response})
  })
  await add.setInputFiles(packet)
  await expect.poll(()=>dropped,{timeout:20000}).toBe(true)
  await expect(gallery.getByRole('button',{name:'選択',exact:true})).toBeEnabled()
  await page.unroute(pattern)
  await show()
  await add.setInputFiles(packet)
  await expect(gallery.getByRole('button',{name:'選択',exact:true})).toBeEnabled()
  const image=gallery.getByRole('img',{name:packet.name,exact:true})
  await image.scrollIntoViewIfNeeded()
  await expect(image).toHaveJSProperty('naturalWidth',1)
  expect(await files()).toHaveLength(1)
  expect(await objects()).toHaveLength(1)
  const first=(await files())[0]
  const path=deal+'/work/'+first.id,download='/api/case-files/'+first.id
  expect(first).toMatchObject({file_url:download,storage_path:path,file_size_bytes:png.length,version_number:1})
  expect((await request.get(url+'/storage/v1/object/public/'+bucket+'/'+path)).ok()).toBe(false)
  const original=await context.request.get(download)
  expect(original.status()).toBe(200)
  expect(original.headers()['cache-control']).toContain('no-store')
  expect(original.headers()['content-disposition']).toContain('attachment')
  expect(await original.body()).toEqual(png)
  for(const viewer of outside){
    expect((await viewer.rpc('phase1_case_file',{p_id:first.id})).data).toBeNull()
    expect((await viewer.rpc('phase1_withdraw_staff_file',{p_id:first.id,p_version:1})).error).toBeTruthy()
    expect((await viewer.storage.from(bucket).download(path)).data).toBeNull()
    expect((await viewer.from('deal_design_files').select('id').eq('id',first.id)).data??[]).toHaveLength(0)
  }
  const trying=await manager.from('deal_design_files').delete().eq('id',first.id).select('id')
  expect(trying.data??[]).toHaveLength(0)
  expect((await files())).toHaveLength(1)
  expect((await manager.storage.from(bucket).update(path,png,{contentType:'application/octet-stream'})).error).toBeTruthy()
  for(const db of [sales,manager,customer]){
    const arbitrary=deal+'/work/'+uuid()
    expect((await db.storage.from(bucket).upload(arbitrary,png,{contentType:'application/octet-stream'})).error).toBeTruthy()
  }
  const access=()=>context.request.get(download,{maxRedirects:0})
  await checked(admin.from('profiles').update({role:'client',client_id:client}).eq('id',owner))
  expect([302,303,307,308,404]).toContain((await access()).status())
  expect((await sales.storage.from(bucket).download(path)).data).toBeNull()
  await checked(admin.from('profiles').update({role:'sales',client_id:null}).eq('id',owner))
  expect((await access()).status()).toBe(200)
  // A server-rendered button must not accept Enter until its handler is available.
  // Hold only the scripts in a fresh document and check the state before / after.
  let release!:()=>void
  const ready=new Promise<void>(resolve=>{ release=resolve })
  const staticFiles='**/_next/static/**'
  await page.route(staticFiles,async route=>{
    if(!['127.0.0.1','localhost'].includes(new URL(route.request().url()).hostname)) return route.abort()
    if(route.request().resourceType()==='script') await ready
    await route.continue()
  })
  const remove=gallery.locator('button[title="削除"]')
  try {
    await page.goto(route,{waitUntil:'commit'})
    await expect(remove).toBeDisabled()
    await expect(add).toBeDisabled()
  } finally {
    release()
    await page.waitForLoadState('load')
    await page.unroute(staticFiles)
  }
  await gallery.getByText('補足メモ・参考資料',{exact:true}).press('Enter')
  await expect(remove).toBeEnabled()
  const prompt=page.waitForEvent('dialog').then(async dialog=>{
    const message=dialog.message()
    await dialog.accept()
    return message
  })
  await gallery.getByRole('button',{name:packet.name+' を削除'}).press('Enter')
  expect(await prompt).toBe('「'+packet.name+'」を削除しますか?')
  await expect.poll(async()=>(await files()).length).toBe(0)
  expect((await access()).status()).toBe(404)
  expect((await manager.storage.from(bucket).download(path)).data).toBeNull()
  expect(await objects()).toHaveLength(1)
  await show()
  await gallery.getByText('取り消した添付を復元',{exact:true}).press('Enter')
  const restore=gallery.getByRole('button',{name:packet.name+' を復元'})
  await expect(restore).toBeEnabled()
  await restore.press('Enter')
  await expect(gallery).toContainText('元の添付先に復元しました')
  expect((await files())[0]).toMatchObject({id:first.id,version_number:2,storage_path:path,file_url:download})
  expect((await sales.rpc('phase1_withdraw_staff_file',{p_id:first.id,p_version:1})).error).toBeTruthy()
  expect(await (await access()).body()).toEqual(png)
  await image.scrollIntoViewIfNeeded()
  await page.screenshot({path:info.outputPath('files-restored.png'),animations:'disabled'})
  const markup=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
  const meta={name:'document.png',type:'image/png',size:markup.length,digest:sum(markup),category:'intake_artwork',comment:null,extension:'png'}
  const key=uuid()
  const params={p_request:key,p_deal:deal,p_attributes:meta}
  const plan=async()=>checked(sales.rpc('phase1_plan_staff_file',params))
  const planned=await plan()
  const options={contentType:'application/octet-stream',metadata:{sha256:meta.digest},upsert:false}
  expect((await manager.storage.from(bucket).upload(planned.path,markup,options)).error).toBeTruthy()
  await checked(sales.storage.from(bucket).upload(planned.path,markup,options))
  const {stamp}=await plan()
  expect(stamp).toBeTruthy()
  expect((await sales.rpc('phase1_plan_staff_file',{...params,p_deal:other})).error).toBeTruthy()
  const commit={p_id:planned.id,p_digest:meta.digest,p_stamp:stamp,p_restore_version:null}
  expect((await manager.rpc('phase1_commit_staff_file',commit)).error).toBeTruthy()
  const concurrent=await Promise.all([0,1].map(()=>checked(sales.rpc('phase1_commit_staff_file',commit))))
  expect(concurrent[0]).toEqual(concurrent[1])
  expect(await files()).toHaveLength(2)
  const second='/api/case-files/'+planned.id
  expect((await context.request.get(second+'?preview=1')).status()).toBe(415)
  expect(await (await context.request.get(second)).body()).toEqual(markup)
  await checked(admin.from('deal_intakes').insert({deal_id:deal,artwork_received_at:new Date().toISOString()}))
  expect((await sales.rpc('phase1_withdraw_staff_file',{p_id:planned.id,p_version:concurrent[0].version_number})).error).toBeTruthy()
  await checked(admin.from('deals').update({client_id:foreign}).eq('id',deal))
  expect((await access()).status()).toBe(404)
  await checked(admin.from('deals').update({client_id:client}).eq('id',deal))
  expect((await access()).status()).toBe(200)
  await recoverFixture(bucket,path,png,access,async()=>(await customer.storage.from(bucket).download(path)).data===null)
  await checked(admin.storage.from(bucket).update(path,Buffer.alloc(png.length),{contentType:'application/octet-stream'}))
  expect((await access()).status()).toBe(409)
  expect((await sales.storage.from(bucket).download(path)).data).toBeNull()
})
