// Compose only the two disposable, pinned paper-cup exercises. No runtime
// code, session injection, product records or upstream fixtures are edited.
function replace(text,anchor,next){
  if(text.split(anchor).length!==2)throw Error('Review five-party anchor '+anchor.slice(0,50))
  return text.replace(anchor,()=>next)
}

// Use the same local capture-only settings as the document dialog. The
// untouched #9 exercise still races two requests. Here the second request
// must be rejected after the original was confirmed in the recipient inbox.
function issueForms(input){
  let source=replace(input,"  const request=await invite()",`  const receipts=fiveReceipts(page,staff,dealId,customerMail)
  const request=await receipts.request(read=>requestFiveSpec(page,dealId,customerMail,read))`)
  source=replace(source,"  await blocked(price(18),/原価/)\n  await ok(price(25.33))",`  await blocked(price(18),/原価/)
  await saveFirstPrice(page,staff,{dealId,supplier,quoteId:quote.id,productId:save.productId,variantId:save.variantId,
    revision:restored.spec_revision,invitationId:created.invitations[0].invitationId})`)
  source=replace(source,"p_kind:'offer',p_input:{p_mail_ready:false}","p_kind:'offer',p_input:{p_mail_ready:true}")
  source=replace(source,"p_schedule:'校正承認後に製造、納期を双方で合意',p_mail_ready:false",
    "p_schedule:'校正承認後に製造、納期を双方で合意',p_mail_ready:true")
  source=replace(source,`  const competing=await Promise.all([issueOffer(reviewed.reviewKey),issueOffer(reviewed.reviewKey)])
  expect(competing.filter(r=>!r.error)).toHaveLength(1)
  expect(competing.find(r=>r.error)?.error?.message).toMatch(/回答待ち/)
  const offer=competing.find(r=>r.data)?.data`,`  const offer=await receipts.offer(verify=>issueSalesOffer(page,dealId,customerMail,verify))
  await blocked(issueOffer(reviewed.reviewKey),/回答待ち/)`)
  source=replace(source,`  const issuedInvoices=await Promise.all([issueInvoice(),issueInvoice()])
  expect(issuedInvoices.filter(r=>!r.error)).toHaveLength(1)
  expect(issuedInvoices.find(r=>r.error)?.error?.message).toMatch(/回答待ち/)
  const contract=issuedInvoices.find(r=>r.data)?.data`,`  const contract=await receipts.contract(verify=>issueAgreement(page,dealId,customerMail,contractArgs,verify))
  await blocked(issueInvoice(),/回答待ち/)
  expect(await ok(staff.from('order_agreements').select('id').eq('deal_id',dealId))).toEqual([{id:contract.id}])`)
  return `import {fiveReceipts} from '../hq-five-receive'
import {requestFiveSpec} from '../hq-five-spec'
import {saveFirstPrice} from '../hq-five-price'
import {issueSalesOffer} from '../hq-five-offer'
import {issueAgreement,resumeAgreement} from '../hq-five-agreement'
`+source
}

// The split delivery is the unchanged case. Send a single specification
// request, and use that approved edition for the quote. The direct case
// retains the old invitation, mid-edit, attachment and contact/price fault
// checks on this same fixture. Neither path edits the original #9 exercise.
function productForms(input,stock){
  let source=replace(input,'  const save=await ok(product(payload))','  const save=await registerFiveCup(page,staff,payload)')
  source=replace(source,`  await view(detail+'?step=2')`,`  expect(['http://127.0.0.1:3200'+detail,'http://127.0.0.1:3200'+detail+'?step=2']).toContain(page.url())`)
  if(!stock){
    source=replace(source,`  const second=await ok(product({...changed,spec_revision:save.spec_revision,specification:{...payload.specification,fields:{...payload.specification.fields,rim:92}}}))`,
      '  const second=await editFiveCup(page,staff,payload,save,first.id,92)')
    source=replace(source,`  const restored=await ok(product({...changed,spec_revision:second.spec_revision}))`,
      '  const restored=await editFiveCup(page,staff,payload,second,first.id,90)')
    return source
  }
  source=replace(source,`  const first=await invite()
  const changed={...payload,product_id:save.productId,variant_id:save.variantId}
  const second=await ok(product({...changed,spec_revision:save.spec_revision,specification:{...payload.specification,fields:{...payload.specification.fields,rim:92}}}))
  await blocked(product({...changed,spec_revision:save.spec_revision}),/他の人が仕様を変更/)
  const restored=await ok(product({...changed,spec_revision:second.spec_revision}))
  expect(restored.spec_revision).not.toBe(save.spec_revision)`,'  const restored=save')
  source=replace(source,`  await blocked(confirm(first.token),/変更|変わり|期限切れ|取り消し|最新/)`,'  expect((await state()).latestId).toBeNull()')
  source=replace(source,`  expect((await fileRequest(page,diagram.id,first.token)).status()).toBe(403)`,`  const invitations=()=>ok(staff.from('customer_confirmations').select('id').eq('deal_id',dealId))
  expect(await invitations()).toEqual([{id:request.id}])`)
  source=replace(source,`  await originalRecovery(diagram.id,bytes,await page.screenshot({caret:'initial',clip:{x:0,y:0,width:26,height:24}}),
    ()=>blocked(confirm(request.token),/図面の原本/))`,'  expect((await state()).latestId).toBe(request.id)')
  source=replace(source,`  await ok(admin.from('client_contacts').update({email:'changed@example.test'}).eq('id',contactId))
  await blocked(issueOffer(firstLook.reviewKey),/履歴が変わりました/)
  await ok(admin.from('client_contacts').update({email:customerMail}).eq('id',contactId))
  await ok(price(25.35))
  await blocked(issueOffer(firstLook.reviewKey),/履歴が変わりました/)
  await ok(price(25.33))`,`  expect(await invitations()).toEqual([{id:request.id}])
  expect(await state()).toMatchObject({current:true,stale:false,latestId:request.id})`)
  return source
}

