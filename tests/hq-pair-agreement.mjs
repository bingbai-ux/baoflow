// Used only by the generated, isolated branches of #9's cup journey.
// No mail transport, administrative client, table writes or skipped stages.
import {isDeepStrictEqual as same} from 'node:util'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'

function check(ok,stage){
  if(!ok)throw Error('HQ pair: '+stage)
}
async function read(request,stage){
  // Do not include database errors, request contents or link credentials in test output.
  const response=await Promise.resolve(request).catch(()=>null)
  check(response && !response.error && response.data!=null,stage)
  return response.data
}

async function checkFixture(staff,client,external,company,dealId,supplier,finance){
  const {url:local}=checkedTarget(process.env)
  check(local==='http://127.0.0.1:56081' && process.env.BAO_TEST_BUILT==='1' &&
    process.env.BAO_TEST_REVIEW==='fixture' && process.env.BAO_TEST_STACK==='isolated' &&
    /^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'') &&
    process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200' &&
    process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs'),'isolated runner required')
  for(const db of [staff,client,external]){
    check(db.supabaseUrl===local || db.supabaseUrl===local+'/','local database required')
  }
  check((await read(external.auth.getSession(),'anonymous link client')).session===null,'anonymous session required')
  async function actor(db,role){
    const {user}=await read(db.auth.getUser(),'local actor')
    check(/^cup-[a-f0-9-]{36}@example\.test$/.test(user?.email),'synthetic user required')
    const profile=await read(db.from('profiles').select('id,role,client_id').eq('id',user.id).single(),'local role')
    check(profile.role===role && profile.client_id===(role==='client'?company:null),'fixture membership')
    return user.id
  }
  check(typeof finance==='boolean','explicit operator role')
  const seller=await actor(staff,finance?'admin':'sales')
  check(await actor(client,'client')!==seller,'distinct participants')
  const d=await read(staff.from('deals').select('client_id,sales_user_id,archived_at,contact_id,deal_name,deal_code')
    .eq('id',dealId).single(),'case')
  check(d.client_id===company && d.sales_user_id===seller && d.archived_at===null,'assigned current case')
  const buyer=await read(staff.from('clients').select('company_name,email').eq('id',company).single(),'customer')
  const factory=await read(staff.from('factories').select('factory_name,basic_info_completed,contact_email')
    .eq('id',supplier).single(),'factory')
  check(buyer.company_name==='合成カフェ '+company.slice(0,6) && buyer.email==='cup-'+company+'@example.test' &&
    factory.factory_name==='合成製造所 0' && factory.contact_email==='cup-'+supplier+'@example.test' &&
    factory.basic_info_completed===true,'synthetic parties')
  return d
}

async function checkEmpty(staff,dealId){
  for(const table of ['deal_products','price_offers','order_agreements','client_document_packets','factory_purchase_orders']){
    check((await read(staff.from(table).select('id').eq('deal_id',dealId).limit(1),'empty case read')).length===0,
      'new case required')
  }
}

function checkTemplates(cup,issuer){
  check(cup?.specification?.template==='cup' && cup.specification.drawing===null && cup.category_l1==='紙カップ' &&
    !cup.product_id && !cup.variant_id && cup.food_inspection_required===true && cup.sample_required===false &&
    issuer?.name==='試験用発行元' && issuer.email==='sales@example.test' && issuer.registration_number==='T0000000000000',
    'original synthetic templates')
}

const scope='指定納品先までの送料を含む',schedule='校正承認後に製造、納期を双方で合意'

