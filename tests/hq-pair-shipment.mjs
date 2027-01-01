// Two approved products on one synthetic case. Use #9's authenticated writers,
// including the existing delivery-note preview and loopback-only capture.
import {createHash} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {expect} from '@playwright/test'
import {createClient} from '@supabase/supabase-js'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {localRole} from './local/local-session.ts'
import {shipmentTimestamp} from './local/production-dates.ts'
import {segments} from '../src/lib/fulfillment/model.ts'

const app='http://127.0.0.1:3200'
const synthetic=value=>typeof value==='string' && /^[^@\s,;<>]+@example\.test$/.test(value)
const id=value=>typeof value==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
function check(ok,stage){
  if(!ok)throw Error('HQ pair shipment: '+stage)
}
async function read(request,stage){
  const {data,error}=await request
  check(!error && data!=null,stage)
  return data
}
export function isolated(){
  const env=process.env,{url,mailpit}=checkedTarget(env)
  check(env.BAO_TEST_STACK==='isolated' && env.BAO_TEST_BUILT==='1' && env.BAO_TEST_REVIEW==='fixture' &&
    /^bao-check-[a-f0-9]{12}$/.test(env.BAO_TEST_PROJECT) && env.NEXT_PUBLIC_APP_URL===app &&
    url==='http://127.0.0.1:56081' && mailpit==='http://127.0.0.1:56084' &&
    env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs'),'isolated runner and local capture required')
  return {url,mailpit}
}
async function signedIn(db){
  const {session}=await read(db.auth.getSession(),'session')
  const {user}=await read(db.auth.getUser(),'signed-in account')
  check(user && session?.user.id===user.id && synthetic(user.email) && user.email===session.user.email,
    'synthetic account required')
  return session
}

async function carriers(admin,url,uuid,date){
  const operators={},legs={}
  for(const part of segments){
    const partner=uuid(),email='shipment-'+part+'-'+uuid()+'@example.test',password=uuid()+uuid()
    const {error}=await admin.from('logistics_partners').insert({
      id:partner,partner_kind:'shipping',company_name:'Synthetic '+part+' '+partner.slice(0,6),is_active:true})
    check(!error,'synthetic partner')
    const {user}=await read(admin.auth.admin.createUser({email,password,email_confirm:true}),'create synthetic carrier')
    check(user?.email===email && id(user.id),'new carrier account')
    const assigned=await read(admin.from('profiles').update({role:'logistics',logistics_partner_id:partner,
      display_name:'Synthetic '+part}).eq('id',user.id).select('id').single(),'assign synthetic carrier')
    check(assigned.id===user.id,'carrier assignment')
    const db=createClient(url,process.env.LOCAL_SUPABASE_ANON_KEY,{auth:{persistSession:false,autoRefreshToken:false}})
    await read(db.auth.signInWithPassword({email,password}),'carrier login')
    check((await signedIn(db)).user.id===user.id,'assigned carrier')
    operators[part]=db
    legs[part]={actor_id:user.id,partner_id:partner,due_on:date(3),expires_at:date(7)+'T23:59:59+09:00'}
  }
  return {operators,legs}
}

// Only in the --business fixture, after checking both logins and orders.
// #9 records the case promise. It does not set a carrier ETA for either PO.
async function caseSchedule({staff,client,deal,dealId,orders,plans,issued,date,uuid}){
  isolated()
  const {readPurchaseSchedule}=await import('../src/lib/product/shipment.ts')
  const current=await read(staff.rpc('phase1_handoff_details',
    {p_deal_id:dealId,p_audience:'staff',p_before:null}),'initial dates')
  check(current.audience==='staff' && !current.readonly && !current.summary.actualOn &&
    !current.summary.agreedOn && !current.summary.proposedOn && !current.summary.etaOn,'fresh case dates')
  const apply=async(db,input)=>{
    const key=uuid()
    const result=await read(db.rpc('phase1_handoff_apply',
      {p_deal_id:dealId,p_request_id:key,p_input:input}),'synthetic case '+input.kind)
    check(result.ok===true && result.replayed===false,'one dated event')
    return key
  }
  const submit=(kind,day,dateId)=>apply(staff,{kind,day,dateId,from:null,basis:'schedule',
    reason:'合成 納期の確認',evidence:'Synthetic case schedule',share:true,nextAt:new Date(Date.now()+86400000).toISOString()})
  const accept=(day,dateId)=>apply(client,{kind:'accept',day,dateId,confirmed:true,reason:''})
  const first=date(30),revised=date(32),estimate=date(31)
  const proposal=await submit('propose',first,current.dateId)
  const original=await accept(first,proposal)
  const forecast=await submit('forecast',estimate,original)
  const change=await submit('propose',revised,forecast)
  const selection=order=>({id:dealId,order})
  // A case forecast is available but neither plan has left the factory.
  const before=await readPurchaseSchedule(staff,selection(orders[0].orderId))
  check(before.state==='read' && before.schedule.etaOn===estimate && before.dates?.state==='held' &&
    before.dates.expectedDeliveryOn===null && before.dates.deliveredOn===null && before.dates.acceptedOn===null,
  'missing calendar and no delivery yet')
  check((await readPurchaseSchedule(client,selection(orders[0].orderId))).state==='held' &&
    (await readPurchaseSchedule(staff,selection(plans[0].plan.id))).state==='held','wrong role or plan as order')

  // Freeze separate synthetic timetables and carrier notices before any
  // dispatch. Their links come from the staff records, never lookup inputs.
  const {supplyToday}=await import('../src/lib/process/supply-terms.ts')
  const {addDays}=await import('../src/lib/process/delivery.ts')
  const {sales_user_id:actorId,client_id:companyId}=deal
  const ids=orders.map(o=>o.orderId)
  const [agreement,quotes,starts,terms,summaries]=await Promise.all([
    read(staff.from('order_agreements').select('id,seq,revision:snapshot->>revision')
      .eq('deal_id',dealId).eq('status','agreed').single(),'agreed case edition'),
    read(staff.from('deal_quotes').select('id,price_revision,invitation:factory_response->>invitation_id')
      .eq('deal_id',dealId).eq('status','approved').in('id',orders.map(o=>o.quoteId)),'approved quote editions'),
    read(staff.from('factory_production_starts').select('order_id,terms_id').in('order_id',ids),'started terms'),
    read(staff.from('factory_final_terms').select('id,order_id,version').in('order_id',ids),'terms versions'),
    read(staff.rpc('phase1_handoff_summaries',{p_deal_ids:[dealId]}),'shipping edition'),
  ])
  const summary=summaries[dealId],asOf=supplyToday(),on=n=>addDays(asOf,n)
  const sources=new Map()
  const timetableFor=async({actorId:actor,key})=>{
    const record=sources.get(key.purchase.orderId)?.timetable
    return actor===actorId && record && same(record.key,key)?structuredClone(record):null
  }
  for(const [index,{orderId,quoteId,specRevision,variantId}] of orders.entries()){
    const po=issued.find(o=>o.id===orderId),{plan}=plans[index]
    const quote=quotes.find(q=>q.id===quoteId),start=starts.find(s=>s.order_id===orderId)
    const term=terms.find(t=>t.order_id===orderId && t.id===start?.terms_id)
    check(summary && quote && term && po.snapshot.agreement_revision===agreement.revision &&
      plans[index].orderId===orderId && plan.food?.inspection_required && plan.food.filing_required,
    'independent order, trip and required food checks')
    const purchase={dealId,companyId,orderId,factoryId:po.factory_id,quoteId,specRevision,variantId,
      agreementRevision:agreement.revision,quantity:po.quantity,unit:po.snapshot.quantity_unit}
    const route={kind:'direct',id:plan.id,quantity:plan.quantity,clearanceId:plan.clearance_id,revision:plan.revision}
    const key={purchase,agreementId:agreement.id,seq:agreement.seq,priceRevision:quote.price_revision,
      revision:{invitationId:quote.invitation,dateId:change},termsId:term.id,termsVersion:term.version,
      updatedAt:summary.updatedAt,shippingUpdatedAt:summary.shippingUpdatedAt??null,asOf,
      plans:[{id:plan.id,lotId:plan.lot_id,quantity:plan.quantity,method:plan.method,pickupOn:plan.pickup_on,
        clearanceId:plan.clearance_id,revision:plan.revision}]}
    const departure={cutoff:on(1),leaves:on(2+index),arrives:on(5+index)}
    const calendar={verifiedOn:asOf,departures:[departure],food:'required',filing:'required',
      precheck:on(1),papers:on(2),filed:on(2),inspection:on(4),factoryDays:'',factoryClosures:[],
      closures:[],clearance:'1',domestic:'1'}
    const timetable={key,version:1,status:'approved',trips:[{planId:plan.id,calendar}]}
    // These are estimates only. No import permit, handover or freight bill
    // is created from a report (or from the two equal order quantities).
    const notice={purchase,route,id:uuid(),revision:2,status:'approved',etaOn:on(12+index),
      transit:{actorId,planId:plan.id,verifiedOn:asOf,japanExpectedOn:on(7+index),
        customsExpectedFrom:on(8+index),customsExpectedBy:on(10+index)},
      rate:null,measured:null,handover:null,importerId:null,customs:null,billing:null}
    const manifest={...notice,sha256:createHash('sha256').update(JSON.stringify(notice)).digest('hex')}
    sources.set(orderId,{timetable,manifest})
    const scheduled=await readPurchaseSchedule(staff,selection(orderId),null,timetableFor)
    const trip=scheduled.dates?.plans[0]
    check(scheduled.state==='read' && scheduled.schedule.etaOn===estimate && trip?.planId===plan.id &&
      trip.basis.source==='calendar' && trip.internationalDepartureExpectedOn===departure.leaves &&
      trip.japanExpectedOn===departure.arrives && trip.factoryDispatchedOn===null && trip.internationalDepartedOn===null &&
      trip.japanArrivedOn===null && trip.customsClearedOn===null && trip.deliveryBy && !trip.deliveredOn && !trip.acceptedOn,
    'synthetic calendar for this order only, no actual movement')
  }
  const carrier=async request=>{
    const row=sources.get(request.purchase.orderId)
    return request.actorId===actorId && row?[structuredClone(row.manifest)]:null
  }
  async function moving(orderId,reportedOn){
    isolated()
    const {manifest}=sources.get(orderId)
    const result=await readPurchaseSchedule(staff,selection(orderId),carrier,timetableFor)
    const trip=result.dates?.plans[0]
    check(result.state==='read' && trip?.planId===manifest.route.id && trip.basis.source==='manifest' &&
      trip.factoryDispatchedOn===reportedOn && trip.internationalDepartedOn===reportedOn &&
      trip.internationalDepartureExpectedOn===null && trip.japanExpectedOn===manifest.transit.japanExpectedOn &&
      trip.customsExpectedBy===manifest.transit.customsExpectedBy && trip.japanArrivedOn===null &&
      trip.customsReportedOn===null && trip.customsClearedOn===null && result.dates.expectedDeliveryOn===manifest.etaOn &&
      result.dates.deliveredOn===null && result.dates.acceptedOn===null,'carrier notice after recorded departure only')
  }

  let changed=null
  async function verify(receivedOn,complete){
    isolated()
    check(complete===!!changed,'one partial review before full receipt')
    for(const [index,{orderId,quoteId,specRevision}] of orders.entries()){
      const {plan}=plans[index]
      const snapshot=issued.find(row=>row.id===orderId).snapshot
      const result=await readPurchaseSchedule(staff,selection(orderId),carrier,timetableFor)
      const {selected,dates,schedule}=result
      const record=dates?.orderVersion,history=dates?.caseDates
      const accepted=complete||index===0?receivedOn:null
      check(result.state==='read' && result.dispatch===false && result.changeAgreement===false &&
        selected?.orderId===orderId && selected.state==='held' && selected.originals.customs==='unverified' &&
        selected.originals.freight==='unverified','verified delivery cannot authorize dispatch or freight')
      check(dates?.state==='checked' && record?.orderId===orderId && record.quoteId===quoteId &&
        record.specRevision===specRevision && record.agreementRevision===snapshot.agreement_revision &&
        dates.quotedDays===snapshot.production_lead_days && dates.agreedDays===20 && dates.lots.length===1 &&
        dates.lots[0].lotId===plan.lot_id && dates.lots[0].acceptedOn===accepted,'same order, version and lot')
      check(dates.plans.length===1 && dates.plans[0].planId===plan.id && dates.plans[0].lotId===plan.lot_id &&
        dates.plans[0].factoryDispatchedOn===receivedOn && dates.plans[0].internationalDepartedOn===receivedOn &&
        dates.plans[0].japanExpectedOn===null && dates.plans[0].customsExpectedBy===null &&
        dates.plans[0].customsReportedOn===receivedOn && dates.plans[0].customsClearedOn===null &&
        dates.plans[0].japanArrivedOn===receivedOn && dates.plans[0].deliveredOn===receivedOn &&
        dates.plans[0].acceptedOn===accepted && dates.deliveredOn===receivedOn && dates.expectedDeliveryOn===null &&
        dates.acceptedOn===accepted && selected.acceptedOn===accepted,'carrier event and personal receipt per purchase')
      check(schedule.partial===!complete && schedule.acceptedOn===(complete?receivedOn:null) &&
        schedule.originalOn===first && schedule.agreedOn===(complete?revised:first) &&
        schedule.proposedOn===(complete?null:revised) && history?.original?.id===original &&
        history.original.proposalId===proposal && history.current?.id===(complete?changed:original) &&
        history.published?.id===forecast && history.latestProposal?.id===change &&
        history.latestProposal.state===(complete?'accept':'pending') && history.latestProposal.decisionId===changed,
      'case promise and revised proposal remain separate from both orders')
    }
    if(!complete)changed=await accept(revised,change)
    else console.log('PASS HQ schedules / two PO versions, separate delivery and acceptance, one revised case promise.')
  }
  return {moving,verify}
}

export async function deliverPair({admin,staff,client,factory,page,company,dealId,orders,media,uuid,date,afterFirst,
  warehouse=false,checkSchedule=false}){
  const {url,mailpit}=isolated()
  check(page.url()==='about:blank' || new URL(page.url()).origin===app,'local test browser')
  check(id(company) && id(dealId) && orders?.length===2 && typeof afterFirst==='function' &&
    typeof media==='function' && typeof date==='function' && typeof uuid==='function','two-order fixture')
  for(const key of ['orderId','quoteId','productId','variantId','specRevision']){
    const ids=orders.map(o=>o[key])
    check(ids.every(id) && new Set(ids).size===2,'distinct '+key)
  }
  for(const db of [admin,staff,client,factory])check(db.supabaseUrl.replace(/\/$/,'')===url,'local database')
  const sessions=new Map()
  for(const [name,db] of Object.entries({staff,client,factory}))sessions.set(name,await signedIn(db))
  check(new Set([...sessions.values()].map(s=>s.user.id)).size===3,'distinct synthetic accounts')
  const role=localRole(page,sessions)
  const deal=await read(staff.from('deals').select('client_id,sales_user_id').eq('id',dealId).single(),'case')
  check(deal.client_id===company && deal.sales_user_id===sessions.get('staff').user.id,'assigned sales and customer')
  const customer=await read(staff.from('clients').select('email').eq('id',company).single(),'company')
  check(synthetic(customer.email),'synthetic recipient')
  const buyer=await read(client.from('profiles').select('role,client_id').eq('id',sessions.get('client').user.id)
    .single(),'buyer account')
  check(buyer.role==='client' && buyer.client_id===company,'own customer profile')
  const issued=await read(staff.from('factory_purchase_orders').select('id,factory_id,source_quote_id,quantity,snapshot')
    .eq('deal_id',dealId).eq('status','ordered'),'both purchase orders')
  check(issued.length===2 && issued[0].factory_id===issued[1].factory_id,'one factory, two orders')
  const context=async(db,orderId,actor)=>{
    const view=await read(db.rpc('fulfillment_context_v1',{p_order_id:orderId}),'read '+actor+' order')
    check(view.actor===actor && view.order?.id===orderId && view.order.unit==='個','scoped '+actor+' order')
    return view.order
  }
  for(const {orderId,quoteId,productId,variantId,specRevision} of orders){
    const po=issued.find(o=>o.id===orderId)
    const variant=await read(staff.from('deal_product_variants').select('product_id,spec_revision')
      .eq('id',variantId).single(),'product version')
    check(po?.source_quote_id===quoteId && po.quantity===100 && po.snapshot.variant_id===variantId &&
      po.snapshot.spec_revision===specRevision && variant.product_id===productId && variant.spec_revision===specRevision &&
      po.snapshot.pcs_per_carton===20,'adopted quote, variant, revision and packing')
    const order=await context(staff,orderId,'staff')
    check(order.deal_id===dealId && order.spec_revision===specRevision && order.deal_status==='in_production' &&
      order.quantity===100 && order.production===true && order.inspection_required===true &&
      order.lots.length===0 && order.plans.length===0 && order.reserved===0,'unallocated started order')
    await context(factory,orderId,'factory')
  }

  await role('staff')
  check(typeof warehouse==='boolean' && typeof checkSchedule==='boolean' && !(warehouse&&checkSchedule),'explicit allocation route')
  const {operators,legs}=warehouse?{operators:{},legs:{}}:await carriers(admin,url,uuid,date)
  const plans=[]
  for(const {orderId,specRevision} of orders){
    const command=(db,op,input,key=uuid())=>read(db.rpc('fulfillment_command_v1',{
      p_request_id:key,p_order_id:orderId,p_operation:op,p_input:{
        confirmed:true,evidence:'Synthetic verified custody record',unit:'個',
        ...(db===staff?{spec_revision:specRevision}:{}),...input}
    }),'fulfillment '+op+(input.kind?' '+input.kind:''))
    const qc=(db,op,input,key=uuid())=>read(db.rpc('factory_qc_command',{
      p_request_id:key,p_order_id:orderId,p_operation:op,p_input:input
    }),'QC '+op)
    const upload=async(kind,bytes)=>{
      const aid=uuid(),movie=kind==='video',path=orderId+'/'+aid+(movie?'.mp4':'.png')
      const sha256=createHash('sha256').update(bytes).digest('hex')
      await read(factory.storage.from('factory-qc').upload(path,bytes,{
        contentType:movie?'video/mp4':'image/png',cacheControl:'0',upsert:false,metadata:{sha256}
      }),'synthetic QC asset')
      await qc(factory,'register_asset',{kind,object_path:path,sha256},aid)
      return aid
    }
    const proof=await media(page)
    const overall=await upload('overall_photo',Buffer.from(proof.images[0],'base64'))
    const packing=await upload('packing_photo',Buffer.from(proof.images[1],'base64'))
    const movie=await upload('video',Buffer.from(proof.video))
    const info=await read(factory.rpc('factory_qc_context',{p_order_id:orderId}),'factory QC date')
    const {submission_id}=await qc(factory,'submit_qc',{asset_ids:[overall,packing,movie],
      quantity:100,completed_on:info.today,note:'Synthetic cups',completion_confirmed:true})
    await qc(staff,'review_qc',{submission_id,decision:'approved',note:'Synthetic QC approved',evidence_checked:true})
    if(warehouse){
      const quality=await read(staff.rpc('factory_qc_context',{p_order_id:orderId}),'warehouse QC')
      check(quality.approved_quantity===100 && quality.reserved_quantity===0 && quality.ship_ready===true,
        'whole approved order is available for inbound')
      continue
    }
    const label_id=await upload('packing_photo',Buffer.from(proof.images[2],'base64'))
    const lot_id=uuid(),food_id=uuid()
    await command(staff,'lot',{submission_id,lot_code:'SYNTH-'+uuid(),quantity:100,expected_allocated:0},lot_id)
    await command(staff,'food',{expected_revision:0,approved:true,inspection_required:true,filing_required:true,
      certificate:'Synthetic food cert',manufacturer:'Synthetic manufacturer',material_scope:'Cup and coating',
      examiner:'Synthetic examiner'},food_id)
    const {plan_id}=await command(staff,'release',{expected_revision:0,submission_id,label_id,food_id,lot_id,
      method:'sea',pickup_on:date(),cartons:5,shipping_ref:'SYN-'+uuid(),quantity:100,expected_remaining:100,
      china_address:'Synthetic export depot',destination_address:'Synthetic domestic destination',
      recipient:'Synthetic domestic recipient',phone:'000-0000',instruction_ref:'Synthetic instructions',legs})
    const current=await context(staff,orderId,'staff'),[plan]=current.plans
    check(current.plans.length===1 && plan.id===plan_id && plan.quantity===100 && plan.cartons===5 &&
      plan.lot_id===lot_id && plan.dispatch_ready && plan.legs.length===4 && plan.accepted===0,
      'one cleared plan per order')
    // The client cannot see an order through fulfillment until a plan exists.
    const buyerOrder=await context(client,orderId,'client')
    check(buyerOrder.plans.length===1 && buyerOrder.plans[0].id===plan_id,'buyer sees own shipment')
    plans.push({orderId,plan,command})
  }

  if(warehouse)return {planIds:[],documents:[]}
  const schedule=checkSchedule?await caseSchedule({staff,client,deal,dealId,orders,plans,issued,date,uuid}):null
  const planIds=plans.map(({plan})=>plan.id)
  const rows=await read(staff.from('shipment_plans').select('id,created_at').eq('deal_id',dealId)
    .order('created_at',{ascending:false}),'shipment times')
  check(rows.length===2 && planIds[0]!==planIds[1] && rows.every(r=>planIds.includes(r.id)),'two separate plans')
  const stamp=await shipmentTimestamp(page,rows[0].created_at)
  const occurred_at=await page.evaluate(local=>new Date(local).toISOString(),stamp)
  const received_on=new Date(occurred_at).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'})
  for(const {plan,command} of plans){
    await command(factory,'report',{plan_id:plan.id,kind:'factory_dispatched',clearance_id:plan.clearance_id,
      occurred_at,source:'Synthetic dispatch',reference:'CN-'+uuid()})
  }
  // The case transition requires actual dispatch of BOTH orders.
  await plans[0].command(staff,'advance_shipped',{plan_id:planIds[0]})
  for(const {orderId,plan,command} of plans){
    for(const [segment,kind] of [['import','food_filed'],['export','china_received'],['export','export_cleared'],
      ['international','international_departed'],['international','japan_arrived'],['import','food_cleared'],
      ['import','import_permit'],['domestic','out_for_delivery'],['domestic','carrier_delivered']]){
      const leg=plan.legs.find(l=>l.segment===segment)
      check(leg?.live && !leg.revoked,'assigned '+segment+' leg')
      await command(operators[segment],'report',{plan_id:plan.id,leg_id:leg.id,kind,occurred_at,
        source:'Synthetic logistics proof',reference:'REF-'+uuid()})
      if(schedule && kind==='international_departed')await schedule.moving(orderId,received_on)
    }
  }

  const documents=[]
  for(const [index,{orderId,plan,command}] of plans.entries()){
    const plan_id=plan.id
    const inspection=await command(client,'inspect',{plan_id,received_on,accepted:100,defective:0,
      expected_accepted:0,expected_defective:0})
    check(inspection.fully_received && inspection.accepted===100,'buyer accepted this shipment')
    const {document_id}=await command(staff,'document',{plan_id})
    const doc=await read(staff.from('shipment_delivery_documents').select('id,snapshot')
      .eq('plan_id',plan_id).single(),'delivery document')
    const note=doc.snapshot
    check(doc.id===document_id && note.plan_id===plan_id && note.client_id===company &&
      note.shipping_ref===plan.shipping_ref && note.quantity===100 && note.quantity_unit==='個' &&
      note.received_on===received_on,'document for this plan only')
    documents.push(document_id)

    // Delivery completion requires both acceptance records. Only #9's reserved
    // send action may produce them, and only inside the existing Mailpit runner.
    isolated()
    await role('staff')
    const path='/deals/'+dealId+'/shipping?order='+orderId+'&plan='+plan_id
    await page.goto(app+path)
    const panel=page.getByRole('region',{name:'製造ロット・出荷・検収',exact:true})
    const pdfPath='/api/delivery-notes/'+document_id+'/pdf'
    await expect(panel.getByRole('link',{name:/納品書 DLV-/})).toHaveAttribute('href',pdfPath)
    await panel.getByRole('button',{name:'納品書の送付先と内容を確認'}).click()
    const preview=panel.locator('form').filter({hasText:'宛先と納品書を確認しました'})
    await expect(preview).toContainText('宛先　'+customer.email)
    const buyerPath='/portal/shipments/'+orderId+'?plan='+plan_id
    await expect(preview).toContainText(app+buyerPath)
    await preview.getByRole('checkbox',{name:'宛先と納品書を確認しました'}).check()
    isolated()
    check(new URL(page.url()).origin===app && synthetic(customer.email),'local preview only')
    await preview.getByRole('button',{name:'この宛先に納品書を送る'}).click()
    await expect(panel).toContainText('送付受付済みです。')
    const sent=await read(staff.from('shipment_mail_receipts').select('status,provider_id')
      .eq('event_key',plan_id+':delivery').single(),'local acceptance')
    check(sent.status==='accepted' && sent.provider_id,'accepted by local inbox')
    const response=await fetch(mailpit+'/api/v1/message/'+encodeURIComponent(sent.provider_id),{redirect:'error'})
    check(response.ok,'read local delivery')
    const capture=await response.json()
    check(capture.To?.length===1 && capture.To[0].Address===customer.email && capture.Text.includes(buyerPath) &&
      capture.Text.includes('100個') && capture.Attachments?.length===1,'local note, quantity and address')
    if(index===0){
      const [first,second]=await Promise.all(plans.map(p=>context(client,p.orderId,'client')))
      check(first.plans[0].accepted===100 && first.plans[0].document?.status==='accepted' &&
        second.plans[0].accepted===0 && !second.plans[0].document &&
        (await context(staff,orderId,'staff')).deal_status==='shipped','one receipt must not close both orders')
      await afterFirst()
      if(schedule)await schedule.verify(received_on,false)
    }
  }
  await plans[1].command(staff,'advance_delivered',{plan_id:planIds[1]})
  const receipts=await read(staff.from('shipment_customer_receipts').select('plan_id,quantity')
    .in('plan_id',planIds),'both receipts')
  check(receipts.length===2 && new Set(documents).size===2,'two receipts and documents')
  if(schedule)await schedule.verify(received_on,true)
  for(const [index,{orderId,plan}] of plans.entries()){
    const order=await context(staff,orderId,'staff')
    const buyerOrder=await context(client,orderId,'client')
    const [received]=buyerOrder.plans
    check(order.deal_status==='delivered' && buyerOrder.plans.length===1 && received.id===plan.id &&
      received.accepted===100 && received.open.length===0 && received.document?.id===documents[index] &&
      received.document.status==='accepted' && receipts.some(r=>r.plan_id===plan.id && r.quantity===100),
      'closed case and matching buyer receipt for each order')
  }
  return {planIds,documents}
}