function instrument(input){
  let source=replace(input,'  const role=localRole(page,sessions)',`  const access=fiveLogin(page)
  const {role}=access
  await observeDesk(page)`)
  source=replace(source,"  await context.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())",
    "  await limitDesk(context)")
  source=replace(source,'    sessions.set(name,login.data.session)',`    sessions.set(name,login.data.session)
    if(name!=='colleague')access.remember(name,email,password)`)
  source=replace(source,'  test.setTimeout(300000)','  test.setTimeout(480000)')
  source=replace(source,"  await btn('この版を承認').click()",`  const signProof=measureTask(page,'client-approve-v2')
  await btn('この版を承認').click()`)
  source=replace(source,"  await image('cup-signed-mobile')","  await signProof()\n  await image('cup-signed-mobile')")
  source=replace(source,"  await ok(answer(factory,finalProof.id,'approve',revisedSha))",
    '  await approveFactoryProof(page,orderId,finalProof.id,revisedSha)')
  source=replace(source,'  await ok(start())','  await startFactoryProduction(page,orderId,days.start)')
  source=replace(source,"  await role('staff')\n  await page.setViewportSize({width:390,height:844})",
    "  await role('staff')\n  await page.setViewportSize({width:390,height:844})\n  await openFiveIntake(page,staff)\n  const openCase=measureTask(page,'staff-lead-to-project')")
  source=replace(source,'  expect(leadId).toBeTruthy()','  expect(leadId).toBeTruthy()\n  await openCase()')
  source=replace(source,"  const created=await ok(staff.rpc('phase1_create_rfq',{...args,p_request_id:uuid(),p_expected:preview}))",
    "  const created=await factoryRfq(page,role,preview,()=>ok(factory.rpc('portal_factory_rfqs')))")
  source=replace(source,"  await ok(external.rpc('ext_submit_rfq',{p_token:token,p_payload:{products:[response]}}))",
    '  await created.answer(form,response)')
  source=replace(source,"  await ok(finance(client,'respond_quote',approved))",`  const createdInvoice=await approveQuote(page,approved,
    {company,dealId,actorId:sessions.get('client')?.user.id,offerId:offer.id,agreementId:contract.id,
      revision:contract.snapshot.revision,quoteId:quote.id},
    ()=>ok(client.from('client_document_packets').select('id,deal_id,client_id,document_type,status,approval_packet_id,snapshot').eq('deal_id',dealId)),
    ()=>ok(staff.from('client_document_responses').select('packet_id,created_by,decision,note').eq('packet_id',signed.id)))`)
  source=replace(source,"  const invoice=await packet('invoice')","  const invoice=await packet('invoice')\n  expect(invoice.id).toBe(createdInvoice)")
  source=replace(source,"  const report=await ok(finance(client,'report_payment',{...inv,amount_jpy:1394,paid_on:date(),reference:'TEST-'+uuid()}))",`  const pay=paymentFlow(page,role,dealId,invoice.id,
    ()=>ok(client.rpc('client_finance_context',{p_packet_id:invoice.id})),
    id=>ok(staff.from('client_payment_receipts').select('id,packet_id,report_id,amount_jpy,received_on,confirmed_by').eq('report_id',id).single()),staff)
  const report=await pay.report(1394)`)
  source=replace(source,"  await ok(finance(staff,'confirm_receipt',{...inv,report_id:report.report_id,amount_jpy:1394,received_on:date(),bank_reference:'TEST-'+uuid(),bank_confirmed:true}))",
    "  await pay.confirm(report.report_id)")
  source=replace(source,"  await ok(finance(staff,'advance_paid',inv))","  await pay.advance()")
  return "import {factoryRfq} from '../hq-five-rfq'\nimport {openFiveIntake,registerFiveCup,editFiveCup} from '../hq-five-item'\nimport {approveQuote} from '../hq-five-quote'\nimport {paymentFlow} from '../hq-five-payment'\nimport {approveFactoryProof,startFactoryProduction} from '../hq-five-proof'\nimport {fiveLogin,limitDesk} from '../hq-five-login'\nimport {observeDesk,measureTask} from '../hq-five-counts'\n"+source
}

