import {expect,test,type Page} from '@playwright/test'
import {createClient,type Session} from '@supabase/supabase-js'
import {randomUUID as uuid} from 'node:crypto'
import {checkedTarget} from '../../scripts/local-supabase-target.cjs'
import {localRole,watchRendering} from './local-session'

const {url,mailpit}=checkedTarget(process.env)
if(url!=='http://127.0.0.1:56081'||!/^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')||
  !process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs'))throw Error('Disposable stack and synthetic inbox required')
const db=(key:string)=>createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false}})
const admin=db(process.env.LOCAL_SUPABASE_SERVICE_KEY!)
async function ok<T>(result:PromiseLike<{data:T,error:{message:string}|null}>){
  const {data,error}=await result
  if(error)throw Error(error.message)
  return data
}

test('トーク送付 · 別画面の同時操作は1件、工場向けの応答消失は再送停止、照合画面から同じ宛先へ戻る',async({page,context},testInfo)=>{
  const verifyRender=watchRendering(page)
  test.setTimeout(135000)
  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())
  const deal=uuid(),company=uuid(),contact=uuid(),factory=uuid(),product=uuid(),variant=uuid(),code='M-'+deal.slice(0,8)
  const incoming='customer-'+deal+'@example.test',lost='talk-lost-'+deal+'@example.test'
  const sessions=new Map<string,Session>()
  const login=localRole(page,sessions)
  await ok(admin.from('clients').insert({id:company,company_name:'合成コーヒー店'}))
  await ok(admin.from('client_contacts').insert({id:contact,client_id:company,name:'購買窓口',email:incoming,is_primary:true}))
  await ok(admin.from('factories').insert({id:factory,factory_name:'包材試験工場',contact_email:lost,basic_info_completed:true}))
  const staff=db(process.env.LOCAL_SUPABASE_ANON_KEY!)
  const customer=db(process.env.LOCAL_SUPABASE_ANON_KEY!)
  for(const [role,client] of [['client',customer],['sales',staff]] as const){
    const email='staff-mail-'+uuid()+'@example.test',password=uuid()+uuid()
    const result=await admin.auth.admin.createUser({email,password,email_confirm:true})
    const id=result.data.user?.id
    if(!id)throw Error('Missing synthetic actor')
    await ok(admin.from('profiles').update({role,display_name:'試験担当',client_id:role==='client'?company:null}).eq('id',id))
    const session=(await client.auth.signInWithPassword({email,password})).data.session
    if(!session)throw Error('Missing synthetic session')
    sessions.set(role,session)
  }
  await ok(admin.from('deals').insert({id:deal,deal_code:code,deal_name:'紙カップのサイズ確認',sales_user_id:sessions.get('sales')!.user.id,
    client_id:company,contact_id:contact,client_name_text:'外部に出さない顧客名',waiting_on:'us'}))
  await ok(admin.from('deal_products').insert({id:product,deal_id:deal,product_no:1,description:'紙カップ'}))
  await ok(admin.from('deal_product_variants').insert({id:variant,product_id:product,variant_label:'口径90mm',variant_order:0}))
  await ok(admin.from('deal_quotes').insert({deal_id:deal,variant_id:variant,factory_id:factory,quantity:100}))
  const status=async()=>{
    const data=await ok(staff.from('phase1_talk_receipts').select('*').eq('deal_id',deal).order('revision'))
    if(!Array.isArray(data))throw Error('Missing local dispatch results')
    return data
  }
  const messages=()=>ok(staff.from('deal_communications').select('id,body,channel').eq('deal_id',deal))
  const review=()=>ok(staff.rpc('phase1_delivery_review',{p_filter:'unknown',p_offset:0}))
  const path='/deals/'+deal+'?panel=talk'
  type Item={ID:string;To:{Address:string}[];Subject:string}
  const sentTo=async(address:string)=>{
    const res=await fetch(mailpit+'/api/v1/messages')
    expect(res.ok).toBe(true)
    return ((await res.json()).messages as Item[]).filter(m=>m.To.some(r=>r.Address===address))
  }
  const panel=(p:Page)=>p.getByRole('region',{name:'トーク',exact:true})
  const compose=async(p:Page,content:string)=>{
    const body=panel(p).getByRole('textbox',{name:'本文',exact:true})
    await expect(body).toBeEditable()
    await body.fill(content)
    await expect(body).toHaveValue(content)
    await expect(panel(p)).toHaveAttribute('data-talk-draft','true')
    const submit=panel(p).getByRole('button',{name:'メールで送る',exact:true})
    await expect(submit).toBeEnabled()
    await submit.focus()
    await expect(submit).toBeFocused()
    await p.keyboard.press('Enter')
    const confirm=p.getByRole('dialog',{name:'メールの送信確認'})
    await expect(confirm).toBeVisible()
    return confirm
  }
  const confirm=(p:Page)=>p.getByRole('dialog',{name:'メールの送信確認'}).getByRole('button',{name:'この宛先に送信する'}).press('Enter')
  await login('sales')
  const other=await context.newPage()
  const body='口径90mmの確認をお願いします。'
  try{
    for(const tab of [page,other]){
      await tab.bringToFront()
      await tab.goto(path)
      await expect(await compose(tab,body)).toContainText(incoming)
    }
    await Promise.all([confirm(page),confirm(other)])
    await expect.poll(async()=>(await status()).map(r=>r.status),{timeout:24000}).toEqual(['accepted'])
    await expect.poll(async()=>(await sentTo(incoming)).length).toBe(1)
    for(const tab of [page,other])await expect(panel(tab)).toContainText('前回は受付済み',{timeout:15000})
    // Either tab may win. The losing draft must stay blocked until the
    // human checks whether that content was already accepted.
    const value=(p:Page)=>panel(p).getByRole('textbox',{name:'本文',exact:true}).inputValue()
    await expect.poll(async()=> (await Promise.all([value(page),value(other)])).sort()).toEqual(['',body])
    const held=await value(page)===body?page:other
    await expect(panel(held)).toContainText('この画面の下書きが受付済みの内容と同じか')
    await expect(panel(held).getByRole('button',{name:'メールで送る'})).toBeDisabled()
    await held.bringToFront()
    await panel(held).getByRole('button',{name:'送付履歴を再確認'}).press('Enter')
    await expect(panel(held)).not.toContainText('この画面の下書きが受付済みの内容と同じか')
    await expect(panel(held)).toContainText('前回は受付済み')
    expect(await sentTo(incoming)).toHaveLength(1)
    await page.bringToFront()
    const delivered=await messages()
    expect(delivered).toEqual([{id:(await status())[0].communication_id,channel:'email',body}])
    const history=await ok(staff.from('deal_status_history').select('kind,note').eq('deal_id',deal).eq('kind','comm'))
    expect(history).toHaveLength(1)
    const original=delivered![0].id
    const revised=await staff.from('deal_communications').update({body:'changed'}).eq('id',original)
    expect(revised.error?.message).toContain('TALK_RECEIPT_LOCKED')
    expect((await staff.from('deal_communications').delete().eq('id',original)).error?.code).toBe('23503')
    expect(await ok(staff.from('deal_communications').update({needs_followup:true}).eq('id',original)
      .select('needs_followup,body').single())).toEqual({needs_followup:true,body})
    expect(await ok(customer.from('deal_communications').select('id,body').eq('id',original))).toEqual([])
    // Changing the saved email while the old form remains open cannot
    // redirect the message or leave a new reservation.
    const wrong='changed-'+deal+'@example.test'
    await compose(page,'この内容は送付しない')
    await ok(admin.from('client_contacts').update({email:wrong}).eq('id',contact))
    await confirm(page)
    await expect(panel(page)).toContainText('宛先が変わりました')
    expect(await sentTo(wrong)).toHaveLength(0)
    expect(await status()).toHaveLength(1)
  }finally{await other.close()}

  await ok(admin.from('client_contacts').update({email:incoming}).eq('id',contact))
  const task=uuid(),manual='手入力した送付前の下書き',internal='試験専用の社内記録'
  await ok(staff.rpc('phase1_handoff_apply',{p_deal_id:deal,p_request_id:task,p_input:{
    kind:'add',subject:'deal',subjectId:deal,party:'client',ownerId:null,action:internal,importance:'review',
    dueAt:new Date(Date.now()+86400000).toISOString(),dependsOn:null,
  }}))
  const assignment=async()=> (await ok(staff.rpc('phase1_handoff_details',
      {p_deal_id:deal,p_audience:'staff',p_before:null}))).tasks[0]
  expect(await assignment()).toMatchObject({id:task,noticeStatus:'draft',respondedAt:null,closedAt:null})
  await page.bringToFront()
  await page.goto(path)
  const editor=panel(page).getByRole('textbox',{name:'本文',exact:true})
  await editor.fill(manual)
  await page.getByRole('button',{name:'トークを閉じる'}).press('Enter')
  const handoff=page.locator('#handoff-'+deal)
  if(!await handoff.evaluate(e=>e.hasAttribute('open')))await handoff.locator(':scope > summary').press('Enter')
  await handoff.locator('summary').filter({hasText:'受信・返信の確認'}).press('Enter')
  await expect(handoff).toContainText('要確認の連絡が残っています')
  await expect(handoff.getByLabel('上の宛先が今回の連絡先です')).toHaveCount(0)
  await handoff.getByRole('button',{name:'トークで照合'}).press('Enter')
  await expect(panel(page).getByRole('button',{name:'要確認 1件'})).toBeEnabled()
  await panel(page).getByRole('button',{name:'要確認 1件'}).press('Enter')
  await expect(panel(page).getByRole('button',{name:'すべて表示',exact:true})).toHaveAttribute('aria-pressed','true')
  const clear=panel(page).getByRole('button',{name:'要確認を解除',exact:true})
  const modal=page.getByRole('dialog',{name:'要確認の解除'})
  const acceptFlag=modal.getByRole('button',{name:'内容を確認して要確認を解除'})
  await clear.press('Enter')
  await expect(modal).toContainText(body)
  const first=(await status())[0].communication_id
  const seen=await ok(staff.from('deal_communications').select('*').eq('id',first).single())
  expect((await customer.rpc('phase1_review_talk_flag',{p_deal:deal,p_previous:seen,p_action:'clear'})).error).toBeTruthy()
  await ok(staff.from('deal_communications').update({followup_date:'2030-01-09'}).eq('id',first))
  await acceptFlag.press('Enter')
  await expect(modal.getByRole('alert')).toHaveText(/記録が変わりました/)
  await modal.getByRole('button',{name:'閉じて履歴を読み直す'}).press('Enter')
  await expect(panel(page)).toContainText('要確認 ・ 2030-01-09')
  await clear.press('Enter')
  await acceptFlag.press('Enter')
  await expect(clear).toHaveCount(0)
  await expect(editor).toHaveValue(manual)
  expect(await ok(staff.from('deal_communications').select('is_read,needs_followup,followup_date').eq('id',first).single()))
    .toEqual({is_read:seen!.is_read,needs_followup:false,followup_date:'2030-01-09'})
  expect(await assignment()).toMatchObject({id:task,noticeStatus:'draft',respondedAt:null,closedAt:null})
  expect(await sentTo(incoming)).toHaveLength(1)
  await page.getByRole('button',{name:'トークを閉じる'}).press('Enter')
  await handoff.getByLabel('上の宛先が今回の連絡先です').check()
  await handoff.getByLabel('別の手段でも未連絡です').check()
  await handoff.getByRole('button',{name:'トークで文案を編集する'}).press('Enter')
  await expect(editor).toHaveValue(/現在の状況/)
  await expect(editor).not.toHaveValue(/試験専用|手入力|外部に出さない/)
  const reviewed='紙カップの数量を金曜日までに確認いただけますか。'
  await expect(await compose(page,reviewed)).toContainText(incoming)
  expect(await sentTo(incoming)).toHaveLength(1)
  expect((await assignment()).noticeStatus).toBe('draft')
  await confirm(page)
  await expect.poll(async()=> (await assignment()).noticeStatus,{timeout:24000}).toBe('accepted')
  await expect(editor).toHaveValue(manual)
  expect(await assignment()).toMatchObject({id:task,respondedAt:null,closedAt:null})
  expect(await sentTo(incoming)).toHaveLength(2)
  const confirmed=await messages()
  expect(confirmed).toHaveLength(2)
  expect(confirmed?.filter(m=>m.body===reviewed)).toHaveLength(1)
  expect(await ok(staff.from('deal_status_history').select('id').eq('deal_id',deal).eq('kind','comm'))).toHaveLength(2)
  await editor.fill('')

  const pending=async (id:string)=>{
    const all=await ok(staff.rpc('phase1_followup_review'))
    return all.find((v:{id:string})=>v.id===id)?.item
  }
  expect((await customer.rpc('phase1_followup_review')).error?.message).toContain('FOLLOWUP_DENIED')
  const queued=await pending(task)
  expect(queued).toMatchObject({kind:'task',party:'client',task:internal,reason:'waiting',deal,code})
  expect(queued.acceptedAt).toBeTruthy()
  expect(JSON.stringify(queued)).not.toMatch(/@example|購買窓口|口径|受付番号|金曜日|provider/)
  await ok(admin.from('client_contacts').update({email:'other-'+deal+'@example.test'}).eq('id',contact))
  expect(await pending(task)).toMatchObject({reason:'scope',task:null,acceptedAt:null})
  await ok(admin.from('client_contacts').update({email:incoming}).eq('id',contact))
  expect((await pending(task)).reason).toBe('waiting')
  const view=page.viewportSize()!
  await page.setViewportSize({width:360,height:800})
  const pendingPath='/analytics/operations/follow-up'
  await page.goto(pendingPath)
  const entry=(key:string)=>page.locator('li').filter({has:page.getByRole('link',{name:code+' 顧客 '+key+' を確認'})}).last()
  const openEntry=(key:string)=>entry(key).getByRole('link',{name:code+' 顧客 '+key+' を確認'})
  await expect(entry(internal)).toContainText('回答の有無を確認')
  const narrow=async()=>expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  await narrow()
  // The default screenshot mode mutates the style of every input before
  // hydration. Keep the real DOM intact, including fields in closed details.
  await page.screenshot({caret:'initial',path:testInfo.outputPath('followup-review.png')})
  await page.getByText('再連絡のタイミングを試す',{exact:true}).press('Enter')
  await page.getByLabel('始業',{exact:true}).fill('09:00')
  await page.getByLabel('終業',{exact:true}).fill('09:00')
  await page.getByLabel('期限の何分前から').fill('1440')
  await page.getByLabel('受付から空ける時間').fill('0')
  await page.getByLabel('営業時間と休業日を確認しました').check()
  const trial=page.getByRole('button',{name:'候補を確認',exact:true})
  await trial.press('Enter')
  await expect(page.getByRole('alert').filter({hasText:'営業時間の順序'})).toBeVisible()
  await page.getByLabel('終業',{exact:true}).fill('18:00')
  await trial.press('Enter')
  await expect(page.getByRole('button',{name:/再連絡の候補/})).toHaveAttribute('aria-pressed','true')
  await expect(page.getByText(/読み込み時点の試算/)).toBeVisible()
  await narrow()
  await page.getByRole('button',{name:/^すべて [0-9]+件/}).press('Enter')
  await page.getByText('再連絡のタイミングを試す',{exact:true}).press('Enter')
  await openEntry(internal).press('Enter')
  await expect(page).toHaveURL(new RegExp('replyTask='+task+'#handoff-'+deal))
  await expect(handoff.getByText('催促を保留 ・ 送信受付済みです。回答期限前です。',{exact:true})).toBeVisible({timeout:12000})
  await expect(handoff.locator('summary').filter({hasText:'受信・返信の確認'})).toBeFocused()
  await narrow()
  await page.setViewportSize(view)

  await page.goto(path)
  await editor.fill('请确认杯口直径。\n--- 日本語訳 ---\n日本語は社内だけ')
  const thread=panel(page).getByRole('list',{name:'やり取り'})
  await expect(thread.getByText('BAO → 顧客 ・ メール受付済み',{exact:false})).toHaveCount(2)
  await expect(panel(page)).toContainText('工場向けの日本語訳が含まれています')
  await expect(panel(page).getByRole('button',{name:'メールで送る'})).toBeDisabled()
  expect(await sentTo(incoming)).toHaveLength(2)
  await editor.fill('')
  const selectFactory=panel(page).getByRole('button',{name:'工場',exact:true})
  await expect(selectFactory).toBeEnabled()
  await selectFactory.press('Enter')
  await expect(selectFactory).toHaveAttribute('aria-pressed','true')
  await expect(panel(page)).toContainText(lost)
  const note='请确认杯口直径。'
  const current=await compose(page,note+'\n--- 日本語訳 ---\n日本語は社内だけ')
  await expect(current).toContainText(lost)
  await expect(current).not.toContainText('日本語は社内だけ')
  const [call]=await Promise.all([page.waitForRequest(req=>req.method()==='POST'&&
    req.url().includes('/deals/'+deal)&&!!req.postData()?.includes(note)),confirm(page)])
  const request=call.postData()?.match(/"requestId":"([a-f0-9-]{36})"/)?.[1]
  expect(request).toBeTruthy()
  await expect.poll(async()=>(await status()).map(r=>r.status),{timeout:24000}).toEqual(['accepted','accepted','unknown'])
  await expect(panel(page)).toContainText('再送を止めています')
  const records=await sentTo(lost)
  expect(records).toHaveLength(1)
  const captured=await (await fetch(mailpit+'/api/v1/message/'+records[0].ID)).json()
  expect(captured.Text).toContain(note)
  expect(JSON.stringify([captured.Text,captured.Subject])).not.toMatch(/日本語は社内だけ|外部に出さない顧客名/)
  const item=(await review()).rows.find((r:{dealId:string})=>r.dealId===deal)
  expect(item).toMatchObject({kind:'talk',talkFactory:factory,status:'unknown'})
  expect(JSON.stringify(item)).not.toContain(lost)
  await page.setViewportSize({width:360,height:800})
  await page.goto('/analytics/operations/delivery?filter=unknown')
  const target=page.getByRole('list',{name:'照合する送付記録'}).getByRole('listitem').filter({hasText:code})
  await target.getByRole('link').press('Enter')
  await expect(page.locator('.work-side > header > strong')).toHaveText('案件管理')
  await expect(panel(page).getByRole('button',{name:'工場',exact:true})).toHaveAttribute('aria-pressed','true')
  await expect(panel(page)).toContainText('再送を止めています')
  await panel(page).getByRole('textbox',{name:'本文',exact:true}).fill('请确认')
  const check=panel(page).getByRole('button',{name:'送付履歴を再確認',exact:true})
  const endpoint='**/rest/v1/rpc/phase1_talk_status'
  await page.route(endpoint,route=>route.abort(),{times:1})
  await check.press('Enter')
  await expect(panel(page)).toContainText('送付履歴を確認できませんでした')
  await expect(panel(page).getByRole('button',{name:'メールで送る'})).toBeDisabled()
  const response=page.waitForResponse(r=>r.url().endsWith('/rpc/phase1_talk_status')&&r.request().method()==='POST')
  await check.press('Enter')
  expect((await response).status()).toBe(200)
  await expect(panel(page)).not.toContainText('送付履歴を確認できませんでした')
  await expect(check).toBeEnabled()
  await expect(thread.getByText('BAO → 顧客 ・ メール受付済み',{exact:false})).toHaveCount(2)
  await expect(thread).not.toContainText('BAO → 工場')
  await expect(panel(page).getByRole('button',{name:'メールで送る'})).toBeDisabled()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({caret:'initial',path:testInfo.outputPath('talk-unknown.png')})
  expect(await sentTo(lost)).toHaveLength(1)
  expect(await messages()).toHaveLength(2)
  expect(await ok(customer.from('phase1_talk_receipts').select('*').eq('deal_id',deal))).toEqual([])
  expect((await customer.rpc('phase1_talk_status',{p_deal:deal})).error).toBeTruthy()
  expect((await staff.rpc('phase1_finish_talk_mail',{p_request:uuid(),p_receipt:uuid(),p_state:'accepted',p_provider:'pretend'})).error).toBeTruthy()
  // In this disposable fixture Mailpit's stored ID and the exact request
  // key supply delayed proof. Customer and staff sessions cannot supply it.
  const uncertain=(await status())[2]
  const proof={p_request:request,p_receipt:uncertain.id,p_state:'accepted',p_provider:records[0].ID}
  expect((await staff.rpc('phase1_finish_talk_mail',proof)).error).toBeTruthy()
  const confirmedAtFactory=await ok(admin.rpc('phase1_finish_talk_mail',proof))
  expect(confirmedAtFactory).toMatchObject({state:'accepted'})
  expect(await ok(admin.rpc('phase1_finish_talk_mail',proof))).toEqual(confirmedAtFactory)
  expect((await status())[2]).toMatchObject({status:'accepted',first_unknown_at:uncertain.first_unknown_at})
  expect(uncertain.first_unknown_at).toBeTruthy()
  expect(await messages()).toHaveLength(3)
  expect((await review()).rows.find((r:{dealId:string})=>r.dealId===deal)).toBeUndefined()
  await page.goto(path)
  const receipt=thread.getByRole('listitem').filter({hasText:'BAO → 工場'})
  await expect(receipt).toHaveCount(1)
  await expect(receipt).toContainText('包材試験工場')
  await expect(receipt).toContainText(note)
  await expect(receipt.getByText('日本語は社内だけ',{exact:true})).toBeHidden()
  await receipt.locator('summary').press('Enter')
  await expect(receipt.getByText('日本語は社内だけ',{exact:true})).toBeVisible()
  expect(await sentTo(lost)).toHaveLength(1)
  await page.screenshot({caret:'initial',path:testInfo.outputPath('talk-reviewed.png')})

  // A separate task is opened after the earlier mail. A chat arriving
  // between reviewing the draft and confirming it must prevent the claim.
  const active=uuid(),checkAction='再校正の日付を確認'
  await ok(staff.rpc('phase1_handoff_apply',{p_deal_id:deal,p_request_id:active,p_input:{
    kind:'add',subject:'deal',subjectId:deal,party:'client',ownerId:null,action:checkAction,importance:'critical',
    dueAt:new Date(Date.now()+86400000).toISOString(),dependsOn:null,
  }}))
  expect((await pending(active)).reason).toBe('initial')
  // Follow the result as soon as the server markup is interactive, before
  // waiting for the sidebar to mount. It must always describe the new case.
  for(let pass=0;pass<3;pass++){
    await page.goto(pendingPath,{waitUntil:'domcontentloaded'})
    await openEntry(checkAction).press('Enter')
    await expect(handoff.getByLabel('確認する連絡')).toHaveValue(active)
    await expect(page.locator('.work-side > header > strong')).toHaveText('案件管理')
    await expect(page.locator('.work-rail a[href="/deals"]')).toHaveAttribute('aria-current','page')
  }
  await handoff.getByLabel('上の宛先が今回の連絡先です').check()
  await handoff.getByLabel('別の手段でも未連絡です').check()
  await handoff.getByRole('button',{name:'トークで文案を編集する'}).press('Enter')
  await expect(editor).toHaveValue(/現在の状況/)
  await compose(page,'日付をご確認ください。')
  const room=await ok(staff.rpc('open_case_chat',{p_deal:deal,p_role:'client',p_peer:company}))
  await ok(customer.rpc('send_case_chat',{p_room:room,p_content:'個別回答は第一希望の日付です。',p_request_id:uuid()}))
  const unread=async()=> (await ok(staff.rpc('list_case_chats',{p_deal:deal}))).find((r:{id:string})=>r.id===room).unread
  expect(await unread()).toBe(1)
  await confirm(page)
  await expect(panel(page)).toContainText('引き継ぎや連絡記録が変わりました')
  await expect(editor).toHaveValue('日付をご確認ください。')
  expect(await sentTo(incoming)).toHaveLength(2)
  expect((await pending(active)).reason).toBe('activity')
  await editor.fill('')
  await page.goto(pendingPath)
  await page.getByRole('button',{name:/^連絡あり [0-9]+件/}).press('Enter')
  await expect(entry(checkAction)).toContainText('トークや個別チャットで回答を照合')
  await expect(page.locator('body')).not.toContainText('個別回答は第一希望')
  await openEntry(checkAction).press('Enter')
  await expect(handoff.getByLabel('確認する連絡')).toHaveValue(active)
  await expect(handoff).toContainText('初回の連絡を保留 ・ 依頼後に個別チャットの記録があります')
  await expect(handoff.getByRole('link',{name:/回答待ちの一覧に戻る/})).toHaveAttribute('href',pendingPath)
  await expect(handoff.getByLabel('上の宛先が今回の連絡先です')).toHaveCount(0)
  expect(await unread()).toBe(1)
  await page.screenshot({caret:'initial',path:testInfo.outputPath('followup-chat.png')})
  await page.goto('/deals/'+deal+'?replyTask='+uuid()+'#handoff-'+deal)
  await expect(handoff.getByText(/指定の依頼は変更/)).toBeVisible()
  await expect(handoff.getByLabel('確認する連絡')).toHaveValue('')
  expect(await unread()).toBe(1)

  const incomingId=uuid()
  await ok(admin.from('deal_communications').insert({id:incomingId,deal_id:deal,author_role:'client',
    channel:'email',subject:'口径の確認',body:'90mmです。',is_read:false,needs_followup:true}))
  await page.goto(path)
  await expect(panel(page).getByRole('button',{name:'要確認 1件'})).toBeEnabled()
  await panel(page).getByRole('button',{name:'要確認 1件'}).press('Enter')
  await expect(panel(page).getByRole('button',{name:'すべて表示',exact:true})).toHaveAttribute('aria-pressed','true')
  await expect(thread).toContainText('90mmです。')
  await expect(thread).not.toContainText('BAO → 工場')
  await thread.getByRole('button',{name:'既読にする'}).press('Enter')
  const reading=page.getByRole('dialog',{name:'既読の確認'})
  await reading.getByRole('button',{name:'この連絡を既読にする'}).press('Enter')
  await expect(reading).toBeHidden()
  await expect(thread.getByRole('button',{name:'既読にする'})).toHaveCount(0)
  await expect(thread.getByRole('button',{name:'要確認を解除'})).toBeVisible()
  expect(await ok(staff.from('deal_communications').select('is_read,needs_followup').eq('id',incomingId).single()))
    .toEqual({is_read:true,needs_followup:true})
  const tasks=(await ok(staff.rpc('phase1_handoff_details',{p_deal_id:deal,p_audience:'staff',p_before:null}))).tasks
  expect(tasks.find((t:{id:string})=>t.id===task)).toMatchObject({id:task,noticeStatus:'accepted',respondedAt:null,closedAt:null})
  expect(tasks.find((t:{id:string})=>t.id===active)).toMatchObject({id:active,noticeStatus:'draft',respondedAt:null,closedAt:null})
  expect(await sentTo(incoming)).toHaveLength(2)
  expect(await sentTo(lost)).toHaveLength(1)
  verifyRender()
})
