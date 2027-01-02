import { verifyOperations } from './phase1-operations-flow'
import {expect,test,type Page} from '@playwright/test'
import {createClient, type Session, type SupabaseClient} from '@supabase/supabase-js'
import {randomUUID as uuid,createHash} from 'node:crypto'
import {existsSync,readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole,watchRendering} from './local-session'
import {productionDates} from './production-dates'
import {leadToProject} from './phase1-leads-flow'
import {enterFreight,reconcileFreight} from './phase1-freight-flow'
import {runFulfillmentFlow} from './phase1-fulfillment-flow'

const {url,mailpit}=checkedTarget(process.env)
if(!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')||
   !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')||process.env.NEXT_PUBLIC_APP_URL!=='http://127.0.0.1:3200')throw Error('Disposable stack and local capture required')
const local=(key:string)=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})
const admin=local(process.env.LOCAL_SUPABASE_SERVICE_KEY!)
const anon=()=>local(process.env.LOCAL_SUPABASE_ANON_KEY!)
async function ok<T>(r:PromiseLike<{data:T,error:{message:string}|null}>){
  const {data,error}=await r
  if(error)throw Error(error.message)
  return data
}
async function blocked(r:PromiseLike<{error:{message:string}|null}>,reason:RegExp){
  const {error}=await r
  expect(error?.message).toMatch(reason)
}
const getProofs=(db:SupabaseClient,orderId:string)=>ok(db.rpc('phase1_proofs',{p_order_id:orderId}))
const date=(n=0)=>new Date(Date.now()+n*86400000).toISOString().slice(0,10)
async function width(page:Page){
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-window.innerWidth)).toBeLessThanOrEqual(1)
}
async function fileRequest(page:Page,id:string,token?:string){
  return page.context().request.post('/external/packaging-file',{headers:{'X-BAO-File':'read'},data:{id,token}})
}
async function download(page:Page,name:RegExp){
  const [file]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name}).click()])
  const hash=createHash('sha256')
  for await(const chunk of await file.createReadStream())hash.update(chunk)
  return hash.digest('hex')
}
const issuer={name:'試験用発行元',postal_code:'0000000',address:'検証のみ',phone:'0000000000',email:'sales@example.test',registration_number:'T0000000000000',
  bank_name:'検証専用銀行',branch_name:'試験支店',account_type:'普通',account_number:'0000000',account_holder:'TEST'}
const cup={"category_l1":"紙カップ","size_mode":"capacity","capacity_text":"350ml","material":"紙","print_color_count":"1色","quantities":[100,200,300],"quantity_unit":"個","sample_required":false,"food_inspection_required":true,"shipping_mode":"sea","accessories":[],"specification":{"schema_version":1,"template":"cup","fields":{"capacity":350,"rim":90,"base":55,"height":110,"thickness":0.35,"basisWeight":320,"coating":"片面PE","lid":"90 mm","printing":"単色","foodContact":"あり","packing":"100個箱入り"},"extra":[],"drawing":null}}