// Open only links that were read back from the disposable recipient inbox.
// All of the original document, rendering and no-referrer checks remain.
function connectReplyPages(input){
  let source=replace(input,"  const guest=await browser.newContext({viewport:{width:360,height:800},baseURL:'http://127.0.0.1:3200'})",
    "  const guest=await browser.newContext({viewport:{width:360,height:800},serviceWorkers:'block',baseURL:'http://127.0.0.1:3200'})")
  source=replace(source,"  await guest.route('**/*',r=>['127.0.0.1','localhost'].includes(new URL(r.request().url()).hostname)?r.continue():r.abort())",
    '  await limitDesk(guest)')
  source=replace(source,"  const buyerPage=await guest.newPage()\n  const buyerCheck=watchRendering(buyerPage)",`  let buyerPage!:Page
  const buyerChecks:Array<()=>void>=[]
  const buyerCheck=()=>{for(const check of buyerChecks)check()}`)
  source=replace(source,"  buyerPage.on('request',r=>","  guest.on('request',r=>")
  source=replace(source,'  const reply=async(path:string,token:string,button:string,expected:string)=>{',
    "  const reply=async(path:'confirm'|'offer'|'invoice',token:string,button:string,expected:string)=>{")
  source=replace(source,"    await buyerPage.goto('/external/'+path+'/'+token)",`    const received=await receipts.openBuyer(guest,path,token)
    buyerPage=received.next
    buyerChecks.push(received.check)`)
  source=replace(source,'    await buyerPage.screenshot({path:testInfo.outputPath(\'buyer-\'+path+\'.png\'),animations:\'disabled\'})',
    `    await buyerPage.screenshot({path:testInfo.outputPath('buyer-'+path+'.png'),animations:'disabled'})
    buyerCheck()`)
  source=replace(source,"()=>ok(factory.rpc('portal_factory_rfqs')))",
    "()=>ok(factory.rpc('portal_factory_rfqs')),await receipts.afterReply('confirm'))")
  source=replace(source,"  const contract=await receipts.contract(verify=>issueAgreement(page,dealId,customerMail,contractArgs,verify))",
    `  const fromOffer=await receipts.afterReply('offer')
  const contract=await receipts.contract(verify=>issueAgreement(fromOffer.next,dealId,customerMail,contractArgs,verify))
  fromOffer.check()
  await fromOffer.next.close()`)
  source=replace(source,"  await guest.close()",
    `  await guest.close()
  const fromAgreement=await receipts.afterReply('invoice')
  expect(contract.snapshot.settlement).toBe('portal')
  await resumeAgreement(fromAgreement.next,dealId,contract.snapshot.invoice_number)
  fromAgreement.check()
  await fromAgreement.next.close()
  console.log('PASS HQ original inbox / 3 issued, 3 customer answers, 3 staff returns through captured links')`)
  return source
}