// The same signed-in customer must have a real choice between two live
// quotations. The earlier link reply creates a quotation, not an invoice.
export async function prepareOtherQuote({staff,client,external,supplier,company,dealId,cup,issuer,sellerId,date,uuid}){
  const original=await checkFixture(staff,client,external,company,dealId,supplier,false)
  checkTemplates(cup,issuer)
  check(original.deal_name==='コーヒースタンド 紙カップ' && original.deal_code && original.contact_id &&
    sellerId && cup.specification.fields?.capacity===350 && cup.capacity_text==='350ml','original cup case')
  const contact=await read(staff.from('client_contacts').select('name,email,is_primary')
    .eq('client_id',company).eq('id',original.contact_id).single(),'original contact')
  check(contact.is_primary===true && contact.name==='カップ係' && contact.email==='cup-'+company+'@example.test',
    'original recipient')
  const seller=await read(staff.from('issuer_companies')
    .select('name,postal_code,address,phone,email,registration_number,bank_name,branch_name,account_type,account_number,account_holder')
    .eq('id',sellerId).is('archived_at',null).single(),'existing issuer')
  check(same(seller,issuer),'same synthetic issuer')
  const signed=await read(staff.from('order_agreements')
    .select('id,created_by,contact_email,revision:snapshot->>revision,issuer:snapshot->issuer,terms:snapshot->payment_conditions')
    .eq('deal_id',dealId).eq('status','agreed').single(),'original agreement')
  check(signed.created_by===original.sales_user_id && signed.contact_email===contact.email &&
    signed.issuer?.id===sellerId && signed.revision,'original agreement owner')
  const {id:packetId,snapshot:s}=await read(client.from('client_document_packets').select('id,snapshot')
    .eq('client_id',company).eq('deal_id',dealId).eq('status','active').eq('document_type','quotation')
    .is('approval_packet_id',null).single(),'original quotation')
  const t=s.payment_conditions,line=s.lines[0]
  check(s.agreement_id===signed.id && s.revision===signed.revision && same(s.company,signed.issuer) &&
    s.deal_name===original.deal_name && s.customer_name==='合成カフェ '+company.slice(0,6) && s.number &&
    s.subtotal==='2533.00' && s.tax==='254.00' && s.total==='2787' && s.lines.length===1 &&
    line.quantity==='100' && line.quantity_unit==='個' && line.unit_jpy==='25.33' &&
    same(t,signed.terms) && t.mode==='half_prepaid' && t.upfront_jpy==='1394' && t.total_jpy===s.total &&
    t.shipment_required_jpy==='1394' && t.balance_due==='after_delivery' &&
    s.freight_scope===scope && s.schedule===schedule,'original terms and signed line')
  const pending=()=>read(client.rpc('phase1_customer_documents',{p_active_only:true})
    .select('id,deal_id,number,title,total,stage,document_type').eq('company_id',company),'customer queue')
  const isOriginal=row=>row.id===packetId && row.deal_id===dealId && row.number===s.number &&
    row.title===original.deal_name && row.total===s.total && row.document_type==='quotation' && row.stage==='reply'
  const before=await pending()
  check(before.length===1 && isOriginal(before[0]),'unanswered original only')
  const name='スタンド別館 紙カップ'
  const matches=()=>read(staff.from('deals').select('id').eq('client_id',company).eq('deal_name',name),'second case')
  check((await matches()).length===0,'second case already exists')
  const created=await read(staff.rpc('create_project_v1',{p_request_id:uuid(),
    p_payload:{client_id:company,contact_id:original.contact_id,deal_name:name}}),'create second case')
  const other=created.dealId
  check(created.success && other && other!==dealId && created.dealCode && created.dealCode!==original.deal_code &&
    same(await matches(),[{id:other}]),'one distinct case')
  const current=await checkFixture(staff,client,external,company,other,supplier,false)
  check(current.sales_user_id===original.sales_user_id && current.contact_id===original.contact_id &&
    current.deal_name===name && current.deal_code===created.dealCode,'second assignment and recipient')
  const result=await issueQuotation({staff,client,external,supplier,company,dealId:other,cup,issuer,date,uuid},
    {sellerId,original:s})
  const after=await pending()
  check(after.length===2 && isOriginal(after[1]) && after[0].id===result.quotation &&
    after[0].id!==packetId && after[0].deal_id===other && after[0].document_type==='quotation' &&
    after[0].title===name && after[0].total===s.total && after[0].stage==='reply' &&
    after[0].number && after[0].number!==s.number,'second quotation first, both unanswered')
  return {dealId:other,packetId:result.quotation,number:after[0].number}
}

