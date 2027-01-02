import {test,expect} from '@playwright/test'
import {createClient,type Session} from '@supabase/supabase-js'
import {randomUUID as uuid,createHmac} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole} from './local-session'
import {recoverFixture} from './phase1-file-recovery'

const {url}=checkedTarget(process.env)
if(url!=='http://127.0.0.1:56081'||!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')||
   process.env.RESEND_API_BASE!=='http://127.0.0.1:1/mail-fixture'||!process.env.RESEND_WEBHOOK_SECRET)
  throw Error('Run the inbound mail test only on a freshly isolated stack')
const auth={persistSession:false,autoRefreshToken:false}
const admin=createClient(url,process.env.LOCAL_SUPABASE_SERVICE_KEY!,{auth})
const anonymous=()=>createClient(url,process.env.LOCAL_SUPABASE_ANON_KEY!,{auth})
async function checked<T>(query:PromiseLike<{data:T;error:{message:string}|null}>){
  const {error,data}=await query
  if(error)throw Error(error.message)
  return data
}

test('受信の途中失敗、同時到着、別案件、権限失効と添付原本の再照合',async({page,request,context},info)=>{
  await context.route('**/*',route=>['127.0.0.1','localhost'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort())
  const deal=uuid(),other=uuid(),client=uuid(),resume='resume-'+uuid(),twin='twin-'+uuid()
  const sessions=new Map<string,Session>()
  await checked(admin.from('clients').insert({id:client,company_name:'テスト用カフェ'}))
  async function account(role:string){
    const email='inbox-'+uuid()+'@example.test',password=uuid()+uuid()
    const user=await admin.auth.admin.createUser({email,password,email_confirm:true})
    const id=user.data.user?.id
    if(!id)throw Error('Missing test identity')
    await checked(admin.from('profiles').update({role,display_name:'受信テスト',client_id:role==='client'?client:null}).eq('id',id))
    const db=anonymous()
    const session=(await db.auth.signInWithPassword({email,password})).data.session
    if(!session)throw Error('Test authentication failed')
    sessions.set(role,session)
    return db
  }
  const staff=await account('sales'),buyer=await account('client'),factory=await account('factory')
  const owner=sessions.get('sales')!.user.id
  await checked(admin.from('deals').insert([deal,other].map(id=>({id,deal_code:'M-'+id.slice(0,7),
    client_id:client,deal_name:'紙カップの試作',sales_user_id:owner,waiting_on:'client'}))))
  const address=(id:string)=>'c-'+id.replace(/-/g,'')+'@reply.example.test'
  const send=async(id:string,target=deal,cc:string[]=[],subject='納期と仕様の確認')=>{
    const body=JSON.stringify({type:'email.received',data:{email_id:id,from:'Synthetic <buyer@example.test>',
      to:[address(target)],subject,cc,attachments:[1,2,3].map(n=>({id:'slot-'+n,filename:'資料'+n+'.pdf',content_type:'application/pdf'}))}})
    const event=uuid(),ts=String(Math.floor(Date.now()/1000))
    const signature=createHmac('sha256',Buffer.from(process.env.RESEND_WEBHOOK_SECRET!,'base64')).update(event+'.'+ts+'.'+body).digest('base64')
    const response=await request.post('/api/inbound-mail',{headers:{'svix-id':event,'svix-timestamp':ts,'svix-signature':'v1,'+signature,
      'Content-Type':'application/json'},data:body,maxRedirects:0})
    return response.status()
  }
  const receipts=async(db=staff)=>checked(db.rpc('phase1_mail_progress',{p_deal_id:deal}).order('name'))
  const count=async(table:string,id=deal)=> (await checked(admin.from(table).select('id').eq('deal_id',id)))!.length
  const counts=()=>Promise.all(['inbound_mails','deal_communications','notifications','deal_design_files'].map(t=>count(t)))
  expect(await send(resume,deal,[address(other)])).toBe(409)
  expect(await counts()).toEqual([0,0,0,0])
  expect(await send(resume)).toBe(502)
  expect(await counts()).toEqual([1,1,1,1])
  const first=await receipts()
  expect(first.map((p:{state:string})=>p.state)).toEqual(['stored','pending','held'])
  const as=localRole(page,sessions)
  await as('sales')
  await page.setViewportSize({width:390,height:844})
  await page.goto('/deals/'+deal)
  await page.getByRole('button',{name:'会話・連絡記録を開く',exact:true}).press('Enter')
  const talk=page.getByRole('region',{name:'トーク'})
  await expect(talk.getByText(/未保存 1件/)).toBeVisible()
  await expect(talk.getByText(/容量を確認/)).toBeVisible()
  await expect(talk.getByRole('link',{name:/ダウンロード/})).toHaveCount(1)
  expect(await send(resume,other)).toBe(500)
  expect(await send(resume,deal,[],'別の連絡')).toBe(500)
  expect(await count('deal_communications',other)).toBe(0)
  expect(await send(resume)).toBe(200)
  expect(await send(resume)).toBe(200)
  await talk.getByRole('button',{name:'添付の状態を再読込'}).press('Enter')
  await expect(talk.getByRole('link',{name:/ダウンロード/})).toHaveCount(2)
  await expect(talk.getByText(/未保存 0件/)).toHaveCount(0)
  await expect(talk.getByText(/要確認 1件/)).toBeVisible()
  await expect(talk.getByRole('link').first()).toContainText('資料1.pdf')
  await expect(talk).not.toContainText('http:')
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  await talk.getByRole('button',{name:'最初の未解決の添付へ'}).press('Enter')
  await expect(talk.locator('[data-review-file]')).toBeFocused()
  await page.screenshot({path:info.outputPath('received.png'),animations:'disabled'})
  expect(await counts()).toEqual([1,1,1,2])
  expect((await receipts())[0].id).toBe(first[0].id)
  expect(await Promise.all([send(twin),send(twin),send(twin)])).toEqual([200,200,200])
  expect(await counts()).toEqual([2,2,2,4])
  const file=first[0].file_id
  const name=deal+'/mail/'+file
  const bucket='bao-case-files'
  const path='/api/case-files/'+file
  const api=()=>context.request.get(path,{maxRedirects:0})
  const served=await api()
  expect(served.status()).toBe(200)
  expect(served.headers()['cache-control']).toContain('no-store')
  expect(served.headers()['content-disposition']).toMatch(/^attachment/)
  expect((await served.body()).toString()).toBe('SYNTHETIC-1')
  const objects=(await checked(admin.storage.from(bucket).list(deal+'/mail')))!
  expect(objects).toHaveLength(4)
  const denied=await request.get(url+'/storage/v1/object/public/'+bucket+'/'+name)
  expect(denied.ok()).toBe(false)
  for(const viewer of [buyer,factory,anonymous()]){
    const read=await viewer.rpc('phase1_case_file',{p_id:file})
    expect(read.data).toBeNull()
    expect((await viewer.rpc('phase1_mail_progress',{p_deal_id:deal})).error).toBeTruthy()
    expect((await viewer.storage.from(bucket).download(name)).data).toBeNull()
  }
  expect((await staff.rpc('phase1_receive_part',{p_email_id:resume,p_deal_id:deal,p_id:file,p_lease:uuid(),
    p_digest:null,p_bytes:null,p_hold:'limit'})).error).toBeTruthy()
  await checked(admin.from('profiles').update({role:'client',client_id:client}).eq('id',owner))
  expect([302,303,307,308,404]).toContain((await api()).status())
  expect((await staff.storage.from(bucket).download(name)).data).toBeNull()
  await checked(admin.from('profiles').update({role:'sales',client_id:null}).eq('id',owner))
  expect((await api()).status()).toBe(200)
  await recoverFixture(bucket,name,Buffer.from('SYNTHETIC-1'),api,async()=>(await buyer.storage.from(bucket).download(name)).data===null)
  await checked(admin.storage.from(bucket).update(name,Buffer.from('SYNTHETIC-X'),{contentType:'application/octet-stream'}))
  expect((await api()).status()).toBe(409)
  expect((await receipts()).find((x:{id:string})=>x.id===file)?.state).toBe('held')
  expect(await counts()).toEqual([2,2,2,4])
})

test('工場の返信で送信結果が届かなかった場合に同じ原本と投稿を照合する',async({page,context})=>{
  await context.route('**/*',route=>['127.0.0.1','localhost'].includes(new URL(route.request().url()).hostname)?route.continue():route.abort())
  await page.setViewportSize({width:390,height:844})
  const [deal,supplier,link,other]=[uuid(),uuid(),uuid(),uuid()]
  const email='sender-'+uuid()+'@example.test',password=uuid()+uuid()
  const actor=await admin.auth.admin.createUser({email,password,email_confirm:true})
  const owner=actor.data.user?.id
  if(!owner)throw Error('Missing synthetic actor')
  await checked(admin.from('profiles').update({role:'sales'}).eq('id',owner))
  const staff=anonymous()
  const session=(await staff.auth.signInWithPassword({email,password})).data.session
  if(!session)throw Error('Missing synthetic session')
  await checked(admin.from('factories').insert([supplier,other].map((id,i)=>({id,factory_name:'紙カップ工場 '+i}))))
  await checked(admin.from('deals').insert({id:deal,deal_code:'T-'+deal.slice(0,8),sales_user_id:owner,waiting_on:'factory',
    deal_name:'テスト用紙カップ',client_name_text:'外部共有禁止の会社名'}))
  const token=()=> (uuid()+uuid()).replaceAll('-','')
  const key=token(),another=token()
  await checked(admin.from('talk_links').insert([key,another].map((t,i)=>({id:i?uuid():link,token:t,factory_id:i?other:supplier,
    deal_id:deal,created_by:owner,expires_at:new Date(Date.now()+600000).toISOString()}))))
  const messages=()=>checked(admin.from('deal_communications').select('id,author_role,channel').eq('deal_id',deal))
  const original=Buffer.from('SYNTHETIC-CASE-FILE')
  const input={name:'工場の確認.pdf',mimeType:'application/pdf',buffer:original}
  const button=page.getByRole('button',{name:'发送（送信する）',exact:true})
  const populate=async()=>{
    await page.getByLabel(/内容/).fill('请确认杯子的规格。')
    await page.getByLabel('文件（ファイル）').setInputFiles(input)
  }
  await page.goto('/external/talk/'+key)
  await expect(page.locator('body')).not.toContainText('外部共有禁止の会社名')
  await populate()
  let dropped=false
  await page.route('**/external/talk/*',async route=>{
    if(route.request().method()!=='POST'||dropped)return route.fallback()
    const response=await route.fetch()
    if((await messages())!.length===1){dropped=true;return route.abort('failed')}
    return route.fulfill({response})
  })
  await button.press('Enter')
  await expect(page.locator('p[role=alert]')).toContainText('送信結果が不明です。内容を変えず再試行')
  expect(dropped).toBe(true)
  await page.reload()
  const retained=await page.evaluate(()=>Object.keys(sessionStorage).filter(k=>k.startsWith('bao:reply:'))
    .map(k=>k+sessionStorage.getItem(k)).join('/'))
  expect(retained.length).toBeGreaterThan(70)
  expect(retained.includes(key)||retained.includes('请确认')||retained.includes('工場の確認')).toBe(false)
  await populate()
  await button.press('Enter')
  await expect(page.getByRole('status').filter({hasText:'已发送'})).toBeVisible()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  const rows=(await messages())!
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({author_role:'factory',channel:'link'})
  expect((await checked(admin.from('talk_links').select('post_count').eq('id',link).single()))?.post_count).toBe(1)
  const files=(await checked(admin.from('deal_design_files').select('id,file_url,storage_path').eq('deal_id',deal)))!
  expect(files).toHaveLength(1)
  expect(files[0].file_url).toMatch(/^\/api\/case-files\/[0-9a-f-]{36}$/)
  expect(files[0].storage_path.startsWith(deal+'/link/')).toBe(true)
  expect(await checked(admin.from('notifications').select('id').eq('deal_id',deal))).toHaveLength(1)
  const read=()=>context.request.get(files[0].file_url,{maxRedirects:0})
  expect((await read()).ok()).toBe(false)
  const path=files[0].storage_path
  const bucket='bao-case-files'
  expect((await anonymous().storage.from(bucket).download(path)).data).toBeNull()
  expect((await checked(admin.storage.from(bucket).list(deal+'/link')))!).toHaveLength(1)
  await localRole(page,new Map([['sales',session]]))('sales')
  const delivered=await read()
  expect(delivered.status()).toBe(200)
  expect((await delivered.body()).equals(original)).toBe(true)
  const input2={p_token:key,p_request:uuid(),p_body:'second',p_files:[]}
  expect((await staff.rpc('phase1_prepare_reply',input2)).error).toBeTruthy()
  expect((await anonymous().rpc('phase1_prepare_reply',input2)).error).toBeTruthy()
  await checked(admin.rpc('phase1_prepare_reply',input2))
  for(const changed of [{p_token:another},{p_body:'changed'}]){
    expect((await admin.rpc('phase1_prepare_reply',{...input2,...changed})).error).toBeTruthy()
  }
  await checked(admin.from('talk_links').update({status:'cancelled'}).eq('id',link))
  expect((await admin.rpc('phase1_post_reply',{...input2,p_ip:null,p_ua:null})).error).toBeTruthy()
  expect(await messages()).toHaveLength(1)
  const stale=await checked(anonymous().rpc('talk_link_by_token',{p_token:key}))
  expect(stale).toEqual({found:true,status:'cancelled'})
  await checked(admin.from('talk_links').update({expires_at:new Date(Date.now()-60000).toISOString()}).eq('token',another))
  expect(await checked(anonymous().rpc('talk_link_by_token',{p_token:another}))).toEqual({found:true,status:'expired'})
  expect((await read()).status()).toBe(200)
})