test('合成紙カップをリードから版の固定、半額前受、工場の両者校正、製造、分便の検収まで進める',async({page,context,browser},testInfo)=>{
  const verifyRender=watchRendering(page)
  test.setTimeout(300000)
  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  const company=uuid(),other=uuid(),supplier=uuid(),otherFactory=uuid(),contactId=uuid(),companyName='合成カフェ '+company.slice(0,6)
  const sessions=new Map<string,Session>()
  const role=localRole(page,sessions)
  const btn=(name:string)=>page.getByRole('button',{name,exact:true})
  const view=async(path:string)=>{await page.goto(path);await expect(page.getByText('Application error:',{exact:false})).toHaveCount(0)}
  const image=async(name:string)=>{await width(page); await page.screenshot({caret:'initial',path:testInfo.outputPath(name+'.png'),animations:'disabled'})}
  const customerMail='cup-'+company+'@example.test'
  await ok(admin.from('clients').insert([{id:company,company_name:companyName,email:customerMail},{id:other,company_name:'別の合成取引先'}]))
  await ok(admin.from('client_contacts').insert({id:contactId,client_id:company,name:'カップ係',email:customerMail,is_primary:true}))
  await ok(admin.from('factories').insert([supplier,otherFactory].map((id,i)=>({id,factory_name:'合成製造所 '+i,
    basic_info_completed:true,contact_email:'cup-'+id+'@example.test',bank_info:{raw:'Synthetic factory bank original'}}))))
  async function actor(name:string,type:string,clientId?:string,factoryId?:string){
    const email='cup-'+uuid()+'@example.test',password=uuid()+uuid()
    const response=await admin.auth.admin.createUser({email,password,email_confirm:true,user_metadata:{display_name:'合成 '+name}})
    if(response.error||!response.data.user)throw Error('Synthetic account unavailable')
    await ok(admin.from('profiles').update({role:type,client_id:clientId||null,factory_id:factoryId||null}).eq('id',response.data.user.id))
    const db=anon(),login=await db.auth.signInWithPassword({email,password})
    if(login.error||!login.data.session)throw Error('Synthetic session unavailable')
    sessions.set(name,login.data.session)
    return db
  }
  const staff=await actor('staff','sales'),client=await actor('client','client',company),factory=await actor('factory','factory',undefined,supplier)
  const foreign=await actor('foreign','client',other),rival=await actor('rival','factory',undefined,otherFactory)
  const external=anon()
  await role('staff')
  await page.setViewportSize({width:390,height:844})
  const {dealId,leadId}=await leadToProject(page,{clientId:company,company:companyName,title:'コーヒースタンド 紙カップ',contactId,deliveryDate:date(45)})
  expect(leadId).toBeTruthy()
  const detail='/deals/'+dealId
  const deal={p_deal_id:dealId}
  const payload={...cup,deal_id:dealId,shipping_arranger:'partner',specification:{...cup.specification,drawing:{number:'CUP-350',version:'D1',position:'本体正面'}}}
  const product=(values:object)=>staff.rpc('phase1_save_product',{p_request_id:uuid(),p_payload:values})
  const state=()=>ok(staff.rpc('phase1_confirmation_state',deal))
  const invite=async()=>ok(staff.rpc('phase1_customer_request',{...deal,p_request_id:uuid(),p_review_key:(await state()).reviewKey,p_basis:null}))
  const save=await ok(product(payload))
  expect((await state()).items[0]).toMatchObject({quantity_unit:'個',quantities:[100,200,300],sample_required:false,food_inspection_required:true})
  const first=await invite()
  const changed={...payload,product_id:save.productId,variant_id:save.variantId}
  const second=await ok(product({...changed,spec_revision:save.spec_revision,specification:{...payload.specification,fields:{...payload.specification.fields,rim:92}}}))
  await blocked(product({...changed,spec_revision:save.spec_revision}),/他の人が仕様を変更/)
  const restored=await ok(product({...changed,spec_revision:second.spec_revision}))
  expect(restored.spec_revision).not.toBe(save.spec_revision)
  const confirm=(token:string)=>external.rpc('confirm_customer_confirmation',{p_token:token})
  await blocked(confirm(first.token),/変更|変わり|期限切れ|取り消し|最新/)
  expect((await state()).current).toBe(false)
  await view(detail+'?step=2')
  await expect(page.getByLabel(/図面ファイル/)).toBeVisible()
  // Generate harmless synthetic PNGs without loading a real file. Never
  // let the screenshot tool inject caret-color attributes on forms while
  // the browser is attaching event handlers to the server-rendered markup.
  const bytes=await page.screenshot({caret:'initial',clip:{x:0,y:0,width:16,height:16}})
  const sha=createHash('sha256').update(bytes).digest('hex')
  const file={name:'proof.png',mimeType:'image/png',buffer:bytes}
  await page.getByLabel(/図面ファイル/).setInputFiles(file)
  await btn('図面を登録').click()
  await expect(page.getByRole('button',{name:/図面をダウンロード/})).toBeVisible()
  const before=await state(),diagram=before.items[0].diagram
  expect(diagram.sha256).toBe(sha)
  await image('cup-spec-mobile')
  const request=await invite()
  expect((await fileRequest(page,diagram.id,first.token)).status()).toBe(403)
  expect((await fileRequest(page,diagram.id,request.token)).status()).toBe(200)
  // Destroy only this synthetic file in the disposable test stack, after
  // verifying a byte-for-byte backup. Restoring different bytes must fail.
  const objects=admin.storage.from('bao-spec-proofs')
  const location=(id:string)=>dealId+'/'+save.variantId+'/'+id+'.png'
  async function originalRecovery(id:string,expected:Buffer,alternate:Buffer,prevent:()=>Promise<void>){
    expect(expected.equals(alternate)).toBe(false)
    const path=location(id)
    const source=await ok(objects.download(path))
    if(!source)throw Error('No original to back up')
    const backup=Buffer.from(await source.arrayBuffer())
    expect(backup.equals(expected)).toBe(true)
    for(const denied of [external,foreign,rival,client,factory,staff]){
      const raw=denied.storage.from('bao-spec-proofs')
      expect((await raw.download(path)).data).toBeNull()
      expect((await raw.update(path,alternate,{contentType:'image/png'})).error).toBeTruthy()
    }
    expect(await ok(admin.rpc('phase1_discard_rejected',{p_id:id}))).toBe(false)
    expect((await staff.rpc('phase1_discard_rejected',{p_id:id})).error).toBeTruthy()
    const put=(body:Buffer)=>ok(objects.upload(path,body,{upsert:false,contentType:'image/png',cacheControl:'0'}))
    await ok(objects.remove([path]))
    let swapped=false
    try{
      expect((await fileRequest(page,id)).status()).toBe(502)
      await prevent()
      await put(alternate)
      swapped=true
      expect((await fileRequest(page,id)).status()).toBe(409)
      await prevent()
    }finally{
      if(swapped)await ok(objects.remove([path]))
      await put(backup)
    }
    await prevent()
    const recovered=await fileRequest(page,id)
    expect(recovered.status()).toBe(200)
    expect((await recovered.body()).equals(expected)).toBe(true)
  }
  await originalRecovery(diagram.id,bytes,await page.screenshot({caret:'initial',clip:{x:0,y:0,width:26,height:24}}),
    ()=>blocked(confirm(request.token),/図面の原本/))
  expect((await state()).items).toEqual(before.items)
  // Public replies run in a separate browser, without the operator's cookies.
  const guest=await browser.newContext({viewport:{width:360,height:800},baseURL:'http://127.0.0.1:3200'})
  await guest.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  const buyerPage=await guest.newPage()
  const buyerCheck=watchRendering(buyerPage)
  // A public document must never prefetch a private page or pass on the token.
  const portalRequests:{path:string; document:boolean; referrer:boolean}[]=[]
  buyerPage.on('request',r=>{
    const path=new URL(r.url()).pathname
    if(path==='/portal/documents'||path==='/portal/login') {
      portalRequests.push({path,document:r.isNavigationRequest(),referrer:!!r.headers().referer})
    }
  })
  // Both faces are public assets when the optimization branch is present.
  // Compare the exact body, not a 200 after a redirect to the sign-in form.
  const fonts=resolve(testInfo.project.testDir,'../../public/fonts')
  const optimized=existsSync(resolve(fonts,'MPLUS2-UI.woff2'))
  const faces=optimized?['UI','Variable']:['Variable']
  for(const face of faces){
    const asset='/fonts/MPLUS2-'+face+'.woff2'
    const font=await guest.request.get(asset,{maxRedirects:0})
    expect(font.status()).toBe(200)
    expect(font.headers()['content-type']).toMatch(/font\/woff2/)
    expect((await font.body()).equals(readFileSync(resolve(fonts,'MPLUS2-'+face+'.woff2')))).toBe(true)
  }
  const faceLoaded=async(name:'UI'|'Full')=>{
    await buyerPage.evaluate(()=>document.fonts.ready.then(()=>true))
    expect(await buyerPage.evaluate(face=>Array.from(document.fonts).some(f=>
      f.family.replaceAll('"','')==='M PLUS 2 '+face && f.status==='loaded'),name)).toBe(true)
  }
  const reply=async(path:string,token:string,button:string,expected:string)=>{
    await buyerPage.goto('/external/'+path+'/'+token)
    const submit=buyerPage.getByRole('button',{name:button,exact:true})
    await expect(submit).toBeEnabled()
    if (optimized) await faceLoaded('UI')
    await width(buyerPage)
    await submit.focus()
    await submit.press('Enter')
    const result=buyerPage.getByText(expected,{exact:false}).first()
    await expect(result).toBeVisible()
    await result.scrollIntoViewIfNeeded()
    await width(buyerPage)
    await buyerPage.screenshot({path:testInfo.outputPath('buyer-'+path+'.png'),animations:'disabled'})
  }
  await reply('confirm',request.token,'この内容で進める','確認を受け付けました')
  expect(await ok(confirm(request.token))).toEqual({success:true,already:true})
  expect((await state()).current).toBe(true)
  const line={product_id:save.productId,variant_id:save.variantId,quantities:[100]}
  const args={...deal,p_selection:[line],p_factory_ids:[supplier]}
  const preview=await ok(staff.rpc('phase1_preview_rfq',args))
  const created=await ok(staff.rpc('phase1_create_rfq',{...args,p_request_id:uuid(),p_expected:preview}))
  const token=created.invitations[0].formToken
  const form=await ok(external.rpc('phase1_rfq_context',{p_token:token}))
  expect(form.products[0].variants[0].diagram.id).toBe(diagram.id)
  expect((await fileRequest(page,diagram.id,token)).status()).toBe(200)
  const supply_terms={incoterm:'FCA',named_place:'合成工場A・出荷口',valid_until:date(30)}
  const response={...line,supply_terms,quantity:100,unit_price_usd:0.1,moq:100,pcs_per_carton:20,carton_w_cm:30,carton_h_cm:30,
    carton_d_cm:30,gross_weight_kg:10,production_lead_days:20,spec_revision:restored.spec_revision,quantity_unit:'個'}
  await ok(external.rpc('ext_submit_rfq',{p_token:token,p_payload:{products:[response]}}))
  const quote=await ok(staff.from('deal_quotes').select('id,quantity_unit,spec_revision').eq('deal_id',dealId).eq('factory_id',supplier).single())
  if(!quote?.id)throw Error('Factory quote was not created')
  expect(quote).toMatchObject({spec_revision:restored.spec_revision,quantity_unit:'個'})
  const price=(selling:number)=>staff.rpc('save_offer_prices_v1',{...deal,p_payload:{exchange_rate:150,tax_rate:10,lines:[{
    quote_id:quote.id,factory_unit_price_usd:.1,fees_usd:2,freight_usd:1,selling_price_jpy:selling}]}})
  await blocked(price(18),/原価/)
  await ok(price(25.33))
  const reviewInput={...deal,p_kind:'offer',p_input:{p_mail_ready:false}}
  await blocked(client.rpc('phase1_document_review',reviewInput),/営業/)
  await blocked(factory.rpc('phase1_document_review',reviewInput),/営業/)
  const reviewOffer=()=>ok(staff.rpc('phase1_document_review',reviewInput))
  const issueOffer=(key:string)=>staff.rpc('phase1_issue_reviewed_document',{...reviewInput,p_review_key:key})
  const firstLook=await reviewOffer()
  expect(firstLook.contactEmail).toBe(customerMail)
  expect(firstLook.amounts[quote.id]).toEqual([100,25.33,2533])
  expect(JSON.stringify(firstLook)).not.toMatch(/factory_|unit_price_usd|bank_info|supply_terms/)
  await ok(admin.from('client_contacts').update({email:'changed@example.test'}).eq('id',contactId))
  await blocked(issueOffer(firstLook.reviewKey),/履歴が変わりました/)
  await ok(admin.from('client_contacts').update({email:customerMail}).eq('id',contactId))
  await ok(price(25.35))
  await blocked(issueOffer(firstLook.reviewKey),/履歴が変わりました/)
  await ok(price(25.33))
  expect(await ok(staff.from('price_offers').select('id').eq('deal_id',dealId))).toHaveLength(0)
  // Record the freight evidence on the price version we are about to offer.
  await enterFreight(page,dealId)
  await image('cup-freight')
  const reviewed=await reviewOffer()
  await blocked(client.rpc('phase1_issue_reviewed_document',{...reviewInput,p_review_key:reviewed.reviewKey}),/営業/)
  const competing=await Promise.all([issueOffer(reviewed.reviewKey),issueOffer(reviewed.reviewKey)])
  expect(competing.filter(r=>!r.error)).toHaveLength(1)
  expect(competing.find(r=>r.error)?.error?.message).toMatch(/回答待ち/)
  const offer=competing.find(r=>r.data)?.data
  expect(offer?.id).toBeTruthy()
  expect(await ok(staff.from('price_offers').select('id,status').eq('deal_id',dealId))).toEqual([{id:offer.id,status:'sent'}])
  await blocked(factory.rpc('phase1_decide_reviewed_document',{...deal,p_kind:'offer',p_document_id:offer.id,p_decision:'cancel'}),/営業/)
  await reply('offer',offer.token,'この内容で承認する','ご承認を受け付けました')
  await expect(buyerPage.getByRole('status').filter({hasText:'ご承認'})).toContainText('100個')
  await expect(buyerPage.getByRole('status').filter({hasText:'ご承認'})).toContainText('¥2,787')
  expect(await ok(external.rpc('decide_price_offer',{p_token:offer.token,p_decision:'approve',p_choices:{[save.productId]:quote.id}}))).toEqual({success:true,already:true})
  const issued=await ok(staff.rpc('save_issuer_company',{p_payload:issuer}))
  const contractArgs={...deal,p_issue_date:date(),p_due_date:date(30),p_issuer_id:issued.id}
  await blocked(staff.rpc('phase1_create_agreement',contractArgs),/支払条件/)
  const invoiceInput={...deal,p_kind:'agreement',p_input:{p_issue_date:contractArgs.p_issue_date,
    p_due_date:contractArgs.p_due_date,p_issuer_id:issued.id,p_mode:'half_prepaid',p_balance:'after_delivery',
    p_scope:'指定納品先までの送料を含む',p_schedule:'校正承認後に製造、納期を双方で合意',p_mail_ready:false}}
  const currentInvoice=await ok(staff.rpc('phase1_document_review',invoiceInput))
  expect(currentInvoice.total).toBe(2787)
  const issueInvoice=(p_input=invoiceInput.p_input)=>staff.rpc('phase1_issue_reviewed_document',{
    ...invoiceInput,p_input,p_review_key:currentInvoice.reviewKey})
  await blocked(issueInvoice({...invoiceInput.p_input,p_mode:'postpaid'}),/履歴が変わりました/)
  const issuedInvoices=await Promise.all([issueInvoice(),issueInvoice()])
  expect(issuedInvoices.filter(r=>!r.error)).toHaveLength(1)
  expect(issuedInvoices.find(r=>r.error)?.error?.message).toMatch(/回答待ち/)
  const contract=issuedInvoices.find(r=>r.data)?.data
  expect(contract?.id).toBeTruthy()
  expect(contract.snapshot).toMatchObject({subtotal_jpy:2533,tax_jpy:254,total_jpy:2787,payment_conditions:{upfront_jpy:'1394'}})
  await reply('invoice',contract.token,'この内容で発注する','ご契約成立です')
  expect(await ok(external.rpc('agree_order_agreement',{p_token:contract.token}))).toEqual({success:true,already:true})
  await expect(buyerPage.getByText('確認メールの受付は未確認です',{exact:false})).toHaveCount(0)
  await buyerPage.setViewportSize({width:1280,height:800})
  await buyerPage.reload()
  await expect(buyerPage.getByText('ご契約成立済みです。',{exact:false})).toBeVisible()
  if (optimized) await faceLoaded('Full')
  buyerCheck()
  expect(portalRequests).toEqual([])
  await buyerPage.getByRole('link',{name:'顧客ポータルで支払条件を確認'}).press('Enter')
  await expect(buyerPage.getByRole('heading',{name:'クライアント様ログイン'})).toBeVisible()
  expect(portalRequests).toEqual([
    {path:'/portal/documents',document:true,referrer:false},
    {path:'/portal/login',document:true,referrer:false},
  ])
  expect(await buyerPage.evaluate(()=>document.referrer.length)).toBe(0)
  buyerCheck()
  await guest.close()
  // Compare by exact synthetic recipient. Other cases share the test inbox.
  const inbox=await fetch(mailpit+'/api/v1/messages')
  expect(inbox.ok).toBeTruthy()
  const {messages}=await inbox.json() as {messages:{ID:string;Subject:string;To:{Address:string}[]}[]}
  const forPerson=(email:string)=>messages.filter(m=>m.To.some(to=>to.Address===email))
  const forBuyer=forPerson(customerMail).filter(m=>m.Subject.startsWith('【ご契約成立のお知らせ】'))
  expect(forBuyer).toHaveLength(1)
  const salesEmail=sessions.get('staff')!.user.email!
  for(const label of ['商品内容を確認しました','お見積を承認しました','契約成立']) {
    expect(forPerson(salesEmail).filter(m=>m.Subject.includes(label))).toHaveLength(1)
  }
  const buyerText=(await (await fetch(mailpit+'/api/v1/message/'+forBuyer[0].ID)).json()).Text as string
  expect(buyerText).toMatch(/2,787/)
  expect(buyerText.includes(salesEmail)||buyerText.includes(dealId)||buyerText.includes('/deals/')).toBe(false)
  const waiting=await ok(staff.rpc('phase1_reply_delivery_review'))
  expect(waiting.filter((x:{deal_id:string})=>x.deal_id===dealId)).toHaveLength(0)
  const packet=async(type:string)=>{
    const doc=await ok(client.from('client_document_packets').select('id,snapshot').eq('deal_id',dealId).eq('document_type',type).single())
    if(!doc)throw Error('Customer document not found')
    expect(JSON.stringify(doc.snapshot)).not.toMatch(/factory_|unit_price_usd|合成製造所|bank_info|supply_terms|合成工場A|合成資料/)
    return doc
  }
  await blocked(staff.from('deal_product_variants').update({material:'別の紙'}).eq('id',save.variantId),/契約時の版/)
  await blocked(staff.from('deal_quotes').update({factory_id:otherFactory}).eq('id',quote.id),/契約済み|工場|変更/)
  await ok(staff.from('deals').update({desired_delivery_date:date(46)}).eq('id',dealId))
  expect((await state()).current).toBe(true)
  const signed=await packet('quotation')
  const shared=(db:SupabaseClient)=>db.rpc('phase1_customer_documents',{p_active_only:false})
  await blocked(shared(factory),/PORTAL_DENIED/)
  await blocked(shared(staff),/PORTAL_DENIED/)
  expect(await ok(shared(foreign))).toEqual([])
  const quoteList=await ok(shared(client))
  expect(quoteList).toMatchObject([{id:signed.id,stage:'reply',company_id:company,deal_id:dealId}])
  expect(JSON.stringify(quoteList)).not.toMatch(/bank_reference|snapshot|token|factory_|lines|unit_price_usd|合成工場/)
  await role('client')
  await page.setViewportSize({width:360,height:800})
  await view('/portal')
  const caseMenu=page.getByRole('navigation',{name:'お客様の表示'})
  await expect(caseMenu.getByRole('button')).toHaveCount(2)
  await expect(caseMenu.getByRole('button',{name:'出荷を依頼'})).toHaveCount(0)
  await page.screenshot({path:testInfo.outputPath('customer-home.png'),animations:'disabled'})
  const answerQuote=page.getByRole('link',{name:/見積を確認して回答/})
  await expect(answerQuote).toHaveAttribute('href','/portal/documents/'+signed.id)
  await answerQuote.press('Enter')
  await expect(page).toHaveURL(new RegExp('/portal/documents/'+signed.id+'$'))
  await expect(page.getByRole('heading',{name:/見積金額と支払条件の最終確認|この見積版への回答/})).toBeVisible()
  await view('/portal?tab=deals')
  const progress=page.getByRole('list',{name:'案件の進捗'})
  await expect(progress).toContainText('お客様の回答待ち')
  await expect(progress.getByRole('img',{name:'お客様向けの進捗 4 / 9 見積提示済み'})).toBeVisible()
  await expect(progress).not.toContainText('見積確定')
  await expect(progress).toContainText('到着見込み 未確認')
  await expect(progress.locator('summary').first()).not.toContainText('回答')
  await expect(answerQuote).toBeInViewport()
  await expect(answerQuote).toHaveAttribute('href','/portal/documents/'+signed.id)
  await page.screenshot({path:testInfo.outputPath('customer-quote.png'),animations:'disabled'})
  await caseMenu.getByRole('button',{name:'在庫 ・ 出荷'}).press('Enter')
  await expect(caseMenu.getByRole('button',{name:'出荷を依頼'})).toBeVisible()
  await expect(page).toHaveURL(/tab=stock/)
  await caseMenu.getByRole('button',{name:/^案件の進捗/}).press('Enter')
  await expect(answerQuote).toBeInViewport()
  const poArgs={p_quote_id:quote.id,p_factory_id:supplier,p_order_no:'TEST-'+uuid().slice(0,12)}
  const po=()=>staff.rpc('create_factory_order_atomic',poArgs)
  await blocked(po(),/顧客本人|Formal PO/)
  const finance=(db:SupabaseClient,p_operation:string,p_input:object)=>db.rpc('client_finance_command',{p_request_id:uuid(),p_operation,p_input})
  const approved={packet_id:signed.id,decision:'approved',note:'合計と前払い・送料を確認'}
  await blocked(finance(foreign,'respond_quote',approved),/required|available|current|Invalid|denied/i)
  await ok(finance(client,'respond_quote',approved))
  const invoice=await packet('invoice')
  await view('/portal/documents')
  await expect(page.getByText('承認済み',{exact:true})).toBeVisible()
  await expect(answerQuote).toHaveCount(0)
  await expect(page.getByRole('link',{name:/請求と申告履歴を確認/})).toHaveAttribute('href','/portal/documents/'+invoice.id)
  const inv={packet_id:invoice.id}
  const report=await ok(finance(client,'report_payment',{...inv,amount_jpy:1394,paid_on:date(),reference:'TEST-'+uuid()}))
  await page.reload()
  await expect(page.getByText('入金申告を運営が確認中',{exact:true})).toBeVisible()
  await expect(page.getByRole('link',{name:/請求と申告履歴を確認/})).toHaveCount(0)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({path:testInfo.outputPath('customer-documents.png'),animations:'disabled'})
  await page.locator('article').filter({hasText:'入金申告を運営が確認中'}).getByRole('link').press('Enter')
  await expect(page.getByRole('status').filter({hasText:'同じ振込を再度申告しないでください'})).toBeVisible()
  await expect(page.getByRole('button',{name:'入金を申告する'})).toBeVisible()
  await role('staff')
  await page.setViewportSize({width:1366,height:900})
  await blocked(finance(staff,'advance_paid',inv),/Confirmed agreed/)
  await blocked(po(),/顧客本人|Formal PO/)
  await ok(finance(staff,'confirm_receipt',{...inv,report_id:report.report_id,amount_jpy:1394,received_on:date(),bank_reference:'TEST-'+uuid(),bank_confirmed:true}))
  await ok(finance(staff,'advance_paid',inv))
  const advance=(status:string)=>staff.rpc('set_deal_simple_status',{...deal,p_to:status})
  await blocked(advance('in_production'),/入稿|工場|製造|production/i)
  // The order cannot be allocated on a different category's rating, a
  // supplier's own rating, a stale review, or a site-wide suspension.
  const audit=(db:SupabaseClient,revision:number,review:object,request=uuid())=>db.rpc('phase1_record_factory_review',{
    p_factory:supplier,p_id:request,p_revision:revision,p_review:review,
  })
  const inspector=(db:SupabaseClient,before:number|null=null)=>db.rpc('phase1_factory_review_history',{
    p_factory:supplier,p_before:before,p_from:date(-30),p_through:date(2),
  })
  const evaluation={kind:'cup',decision:'approved',equipment:'SYNTH-PRESS',checks:'SYNTH-TEST',
    capacity:'1200',unit:'個',evidence:'INTERNAL-ASSESSMENT',action:'SYNTH-PASS',reviewed_on:date(),valid_through:date(3)}
  for(const db of [foreign,client,factory,rival,external]){
    await blocked(audit(db,0,evaluation),/営業|permission|schema/i)
    await blocked(inspector(db),/営業|permission|schema/i)
    await blocked(db.rpc('phase1_factory_choices'),/営業|permission|schema/i)
  }
  await blocked(audit(staff,0,{...evaluation,equipment:'　'}),/設備/)
  await blocked(audit(staff,0,{...evaluation,valid_through:date(-1)}),/確認日/)
  await blocked(audit(staff,0,{...evaluation,created_by:uuid()}),/形式/)
  await blocked(inspector(staff,0),/集計期間/)
  await blocked(po(),/工場評価が未承認/)
  const key=uuid()
  const wrong={...evaluation,kind:'bag'}
  expect(await ok(audit(staff,0,wrong,key))).toBe(1)
  expect(await ok(audit(staff,0,wrong,key))).toBe(1)
  await blocked(audit(staff,0,evaluation,key),/一致しません/)
  await blocked(audit(staff,0,evaluation),/更新されました/)
  await blocked(po(),/工場評価が未承認/)
  await ok(audit(staff,1,{...evaluation,unit:'kg'}))
  await blocked(po(),/数量単位/)
  const site={kind:'all',decision:'hold',action:'SYNTH-CORRECT',reviewed_on:date(),evidence:'SYNTH-HOLD'}
  await ok(audit(staff,2,site))
  await blocked(po(),/全体の新規発注/)
  await blocked(audit(staff,3,{...site,decision:'cleared',reviewed_on:date(-1)}),/前回より過去/)
  await ok(audit(staff,3,{...site,decision:'cleared'}))
  await view(detail+'?step=9')
  await expect(btn('この内容で工場に発注する')).toBeDisabled()
  await page.getByRole('link',{name:/工場の評価を確認/}).press('Enter')
  const reviews=page.getByRole('dialog',{name:'工場評価・検収実績'})
  await expect(reviews).toBeVisible()
  await reviews.getByRole('button',{name:'評価を記録',exact:true}).click()
  await reviews.getByLabel('評価対象').selectOption('cup')
  await reviews.getByLabel('発注の判断').selectOption('approved')
  await reviews.getByLabel('有効期限').fill(date(30))
  await reviews.getByLabel('製造所・設備').fill('合成カップ工場 1号成形機')
  await reviews.getByLabel('対象の規格・用途・検査範囲').fill('合成350ml・漏れの検査')
  await reviews.getByLabel('確認した日産能力').fill('1200')
  await reviews.getByLabel('数量単位').selectOption('個')
  await reviews.getByLabel('根拠資料の名称・版・保管先').fill('INTERNAL-ASSESSMENT')
  await reviews.getByLabel('判断の理由・是正内容').fill('検証用の監査を確認')
  page.once('dialog',dialog=>dialog.accept())
  await reviews.getByRole('button',{name:'評価を確認して保存'}).press('Enter')
  await expect(reviews).toContainText('評価を記録しました（第5版）')
  await expect(reviews).toContainText('日産 1,200個')
  await expect(reviews).toContainText('検収実績はまだありません')
  await image('factory-review')
  await page.keyboard.press('Escape')
  await expect(reviews).toHaveCount(0)
  await view(detail+'?step=9')
  await expect(page.getByText(/紙カップの設備・品質を承認済み/)).toBeVisible()
  await expect(btn('この内容で工場に発注する')).toBeDisabled()
  await page.getByRole('checkbox',{name:'仕様・数量・発注先を確認しました'}).check()
  await btn('この内容で工場に発注する').click()
  await expect(page.getByRole('region',{name:'入稿・校正'})).toBeVisible()
  const orders=await ok(staff.from('factory_purchase_orders').select('id,snapshot').eq('deal_id',dealId))
  if(orders?.length!==1)throw Error('Expected exactly one factory order')
  const orderId=orders[0].id
  expect(orders[0].snapshot).toMatchObject({supply_terms,quantity:100,quantity_unit:'個',spec_revision:restored.spec_revision,diagram:{id:diagram.id}})
  expect(JSON.stringify(orders[0].snapshot)).not.toMatch(/selling_price|total_billing|合成カフェ|customer_name/)
  expect(JSON.stringify(orders[0].snapshot)).not.toMatch(/INTERNAL-ASSESSMENT|SYNTH-PRESS|監査|是正/)
  await expect(page.locator('.work-toasts > div')).toHaveCount(0)
  await image('cup-release-mobile')
  await ok(audit(staff,5,{...site,reviewed_on:date()}))
  expect((await ok(po())).orderId).toBe(orderId)
  expect((await ok(inspector(staff))).history.find((r:{revision:number})=>r.revision===5).orders).toBe(1)
  const same=await ok(po())
  expect(same.orderId).toBe(orderId)
  const matrix=async()=> (await ok(staff.rpc('phase1_order_matrix',{p_deal_ids:[dealId]})))[dealId]
  expect((await matrix()).orders).toMatchObject([{id:orderId,proof:'missing',customerReady:true}])
  const factoryAction=(db:SupabaseClient,p_operation:string,p_input:object)=>db.rpc('factory_workflow_command',{p_request_id:uuid(),p_order_id:orderId,p_operation,p_input})
  const workflow=(db:SupabaseClient)=>ok(db.rpc('factory_order_context',{p_order_id:orderId}))
  const work=(db:SupabaseClient=factory,ids:string[]=[orderId])=>db.rpc('phase1_factory_work',{p_ids:ids})
  const nextFactory=async()=> (await ok(work()))[orderId].step
  expect(await ok(work())).toEqual({[orderId]:{step:'propose',completion:null}})
  expect(await ok(work(rival))).toEqual({})
  for(const other of [client,foreign,staff,external]) await blocked(work(other),/工場アカウント|permission|function/i)
  for(const ids of [[],Array(101).fill(orderId)])await blocked(work(factory,ids),/発注の指定/)
  const proposal=await ok(factoryAction(factory,'propose_terms',{total_usd:'10',upfront_usd:'10',lead_days:20,payment_mode:'full_prepaid',
    balance_due:'before_shipment',expected_bank:(await workflow(factory)).registered_bank}))
  expect(await nextFactory()).toBe('agree')
  await ok(factoryAction(staff,'agree_terms',{terms_id:proposal.terms_id,expected_terms:(await workflow(staff)).terms[0],bank_verified:true,bank_evidence:'合成原本を照合',note:'合成合意'}))
  expect(await nextFactory()).toBe('transfer')
  const days=await productionDates(admin,orderId)
  const transfer=await ok(factoryAction(staff,'report_transfer',{amount_usd:10,sent_on:days.start,reference:'TEST-'+uuid(),sent_confirmed:true}))
  const start=()=>factoryAction(factory,'start_production',{started_on:days.start,note:'合成製造開始の報告'})
  expect(await nextFactory()).toBe('receipt')
  await blocked(start(),/upfront receipt/)
  await ok(factoryAction(factory,'ack_receipt',{report_id:transfer.report_id,amount_usd:10,received_on:days.start,bank_reference:'TEST-'+uuid(),bank_confirmed:true}))
  await blocked(start(),/校正/)
  expect(await nextFactory()).toBe('upload')
  const revisedBytes=await page.screenshot({caret:'initial',clip:{x:0,y:0,width:32,height:24}})
  const revisedSha=createHash('sha256').update(revisedBytes).digest('hex')
  expect(revisedSha).not.toBe(sha)
  const submitVersion=async(version:string)=>{
    const versionField=page.getByLabel('校正版番号')
    await expect(versionField).toBeVisible({timeout:12000})
    await versionField.fill(version)
    await page.getByLabel('校正ファイル').setInputFiles(version==='V1'?file:{...file,buffer:revisedBytes})
    await btn('校正版を登録').click()
    await expect(page.getByRole('button',{name:'校正をダウンロード · '+version})).toBeVisible()
    const latest=(await getProofs(staff,orderId))[0].history[0]
    expect(latest.version).toBe(version)
    return latest
  }
  const firstProof=await submitVersion('V1')
  expect(await getProofs(foreign,orderId)).toEqual([])
  expect(await getProofs(rival,orderId)).toEqual([])
  const answer=(db:SupabaseClient,id:string,decision='approve',digest=sha)=>db.rpc('phase1_review_proof',{p_file_id:id,p_digest:digest,p_decision:decision,p_basis:'確認'})
  await blocked(answer(staff,firstProof.id),/承認者/)
  await blocked(answer(client,firstProof.id),/先に校正/)
  await role('foreign')
  expect((await fileRequest(page,firstProof.id)).status()).toBe(403)
  expect((await fileRequest(page,diagram.id)).status()).toBe(403)
  await view('/portal')
  await expect(page.locator('a[href*="'+orderId+'"]')).toHaveCount(0)
  await role('client')
  await page.setViewportSize({width:360,height:800})
  await view('/portal')
  const proofLink=page.getByRole('link',{name:/校正を確認して回答/})
  await expect(proofLink).toHaveAttribute('href','/portal/shipments/'+orderId)
  await expect(proofLink).toBeInViewport()
  await expect(page.getByRole('img',{name:'お客様向けの進捗 6 / 9 入稿・校正'})).toBeVisible()
  await image('customer-proof')
  await proofLink.press('Enter')
  await expect(page).toHaveURL(new RegExp('/portal/shipments/'+orderId+'$'))
  expect(await download(page,/校正をダウンロード · V1/)).toBe(sha)
  await btn('修正を依頼').click()
  await page.getByLabel('修正する箇所').fill('口径の位置を確認')
  await btn('V1 · 差し戻しを確定').click()
  await expect(page.getByLabel('修正する箇所')).toHaveCount(0)
  await expect.poll(async()=>(await matrix()).orders[0].proof).toBe('returned')
  await expect(page.getByText('差し戻し済み。修正版を登録してください。')).toBeVisible()
  await expect(page.getByText('口径の位置を確認',{exact:false})).toBeVisible()
  await page.setViewportSize({width:1366,height:900})
  await role('staff');await view(detail+'?step=9')
  expect(await nextFactory()).toBe('returned')
  const finalProof=await submitVersion('V2')
  expect(finalProof.id).not.toBe(firstProof.id)
  await role('factory')
  expect(await nextFactory()).toBe('proof')
  await page.setViewportSize({width:360,height:800})
  await view('/factory')
  const reviewLink=page.getByRole('link',{name:'查看最新校样并答复 →'})
  await expect(reviewLink).toBeVisible()
  await expect(page.getByRole('region',{name:'搜索订单号或商品'}).getByRole('searchbox')).toHaveCount(0)
  await image('factory-work')
  await reviewLink.press('Enter')
  await expect(page).toHaveURL(new RegExp('/factory/orders/'+orderId))
  await expect(page.getByRole('button',{name:/^登记开工$|^製造開始を記録する$/})).toHaveCount(0)
  await expect(page.getByRole('button',{name:/V2/})).toBeVisible({timeout:12000})
  expect((await fileRequest(page,firstProof.id)).status()).toBe(200)
  await blocked(answer(factory,firstProof.id),/差し戻し/)
  expect((await fileRequest(page,finalProof.id)).status()).toBe(200)
  await blocked(answer(factory,finalProof.id),/一致しません/)
  await originalRecovery(finalProof.id,revisedBytes,bytes,()=>blocked(answer(factory,finalProof.id,'approve',revisedSha),/校正の原本/))
  await ok(answer(factory,finalProof.id,'approve',revisedSha))
  expect((await ok(answer(factory,finalProof.id,'approve',revisedSha))).replayed).toBe(true)
  await blocked(start(),/校正/)
  // The same identity cannot reuse a prior download after a role change
  // and cannot approve on behalf of both parties even after opening it again.
  expect(await nextFactory()).toBe('client')
  const employee=sessions.get('factory')!.user.id
  const changeProfile=(values:object)=>ok(admin.from('profiles').update(values).eq('id',employee).select('id').single())
  // The signed-in session survives reassignment. A stale ID must not
  // survive as read access to the previous organization's orders or RFQs.
  const oldTasks=async()=>((await ok(factory.rpc('portal_factory_rfqs'))) as {invitation_id:string}[])
    .map(row=>row.invitation_id)
  const oldCases=async()=>((await ok(factory.rpc('portal_my_deals'))) as {id:string}[]).map(row=>row.id)
  const oldShop=()=>ok(factory.from('factories').select('id').eq('id',supplier))
  const oldOrder=()=>ok(factory.from('factory_purchase_orders').select('id').eq('id',orderId))
  try{
    await changeProfile({role:'factory',factory_id:supplier,client_id:company})
    expect(await oldCases()).toEqual([])
    expect(await oldTasks()).toContain(created.invitations[0].invitationId)
    expect(await oldShop()).toEqual([{id:supplier}])
    expect(await oldOrder()).toEqual([{id:orderId}])
    await changeProfile({role:'logistics'})
    await blocked(work(),/工場アカウント/)
    expect(await oldCases()).toEqual([])
    expect(await oldTasks()).toEqual([])
    expect(await oldShop()).toEqual([])
    expect(await oldOrder()).toEqual([])
    await changeProfile({role:'client'})
    expect(await oldCases()).toContain(dealId)
    expect(await oldTasks()).toEqual([])
    expect(await oldShop()).toEqual([])
    expect(await oldOrder()).toEqual([])
    await blocked(answer(factory,finalProof.id,'approve',revisedSha),/先に校正/)
    expect((await fileRequest(page,finalProof.id)).status()).toBe(200)
    await blocked(answer(factory,finalProof.id,'approve',revisedSha),/別の担当者/)
    expect((await getProofs(staff,orderId))[0].history[0].decisions).toHaveLength(1)
  }finally{await changeProfile({role:'factory',factory_id:supplier,client_id:null})}
  await role('client');await view('/portal')
  await expect(proofLink).toHaveAttribute('href','/portal/shipments/'+orderId)
  await proofLink.press('Enter')
  expect(await download(page,/校正をダウンロード · V2/)).toBe(revisedSha)
  await btn('この版を承認').click()
  await page.getByLabel('確認した点').fill('口径と刷色を確認')
  await btn('V2 · 承認を確定').click()
  await expect(page.getByText('同じ校正版を顧客と工場が承認済みです。')).toBeVisible()
  await image('cup-signed-mobile')
  await view('/portal')
  await expect(proofLink).toHaveCount(0)
  await expect(page.getByText(/双方の校正が完了しました/)).toBeVisible()
  await blocked(start(),/引き継ぎ/)
  expect(await nextFactory()).toBe('release')
  await role('staff')
  await page.setViewportSize({width:1366,height:900})
  await view(detail+'?step=9')
  await btn('製造準備へ引き継ぐ').click()
  await page.getByRole('dialog').getByRole('button',{name:'確認して進む',exact:true}).click()
  await expect(page.getByRole('link',{name:'製造を開く',exact:true})).toBeVisible()
  expect(await nextFactory()).toBe('start')
  await role('factory')
  await view('/factory/orders/'+orderId)
  await expect(page.getByRole('button',{name:/^登记开工$|^製造開始を記録する$/})).toBeVisible()
  await ok(start())
  expect(await nextFactory()).toBe('submit')
  await role('staff')
  await view(detail+'?step=10')
  await btn('製造開始を案件に反映').click()
  await page.getByRole('dialog').getByRole('button',{name:'確認して進む',exact:true}).click()
  await expect(page.getByRole('link',{name:'検品・出荷条件を確認',exact:true})).toBeVisible()
  const shippedDocs=await runFulfillmentFlow({orderId,admin,staff,client,factory,page})
  const evidence=await ok(inspector(staff))
  expect(evidence.units).toEqual([{unit:'個',shipments:3,inspected:100,defective:1}])
  expect(evidence.qc).toEqual({approved:1,rejected:0})
  expect(evidence.current.all.decision).toBe('hold')
  expect((await ok(inspector(staff,3))).history.map((r:{revision:number})=>r.revision)).toEqual([2,1])
  const colleague=await actor('colleague','sales')
  const write=(db:SupabaseClient)=>audit(db,6,{...evaluation,kind:'bag',reviewed_on:date()})
  const both=await Promise.all([write(staff),write(colleague)])
  expect(both.filter(r=>r.data===7)).toHaveLength(1)
  expect(both.filter(r=>r.error?.message.includes('再読込'))).toHaveLength(1)
  await view(detail)
  const agenda=page.getByRole('region',{name:'次の対応'})
  await expect(agenda).toContainText('納品後の残額を確認する')
  await expect(agenda).toContainText('未収 1,393円')
  await expect(page.getByRole('region',{name:'工程と納期'})).toContainText('受領済み')
  await expect(page.getByRole('region',{name:'工程と納期'})).not.toContainText('記録なし')
  const dates=await ok(staff.rpc('phase1_handoff_summaries',{p_deal_ids:[dealId]}))
  const row=Array.isArray(dates)?dates[0]:dates[dealId]
  expect(row?.actualOn).toMatch(/^\d{4}-\d\d-\d\d$/)
  await expect(page.getByRole('region',{name:'工程と納期'})).toContainText(row.actualOn.replaceAll('-','/'))
  const close=()=>staff.rpc('archive_deal_safely',{...deal,p_archive:true,p_reason:'completed'})
  await blocked(close(),/残額/)
  await image('cup-balance')
  await reconcileFreight(page,dealId)
  await verifyOperations(page,testInfo,dealId,admin,staff,colleague,[client,foreign,factory,rival,external])
  const last=await ok(finance(client,'report_payment',{...inv,amount_jpy:1393,paid_on:date(),reference:'TEST-'+uuid()}))
  await blocked(close(),/残額/)
  const final=await ok(finance(staff,'confirm_receipt',{...inv,report_id:last.report_id,amount_jpy:1393,received_on:date(),bank_reference:'TEST-'+uuid(),bank_confirmed:true}))
  expect(final.paid_in_full).toBe(true)
  await view(detail)
  await expect(agenda).toContainText('納品書・再注文を確認')
  const completed=page.getByRole('region',{name:'便ごとの納品書'})
  const links=completed.getByRole('link',{name:/納品書 DLV-/})
  await expect(links).toHaveCount(3)
  const notePaths=await links.evaluateAll(nodes=>nodes.map(n=>n.getAttribute('href')))
  expect(notePaths.sort()).toEqual(shippedDocs.documents.map(id=>`/api/delivery-notes/${id}/pdf`).sort())
  await expect(completed.getByRole('link',{name:/便ごとの検収/})).toHaveAttribute('href',detail+'/shipping')
  await image('cup-received')
  await ok(close())
  await blocked(staff.rpc('phase1_record_operation',{p_deal:dealId,p_request:uuid(),p_revision:7,
    p_entry:{kind:'work',minutes:'3',category:'regular',day:date(),evidence:'after archive'}}),/アーカイブ/)
  await view(detail)
  await expect(agenda).toContainText('アーカイブ済み')
  await blocked(advance('paid'),/アーカイブ|終了|履歴|変更|案件|archived/i)
  expect((await getProofs(staff,orderId))[0].history).toHaveLength(2)
  expect((await fileRequest(page,finalProof.id)).status()).toBe(200)
  expect(await getProofs(client,orderId)).toEqual([])
  await blocked(answer(factory,finalProof.id,'approve',revisedSha),/承認者/)
  expect(await ok(staff.rpc('phase1_upload_scope',{...deal,p_variant_id:save.variantId,p_revision:restored.spec_revision,p_order_id:orderId}))).toBe(false)
  await ok(staff.rpc('archive_deal_safely',{...deal,p_archive:false}))
  await view(detail)
  await expect(agenda).toContainText('納品書・再注文を確認')
  verifyRender()
})