async function issueQuotation({staff,client,external,supplier,company,dealId,cup,issuer,date,uuid,assignedAdmin},other){
  await checkEmpty(staff,dealId)
  const capacities=other?[350]:[350,400]
  const count=capacities.length
  const deal={p_deal_id:dealId}
  const call=(db,method,args)=>read(db.rpc(method,args),method)
  const orders=[]
  for(const capacity of capacities){
    const specification=structuredClone(cup.specification)
    specification.fields={...specification.fields,capacity,packing:'20個箱入り'}
    const r=await call(staff,'phase1_save_product',{p_request_id:uuid(),p_payload:{
      ...cup,deal_id:dealId,capacity_text:capacity+'ml',shipping_arranger:'partner',quantity_unit:'個',quantities:[100],specification}})
    check(r.success && r.productId && r.variantId && r.spec_revision &&
      !orders.some(o=>o.productId===r.productId || o.variantId===r.variantId),'distinct products')
    const v=await read(staff.from('deal_product_variants').select('product_id,spec_revision,specification,quantity_unit')
      .eq('id',r.variantId).single(),'saved specification')
    check(v.product_id===r.productId && v.spec_revision===r.spec_revision && v.quantity_unit==='個' &&
      same(v.specification,specification),'saved size and packing')
    orders.push({productId:r.productId,variantId:r.variantId,specRevision:r.spec_revision})
  }
  const cups=await read(staff.from('deal_products').select('id,shipping_arranger').eq('deal_id',dealId),'product records')
  check(cups.length===count && orders.every(o=>cups.some(p=>p.id===o.productId && p.shipping_arranger==='partner')),
    'partner transport for each product')
  const state=await call(staff,'phase1_confirmation_state',deal)
  check(state.revision && state.reviewKey && !state.latestId && state.items.length===count && orders.every(o=>
    state.items.some(i=>i.variant_id===o.variantId && i.spec_revision===o.specRevision && i.quantity_unit==='個' &&
      same(i.quantities,[100]) && i.food_inspection_required===true && i.diagram===null)),'current specifications')
  const invitation=await call(staff,'phase1_customer_request',{...deal,p_request_id:uuid(),p_review_key:state.reviewKey,p_basis:null})
  async function reply(method,document,args={}){
    check(document.token && document.contactEmail==='cup-'+company+'@example.test','synthetic recipient')
    const result=await call(external,method,{p_token:document.token,...args})
    check(result.success===true && result.already===false,method)
  }
  await reply('confirm_customer_confirmation',invitation)
  const current=await call(staff,'phase1_confirmation_state',deal)
  check(current.current && current.revision===state.revision && current.latestId===invitation.id,'confirmed revision')

  const selection=orders.map(o=>({product_id:o.productId,variant_id:o.variantId,quantities:[100]}))
  const rfq={...deal,p_selection:selection,p_factory_ids:[supplier]}
  const preview=await call(staff,'phase1_preview_rfq',rfq)
  const issued=await call(staff,'phase1_create_rfq',{...rfq,p_request_id:uuid(),p_expected:preview})
  check(issued.invitations.length===1 && issued.invitations[0].factoryId===supplier,'one supplier')
  const p_token=issued.invitations[0].formToken
  const form=await call(external,'phase1_rfq_context',{p_token})
  check(form.stale===false && form.products.length===count && orders.every(o=>form.products.some(p=>p.id===o.productId &&
    p.variants.length===1 && p.variants[0].id===o.variantId && p.variants[0].spec_revision===o.specRevision &&
    p.variants[0].quantity_unit==='個' && same(p.variants[0].requested_quantities,[100]) &&
    p.variants[0].supply_terms_required===true)),'factory request revisions')
  const supply_terms={incoterm:'FCA',named_place:'合成工場A・出荷口',valid_until:date(30)}
  const products=orders.map(o=>({product_id:o.productId,variant_id:o.variantId,spec_revision:o.specRevision,
    quantity:100,quantity_unit:'個',supply_terms,unit_price_usd:0.1,moq:100,pcs_per_carton:20,
    carton_w_cm:30,carton_h_cm:30,carton_d_cm:30,gross_weight_kg:10,production_lead_days:20}))
  check((await call(external,'ext_submit_rfq',{p_token,p_payload:{products}})).success,'factory response')
  const answers=()=>read(staff.from('deal_quotes')
    .select('id,factory_id,variant_id,spec_revision,quantity_unit,quantity,factory_unit_price_usd,factory_response,status,selling_price_jpy,total_billing_jpy,total_billing_tax_jpy')
    .eq('deal_id',dealId).eq('source_type','rfq_response'),'quote records')
  const quotes=await answers()
  check(quotes.length===count,'supplier lines')
  for(const [i,o] of orders.entries()){
    const q=quotes.find(q=>q.variant_id===o.variantId)
    check(q?.id && q.spec_revision===o.specRevision && q.factory_id===supplier && q.quantity_unit==='個' &&
      q.quantity===100 && q.factory_unit_price_usd===0.1 && same(q.factory_response.line,products[i]),'saved factory response')
    o.quoteId=q.id
  }
  const prices=await call(staff,'save_offer_prices_v1',{...deal,p_payload:{exchange_rate:150,tax_rate:10,
    lines:orders.map(o=>({quote_id:o.quoteId,factory_unit_price_usd:0.1,fees_usd:2,freight_usd:1,selling_price_jpy:25.33}))}})
  check(prices.success && prices.saved===count,'saved prices')

  // Each adopted line has a legacy gross of 2,787. The invoice rounds once
  // across both lines: 5,066 + 507, not 2,787 + 2,787.
  const [subtotalJpy,taxJpy,totalJpy]=other?[2533,254,2787]:[5066,507,5573]
  async function issue(p_kind,values){
    const input={...deal,p_kind,p_input:{...values,p_mail_ready:false}}
    const review=await call(staff,'phase1_document_review',input)
    check(review.reviewKey && !review.latestId && review.contactEmail==='cup-'+company+'@example.test' &&
      (p_kind!=='agreement' || review.total===totalJpy),'first document review')
    return call(staff,'phase1_issue_reviewed_document',{...input,p_review_key:review.reviewKey})
  }
  const offer=await issue('offer',{})
  const choices=Object.fromEntries(orders.map(o=>[o.productId,o.quoteId]))
  await reply('decide_price_offer',offer,{p_decision:'approve',p_choices:choices})
  const picked=await read(staff.from('price_offers').select('id,round,status,choices').eq('deal_id',dealId).single(),'offer')
  check(picked.id===offer.id && picked.round===1 && picked.status==='approved' &&
    same([...picked.choices].sort(),Object.values(choices).sort()),'all products approved')
  const adopted=await answers()
  check(adopted.length===count && orders.every(o=>adopted.some(q=>q.id===o.quoteId && q.variant_id===o.variantId &&
    q.spec_revision===o.specRevision && q.status==='approved' && q.selling_price_jpy===25.33 &&
    q.total_billing_jpy===2533 && q.total_billing_tax_jpy===2787)),'approved prices and line rounding')

  // The two independent synthetic issuers share one disposable database.
  // Keep their company names distinct, as required by the existing registry.
  const seller=other?{id:other.sellerId}:await call(staff,'save_issuer_company',{p_payload:assignedAdmin?
    {...issuer,name:'試験用発行元・合成経理',registration_number:'T0000000000001'}:issuer})
  const [mode,balance,upfront]=other?['half_prepaid','after_delivery','1394']:['full_prepaid','before_shipment',String(totalJpy)]
  const contract=await issue('agreement',{p_issue_date:date(),p_due_date:date(30),p_issuer_id:seller.id,
    p_mode:mode,p_balance:balance,p_scope:scope,p_schedule:schedule})
  await reply('agree_order_agreement',contract)
  const agreement=await read(staff.from('order_agreements')
    .select('id,seq,status,revision:snapshot->>revision,terms:snapshot->payment_conditions,lines:snapshot->lines,subtotal:snapshot->subtotal_jpy,tax:snapshot->tax_jpy,total:snapshot->total_jpy')
    .eq('deal_id',dealId).single(),'agreement')
  const {id:agreementId,terms}=agreement
  check(agreementId===contract.id && agreement.seq===1 && agreement.status==='agreed' && agreement.revision===state.revision &&
    agreement.subtotal===subtotalJpy && agreement.tax===taxJpy && agreement.total===totalJpy &&
    terms.mode===mode && terms.balance_due===balance && terms.upfront_jpy===upfront &&
    terms.shipment_required_jpy===upfront && terms.total_jpy===String(totalJpy) &&
    agreement.lines.length===count && orders.every(o=>agreement.lines.some(l=>l.quote_id===o.quoteId &&
      l.quantity===100 && l.quantity_unit==='個' && l.unit_jpy===25.33 && l.net_jpy===2533)),'first agreed bill')
  async function packet(type,approval){
    const row=await read(client.from('client_document_packets')
      .select('id,status,approval_packet_id,agreement:snapshot->>agreement_id,revision:snapshot->>revision,terms:snapshot->payment_conditions,lines:snapshot->lines,subtotal:snapshot->>subtotal,tax:snapshot->>tax,total:snapshot->>total,issuer:snapshot->company,scope:snapshot->>freight_scope,schedule:snapshot->>schedule')
      .eq('deal_id',dealId).eq('client_id',company).eq('document_type',type).single(),type)
    check(row.status==='active' && row.approval_packet_id===approval && row.agreement===agreementId &&
      row.revision===state.revision && same(row.terms,terms),'customer '+type+' version')
    // The sum of decimal(15,2) line prices and its tax preserve their
    // scale in JSON text. The once-rounded grand total is whole yen.
    check(row.subtotal===subtotalJpy.toFixed(2) && row.tax===taxJpy.toFixed(2) &&
      row.total===String(totalJpy),'customer '+type+' amounts')
    check(row.lines.length===count &&
      orders.every(o=>row.lines.some(l=>l.quote_id===o.quoteId && l.variant_id===o.variantId &&
        l.quantity==='100' && l.quantity_unit==='個' && l.unit_jpy==='25.33' && l.net==='2533.00' &&
        l.gross==='2787.00')),'customer '+type+' signed lines')
    if(other)check(row.revision!==other.original.revision && row.agreement!==other.original.agreement_id &&
      row.lines[0].quote_id!==other.original.lines[0].quote_id && row.lines[0].variant_id!==other.original.lines[0].variant_id &&
      same(row.issuer,other.original.company) && same(terms,other.original.payment_conditions) &&
      row.scope===scope && row.schedule===schedule,'distinct signed quote with identical terms')
    return row.id
  }
  const quotation=await packet('quotation',null)
  return {agreementId,subtotalJpy,taxJpy,totalJpy,orders,call,packet,quotation,state,supply_terms}
}