export function cupForms(input,stock){
  let source=connectReplyPages(issueForms(instrument(productForms(input,stock))))
  if(stock){
    source=replace(source,'  const {verifyOrderStock}=await import',`  const {fiveWarehouse}=await import('../hq-five-warehouse')
  const warehouse=await fiveWarehouse({admin,staff,company,dealId,orderId,page,access})
  const {verifyOrderStock}=await import`)
    source=replace(source,'    await verifyOrderStock({staff,','    await verifyOrderStock({warehouse,staff,')
  }else{
    // Start the lost-reply observation in a blank document, retaining
    // only the staff sign-in that just succeeded at the real entry.
    source=replace(source,"  const {openWithLostReply}=await",`  await expect(page).toHaveURL('http://127.0.0.1:3200/leads')
  await page.goto('about:blank')
  const {openWithLostReply}=await`)
    source=replace(source,"  const last=await ok(finance(client,'report_payment',{...inv,amount_jpy:1393,paid_on:date(),reference:'TEST-'+uuid()}))",
      '  const last=await pay.report(1393)')
    source=replace(source,"  const final=await ok(finance(staff,'confirm_receipt',{...inv,report_id:last.report_id,amount_jpy:1393,received_on:date(),bank_reference:'TEST-'+uuid(),bank_confirmed:true}))",
      '  const final=await pay.confirm(last.report_id)')
    source=replace(source,"from './phase1-fulfillment-flow'","from './hq-five-fulfillment'")
    source=replace(source,"      await localRole(review,new Map([['client',data.session]]))('client')",
      "      await access.role('client',review)")
    source=replace(source,"      await localRole(review,sessions)('staff')","      await access.role('staff',review)")
    for(const guard of ["new URL(r.request().url()).hostname==='127.0.0.1'",
      "['http://127.0.0.1:3200','http://127.0.0.1:56081'].includes(new URL(r.request().url()).origin)"])
      source=replace(source,"await authContext.route('**/*',r=>"+guard+"?r.continue():r.abort())",
        "await limitDesk(authContext)")
  }
  if(/localRole\s*\(|addCookies\(/.test(source))throw Error('Expected the existing login form for every page')
  return source
}

export function shippingForms(input,all=false){
  if(typeof all!=='boolean'||all&&(!input.includes('release(20,60)')||!input.includes('[20,20,20]')||
    !input.includes('cartons:1,shipping_ref')||input.includes('release(60,60)')))
    throw Error('Expected three assigned twenty-unit shipments for split delivery')
  let flow=replace(input,"import { localRole } from './local-session'",`import {fiveLogin} from '../hq-five-login'
import {measureTask} from '../hq-five-counts'
import {qualityFlow} from '../hq-five-quality'
import {recordShipment} from '../hq-five-shipment'`)
  flow=replace(flow,'  const role=localRole(page,sessions)','  const {role,remember}=fiveLogin(page)')
  flow=replace(flow,'    sessions.set(part,auth.data.session)',`    sessions.set(part,auth.data.session)
    remember(part,email,password)`)
  flow=replace(flow,`  const qcInfo=await checked(factory.rpc('factory_qc_context',{p_order_id:orderId}))
  const submission=await checked(qc(factory,'submit_qc',{
    asset_ids:[overall,packed,video],quantity:100,completed_on:qcInfo.today,note:'Synthetic production',completion_confirmed:true,
  }))`,`  const quality=qualityFlow(page,role,orderId,deal,[overall,packed,video],
    ()=>checked(factory.rpc('factory_qc_context',{p_order_id:orderId})))
  const submission=await quality.submit()`)
  flow=replace(flow,"  await checked(qc(staff,'review_qc',review))","  await quality.approve(review)")
  // Exactly one carton for twenty units on this order.
  if(flow.includes("release(60,60)"))
    flow=replace(flow,'cartons:2,shipping_ref','cartons:quantity/20,shipping_ref')
  const saved=/^    await checked\(event\(p,'([a-z]+)','([a-z_]+)'\)\)$/gm
  const expected=['import.food_filed','export.china_received','export.export_cleared',
    'international.international_departed','international.japan_arrived','import.food_cleared','import.import_permit',
    'domestic.out_for_delivery','domestic.carrier_delivered']
  if([...flow.matchAll(saved)].map(([,role,kind])=>role+'.'+kind).join()!==expected.join())
    throw Error('Review shipment responsibilities')
  // Only replace successful reports. Keep every rejection and replay check.
  // Staff reread the exact event across all three plans without exposing
  // any private proof or another carrier's assignment in the browser.
  if(all){
    const loop='  for (const [index,p] of planned.entries()) {'
    flow=replace(flow,loop,loop+`
    const assigned=(part:Segment,kind:string)=>recordShipment(page,role,orderId,p,part,kind,occurred_at,{
      index,planned,actorId:sessions.get(part)?.user.id,
      records:()=>checked(staff.from('fulfillment_reports')
        .select('id,plan_id,leg_id,created_by,kind,occurred_at,reference,source,evidence').in('plan_id',planIds).eq('kind',kind)),
    })`)
  }
  flow=flow.replace(saved,(call,actor,kind)=>all?
    "    await assigned('"+actor+"','"+kind+"')":
    "    if(index===0)await recordShipment(page,role,orderId,p,'"+actor+"','"+kind+"',occurred_at)\n    else "+call.trim())
  if(flow.includes("const customerView=page.getByRole")){
    flow=replace(flow,"      await next.press('Enter')",`      const inspectFirst=measureTask(page,'client-inspect-first')
      await next.press('Enter')`)
    flow=replace(flow,'      const held=(await context(client))',`      await inspectFirst()
      const held=(await context(client))`)
  }
  if(/localRole\s*\(|addCookies\(/.test(flow))throw Error('Expected the logistics login form')
  return flow
}
