import {test,expect} from '@playwright/test'
import {createClient,type Session} from '@supabase/supabase-js'
import {randomUUID as uuid,createHmac} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole} from './local-session'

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
  expect((await staff.rpc('phase1_receive_part',{p_email_id:resume,p_deal_id:deal,p_id:file,
    p_digest:null,p_bytes:null,p_hold:'limit'})).error).toBeTruthy()
  await checked(admin.from('profiles').update({role:'client',client_id:client}).eq('id',owner))
  expect([302,303,307,308,404]).toContain((await api()).status())
  expect((await staff.storage.from(bucket).download(name)).data).toBeNull()
  await checked(admin.from('profiles').update({role:'sales',client_id:null}).eq('id',owner))
  expect((await api()).status()).toBe(200)
  await checked(admin.storage.from(bucket).update(name,Buffer.from('SYNTHETIC-X'),{contentType:'application/octet-stream'}))
  expect((await api()).status()).toBe(409)
  expect((await receipts()).find((x:{id:string})=>x.id===file)?.state).toBe('held')
  expect(await counts()).toEqual([2,2,2,4])
})