export async function preparePair({staff,client,external,supplier,company,dealId,cup,issuer,date,uuid,finance:assignedAdmin=false}){
  await checkFixture(staff,client,external,company,dealId,supplier,assignedAdmin)
  checkTemplates(cup,issuer)
  const {agreementId,subtotalJpy,taxJpy,totalJpy,orders,call,packet,quotation,state,supply_terms}=
    await issueQuotation({staff,client,external,supplier,company,dealId,cup,issuer,date,uuid,assignedAdmin})
  const finance=(db,p_operation,p_input)=>call(db,'client_finance_command',{p_request_id:uuid(),p_operation,p_input})
  await finance(client,'respond_quote',{packet_id:quotation,decision:'approved',note:'合計と全額前払い・送料を確認'})
  const invoice=await packet('invoice',quotation)
  const inv={packet_id:invoice}
  const report=await finance(client,'report_payment',{...inv,amount_jpy:totalJpy,paid_on:date(),reference:'TEST-'+uuid()})
  check(report.report_id && report.status==='pending' && report.payment_confirmed===false,'unconfirmed report')
  const receipt=await finance(staff,'confirm_receipt',{...inv,report_id:report.report_id,amount_jpy:totalJpy,
    received_on:date(),bank_reference:'TEST-'+uuid(),bank_confirmed:true})
  check(receipt.receipt_id && receipt.paid_in_full===true && receipt.confirmed_jpy===totalJpy,'full receipt')
  const paid=await read(staff.from('client_payment_receipts').select('id,report_id,amount_jpy')
    .eq('packet_id',invoice).single(),'payment record')
  check(paid.id===receipt.receipt_id && paid.report_id===report.report_id && Number(paid.amount_jpy)===totalJpy,
    'one full payment linked to report')
  await finance(staff,'advance_paid',inv)
  const documents=await read(client.rpc('phase1_customer_documents',{p_active_only:true})
    .select('id,stage,total').eq('company_id',company).eq('deal_id',dealId),'settlement readback')
  check(documents.length===2 && documents.every(d=>d.total===String(totalJpy)) &&
    documents.some(d=>d.id===quotation && d.stage==='approved') && documents.some(d=>d.id===invoice && d.stage==='settled'),
    'customer approval and settlement')

  const evaluation={kind:'cup',decision:'approved',reviewed_on:date(),valid_through:date(30),equipment:'SYNTH-PRESS',
    checks:'SYNTH-TEST',capacity:'1200',unit:'個',evidence:'INTERNAL-ASSESSMENT',action:'SYNTH-PASS'}
  check(await call(staff,'phase1_record_factory_review',{p_factory:supplier,p_id:uuid(),p_revision:0,p_review:evaluation})===1,
    'first cup assessment')
  for(const o of orders){
    const result=await call(staff,'create_factory_order_atomic',{p_factory_id:supplier,p_quote_id:o.quoteId,
      p_order_no:'TEST-'+uuid().slice(0,15)})
    check(result.orderId && !orders.some(item=>item.orderId===result.orderId),'distinct purchase orders')
    o.orderId=result.orderId
  }
  const saved=await read(staff.from('factory_purchase_orders').select('id,source_quote_id,factory_id,status,quantity,unit_price_usd,snapshot')
    .eq('deal_id',dealId),'purchase order records')
  check(saved.length===2,'two purchase orders')
  for(const o of orders){
    const po=saved.find(p=>p.id===o.orderId)
    const s=po?.snapshot
    check(po?.source_quote_id===o.quoteId && po.factory_id===supplier && po.status==='ordered' &&
      po.quantity===100 && po.unit_price_usd===0.1 && s.variant_id===o.variantId && s.spec_revision===o.specRevision &&
      s.agreement_revision===state.revision && s.quantity_unit==='個' && s.quantity===100 && s.unit_price_usd===0.1 &&
      s.food_inspection_required===true && s.sample_required===false && s.diagram===null && same(s.supply_terms,supply_terms) &&
      s.specification.fields.packing==='20個箱入り' && s.pcs_per_carton===20 && s.gross_weight_kg===10 &&
      s.carton_width_cm===30 && s.carton_height_cm===30 && s.carton_depth_cm===30,'order matches approved cup')
  }
  const confirmed=orders.map(({productId,variantId,specRevision,quoteId,orderId})=>{
    check([productId,variantId,specRevision,quoteId,orderId].every(v=>typeof v==='string'&&v.length>0),
      'complete purchase order identity')
    return {productId,variantId,specRevision,quoteId,orderId}
  })
  return {agreementId,subtotalJpy,taxJpy,totalJpy,orders:confirmed}
}
