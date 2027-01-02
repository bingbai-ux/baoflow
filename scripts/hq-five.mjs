// Compose only the two disposable, pinned paper-cup exercises. No runtime
// code, session injection, product records or upstream fixtures are edited.
function replace(text,anchor,next){
  if(text.split(anchor).length!==2)throw Error('Review five-party anchor '+anchor.slice(0,50))
  return text.replace(anchor,()=>next)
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
    "  await role('staff')\n  await page.setViewportSize({width:390,height:844})\n  const openCase=measureTask(page,'staff-lead-to-project')")
  source=replace(source,'  expect(leadId).toBeTruthy()','  expect(leadId).toBeTruthy()\n  await openCase()')
  source=replace(source,'  const save=await ok(product(payload))','  const save=await registerFiveCup(page,staff,payload)')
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
    id=>ok(staff.from('client_payment_receipts').select('id,packet_id,report_id,amount_jpy,received_on').eq('report_id',id).single()))
  const report=await pay.report(1394)`)
  source=replace(source,"  await ok(finance(staff,'confirm_receipt',{...inv,report_id:report.report_id,amount_jpy:1394,received_on:date(),bank_reference:'TEST-'+uuid(),bank_confirmed:true}))",
    "  await pay.confirm(report.report_id)")
  return "import {factoryRfq} from '../hq-five-rfq'\nimport {registerFiveCup} from '../hq-five-item'\nimport {approveQuote} from '../hq-five-quote'\nimport {paymentFlow} from '../hq-five-payment'\nimport {approveFactoryProof,startFactoryProduction} from '../hq-five-proof'\nimport {fiveLogin,limitDesk} from '../hq-five-login'\nimport {observeDesk,measureTask} from '../hq-five-counts'\n"+source
}

export function cupForms(input,stock){
  let source=instrument(input)
  if(stock){
    source=replace(source,'  const {verifyOrderStock}=await import',`  const {fiveWarehouse}=await import('../hq-five-warehouse')
  const warehouse=await fiveWarehouse({admin,staff,company,dealId,orderId,page,access})
  const {verifyOrderStock}=await import`)
    source=replace(source,'    await verifyOrderStock({staff,','    await verifyOrderStock({warehouse,staff,')
  }else{
    // Start the lost-reply observation in a blank document, retaining
    // only the staff sign-in that just succeeded at the real entry.
    source=replace(source,"  const {openWithLostReply}=await",`  await expect(page).toHaveURL('http://127.0.0.1:3200/')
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

export function shippingForms(input){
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
  // Keep the original rejection and replay checks, and use the ordinary
  // assigned screen for each transfer of custody on the first consignment.
  flow=flow.replace(saved,(call,actor,kind)=>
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
