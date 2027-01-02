import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { createClient } from '@supabase/supabase-js'
import { emptyBasket, finishHeldReview, heldReview, portalCart, readBasket, repeatSelection, saveBasket } from '../src/lib/commerce/cart-store'
import { confirmCheckout, putLine, reviewCart, selectionKey, selectLine, stableStamp } from '../src/lib/commerce/checkout'
import { bindIssuedCustomerReorder, readCustomerReorderReceipt,
  type CustomerReorderAdapter, type CustomerReorderTransact } from '../src/lib/commerce/customer-reorder'
import { beginDelivery, currentInvoice, readCustomerDocumentHistory, readCustomerDocumentTotals,
  readCustomerInspection, readDeliveredSource, readPartialDelivery } from '../src/lib/commerce/delivered-source'
import { reviewFingerprint, type CheckedDraft } from '../src/lib/commerce/draft'
import type { HistoryTransaction, IssuedReceipt } from '../src/lib/commerce/history'
import { buyerSessionSql, createBuyerTransactions } from '../src/lib/commerce/buyer-session'
import { bindPortalReorder, createPortalReorderAction } from '../src/lib/commerce/portal-reorder'
import { createPortalIssuer, type PortalIssuerSource } from '../src/lib/commerce/portal-issuer'
import { createPricedPortalIssuer, type PortalPricingRecords } from '../src/lib/commerce/portal-pricing'
import { createOwnerPortalAction, createPortalOwnerSource, portalBuyerSql, portalOrderSql,
  type PortalOwnerSource, type PortalPublications, type PortalPublicationRecords } from '../src/lib/commerce/portal-originals'
import { readCustomerInstalments, type InvoiceInstalmentRecords, type InvoiceInstalments,
  type PublishedInstalmentOffer } from '../src/lib/commerce/instalments'
import { readInvoiceInstalments, readPaymentInstalments, readIssuedInstalments, readPortalInstalments, type IssuedInstalmentSources, type PortalInstalmentSources } from '../src/lib/commerce/portal-instalments'
import type { ReorderPort } from '../src/lib/commerce/reorder'
import { sampleChoices, sampleShop } from './fixtures/commerce'
import { caseId, caseTransaction, prepareCase } from './fixtures/commerce-db'
import { buyer, carton, factoryPacking, order100, paperCup, priceBook } from './fixtures/standard-cup'

const id=(n:number)=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0')
const actor=id(1),company=id(2),deal=id(3),order=id(4),quote=id(5),invoice=id(6)
const account='phase1_customer_workspace',queue='phase1_shipping_queue'
const documents='phase1_customer_documents',packets='client_document_packets'
const terms={mode:'half_prepaid',balance_due:'after_delivery',upfront_jpy:'1394',
  shipment_required_jpy:'1394',total_jpy:'2787',rounding:'half_upfront_ceil_yen'}
const expected={state:'read',quantity:100,unit:'個',previousTotalJpy:2787,receivedCount:3,canReorder:false}

function packet(kind:'invoice'|'quotation'){
  const document_id=kind==='invoice'?id(15):id(16)
  return {id:kind==='invoice'?invoice:quote,document_id,client_id:company,deal_id:deal,document_type:kind,
    status:'active',approval_packet_id:kind==='invoice'?quote:null,snapshot:{
      document_id,type:kind,number:kind==='invoice'?'TEST-I1':'TEST-I1-Q',
      agreement_id:id(7),revision:id(8),company:{id:id(9)},payment_conditions:{...terms},
      subtotal:'2533.00',tax:'254.00',total:'2787',
      lines:[{name:'合成紙カップ',variant:'350ml',quote_id:id(10),variant_id:id(11),
        quantity:'100',quantity_unit:'個',unit_jpy:kind==='invoice'?'25.33':'25.3300',net:'2533.00',gross:'2787'}],
      banks:[{private:'not for history'}],notes:'private',token:'private'}}
}

function example(){
  const shipment={case_id:deal,id:order,actor:'client',item_name:'合成紙カップ 350ml',unit:'個',
    quantity:100,proof:null,plans:[30,30,40].map((quantity,i)=>({id:id(12+i),shipping_ref:'便'+i,
      updated:'2027-01-03T10:00:00Z',quantity,delivered:true,accepted:quantity,held:0,history:[],next:null,document:true}))}
  const day={desiredOn:null,firstForecastOn:null,originalOn:null,agreedOn:null,etaOn:null,etaFrom:null,
    actualOn:'2027-01-03',proposedOn:null,updatedAt:null,nextUpdateAt:null,risk:false,openCount:0,
    next:null,partial:false,planCount:3,receivedCount:3}
  return {login:actor as string|null,account:{section:'account',id:'account',company_id:company,ordinal:0,
    payload:{id:actor,profileId:actor,role:'client',company:'合成法人',dateMode:'inline',dates:{[deal]:day},
      orders:[shipment]}},case:{section:'deal',id:'deal:'+deal,company_id:company,ordinal:1,
      payload:{id:deal,simple_status:'delivered',document:{id:invoice,deal,stage:'settled'}}},
    orders:[structuredClone(shipment)],packets:[packet('invoice'),packet('quotation')],
    documents:['invoice','quotation'].map((kind,i)=>({id:i?quote:invoice,company_id:company,deal_id:deal,
      document_type:kind,number:i?'TEST-I1-Q':'TEST-I1',status:'active',stage:i?'approved':'settled',total:'2787'}))}
}
type Input=ReturnType<typeof example>
type Change=(x:Input)=>void
type Visit=(x:Input,table:string,number:number)=>void

// Exercise the installed PostgREST query builder. Authentication and every
// GET or read-only RPC are supplied by this in-memory transport.
function local(x:Input,visit?:Visit,missingCount?:string,payment?:()=>unknown){
  const calls:string[]=[]
  const touch=(name:string)=>{
    calls.push(name)
    visit?.(x,name,calls.filter(n=>n===name).length)
  }
  const fake:typeof fetch=async(input,init)=>{
    const url=new URL(String(input)),name=url.pathname.split('/').at(-1)!
    const params=url.searchParams
    touch(name)
    if(name==='client_finance_context'&&payment){
      assert.equal(init?.method,'POST')
      assert.deepEqual(JSON.parse(String(init.body)),{p_packet_id:invoice,p_token:null})
      return Response.json(payment())
    }
    assert.ok([account,documents,packets,queue].includes(name))
    assert.equal(init?.method,name===packets?'GET':'POST')
    let activeOnly=true
    if(name!==packets){
      const args=JSON.parse(String(init?.body))
      if(name===queue){
        assert.ok(x.account.payload.orders.some(o=>o.id===args.p_order_id))
        assert.deepEqual(args,{p_actor:'client',p_order_id:args.p_order_id})
        return Response.json(x.orders.filter(o=>o.id===args.p_order_id))
      }
      if(name===account)assert.deepEqual(args,{p_dates:true})
      else{
        assert.equal(typeof args.p_active_only,'boolean')
        activeOnly=args.p_active_only
        assert.deepEqual(args,{p_active_only:activeOnly})
      }
    }
    assert.match(new Headers(init?.headers).get('prefer')??'',/count=exact/)
    let rows:unknown[]=[x.account,x.case]
    if(name!==account){
      assert.equal(params.get('deal_id'),'eq.'+deal)
      assert.equal(params.get(name===packets?'client_id':'company_id'),'eq.'+company)
      assert.equal(params.get('limit'),'2')
      const fields=params.get('select')!
      assert.doesNotMatch(fields,/\*|bank|token|private|note|reference|factory|contact|email|cost|\bsnapshot(,|$)/)
      if(name===packets)assert.equal(params.get('status'),'eq.active')
      rows=(name===packets?x.packets:x.documents).filter(row=>!activeOnly || row.status==='active')
        .map(row=>Object.fromEntries(fields.split(',').map(field=>{
          const [key,path]=field.split(':')
          const value=(path??key).split(/->>?/).reduce<unknown>((value,part)=>
            (value as Record<string,unknown> | null)?.[part],row)
          return [key,value??null]
        })))
    }
    const count=rows.length
    return Response.json(rows.slice(0,Number(params.get('limit'))),{
      headers:{'content-range':'*/'+(missingCount===name?'*':count)}})
  }
  const client=createClient('https://example.invalid','synthetic',{global:{fetch:fake},
    auth:{autoRefreshToken:false,persistSession:false,detectSessionInUrl:false}})
  const db={rpc:client.rpc.bind(client),from:client.from.bind(client),
    auth:{getUser:async()=>{
      touch('user')
      return {data:{user:x.login?{id:x.login}:null},error:null}
    }}} as unknown as Parameters<typeof readDeliveredSource>[0]
  return {db,calls,read:(sourceId=deal)=>readDeliveredSource(db,sourceId)}
}

function multiCase(){
  const x=example()
  for(const p of x.packets){
    const s=p.snapshot
    s.lines.push({name:'合成ふた',variant:'小',quote_id:id(70),variant_id:id(71),quantity:'50',quantity_unit:'個',
      unit_jpy:'10.02',net:'501',gross:'552'})
    // 2,787 + 552 = 3,339. The signed invoice rounds once on 3,034.
    Object.assign(s,{subtotal:'3034',tax:'304',total:'3338'})
    Object.assign(s.payment_conditions,{upfront_jpy:'1669',shipment_required_jpy:'1669',total_jpy:s.total})
  }
  for(const d of x.documents)d.total='3338'
  const first=x.orders[0]
  const extra={...first,id:id(72),item_name:'合成ふた 小',quantity:50,
    plans:[{...first.plans[0],id:id(73),shipping_ref:'便4',quantity:50,accepted:50}]}
  x.orders.push(extra)
  x.account.payload.orders.push(structuredClone(extra))
  Object.assign(x.account.payload.dates[deal],{planCount:4,receivedCount:4})
  return x
}

function cupSizes(){
  const x=multiCase()
  // Two selected items can carry the same display name. The customer's
  // packet does not expose an internal product ID or all rejected options.
  for(const p of x.packets){
    const [cup,second]=p.snapshot.lines
    Object.assign(second,{name:cup.name,variant:'500ml'})
  }
  for(const order of [x.orders[1],x.account.payload.orders[1]])order.item_name='合成紙カップ 500ml'
  return x
}

test('複数明細 | 同名商品2規格を発行順で表示。発注との紐付け、単価や再注文情報は返さない',async()=>{
  const x=cupSizes()
  numberPair(x,'TEST-I2')
  x.account.payload.orders.reverse()
  const before=structuredClone(x)
  const {db,calls}=local(x)
  assert.deepEqual(await readCustomerDocumentHistory(db,deal),{
    state:'read',scope:'documents',lines:[
      {name:'合成紙カップ',variant:'350ml',quantity:100,unit:'個'},
      {name:'合成紙カップ',variant:'500ml',quantity:50,unit:'個'},
    ],subtotalJpy:3034,taxJpy:304,totalJpy:3338,canReorder:false,
  })
  for(const name of ['user',account,documents,packets])assert.equal(calls.filter(k=>k===name).length,2)
  assert.equal(calls.filter(k=>k===queue).length,4)
  assert.deepEqual(x,before)
  assert.deepEqual(await readDeliveredSource(db,deal),{state:'held'})
  assert.deepEqual(await readCustomerDocumentHistory(local(example()).db,deal),{state:'held'})
})

test('複数明細 | 規格名が両書類で同じように欠けても金額を返さない',async()=>{
  for(const variant of [null,'','   ']){
    const x=multiCase()
    for(const p of x.packets)Object.assign(p.snapshot.lines[1],{variant})
    assert.deepEqual(await readCustomerDocumentHistory(local(x).db,deal),{state:'held'})
    assert.deepEqual(await readCustomerDocumentTotals(local(x).db,deal),{state:'held'})
  }
})

test('複数明細 | 規格の区別不能、合意・発行版違い、一部の欠落や取消で全明細と合計を保留',async()=>{
  const changes:Change[]=[
    x=>x.packets.forEach(p=>p.snapshot.lines[1].variant=' ３５０ｍｌ '),
    x=>x.packets.forEach(p=>Reflect.deleteProperty(p.snapshot.lines[1],'quantity_unit')),
    x=>x.packets.forEach(p=>Object.assign(p.snapshot.lines[1],{status:'cancelled'})),
    x=>x.packets[1].snapshot.lines[1].variant='450ml',
    x=>x.packets[1].snapshot.agreement_id=id(85),x=>x.packets[0].snapshot.revision=id(86),
    x=>numberPair(x,'TEST-I2','TEST-I1-Q'),x=>x.packets[0].snapshot.lines.pop(),
    x=>x.account.payload.orders.pop(),x=>x.orders[1].plans[0].held=1,
  ]
  for(const change of changes){
    const x=cupSizes()
    change(x)
    assert.deepEqual(await readCustomerDocumentHistory(local(x).db,deal),{state:'held'},String(change))
    assert.deepEqual(await readCustomerDocumentTotals(local(x).db,deal),{state:'held'},String(change))
  }
})

test('複数明細 | 再読中の両規格名の同額差替え、2件目の取消、本人切替で履歴を渡さない',async()=>{
  for(const [table,read,change] of [
    [packets,2,x=>x.packets.forEach(p=>p.snapshot.lines[1].variant='450ml')],
    // #9's client queue omits a PO as soon as its status is no longer ordered.
    [queue,4,x=>x.orders.pop()],
    ['user',2,x=>x.login=id(84)],
  ] as [string,number,Change][]){
    let changed=false
    const {db}=local(cupSizes(),(x,name,n)=>{if(name===table&&n===read){change(x);changed=true}})
    assert.deepEqual(await readCustomerDocumentHistory(db,deal),{state:'held'})
    assert.equal(changed,true)
  }
})

test('2明細4便。行ごとの合算と1円異なる請求書の税・合計だけ読める。1明細の再注文には流さない',async()=>{
  const x=multiCase(),before=structuredClone(x)
  const {db,calls}=local(x)
  assert.deepEqual(await readCustomerDocumentTotals(db,deal),{
    state:'read',scope:'documents',subtotalJpy:3034,taxJpy:304,totalJpy:3338,canReorder:false})
  assert.equal(calls.filter(k=>k===queue).length,4)
  for(const name of ['user',account,documents,packets])assert.equal(calls.filter(k=>k===name).length,2)
  assert.deepEqual(await readDeliveredSource(db,deal),{state:'held'})
  assert.deepEqual(await readCustomerDocumentTotals(local(example()).db,deal),{state:'held'})
  assert.deepEqual(x,before)
})

test('複数明細の同額差替え・片側欠落・重複・税の誤集計・取消・再発行・検収保留を区別する',async()=>{
  const changes:Change[]=[
    x=>x.packets[1].snapshot.lines[1].quote_id=id(74),x=>x.packets[0].snapshot.lines[1].variant_id=id(75),
    x=>x.packets[0].snapshot.lines[1].name='差替え',x=>x.packets[1].snapshot.lines.pop(),
    x=>x.packets.forEach(p=>p.snapshot.lines[1].quote_id=id(10)),
    x=>x.packets.forEach(p=>p.snapshot.lines[1].variant_id=id(11)),
    x=>x.packets.forEach(p=>p.snapshot.lines[1].unit_jpy='10.01'),
    x=>x.packets.forEach(p=>p.snapshot.lines[1].gross='553'),
    x=>x.packets.forEach(p=>p.snapshot.tax='305'),
    x=>x.packets[1].snapshot.revision=id(76),x=>x.packets[1].status='cancelled',
    x=>x.packets[0].status='superseded',x=>x.packets[0].approval_packet_id=id(77),
    x=>Object.assign(x.packets[0].snapshot,{replaces_packet_id:id(78),reissue_kind:'terms_only'}),
    x=>Object.assign(x.packets[0].snapshot,{payment_origin_packet_ids:[id(78)]}),
    x=>Object.assign(x.packets[1].snapshot,{reprices_invoice_id:id(78),payment_carry_jpy:'0'}),
    x=>x.documents[1].stage='revision',x=>x.documents[0].stage='pending',x=>x.packets.pop(),
    x=>x.login=id(78),x=>x.documents[0].company_id=id(75),x=>x.packets[1].client_id=id(75),
    x=>x.orders[1].plans[0].accepted=49,x=>x.orders[1].case_id=id(79),x=>x.orders.pop(),
    x=>x.orders[1].quantity=51,x=>x.orders[1].plans[0].delivered=false,
    x=>x.account.payload.dates[deal].partial=true,
    x=>[x.orders[1],x.account.payload.orders[1]].forEach(o=>o.unit='巻'),
    x=>[x.orders[1],x.account.payload.orders[1]].forEach(o=>o.quantity=o.plans[0].accepted=o.plans[0].quantity=49),
  ]
  for(const change of changes){
    const x=multiCase()
    change(x)
    assert.deepEqual(await readCustomerDocumentTotals(local(x).db,deal),{state:'held'},String(change))
  }
})

function numberPair(x:Input,bill:string,offer=bill+'-Q'){
  x.documents[0].number=x.packets[0].snapshot.number=bill
  x.documents[1].number=x.packets[1].snapshot.number=offer
}

test('発行番号が欠けた場合や同額の別版を見積に流用した場合は金額を返さない',async()=>{
  const issued=multiCase()
  // An unsigned agreement can be withdrawn before the first shared pair.
  numberPair(issued,'TEST-I2')
  assert.deepEqual(await readCustomerDocumentTotals(local(issued).db,deal),{
    state:'read',scope:'documents',subtotalJpy:3034,taxJpy:304,totalJpy:3338,canReorder:false})
  const changes:Change[]=[
    x=>numberPair(x,'TEST-I2','TEST-I1-Q'),x=>numberPair(x,'TEST-I1','TEST-I1'),
    x=>numberPair(x,'TEST-I0'),x=>numberPair(x,'TEST-I'),x=>numberPair(x,''),
    x=>Reflect.deleteProperty(x.documents[0],'number'),x=>Reflect.deleteProperty(x.packets[1].snapshot,'number'),
    x=>x.documents[0].number='TEST-I2',x=>x.packets[1].snapshot.number='TEST-I2-Q',
    x=>x.packets[0].snapshot.document_id=x.packets[0].document_id=x.packets[1].document_id,
  ]
  for(const change of changes){
    const x=multiCase()
    change(x)
    assert.deepEqual(await readCustomerDocumentTotals(local(x).db,deal),{state:'held'},String(change))
  }
})

test('有効な2件の外に旧版が残る案件と照会途中の同額の改版は初版の金額を返さない',async()=>{
  for(const status of ['cancelled','superseded'])for(const index of [0,1]){
    const x=multiCase()
    numberPair(x,'TEST-I2')
    const old=multiCase()
    x.documents.push({...old.documents[index],id:id(91),status,stage:'history'})
    x.packets.push({...old.packets[index],id:id(91),status})
    assert.deepEqual(await readCustomerDocumentTotals(local(x).db,deal),{state:'held'},status+' '+index)
  }
  const {db,calls}=local(multiCase(),(s,name,n)=>{
    if(name===documents && n===2)numberPair(s,'TEST-I2')
  })
  assert.deepEqual(await readCustomerDocumentTotals(db,deal),{state:'held'})
  assert.equal(calls.filter(name=>name===documents).length,2)
})

test('複数明細の再読中に本人・同額の両版・2件目の受領が変われば初回の総額も返さない',async()=>{
  for(const [table,read,change] of [
    ['user',2,x=>x.login=id(78)],
    [account,2,x=>x.account.payload.role='sales'],
    [packets,2,x=>x.packets.forEach(p=>p.snapshot.revision=id(78))],
    [packets,2,x=>x.packets.forEach(p=>p.snapshot.lines[1].quote_id=id(78))],
    [queue,4,x=>x.orders[1].plans[0].accepted=0],
  ] as [string,number,Change][]){
    let changed=false
    const {db}=local(multiCase(),(x,name,n)=>{if(name===table && n===read){changed=true;change(x)}})
    assert.deepEqual(await readCustomerDocumentTotals(db,deal),{state:'held'})
    assert.equal(changed,true)
  }
  for(const table of [account,documents,packets])
    assert.deepEqual(await readCustomerDocumentTotals(local(multiCase(),undefined,table).db,deal),{state:'held'})
})

function splitDelivery(){
  const x=example()
  x.case.payload.simple_status='in_production'
  x.case.payload.document.stage=x.documents[0].stage='invoice'
  Object.assign(x.account.payload.dates[deal],{partial:true,actualOn:null})
  for(const o of [x.account.payload.orders[0],x.orders[0]])
    for(const plan of o.plans)Object.assign(plan,{quantity:20,accepted:20,document:false})
  return x
}

function inspectedCup(stage='invoice'){
  const x=example()
  x.case.payload.document.stage=x.documents[0].stage=stage
  for(const o of [x.account.payload.orders[0],x.orders[0]])
    o.plans.forEach((plan,i)=>{plan.quantity=plan.accepted=i===2?60:20})
  return x
}

test('顧客の検収数 | 20・20・60個の全数検収と入金申告前・確認待ち・完済を区別する',async()=>{
  const full={state:'read',quantity:100,unit:'個',directAccepted:100,canReorder:false}
  for(const stage of ['invoice','pending','settled']){
    const {db,calls,read}=local(inspectedCup(stage))
    assert.deepEqual(await readCustomerInspection(db,deal,order),full)
    for(const name of ['user',account,documents,packets,queue])assert.equal(calls.filter(k=>k===name).length,2,name)
    assert.equal(calls.length,10)
    assert.deepEqual(await read(),stage==='settled'?expected:{state:'held'})
    assert.deepEqual(await readPartialDelivery(db,deal,order),{state:'held'})
    if(stage!=='invoice')await assert.rejects(currentInvoice(db,deal))
  }
  // The customer may inspect the last plan before the final PDF is issued.
  const x=inspectedCup()
  x.case.payload.simple_status='shipped'
  x.orders[0].plans[2].document=x.account.payload.orders[0].plans[2].document=false
  assert.deepEqual(await readCustomerInspection(local(x).db,deal,order),full)
  const split=splitDelivery()
  assert.deepEqual(await readCustomerInspection(local(split).db,deal,order),{...full,directAccepted:60})
  split.case.payload.document.stage=split.documents[0].stage='pending'
  assert.deepEqual(await readCustomerInspection(local(split).db,deal,order),{state:'held'})
})

test('顧客の検収数 | 別発注・不一致・再照合中の変更は保留。旧版や別の履歴へ進まない',async()=>{
  const other=local(inspectedCup())
  assert.deepEqual(await readCustomerInspection(other.db,deal,id(87)),{state:'held'})
  assert.ok(!other.calls.includes(queue)&&!other.calls.includes(packets))
  const edits:Change[]=[
    x=>x.login=id(85),x=>x.account.payload.role='staff',x=>x.packets[0].client_id=id(85),
    x=>x.orders[0].case_id=id(85),x=>x.orders[0].plans[2].accepted=59,x=>x.orders[0].unit='巻',
    x=>x.account.payload.dates[deal].actualOn='2027-02-30',x=>x.account.payload.dates[deal].receivedCount=2,
    x=>x.packets[0].snapshot.revision=id(85),x=>x.packets[0].approval_packet_id=id(85),
    x=>x.documents[0].stage='invoice',x=>x.documents[1].number='TEST-I2-Q',
  ]
  for(const edit of edits){
    const x=inspectedCup('pending')
    edit(x)
    assert.deepEqual(await readCustomerInspection(local(x).db,deal,order),{state:'held'},String(edit))
  }
  for(const [table,edit] of [
    ['user',x=>x.login=id(89)],
    [account,x=>x.account.payload.dates[deal].actualOn='2027-01-04'],
    [account,x=>x.case.payload.document.stage=x.documents[0].stage='settled'],
    [packets,x=>x.packets.forEach(p=>p.snapshot.revision=id(89))],
    [account,x=>numberPair(x,'TEST-I2')],
    [queue,x=>x.orders[0].plans[2].updated='2027-01-04T10:00:00Z'],
  ] as [string,Change][]){
    const {db}=local(inspectedCup(),(x,name,n)=>{if(table===name&&n===2)edit(x)})
    assert.deepEqual(await readCustomerInspection(db,deal,order),{state:'held'},table)
  }
})

test('直送検収 | 100個のうち20個ずつ3便のみ。残りの受領・在庫・金額・再注文には使わない',async()=>{
  for(const stage of ['invoice','settled']){
    const x=splitDelivery()
    x.case.payload.document.stage=x.documents[0].stage=stage
    const {db,calls,read}=local(x)
    assert.deepEqual(await readPartialDelivery(db,deal,order),
      {state:'read',scope:'partial',quantity:100,unit:'個',directAccepted:60,canReorder:false})
    for(const name of ['user',account,documents,packets,queue])assert.equal(calls.filter(k=>k===name).length,2,name)
    assert.deepEqual(await read(),{state:'held'})
    await assert.rejects(beginDelivery(db,deal))
  }
})

test('直送検収 | 別発注・別会社・未検収・保留・数量・単位・再読中の変更では出さない',async()=>{
  const other=local(splitDelivery())
  assert.deepEqual(await readPartialDelivery(other.db,deal,id(86)),{state:'held'})
  assert.ok(!other.calls.includes(queue) && !other.calls.includes(packets))
  assert.deepEqual(await readPartialDelivery(local(example()).db,deal,order),{state:'held'})
  const edits:Change[]=[
    x=>x.login=null,x=>x.account.payload.role='sales',x=>x.packets[0].client_id=id(51),
    x=>x.packets[1].snapshot.revision=id(51),x=>x.documents[0].stage='pending',
    x=>x.account.payload.dates[deal].receivedCount=2,x=>x.account.payload.dates[deal].partial=false,
    x=>x.orders[0].case_id=id(51),x=>x.orders[0].unit='巻',x=>x.orders[0].quantity=60,
    x=>x.orders[0].plans[1].id=id(51),x=>x.orders[0].plans[0].accepted=19,
    x=>x.account.payload.orders[0].plans[0].accepted=19,
    x=>[x.orders[0],x.account.payload.orders[0]].forEach(o=>Object.assign(o.plans[0],{accepted:19,held:1})),
    x=>[x.orders[0],x.account.payload.orders[0]].forEach(o=>o.plans[0].shipping_ref=o.plans[1].shipping_ref),
    x=>[x.orders[0],x.account.payload.orders[0]].forEach(o=>Object.assign(o.plans[0],{quantity:61,accepted:61})),
  ]
  for(const [i,edit] of edits.entries()){
    const x=splitDelivery()
    edit(x)
    assert.deepEqual(await readPartialDelivery(local(x).db,deal,order),{state:'held'},'case '+i)
  }
  for(const [table,edit] of [
    ['user',x=>x.login=id(51)],
    [packets,x=>x.packets.forEach(p=>p.snapshot.revision=id(51))],
    [queue,x=>x.orders[0].plans[0].updated='2027-01-04T10:00:00Z'],
  ] as [string,Change][]){
    const {db}=local(splitDelivery(),(x,name,n)=>{if(table===name && n===2)edit(x)})
    assert.deepEqual(await readPartialDelivery(db,deal,order),{state:'held'},table)
  }
})

test('本人が全3便を検収。承認済みの1明細の前回金額だけを返し、購入・保存を許可しない',async()=>{
  const x=example(),before=structuredClone(x)
  const {calls,read}=local(x)
  assert.deepEqual(await read(),expected)
  for(const name of ['user',account,documents,packets,queue])assert.equal(calls.filter(k=>k===name).length,2,name)
  assert.equal(calls.length,10)
  assert.deepEqual(x,before)
})

test('完済1明細 | #9の見積・請求の対と共通期限を確認。保存済み控えの版は変えない',async()=>{
  const x=example()
  numberPair(x,'TEST-I2')
  for(const p of x.packets)Object.assign(p.snapshot,{due_date:'2027-02-10'})
  const session=local(x)
  assert.deepEqual(await session.read(),expected)
  const {line,edition}=await beginDelivery(session.db,deal)
  assert.equal(edition,stableStamp([order,{quoteId:quote,invoiceId:invoice,line,originals:[id(16),id(15)]}]))

  // Earlier receipts can have no deadline on either document.
  const d=await lostSession()
  assert.equal((await beginDelivery(d.state.connected.db,deal)).edition,edition)
  const receipt={state:'review',requestId:d.pending.requestId,dealId:d.target,fingerprint:d.pending.fingerprint}
  assert.deepEqual(await d.receipt(),receipt)
  assert.deepEqual(await d.open().recover(d.pending),receipt)
})

test('完済1明細 | 番号・期限の片側の不一致や欠落があれば前回金額を保留',async()=>{
  const edits:Change[]=[
    x=>x.documents[0].number='TEST-I2',x=>x.packets[1].snapshot.number='TEST-I2-Q',
    x=>numberPair(x,'TEST-I2','TEST-I1-Q'),x=>numberPair(x,''),
    x=>Reflect.deleteProperty(x.packets[0].snapshot,'number'),
    x=>Object.assign(x.packets[1].snapshot,{due_date:'2027-02-10'}),
    x=>x.packets.forEach((p,i)=>Object.assign(p.snapshot,{due_date:i?'2027-02-10':'2027-02-11'})),
  ]
  for(const edit of edits){
    const x=example()
    edit(x)
    assert.deepEqual(await local(x).read(),{state:'held'},String(edit))
  }
})

test('完済1明細 | 金額は同じでも再読中に正しい対のまま番号・期限が変われば保留',async()=>{
  const deadline=(x:Input,day:string)=>x.packets.forEach(p=>Object.assign(p.snapshot,{due_date:day}))
  const edits:Change[]=[
    x=>numberPair(x,'TEST-I2'),x=>deadline(x,'2027-02-11'),
    x=>{numberPair(x,'TEST-I2');deadline(x,'2027-02-11')},
  ]
  for(const edit of edits){
    const x=example()
    deadline(x,'2027-02-10')
    const {db}=local(x,(s,name,n)=>{if(name===account&&n===2)edit(s)})
    assert.deepEqual(await bindPortalReorder(db,deal,actor,null,company).history(),{state:'held'},String(edit))
    assert.deepEqual(await local(x).read(),expected)
  }
})

test('購入履歴の分納 | 本人の表示中の発注だけで60個を再照合。全量・金額・受付と区別',async()=>{
  const split=splitDelivery()
  const partial={state:'held',scope:'partial',quantity:100,unit:'個',directAccepted:60,canReorder:false}
  const {db,calls}=local(split)
  assert.deepEqual(await bindPortalReorder(db,deal,actor,null,company).history(),partial)
  for(const name of [account,documents,packets,queue])assert.equal(calls.filter(k=>k===name).length,2,name)
  assert.deepEqual(await readCustomerDocumentTotals(db,deal),{state:'held'})
  let transactions=0
  const adapter:CustomerReorderAdapter={async transact(){transactions++;throw Error('unexpected transaction')}}
  const portal=bindPortalReorder(db,deal,actor,adapter,company)
  assert.deepEqual(await portal.history(),partial)
  assert.deepEqual(await portal.prepare(),{state:'held'})
  assert.deepEqual(await portal.receipt(),{state:'held'})
  const pinned=bindIssuedCustomerReorder(()=>db,deal,adapter)
  assert.deepEqual(await pinned.history(actor,company),{...partial,state:'read'})
  Object.assign(split,example())
  assert.deepEqual(await pinned.history(actor,company),{state:'held'})
  assert.equal((await pinned.inspect()).state,'blocked')
  assert.deepEqual(await bindPortalReorder(db,deal,actor,adapter,company).history(),{...expected,confirmationConnected:true})
  assert.equal(transactions,0)
})

test('購入履歴の分納 | 会社・本人・検収・版・発注のいずれかが合わなければ数量なし',async()=>{
  const read=(x:Input,who=actor,client=company,visit?:Visit)=>
    bindPortalReorder(local(x,visit).db,deal,who,null,client).history()
  assert.deepEqual(await read(splitDelivery(),id(87)),{state:'held'})
  assert.deepEqual(await read(splitDelivery(),actor,id(88)),{state:'held'})
  for(const edit of [
    x=>x.orders[0].plans[0].accepted=19,
    x=>x.account.payload.role='factory',
    x=>x.packets[0].snapshot.revision=id(91),
    x=>{
      const o=x.account.payload.orders[0]
      x.account.payload.orders.push({...o,id:id(92),plans:o.plans.splice(1)})
    },
  ] as Change[]){
    const x=splitDelivery()
    edit(x)
    assert.deepEqual(await read(x),{state:'held'})
  }
  assert.deepEqual(await read(splitDelivery(),actor,company,(x,name,n)=>{
    if(name===account && n===2)x.orders[0].id=x.account.payload.orders[0].id=id(93)
  }),{state:'held'})
})

test('未認証・別本人・別法人・未検収や日付不明は帳票明細に進まない',async()=>{
  const edits:Change[]=[
    x=>x.login=null,x=>x.login=id(30),x=>x.account.payload.role='sales',
    x=>x.account.payload.profileId=id(30),x=>x.account.company_id=id(31),x=>x.case.company_id=id(31),
    x=>x.case.payload.simple_status='shipped',x=>x.case.payload.document.stage='pending',
    x=>x.account.payload.dates[deal].partial=true,x=>x.account.payload.dates[deal].receivedCount=2,
    x=>x.account.payload.dates[deal].actualOn='2027-02-30',
    x=>x.account.payload.orders[0].plans[0].accepted=29,
    x=>Object.assign(x.account.payload.orders[0].plans[0],{accepted:29,held:1}),
  ]
  for(const [i,change] of edits.entries()){
    const x=example()
    change(x)
    const {calls,read}=local(x)
    assert.deepEqual(await read(),{state:'held'},'case '+i)
    assert.ok(!calls.includes(packets))
  }
  const session=local(example())
  assert.deepEqual(await session.read('invalid'),{state:'held'})
  assert.equal(session.calls.length,0)
  assert.deepEqual(await session.read(id(31)),{state:'held'})
  assert.ok(!session.calls.includes(packets))
})

test('旧版・別明細・取消・引継ぎ・同額の不一致、分納数量や単位の相違は保留',async()=>{
  const edits:Change[]=[
    x=>x.packets[1].client_id=id(31),x=>x.documents[0].company_id=id(31),x=>x.packets[0].deal_id=id(32),
    x=>x.documents[1].deal_id=id(32),x=>x.case.payload.document.id=quote,
    x=>x.packets[0].approval_packet_id=id(33),x=>x.documents[1].stage='revision',
    x=>x.documents[0].stage='invoice',x=>x.packets[0].status='cancelled',x=>x.packets[1].status='superseded',
    x=>x.packets.pop(),x=>x.documents.push(x.documents[0]),x=>x.packets.push(x.packets[0]),
    x=>x.packets[1].snapshot.agreement_id=id(34),x=>x.packets[0].snapshot.revision=id(35),
    x=>x.packets[0].snapshot.company.id=id(36),x=>x.packets[1].snapshot.lines[0].quote_id=id(37),
    x=>x.packets[0].snapshot.lines[0].variant_id=id(38),x=>x.packets[0].snapshot.lines[0].quantity_unit='巻',
    x=>x.packets[0].snapshot.lines[0].quantity='101',x=>x.packets[1].snapshot.lines[0].net='2534',
    x=>x.packets[0].snapshot.lines[0].unit_jpy='25.3300000000000001',
    x=>x.packets.forEach(p=>p.snapshot.lines[0].unit_jpy='25.34'),
    x=>x.packets[0].snapshot.lines.push(x.packets[0].snapshot.lines[0]),
    x=>x.packets[1].snapshot.payment_conditions.upfront_jpy='1393',x=>x.packets[1].snapshot.tax='255',
    x=>x.documents[0].total='2788',x=>x.packets[0].snapshot.lines[0].gross='2788',
    x=>Object.assign(x.packets[1].snapshot,{reprices_invoice_id:id(39)}),
    x=>Object.assign(x.packets[0].snapshot,{replaces_packet_id:id(39)}),
    x=>Object.assign(x.packets[0].snapshot,{payment_origin_packet_ids:[id(39)]}),
    x=>x.orders[0].id=id(40),x=>x.orders[0].case_id=id(41),x=>x.orders[0].unit='kg',
    x=>x.orders[0].quantity=99,x=>x.orders[0].plans[0].accepted=29,
    x=>x.orders[0].plans[1].id=id(42),x=>x.orders[0].plans.pop(),
    x=>[x.orders[0],x.account.payload.orders[0]].forEach(o=>Object.assign(o.plans[0],{quantity:29,accepted:29})),
  ]
  for(const [i,change] of edits.entries()){
    const x=example()
    change(x)
    assert.deepEqual(await local(x).read(),{state:'held'},'case '+i)
  }
})

test('同じ金額のまま両書類の版が変わった場合、再認証・再読不能でも以前の結果を使わない',async()=>{
  for(const [table,change] of [
    ['user',x=>x.login=id(43)],
    [account,x=>x.account.payload.dates[deal].actualOn='2027-01-04'],
    [documents,x=>x.documents[0].stage='pending'],
    [packets,x=>x.packets.forEach(p=>p.snapshot.revision=id(44))],
    [packets,x=>x.packets[0].snapshot.document_id=x.packets[0].document_id=id(46)],
    [packets,x=>x.packets.forEach(p=>p.snapshot.lines[0].quote_id=id(45))],
    [queue,x=>x.orders[0].plans[0].updated='2027-01-04T10:00:00Z'],
  ] as [string,Change][]){
    const x=example()
    assert.deepEqual(await local(x,(s,name,n)=>{if(table===name && n===2)change(s)}).read(),{state:'held'},table)
  }
  for(const table of [account,documents,packets])
    assert.deepEqual(await local(example(),undefined,table).read(),{state:'held'})
  for(const table of ['user',account,documents,packets,queue]){
    const failure=local(example(),(_,name,n)=>{if(table===name && n===2)throw Error('private')})
    assert.deepEqual(await failure.read(),{state:'held'},table)
  }
})

// The signed records and assigned catalog are independent of the two customer
// packets. No purchase, payment, database or browser storage is used.
type CustomerTx=Parameters<Parameters<CustomerReorderTransact>[2]>[0]
function customer(){
  const x=example(),target=id(100),revision=id(8),variantId=id(11),quoteId=id(10)
  const {offerId,seq,round,invoice:amounts}=order100
  const ref={clientId:company,dealId:deal,agreementId:id(7),seq,offerId,round}
  const product={...structuredClone(paperCup),catalogId:id(77)}
  product.specification.fields.packing='20個箱入り'
  const packing={...carton,packingRevision:order,unitsPerCarton:20,outerMm:{length:275,width:230,height:330}}
  const factory={...factoryPacking,packing,factoryId:id(21)}
  const tier={...priceBook.tiers[0],quoteId}
  const price={...priceBook,packingRevision:order,tiers:[tier]}
  const shop=structuredClone({...sampleShop,offer:{product,packing,price},financing:null})
  const selected=selectLine(shop,100,null)
  assert.equal(selected.state,'line')
  const basis=structuredClone({ref,line:selected.selection,factory,currentFactoryId:factory.factoryId,product,rates:shop.rates})
  const signed=structuredClone({ref,line:selected.selection,factory,product,rates:shop.rates,price})
  const termsLine={quote_id:quoteId,quantity:100,quantity_unit:'個',unit_jpy:25.33,
    net_jpy:2533,price_revision:price.priceRevision,spec_revision:product.specRevision}
  const records=structuredClone({
    deal:{id:deal,client_id:company,simple_status:'delivered',archived_at:null},
    agreement:{id:ref.agreementId,deal_id:deal,seq,status:'agreed',expires_at:'2027-02-01T00:00:00Z',
      snapshot:{...amounts,revision,issuer:{id:id(9)},settlement:'portal',lines:[termsLine]}},
    offer:{id:offerId,deal_id:deal,round,status:'approved',expires_at:price.expiresAt,choices:[quoteId],
      snapshot:{revision,round,tax_rate:10,items:[{product_id:product.catalogId,options:[{...termsLine,tax_jpy:2787}]}]}},
    quote:{id:quoteId,deal_id:deal,status:'approved',factory_id:factory.factoryId,variant_id:variantId,
      spec_revision:product.specRevision,price_revision:price.priceRevision,quantity:100,quantity_unit:'個',
      factory_response:{line:{product_id:product.catalogId,variant_id:variantId,spec_revision:product.specRevision,
        quantity:100,quantity_unit:'個',pcs_per_carton:20,carton_w_cm:23,carton_d_cm:27.5,carton_h_cm:33,gross_weight_kg:1.38}},
      selling_price_jpy:25.33,total_billing_jpy:2533,total_billing_tax_jpy:2787,internal:'staff only'},
    variant:{id:variantId,product_id:product.catalogId,spec_revision:product.specRevision,quantity_unit:'個',
      specification:product.specification},
    purchase:{id:order,deal_id:deal,status:'ordered',source_quote_id:quoteId,factory_id:factory.factoryId,
      quantity:100,snapshot:{quantity:100,quantity_unit:'個',spec_revision:product.specRevision,
        variant_id:variantId,agreement_revision:revision,specification:structuredClone(product.specification),
        pcs_per_carton:20,carton_width_cm:23,carton_depth_cm:27.5,carton_height_cm:33,gross_weight_kg:1.38}},
  })
  const rows:(CheckedDraft & {historyReview:string})[]=[],links:IssuedReceipt[]=[]
  const committed:CustomerTx['readIssued']=async(scope,sourceId,dealId)=>{
    assert.deepEqual([scope,sourceId,dealId],[buyer,deal,target])
    return {count:links.length,rows:links}
  }
  const state={connected:local(x),scope:{...buyer},assigned:target,now:shop.nowMs,privateReads:0,
    flags:{} as Pick<CustomerTx,'isolatedDraftRecovery'>,configure:(_tx:CustomerTx)=>{},
    owners:[] as unknown[],readIssued:committed as HistoryTransaction['readIssued'],receiptReads:0,
    get issued(){return links.length},saves:0,signable:true,loseReply:false,afterSave:()=>{},source:'synthetic' as const}
  const transact:CustomerReorderTransact=async(owner,sourceId,run)=>{
    state.privateReads++
    state.owners.push([owner,sourceId])
    // Both records are visible to the same transaction before commit. An
    // exception must discard both, even after the final identity check.
    const staged:{draft:typeof rows[number];issued:IssuedReceipt}[]=[]
    const tx:CustomerTx={
      ...state.flags,source:state.source,records,issueWithDraft:true,
      readIssued:async(...args)=>{
        const found=await state.readIssued?.(...args)
        if(!found)return null
        return {count:found.count+staged.length,rows:[...found.rows,...staged.map(item=>item.issued)]}
      },
      current:async()=>({scope:state.scope,choices:[structuredClone(shop)],
        assignment:{actorId:actor,clientId:company,dealId:state.assigned},
        deal:{id:target,client_id:company,simple_status:'quoting',archived_at:null}}),
      basis:async()=>structuredClone(basis),
      agreedLine:async()=>state.signable?structuredClone(signed):null,
      offer:async()=>structuredClone(shop.offer),
      factoryNow:()=>state.now,
      byRequest:async n=>{
        state.receiptReads++
        return staged.find(r=>r.draft.requestId===n)?.draft??rows.find(r=>r.requestId===n)??null
      },
      bySelection:async(d,k)=>rows.find(r=>r.dealId===d && r.selectionKey===k)??null,
      save:async(draft,issued)=>{
        state.saves++
        assert.ok(issued)
        staged.push(structuredClone({draft,issued}))
        state.afterSave()
      },
    }
    if(!state.readIssued)Reflect.deleteProperty(tx,'readIssued')
    state.configure(tx)
    const result=await run(tx)
    for(const {draft,issued} of staged){rows.push(draft);links.push(issued)}
    if(staged.length && state.loseReply)throw Error('staff only')
    return result
  }
  const open=(source=deal)=>bindIssuedCustomerReorder(()=>state.connected.db,source,transact)
  const receipt=(source=deal)=>readCustomerReorderReceipt(()=>state.connected.db,source,transact)
  // Only compare with the server-issued record. Never populate it from a
  // device confirmation, request number or a saved draft after the fact.
  const committedReceipt=(issued:{requestId:string;proof:string})=>{
    assert.deepEqual(links,[{...issued,actorId:actor,clientId:company,sourceId:deal,dealId:target,status:'accepted'}])
    return {...links[0]}
  }
  return {x,rows,open,receipt,state,shop,records,basis,signed,target,committedReceipt,transact}
}

// Exercise the server's record boundary entirely in memory. The locked
// document is independent of the session and is never supplied by the UI.
async function actionCase(){
  const d=customer()
  const {shop,basis,signed,x,target}=d
  const locked=await beginDelivery(local(structuredClone(x)).db,deal)
  for(const item of [shop.offer.product,shop.offer.packing!,shop.offer.price!,basis.product,basis.factory.packing,
    signed.product,signed.factory.packing,signed.price])Object.assign(item.basis,{kind:'approved'})
  for(const book of [shop.offer.price!,signed.price])
    Object.assign(book,{tiers:[book.tiers[0],structuredClone(priceBook.tiers[1])]})
  const adapter:CustomerReorderAdapter={
    transact:(owner,origin,run)=>d.transact(owner,origin,tx=>run({
      ...tx,source:'record',cancelIssued:async()=>false,
      lockDelivery:async()=>({owner:locked.owner,sourceId:deal,orderId:locked.orderId,stamp:locked.stamp}),
      readIssued:(scope,id)=>tx.readIssued(scope,id,target),
    })),
  }
  let sessions=0
  const session=async()=>{sessions++;return local(x).db}
  const action=createPortalReorderAction(session,adapter)
  return {...d,session,action,adapter,get sessions(){return sessions}}
}

test('C04 操作。毎回ログインを再確認し、数量と全額の確認後だけ控え1件。旧注文・別カートは不変',async t=>{
  const d=await actionCase()
  const {x,shop,records,state,action,rows}=d
  const prior=structuredClone([x,records,shop])
  const cart=memoryCart(t),other=selectLine(sampleChoices[1],100,null)
  assert.equal(other.state,'line')
  await saveBasket(sampleShop,{...emptyBasket,revision:1,lines:[other]})
  const previous=await readBasket(sampleShop,sampleChoices)
  assert.equal(previous.lines[0].selection.design?.revision,'D2')
  assert.deepEqual(await portalCart(shop.scope),{revision:1,occupied:true,pending:false})
  const first=await action(deal,actor,{action:'inspect'},company)
  assert.equal(first.state,'ready')
  assert.deepEqual(first.item,{name:shop.offer.product.name,quantity:100,unit:'個',design:'D1',cartons:5,
    rim:90,height:110,print:'単色',coating:'片面PE'})
  assert.deepEqual([first.totalJpy,first.payment],[2787,'transfer'])
  assert.deepEqual([first.cart.quantities,first.cart.summary.goodsTax,first.cart.totals.cartons],[[100,5000],254,5])
  assert.doesNotMatch(JSON.stringify(first),/10000000-|internal|factory|staff|proof|private/)
  const request={quantity:5000,version:first.version}
  assert.deepEqual(await action(deal,actor,{action:'accept',...request},company),{state:'held'})
  const second=await action(deal,actor,{action:'prepare',...request},company)
  assert.equal(second.state,'ready')
  assert.deepEqual([second.item.quantity,second.quantity,second.totalJpy],[100,5000,132000])
  const accept={action:'accept',quantity:5000,version:second.version} as const
  assert.deepEqual(await action(deal,actor,{...accept,quantity:100},company),{state:'held'})
  assert.equal(state.saves,0)
  const saved=await action(deal,actor,accept,company)
  assert.equal(saved.state,'review')
  assert.deepEqual(saved,{state:'review',requestId:rows[0].requestId})
  assert.equal(rows[0].lines[0].quantity,5000)
  assert.deepEqual(await action(deal,actor,{action:'inspect'},company),saved)
  assert.deepEqual(await action(deal,actor,accept,company),{state:'held'})
  assert.deepEqual([d.sessions,state.saves,state.issued,cart.writes],[7,1,1,1])
  assert.deepEqual(await readBasket(sampleShop,sampleChoices),previous)
  assert.deepEqual([x,records,shop],prior)
})

test('C04 操作。応答消失後に照会のみ。発行元不明・別本人・番号指定・旧版は復元も新規受付も不可',async()=>{
  const {action,x,state,rows}=await actionCase()
  const first=await action(deal,actor,{action:'inspect'},company)
  assert.equal(first.state,'ready')
  const prepare={action:'prepare',quantity:100,version:first.version} as const
  const next=await action(deal,actor,prepare,company)
  assert.equal(next.state,'ready')
  const accept={action:'accept',quantity:100,version:next.version} as const
  const request={...accept,requestId:id(90)}
  assert.deepEqual(await action(deal,actor,request,company),{state:'held'})
  assert.deepEqual(await action(deal,actor,accept,id(91)),{state:'held'})
  assert.deepEqual(await action(id(91),actor,accept,company),{state:'held'})
  assert.equal(state.saves,0)
  state.loseReply=true
  assert.deepEqual(await action(deal,actor,accept,company),{state:'lookup'})
  const read=state.readIssued
  state.readIssued=async()=>null
  const lookup={action:'receipt'} as const
  assert.deepEqual(await action(deal,actor,lookup,company),{state:'lookup'})
  assert.deepEqual(await action(deal,actor,accept,company),{state:'held'})
  state.readIssued=read
  const expected={state:'review',requestId:rows[0].requestId}
  const claimed={...lookup,requestId:rows[0].requestId}
  assert.deepEqual(await action(deal,actor,claimed,company),{state:'held'})
  x.login=id(91)
  assert.notEqual((await action(deal,actor,lookup,company)).state,'review')
  x.login=actor
  assert.deepEqual(await action(deal,actor,lookup,company),expected)
  x.packets[0].document_id=x.packets[0].snapshot.document_id=id(94)
  assert.notEqual((await action(deal,actor,lookup,company)).state,'review')
  assert.deepEqual([state.saves,state.issued,rows.length],[1,1,1])
})

test('C04 操作。確認後に同額の合意版・現在の価格帯・利用権が変わったら受付を止める',async()=>{
  const {action,shop,basis,signed,records,state}=await actionCase()
  const first=await action(deal,actor,{action:'inspect'},company)
  assert.equal(first.state,'ready')
  const prepare={action:'prepare',quantity:5000,version:first.version} as const
  const before=await action(deal,actor,prepare,company)
  assert.equal(before.state,'ready')
  const accept={action:'accept',quantity:5000,version:before.version} as const
  records.agreement.seq=basis.ref.seq=signed.ref.seq=2
  assert.deepEqual(await action(deal,actor,accept,company),{state:'held'})
  assert.deepEqual(await action(deal,actor,prepare,company),{state:'held'})
  const next=await action(deal,actor,{action:'inspect'},company)
  assert.equal(next.state,'ready')
  assert.notEqual(first.version,next.version)
  assert.equal(next.totalJpy,first.totalJpy)
  const fresh=await action(deal,actor,{...prepare,version:next.version},company)
  assert.equal(fresh.state,'ready')
  for(const book of [shop.offer.price!,signed.price])
    Object.assign(book.tiers[1],{unitJpy:25,netJpy:125000,grossJpy:137500})
  assert.deepEqual(await action(deal,actor,{...accept,version:fresh.version},company),{state:'held'})
  const revised=await action(deal,actor,{action:'inspect'},company)
  assert.equal(revised.state,'ready')
  const final=await action(deal,actor,{...prepare,version:revised.version},company)
  assert.equal(final.state,'ready')
  assert.equal(final.totalJpy,137500)
  Object.assign(shop.design!,{rights:'pending'})
  assert.deepEqual(await action(deal,actor,{...accept,version:final.version},company),{state:'held'})
  assert.deepEqual([state.saves,state.issued],[0,0])
})

test('C04 操作。失効時は再読後も価格なしの未送信見積案だけ。未接続・複数明細の履歴は読取限定',async()=>{
  const {action,adapter,session,x,shop,state,rows}=await actionCase()
  const db=await session()
  const history=await bindPortalReorder(db,deal,actor,null,company).history()
  assert.ok(history.state==='read'&&!('scope' in history)&&!history.canReorder&&!('confirmationConnected' in history))
  const connected=await bindPortalReorder(db,deal,actor,adapter,company).history()
  assert.deepEqual(connected,{...history,confirmationConnected:true})
  for(const issuer of [null,adapter]){
    assert.deepEqual(await bindPortalReorder(db,deal,actor,issuer).history(),{state:'held'})
    assert.deepEqual(await bindPortalReorder(db,deal,actor,issuer,id(91)).history(),{state:'held'})
    assert.deepEqual(await bindPortalReorder(db,deal,id(91),issuer,company).history(),{state:'held'})
  }
  assert.deepEqual(await createPortalReorderAction(session)(deal,actor,{action:'inspect'},company),{state:'held'})
  assert.deepEqual(await action(deal,actor,{action:'inspect'}),{state:'held'})
  assert.deepEqual(await action(deal,actor,{action:'receipt'},id(91)),{state:'held'})
  const first=await action(deal,actor,{action:'inspect'},company)
  assert.equal(first.state,'ready')
  const current=await action(deal,actor,{action:'prepare',quantity:100,version:first.version},company)
  assert.equal(current.state,'ready')
  state.now=Date.parse(shop.offer.price!.expiresAt)
  const late=await action(deal,actor,{action:'accept',quantity:100,version:current.version},company)
  assert.equal(late.state,'quote')
  assert.deepEqual(Object.keys(late).sort(),['item','quantity','state','version'])
  assert.deepEqual(await action(deal,actor,{action:'inspect'},company),late)
  const quote={action:'quote',quantity:900,version:late.version} as const
  assert.deepEqual(await action(deal,actor,quote,company),{...late,quantity:900})
  assert.deepEqual(await action(deal,actor,{...quote,action:'accept'},company),{state:'held'})
  Object.assign(x,multiCase())
  const reads=state.privateReads
  assert.deepEqual(await action(deal,actor,quote,company),{state:'held'})
  assert.deepEqual([state.privateReads,state.saves,state.issued,rows.length],[reads,0,0,0])
})

// A single in-memory SQL boundary, not a second issuer. Each request opens
// a fresh adapter. The actual private #9 function is tested in its own lane.
async function portalIssuer(){
  const d=await actionCase()
  const {basis,signed,records,shop,x,target,session,state}=d
  const {stamp}=await beginDelivery(local(structuredClone(x)).db,deal)
  const grant=new AbortController()
  type Row={draft:CheckedDraft & {historyReview:string};issued:IssuedReceipt}
  const control={edition:'a'.repeat(64),inspectionEdition:'a'.repeat(64),stamp,actor,
    assignment:{actorId:actor,clientId:company,sourceId:deal,dealId:target},saves:0,commits:0,lost:false,unavailable:false,
    afterSave:()=>{},afterCancel:()=>{},duplicate:false,current:null as Row|null}
  type Sql=Parameters<PortalIssuerSource['target']>[0]
  const connections=new Set<Sql>()
  const source:PortalIssuerSource={
    async ownerDb(scope,run){
      assert.deepEqual(scope,buyer)
      let staged=structuredClone(control.current),write=false
      const sql:Sql={async query<T>(command:string,params?:unknown[]){
        assert.equal(command,'select bao_spec.purchase_confirmation($1,$2,$3,$4,$5,$6) as confirmation')
        assert.ok(connections.has(sql) && params)
        const [origin,id,action,version,draft,issued]=params
        assert.deepEqual([origin,id],[deal,target])
        if(control.unavailable || version!==null && version!==control.edition)throw Error('synthetic hold')
        if(action==='save'){
          assert.equal(version,control.edition)
          assert.ok(!staged && draft && issued)
          staged=structuredClone({draft,issued}) as Row
          write=true
          control.saves++
          control.afterSave()
        }else if(action==='cancel'){
          assert.ok(staged)
          assert.deepEqual([draft,issued,version],[null,staged.issued,control.edition])
          staged.issued={...staged.issued,status:'cancelled'}
          write=true
          control.afterCancel()
        }else assert.deepEqual([action,draft,issued],['read',null,null])
        const confirmation={actorId:control.actor,clientId:company,sourceId:deal,dealId:target,orderId:order,
          agreementId:records.agreement.id,edition:control.edition,draft:staged?.draft??null,issued:staged?.issued??null}
        const row=structuredClone({confirmation}) as T
        return {rows:control.duplicate?[row,row]:[row]}
      }}
      connections.add(sql)
      try{
        const result=await run(sql)
        if(write){
          control.current=staged
          control.commits++
          if(control.lost)throw Error('synthetic lost response')
        }
        return result
      }finally{connections.delete(sql)}
    },
    async target(sql,owner,origin){
      assert.ok(connections.has(sql))
      assert.deepEqual([owner,origin],[buyer,deal])
      return target
    },
    async evidence(sql,owner,key){
      assert.ok(connections.has(sql))
      assert.deepEqual([owner,key],[buyer,{sourceId:deal,dealId:target,orderId:order,
        agreementId:records.agreement.id,edition:control.edition}])
      return {records,basis,signed,shop:{...shop,plans:[]},assignment:control.assignment,stamp:control.stamp,
        inspectionEdition:control.inspectionEdition,invalidated:grant.signal}
    },
    now:()=>state.now,
  }
  const open=async()=>bindPortalReorder(await session(),deal,actor,createPortalIssuer(source),company)
  const send=(command:Parameters<typeof d.action>[2])=>createPortalReorderAction(session,
    createPortalIssuer(source))(deal,actor,command,company)
  const first=await send({action:'inspect'})
  assert.equal(first.state,'ready')
  const ready=await send({action:'prepare',quantity:100,version:first.version})
  assert.equal(ready.state,'ready')
  assert.deepEqual([ready.totalJpy,ready.quantity,ready.item.cartons],[2787,100,5])
  const accept={action:'accept',quantity:100,version:ready.version} as const
  return {...d,control,grant,open,send,accept,source}
}

test('C04 SQL受付 | 応答喪失後に新しい本人接続で1件だけ照会。元注文と通常カートは不変、元の発行元で取消',async t=>{
  const {control,send,accept,open,shop,records,x}=await portalIssuer()
  const current=structuredClone([records,x])
  const cart=memoryCart(t),other=selectLine(sampleChoices[1],100,null)
  assert.equal(other.state,'line')
  await saveBasket(sampleShop,{...emptyBasket,revision:1,lines:[other]})
  const before=await readBasket(sampleShop,sampleChoices)
  control.lost=true
  assert.deepEqual(await send(accept),{state:'lookup'})
  assert.equal(control.commits,1)
  const requestId=control.current!.issued.requestId
  const lookup={action:'receipt'} as const
  control.unavailable=true
  assert.deepEqual(await send(lookup),{state:'lookup'})
  control.unavailable=control.lost=false
  assert.deepEqual(await send(lookup),{state:'review',requestId})
  assert.deepEqual(await send({action:'inspect'}),{state:'review',requestId})
  assert.deepEqual(await send(accept),{state:'held'})
  assert.deepEqual(await (await open()).cancel(id(983)),{state:'held'})
  const draft=structuredClone(control.current!.draft)
  assert.deepEqual(await (await open()).cancel(requestId),{state:'cancelled',requestId})
  assert.deepEqual(await send(lookup),{state:'lookup'})
  assert.deepEqual(await send({action:'inspect'}),{state:'held'})
  assert.deepEqual([control.saves,control.commits,control.current!.draft],[1,2,draft])
  assert.deepEqual(await readBasket(sampleShop,sampleChoices),before)
  assert.deepEqual([records,x],current)
  assert.equal((await portalCart(shop.scope)).occupied,true)
  assert.equal(cart.writes,1)
})

test('C04 SQL受付 | 見える数量と金額が同じでも検収版、担当、権利、読取件数の相違で受付と旧控えを停止',async()=>{
  const d=await portalIssuer()
  const {control,send,accept,shop}=d
  const original=control.edition
  control.edition='b'.repeat(64)
  assert.deepEqual(await send({action:'inspect'}),{state:'held'})
  control.inspectionEdition=control.edition
  assert.deepEqual(await send(accept),{state:'held'})
  const replacement=await send({action:'inspect'})
  assert.equal(replacement.state,'ready')
  assert.notEqual(replacement.version,accept.version)
  control.edition=control.inspectionEdition=original
  control.assignment.dealId=id(993)
  assert.deepEqual(await send(accept),{state:'held'})
  control.assignment.dealId=d.target
  control.actor=id(991)
  assert.deepEqual(await send(accept),{state:'held'})
  control.actor=actor
  control.duplicate=true
  assert.deepEqual(await send(accept),{state:'held'})
  control.duplicate=false
  control.stamp='unrelated'
  assert.deepEqual(await send(accept),{state:'held'})
  control.stamp=(await beginDelivery(local(d.x).db,deal)).stamp
  Object.assign(shop.design!,{rights:'pending'})
  assert.deepEqual(await send(accept),{state:'held'})
  assert.equal(control.saves,0)
  Object.assign(shop.design!,{rights:'cleared'})
  assert.equal((await send(accept)).state,'review')
  control.edition=control.inspectionEdition='c'.repeat(64)
  assert.deepEqual(await send({action:'receipt'}),{state:'lookup'})
  assert.deepEqual([control.saves,control.commits],[1,1])
})

test('C04 SQL受付 | 選択内容と明細を同時に変更しても未登録の数量や別の確認額は保存しない',async()=>{
  const first=await portalIssuer()
  assert.equal((await first.send(first.accept)).state,'review')
  const {draft,issued}=structuredClone(first.control.current!)
  const {source,send,accept,control}=await portalIssuer()
  assert.deepEqual(await send({...accept,quantity:900}),{state:'held'})
  const adapter=createPortalIssuer(source)
  const lines=[{...draft.lines[0],quantity:900}]
  for(const changed of [{...draft,lines,selectionKey:selectionKey(lines)},{...draft,fingerprint:'0'.repeat(64)}]){
    await assert.rejects(adapter.transact(buyer,deal,tx=>tx.save(changed,issued)),/再照合/)
  }
  assert.deepEqual([control.saves,control.commits,control.current],[0,0,null])
})

test('C04 SQL受付 | 保存・取消の待機中に検収版や利用権を失えば取引ごと取り消す',async()=>{
  for(const failure of ['edition','assignment','rights','cancel']){
    const {control,send,accept,grant,open}=await portalIssuer()
    if(failure==='cancel'){
      assert.equal((await send(accept)).state,'review')
      control.afterCancel=()=>grant.abort()
      assert.deepEqual(await (await open()).cancel(control.current!.issued.requestId),{state:'held'})
      assert.deepEqual([control.commits,control.current!.issued.status],[1,'accepted'])
    }else{
      control.afterSave=()=>{
        if(failure==='edition')control.edition='d'.repeat(64)
        else if(failure==='assignment')control.assignment.dealId=id(994)
        else grant.abort()
      }
      assert.notEqual((await send(accept)).state,'review')
      assert.deepEqual([control.saves,control.commits,control.current],[1,0,null])
    }
  }
})

async function pricedIssuer(){
  const d=await portalIssuer()
  const {control,source,session,records,shop,signed,grant}=d
  const diagram={id:id(200),version:'D1',sha256:'b'.repeat(64)}
  const proofId=shop.design!.id,proofDigest='c'.repeat(64)
  const subject={assignment:control.assignment,orderId:order,agreementId:records.agreement.id,
    agreementRevision:records.agreement.snapshot.revision,variantId:records.variant.id,
    specRevision:records.variant.spec_revision,quoteId:records.quote.id}
  const approval={subject,revision:'1',status:'approved',validFrom:'2027-01-01T00:00:00Z',
    validUntil:'2027-02-01T00:00:00Z'} as const
  const terms={addressId:shop.addressId,deliveryPriceRevision:shop.deliveryPriceRevision,direct:0,deliveryTaxPercent:10}
  const facts:PortalPricingRecords={
    stamp:control.stamp,assignment:control.assignment,inspectionEdition:control.edition,invalidated:grant.signal,
    records:{...records,purchase:{...records.purchase,snapshot:{...records.purchase.snapshot,
      diagram,material:signed.product.material}}},
    proof:{dealId:deal,orderId:order,variantId:subject.variantId,revision:subject.specRevision,
      label:'private',role:'client',started:true,diagram,history:[{id:proofId,version:'V2',digest:proofDigest,
        at:'2027-01-02T01:00:00Z',decisions:(['factory','client'] as const).map(party=>({
          party,verdict:'approve',at:'2027-01-02T02:00:00Z',basis:'private'}))}]},
    adoption:structuredClone({...approval,...terms,ref:signed.ref,product:signed.product,factory:signed.factory,
      price:signed.price,diagram,proofId,proofDigest}),
    pricing:structuredClone({...approval,...terms,price:shop.offer.price!}),
    reuse:structuredClone({...approval,purpose:'reorder',design:shop.design!,proofVersion:'V2',diagram,proofDigest}),
  }
  let reads=0
  const issuer=createPricedPortalIssuer({...source,async originals(sql,owner,key){
    // Reuse the existing transactional fixture's identity checks. Do not
    // supply its hand-assembled shop, basis or signed line to this reader.
    await source.evidence(sql,owner,key)
    reads++
    return facts
  }})
  const send=(command:Parameters<typeof d.action>[2])=>createPortalReorderAction(session,issuer)(deal,actor,command,company)
  return {...d,issuer,facts,send,get reads(){return reads}}
}

test('C04 原本価格 | 確定100個から登録済み5000個だけ再確認し、新しい本人接続で控えを照合。元注文・カートは不変',async t=>{
  const {send,control,facts}=await pricedIssuer()
  const before=structuredClone(facts.records)
  const cart=memoryCart(t),other=selectLine(sampleChoices[1],100,null)
  assert.equal(other.state,'line')
  await saveBasket(sampleShop,{...emptyBasket,revision:1,lines:[other]})
  const original=await readBasket(sampleShop,sampleChoices)
  const first=await send({action:'inspect'})
  assert.equal(first.state,'ready')
  assert.deepEqual([first.quantity,first.item.cartons,first.totalJpy,first.item.design,first.cart.quantities],
    [100,5,2787,'D1',[100,5000]])
  assert.doesNotMatch(JSON.stringify(first),/private|staff|factory|proofId|proofDigest|agreementId|addressId|10000000-/)
  assert.deepEqual(await send({action:'prepare',quantity:900,version:first.version}),{state:'held'})
  const next=await send({action:'prepare',quantity:5000,version:first.version})
  assert.equal(next.state,'ready')
  assert.deepEqual([next.quantity,next.totalJpy,next.cart.summary.goodsTax],[5000,132000,12000])
  const accept={action:'accept',quantity:5000,version:next.version} as const
  const saved=await send(accept)
  assert.equal(saved.state,'review')
  assert.deepEqual(await send({action:'receipt'}),saved)
  assert.deepEqual(await send(accept),{state:'held'})
  assert.deepEqual([control.saves,control.commits,control.current?.draft.lines[0].quantity],[1,1,5000])
  assert.deepEqual(facts.records,before)
  assert.deepEqual(await readBasket(sampleShop,sampleChoices),original)
  assert.equal(cart.writes,1)
})

test('C04 原本価格 | 権利・採用・工場回答・図面・金額の欠測や不一致を保留',async t=>{
  const edits:Record<string,(x:PortalPricingRecords)=>void>={
    '別法人':x=>Object.assign(x.pricing!.subject.assignment,{clientId:id(705)}),
    '別の担当本人':x=>Object.assign(x.reuse!.subject.assignment,{actorId:id(706)}),
    '別発注':x=>Object.assign(x.adoption!.subject,{orderId:id(707)}),
    '採用なし':x=>Object.assign(x,{adoption:null}),
    '価格なし':x=>Object.assign(x,{pricing:null}),
    '許可なし':x=>Object.assign(x,{reuse:null}),
    '利用停止':x=>Object.assign(x.reuse!,{status:'withdrawn'}),
    '利用期限':x=>Object.assign(x.reuse!,{validUntil:'2027-01-05T00:00:00Z'}),
    '顧客向け校正なし':x=>Object.assign(x.proof!,{role:'staff'}),
    '両者未承認':x=>x.proof!.history[0].decisions.pop(),
    '同じ校正番号で改稿':x=>Object.assign(x.proof!.history[0],{digest:'e'.repeat(64)}),
    '図面の差替え':x=>Object.assign(x.reuse!.diagram,{sha256:'d'.repeat(64)}),
    '同版で工場と注文を同時変更':x=>{
      x.records.quote.factory_response.line.carton_h_cm=40
      x.records.purchase.snapshot.carton_height_cm=40
    },
    '同じ価格版で別単価':x=>Object.assign(x.pricing!.price.tiers[1],{unitJpy:25,netJpy:125000,grossJpy:137500}),
    '両方の税込を1円変更':x=>{
      for(const p of [x.adoption!,x.pricing!])Object.assign(p.price.tiers[1],{grossJpy:132001})
    },
    '元の金額の差替え':x=>{
      for(const p of [x.adoption!,x.pricing!])Object.assign(p.price.tiers[0],{unitJpy:25,netJpy:2500,grossJpy:2750})
    },
    '数量重複':x=>{
      for(const p of [x.adoption!,x.pricing!])Object.assign(p.price,{tiers:[...p.price.tiers,p.price.tiers[0]]})
    },
    '送料未確認':x=>Object.assign(x.pricing!,{direct:null}),
  }
  for(const [label,edit] of Object.entries(edits))await t.test(label,async()=>{
    const {send,facts,control}=await pricedIssuer()
    edit(facts)
    assert.deepEqual(await send({action:'inspect'}),{state:'held'})
    assert.equal(control.saves,0)
  })
})

test('C04 原本価格 | 価格切れは未送信見積案、複数明細は閲覧のみ。どちらも受付なし',async()=>{
  const d=await pricedIssuer()
  d.state.now=Date.parse(d.facts.pricing!.price.expiresAt)
  const previous=await d.send({action:'inspect'})
  assert.equal(previous.state,'quote')
  assert.deepEqual(Object.keys(previous).sort(),['item','quantity','state','version'])
  assert.deepEqual(await d.send({action:'quote',quantity:900,version:previous.version}),{...previous,quantity:900})
  Object.assign(d.x,multiCase())
  const reads=d.reads
  const history=await bindPortalReorder(await d.session(),deal,actor,d.issuer,company).history()
  assert.ok(history.state==='read' && 'scope' in history && !('confirmationConnected' in history))
  assert.deepEqual(await d.send({action:'inspect'}),{state:'held'})
  assert.deepEqual([d.reads,d.control.saves],[reads,0])
})

test('C04 原本価格 | 同額の再承認で旧確認は無効、保存中の期限到達は取消',async()=>{
  const {send,facts,state,control}=await pricedIssuer()
  const start=await send({action:'inspect'})
  assert.equal(start.state,'ready')
  const before=await send({action:'prepare',quantity:100,version:start.version})
  assert.equal(before.state,'ready')
  Object.assign(facts.reuse!,{revision:'2',validUntil:'2027-01-06T00:00:00Z'})
  assert.deepEqual(await send({action:'accept',quantity:100,version:before.version}),{state:'held'})
  const next=await send({action:'inspect'})
  assert.equal(next.state,'ready')
  assert.notEqual(next.version,start.version)
  assert.equal(next.totalJpy,start.totalJpy)
  const ready=await send({action:'prepare',quantity:100,version:next.version})
  assert.equal(ready.state,'ready')
  control.afterSave=()=>{state.now=Date.parse(facts.reuse!.validUntil)}
  assert.notEqual((await send({action:'accept',quantity:100,version:ready.version})).state,'review')
  assert.deepEqual([control.saves,control.commits,control.current],[1,0,null])
})

async function prepare(port:ReorderPort){
  const snapshot=await port.inspect()
  assert.equal(snapshot.state,'ready')
  const {shop,line,agreementTag}=snapshot
  assert.deepEqual(await port.verify(100),{state:'ready',line,totalJpy:2787})
  const entry=selectLine(shop,100,null)
  assert.equal(entry.state,'line')
  const summary=reviewCart(shop,[entry],'transfer')
  assert.equal(summary.state,'summary')
  const requestId=crypto.randomUUID()
  const checkout=confirmCheckout(shop,[entry],'transfer',summary.stamp,requestId)
  assert.equal(checkout.state,'review')
  const fingerprint=await reviewFingerprint(summary)
  const proof=await port.prepareRecovery(requestId,fingerprint)
  assert.ok(proof)
  const selection=await repeatSelection(deal,checkout.intent.lines,agreementTag)
  return {snapshot,intent:checkout.intent,confirmation:{payment:summary.payment,fingerprint},issued:{requestId,proof},
    pending:{requestId,selection,fingerprint,proof}}
}

function issuingCase(db:PGlite){
  const {state,shop,records,basis,signed,x}=customer()
  const fault={rollback:false,wrongProof:false,missing:false,disabled:false,conflict:false,
    cancelled:false,unavailable:false}
  const transact:CustomerReorderTransact=async(owner,sourceId,run)=>{
    assert.deepEqual([owner,sourceId],[buyer,deal])
    let wrote=false
    const assigned=caseTransaction(db,{scope:owner,catalog:()=>[shop],factoryNow:()=>state.now,
      issueWithDraft:true,failBeforeCommit:fault.rollback})
    const result=await assigned(tx=>{
      assert.ok(tx.issueWithDraft && tx.readIssued)
      const adapter:CustomerTx={
        ...tx,issueWithDraft:tx.issueWithDraft,source:'synthetic',records,
        basis:async()=>basis,agreedLine:async()=>signed,offer:async()=>shop.offer,
        readIssued:async(...args)=>{
          if(fault.conflict)return {count:1,rows:[]}
          if(fault.unavailable)return null
          const found=await tx.readIssued!(...args)
          return found && fault.cancelled?{...found,rows:found.rows.map(row=>({...row,status:'cancelled' as const}))}:found
        },
        save:async(draft,issued)=>{
          state.saves++
          await tx.save(draft,fault.wrongProof?{...issued,proof:'0'.repeat(64)}:issued)
          wrote=true
          state.afterSave()
        },
      }
      // Simulate misconfigured JavaScript callers after the typed boundary.
      if(fault.disabled)Reflect.deleteProperty(adapter,'issueWithDraft')
      if(fault.missing)Reflect.deleteProperty(adapter,'readIssued')
      return run(adapter)
    })
    if(wrote && state.loseReply)throw Error('synthetic reply loss')
    return result
  }
  return {state,fault,x,original:[x,records,basis,signed,shop],
    open:()=>bindIssuedCustomerReorder(()=>state.connected.db,deal,transact),
    receipt:()=>readCustomerReorderReceipt(()=>state.connected.db,deal,transact)}
}

test('顧客専用の入口だけを公開。保存前の欠測・仮保存中の接続切替は下書きと受付を両方取り消す',async()=>{
  const bindings=await import('../src/lib/commerce/customer-reorder')
  assert.equal(Object.hasOwn(bindings,'bindCustomerReorder'),false)
  for(const field of ['issueWithDraft','readIssued','save'] as const){
    const missing=customer()
    missing.state.configure=tx=>{Reflect.deleteProperty(tx,field)}
    assert.equal((await missing.open().inspect()).state,'blocked')
    assert.deepEqual(await missing.receipt(),{state:'held'})
    assert.deepEqual([missing.state.saves,missing.state.receiptReads],[0,0])
    const d=customer(),port=d.open()
    const {intent,confirmation,pending}=await prepare(port)
    d.state.configure=tx=>{
      d.state.afterSave=()=>{
        if(field==='issueWithDraft')Reflect.deleteProperty(tx,field)
        if(field==='readIssued')tx.readIssued=tx.readIssued.bind(tx)
        if(field==='save')tx.save=tx.save.bind(tx)
      }
    }
    assert.equal((await port.accept(intent,confirmation)).state,'blocked')
    assert.deepEqual([d.state.saves,d.state.issued,d.rows.length],[1,0,0])
    assert.equal(await port.status(pending.requestId),null)
    assert.deepEqual(await d.receipt(),{state:'held'})
  }
})

test('受付の同時保存が必須の接続。設定欠落や本人確認を待つ間の取消・読取不能で下書きを残さない',async t=>{
  for(const fault of ['disabled','missing','cancelled','unavailable'] as const)await t.test(fault,async()=>{
    const db=new PGlite()
    try{
      await prepareCase(db)
      const c=issuingCase(db),port=c.open(),before=structuredClone(c.original)
      if(fault==='disabled' || fault==='missing'){
        c.fault[fault]=true
        assert.equal((await port.inspect()).state,'blocked')
        assert.equal(c.state.saves,0)
      }else{
        const {intent,confirmation,pending}=await prepare(port)
        c.state.connected=local(c.x,(_,name,n)=>{
          if(name==='user' && n===2 && c.state.saves===1)c.fault[fault]=true
        })
        const response=await port.accept(intent,confirmation)
        assert.equal(c.fault[fault],true)
        assert.equal(response.state,'blocked')
        assert.equal(await port.status(pending.requestId),null)
        assert.equal(c.state.saves,1)
      }
      assert.deepEqual((await db.query('select request_id from exercise_review')).rows,[])
      assert.deepEqual(await c.receipt(),{state:'held'})
      assert.deepEqual(c.original,before)
    }finally{await db.close()}
  })
})

test('同時保存の接続で1組だけ確定。同番号と別番号の再送は保存せず、再ログインで同じ控えを確認',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await prepareCase(db)
  const c=issuingCase(db),port=c.open(),before=structuredClone(c.original)
  const {intent,confirmation,pending,issued}=await prepare(port)
  const expected={state:'review',requestId:intent.requestId,dealId:caseId,fingerprint:confirmation.fingerprint}
  assert.deepEqual(await port.accept(intent,confirmation),expected)
  assert.equal((await port.accept(intent,confirmation)).state,'blocked')
  assert.deepEqual(await port.status(pending.requestId),expected)
  const fresh=issuingCase(db)
  assert.deepEqual(await fresh.receipt(),expected)
  assert.deepEqual(await fresh.open().recover(pending),expected)
  const again=fresh.open(),next=await prepare(again)
  assert.notEqual(next.intent.requestId,intent.requestId)
  assert.equal((await again.accept(next.intent,next.confirmation)).state,'blocked')
  assert.deepEqual([c.state.saves,fresh.state.saves],[1,0])
  const {rows}=await db.query<{draft:CheckedDraft;issued:IssuedReceipt}>('select draft,issued from exercise_review')
  assert.equal(rows.length,1)
  assert.equal(rows[0].draft.requestId,issued.requestId)
  assert.deepEqual(rows[0].issued,{...issued,actorId:actor,clientId:company,sourceId:deal,dealId:caseId,status:'accepted'})
  assert.deepEqual(c.original,before)
})

test('担当側で下書きと受付を同時保存。失敗は両方取消、応答消失後に再接続して元案件だけで照会',async t=>{
  let db=new PGlite()
  t.after(async()=>{await db.close()})
  await prepareCase(db)
  const read=async()=> (await db.query<{draft:CheckedDraft;issued:IssuedReceipt}>(
    'select draft,issued from exercise_review order by request_id')).rows
  for(const fault of ['rollback','wrongProof','missing','conflict','disabled','expired','unavailable'] as const)
    await t.test(fault,async()=>{
      const c=issuingCase(db),port=c.open(),before=structuredClone(c.original)
      const {intent,confirmation}=await prepare(port)
      if(fault==='expired')c.state.afterSave=()=>{c.state.now=Date.parse('2027-02-01T00:00:00Z')}
      else c.fault[fault]=true
      if(fault==='rollback')await assert.rejects(port.accept(intent,confirmation),/再送せず/)
      else assert.equal((await port.accept(intent,confirmation)).state,fault==='expired'?'quote':'blocked')
      assert.equal(c.state.saves,['missing','conflict','disabled','unavailable'].includes(fault)?0:1)
      assert.deepEqual(await read(),[])
      assert.deepEqual(c.original,before)
    })
  const c=issuingCase(db),port=c.open(),before=structuredClone(c.original)
  const {intent,confirmation,pending,issued}=await prepare(port)
  pending.proof='0'.repeat(64)
  c.state.loseReply=true
  await assert.rejects(port.accept(intent,confirmation),/再送せず/)
  assert.equal((await port.accept(intent,confirmation)).state,'blocked')
  c.fault.unavailable=true
  assert.equal(await port.status(intent.requestId),null)
  assert.deepEqual(await c.receipt(),{state:'held'})
  c.fault.unavailable=false
  const saved=await read()
  assert.equal(saved.length,1)
  assert.deepEqual(saved[0].issued,{...issued,actorId:actor,clientId:company,sourceId:deal,dealId:caseId,status:'accepted'})
  assert.equal(saved[0].draft.requestId,issued.requestId)
  assert.deepEqual(c.original,before)
  const image=await db.dumpDataDir('none')
  await db.close()
  db=new PGlite({loadDataDir:image})
  const fresh=issuingCase(db)
  const receipt={state:'review',requestId:issued.requestId,dealId:caseId,fingerprint:pending.fingerprint}
  assert.deepEqual(await fresh.receipt(),receipt)
  assert.equal(await fresh.open().recover(pending),null)
  assert.deepEqual(await fresh.open().recover({...pending,proof:issued.proof}),receipt)
  assert.deepEqual(await read(),saved)
  await t.test('取消・複数明細・重複は再発行せず保留',async()=>{
    const held=async()=>{
      assert.deepEqual(await fresh.receipt(),{state:'held'})
      assert.equal(await fresh.open().recover({...pending,proof:issued.proof}),null)
    }
    const [{draft,issued:link}]=saved
    await db.query('update exercise_review set issued=$1',[{...link,status:'cancelled'}])
    await held()
    await db.query('update exercise_review set issued=$1,draft=$2',[link,{...draft,lines:[...draft.lines,...draft.lines]}])
    await held()
    await db.query('update exercise_review set draft=$1',[draft])
    const requestId=id(98)
    await db.query('insert into exercise_review values ($1,$2,$3,$4,$5)',
      [requestId,caseId,'synthetic-duplicate',{...draft,requestId},{...link,requestId}])
    await held()
    assert.equal((await read()).length,2)
  })
  assert.deepEqual([c.state.saves,fresh.state.saves],[1,0])
  assert.deepEqual(fresh.original,before)
})

test('本人の再注文で指定の入数・工場回答・発注・現行の梱包を照合する',async t=>{
  type Sample=ReturnType<typeof customer>
  function specify(d:Sample,packing:string){
    for(const item of [d.records.variant,d.records.purchase.snapshot,d.basis.product,d.signed.product,d.shop.offer.product])
      item.specification.fields.packing=packing
  }
  const changes:Record<string,(d:Sample)=>void>={
    '100個入指定で工場回答と発注は20個':d=>specify(d,'100個箱入り'),
    '自由記載を入数としない':d=>specify(d,'20個箱入り予定'),
    '工場回答だけ入数違い':d=>d.records.quote.factory_response.line.pcs_per_carton=100,
    '工場回答の欠測':d=>Reflect.deleteProperty(d.records.quote,'factory_response'),
    '別製品の回答':d=>d.records.quote.factory_response.line.product_id=id(70),
    '別品目の回答':d=>d.records.quote.factory_response.line.variant_id=id(70),
    '旧版の回答':d=>d.records.quote.factory_response.line.spec_revision=id(70),
    '別数量の回答':d=>d.records.quote.factory_response.line.quantity=200,
    '別単位の回答':d=>d.records.quote.factory_response.line.quantity_unit='巻',
    '発注で規格を取り違え':d=>d.records.purchase.snapshot.specification.fields.capacity=400,
    '発注の外寸が不明':d=>Reflect.deleteProperty(d.records.purchase.snapshot,'carton_height_cm'),
    '外寸の軸が異なる':d=>d.records.purchase.snapshot.carton_depth_cm=23,
    '総重量の不一致':d=>d.records.quote.factory_response.line.gross_weight_kg=1.381,
    '回答と発注で同じ体積の別の箱':d=>{
      const {quote,purchase}=d.records
      quote.factory_response.line.carton_w_cm=purchase.snapshot.carton_width_cm=27.5
      quote.factory_response.line.carton_d_cm=purchase.snapshot.carton_depth_cm=23
    },
    '回答と発注に対し現行が1g違い':d=>{
      d.records.quote.factory_response.line.gross_weight_kg=d.records.purchase.snapshot.gross_weight_kg=1.381
    },
  }
  for(const [name,edit] of Object.entries(changes))await t.test(name,async()=>{
    const d=customer()
    edit(d)
    const before=structuredClone(d.records)
    const port=d.open()
    assert.equal((await port.inspect()).state,'blocked')
    assert.equal((await port.verify(100)).state,'blocked')
    assert.deepEqual([d.state.saves,d.rows.length],[0,0])
    assert.deepEqual(d.records,before)
  })
  await t.test('保存応答の直前に回答と発注が同時に変更されたら仮保存を取り消す',async()=>{
    const d=customer(),port=d.open()
    const {intent,confirmation,pending}=await prepare(port)
    d.state.afterSave=()=>{d.records.quote.factory_response.line.carton_h_cm=d.records.purchase.snapshot.carton_height_cm=34}
    assert.equal((await port.accept(intent,confirmation)).state,'blocked')
    assert.deepEqual([d.state.saves,d.state.issued,d.rows.length],[1,0,0])
    assert.equal(await port.status(pending.requestId),null)
  })
  await t.test('30cm角・10kgの一致例。回答欠測中の控えは保留し、復旧時は同番号を再読',async()=>{
    const d=customer()
    const {quote,purchase}=d.records
    const line=quote.factory_response.line
    Object.assign(line,{carton_w_cm:30,carton_d_cm:30,carton_h_cm:30,gross_weight_kg:10})
    Object.assign(purchase.snapshot,{carton_width_cm:30,carton_depth_cm:30,carton_height_cm:30,gross_weight_kg:10})
    for(const packing of [d.basis.factory.packing,d.signed.factory.packing,d.shop.offer.packing])
      Object.assign(packing!,{outerMm:{length:300,width:300,height:300},grossGrams:10000})
    const port=d.open()
    const {intent,confirmation,pending,snapshot,issued}=await prepare(port)
    assert.doesNotMatch(JSON.stringify(snapshot),/factory_response|carton_w_cm|gross_weight_kg|pcs_per_carton/)
    const receipt=await port.accept(intent,confirmation)
    assert.equal(receipt.state,'review')
    d.committedReceipt(issued)
    const before=structuredClone([intent,d.rows,d.records])
    Reflect.deleteProperty(line,'pcs_per_carton')
    assert.equal(await port.status(pending.requestId),null)
    assert.equal(await d.open().recover(pending),null)
    assert.equal((await port.accept(intent,confirmation)).state,'blocked')
    line.pcs_per_carton=20
    assert.deepEqual(await port.status(pending.requestId),receipt)
    assert.deepEqual(await d.open().recover(pending),receipt)
    assert.deepEqual([intent,d.rows,d.records],before)
    assert.deepEqual([d.state.saves,d.state.issued,d.rows.length],[1,1,1])
  })
})

test('本人・法人を顧客の検収から導出し、承認した100個と工場発注の20個入を再注文。応答消失後は再ログインして照会だけ',async()=>{
  const {x,open,state,records,basis,signed,shop,rows,target,committedReceipt}=customer()
  const prior=structuredClone([x,records,basis,signed,shop])
  const port=open()
  const {snapshot,intent,confirmation,pending,issued}=await prepare(port)
  assert.equal(snapshot.shop.offer.packing?.unitsPerCarton,20)
  for(const privateValue of [id(21),id(7),'staff only','banks','historyReview','approval_packet_id'])
    assert.ok(!JSON.stringify(snapshot).includes(privateValue))
  assert.deepEqual([state.privateReads,state.connected.calls.length],[2,20])
  const cart=structuredClone(intent)
  state.loseReply=true
  await assert.rejects(port.accept(intent,confirmation),/再送せず/)
  committedReceipt(issued)
  assert.equal((await port.accept(intent,confirmation)).state,'blocked')
  const receipt={state:'review',requestId:pending.requestId,dealId:target,fingerprint:pending.fingerprint}
  assert.deepEqual(await port.status(pending.requestId),receipt)
  const saved=structuredClone(rows)
  x.login=null
  assert.equal(await port.status(pending.requestId),null)
  state.connected=local(example())
  x.login=actor
  const fresh=open()
  assert.equal(await fresh.status(pending.requestId),null)
  assert.deepEqual(await fresh.recover(pending),receipt)
  assert.deepEqual(await fresh.inspect(),{state:'checked'})
  assert.equal((await fresh.accept(intent,confirmation)).state,'blocked')
  assert.deepEqual([state.saves,state.issued,rows.length],[1,1,1])
  assert.deepEqual(state.owners,Array.from({length:state.privateReads},()=>[buyer,deal]))
  assert.deepEqual(rows,saved)
  assert.deepEqual(intent,cart)
  assert.deepEqual([x,records,basis,signed,shop],prior)
})

test('未認証、別法人、検収待ち、別案件は担当側を呼ばない。独立した明細、権利、担当の不足も止める',async()=>{
  for(const change of [x=>x.login=null,x=>x.account.company_id=id(99),
    x=>x.account.payload.role='admin',x=>x.case.payload.simple_status='shipped',
    x=>x.account.payload.dates[deal].receivedCount=2] as Change[]){
    const {open,state,x}=customer()
    change(x)
    assert.equal((await open().inspect()).state,'blocked')
    assert.equal((await open(id(99)).inspect()).state,'blocked')
    assert.equal(state.privateReads,0)
  }
  type Data=ReturnType<typeof customer>
  const edits:((d:Data)=>void)[]=[
    d=>d.state.signable=false,d=>d.state.assigned=id(99),d=>Object.assign(d.state.scope,{actorId:id(99)}),
    d=>Object.assign(d.state,{source:'record'}),d=>Object.assign(d.shop.design!,{rights:'pending'}),
    d=>d.records.deal.client_id=id(99),d=>d.records.agreement.snapshot.issuer.id=id(99),
    d=>d.records.agreement.snapshot.settlement='legacy',d=>d.records.purchase.id=id(99),
    d=>d.records.variant.specification.fields.packing='100個箱入り',d=>d.records.purchase.snapshot.pcs_per_carton=100,
    d=>d.records.quote.quantity=99,d=>d.records.quote.quantity_unit='巻',
    d=>d.x.packets.forEach(p=>p.snapshot.agreement_id=id(99)),
    d=>d.x.packets.forEach(p=>p.snapshot.revision=id(99)),
    d=>d.x.packets.forEach(p=>p.snapshot.company.id=id(99)),
    d=>d.x.packets.forEach(p=>p.snapshot.lines[0].quote_id=id(99)),
    d=>d.x.packets.forEach(p=>p.snapshot.lines[0].variant_id=id(99)),
    d=>d.x.packets.forEach(p=>Object.assign(p.snapshot.payment_conditions,
      {mode:'full_prepaid',balance_due:'before_shipment',upfront_jpy:'2787',shipment_required_jpy:'2787'})),
    d=>d.signed.price.tiers[0].quoteId=id(99),
  ]
  for(const [index,change] of edits.entries()){
    const d=customer()
    change(d)
    const result=await d.open().inspect()
    assert.ok(result.state==='blocked' || result.state==='quote','case '+index)
    assert.deepEqual(Object.keys(result).sort(),['reason','state'])
    assert.equal(d.state.saves,0)
  }
})

test('同じ番号・金額で双方の合意版が変わっても、旧画面と旧受付を新しい版に使えない',async()=>{
  const {open,state,x,records,rows,committedReceipt}=customer()
  const port=open(),other=open()
  const {snapshot,intent,confirmation,pending,issued}=await prepare(port)
  assert.equal((await other.inspect()).state,'ready')
  assert.equal((await port.accept(intent,confirmation)).state,'review')
  committedReceipt(issued)
  const saved=structuredClone(rows)
  for(const p of x.packets)p.snapshot.revision=id(99)
  records.agreement.snapshot.revision=records.offer.snapshot.revision=records.purchase.snapshot.agreement_revision=id(99)
  assert.equal((await other.verify(100)).state,'blocked')
  const next=await open().inspect()
  assert.equal(next.state,'ready')
  assert.notEqual(next.agreementTag,snapshot.agreementTag)
  assert.equal(await open().recover(pending),null)
  assert.equal(await port.status(pending.requestId),null)
  assert.deepEqual(rows,saved)
  assert.equal(state.saves,1)
})

test('同じ法人・検収・承認書類を閲覧できる別の顧客本人に受付を渡さない',async()=>{
  const {open,state,rows,committedReceipt}=customer()
  const port=open(),{intent,confirmation,pending,issued}=await prepare(port)
  assert.equal((await port.accept(intent,confirmation)).state,'review')
  committedReceipt(issued)
  const before=structuredClone(rows)
  const other=example()
  other.login=other.account.payload.id=other.account.payload.profileId=id(99)
  state.connected=local(other)
  assert.deepEqual(await state.connected.read(),expected)
  assert.equal(await port.status(pending.requestId),null)
  assert.equal(await open().recover(pending),null)
  assert.deepEqual(state.owners.at(-1),[{...buyer,actorId:id(99)},deal])
  state.connected=local(example())
  assert.equal((await open().recover(pending))?.requestId,pending.requestId)
  assert.deepEqual(rows,before)
})

test('顧客の見積・精算書だけで全て整合しても、営業の合意金額と違えば停止する',async()=>{
  const {x,state,open}=customer()
  for(const p of x.packets){
    Object.assign(p.snapshot,{subtotal:'2500',total:'2750',tax:'250'})
    Object.assign(p.snapshot.payment_conditions,{upfront_jpy:'1375',shipment_required_jpy:'1375',total_jpy:'2750'})
    Object.assign(p.snapshot.lines[0],{unit_jpy:'25',net:'2500',gross:'2750'})
  }
  for(const d of x.documents)d.total='2750'
  assert.deepEqual(await state.connected.read(),{...expected,previousTotalJpy:2750})
  assert.equal((await open().inspect()).state,'blocked')
  assert.deepEqual([state.privateReads,state.saves],[1,0])
})

test('仮保存中の担当・版・権利・検収の変更、読取不能と失効を確定前に止める',async()=>{
  const changes:((d:ReturnType<typeof customer>)=>void)[]=[
    d=>d.state.assigned=id(61),d=>d.x.login=null,d=>d.state.signable=false,
    d=>d.records.purchase.snapshot.agreement_revision=id(60),
    d=>d.x.account.payload.dates[deal].partial=true,d=>d.x.packets.forEach(p=>p.snapshot.revision=id(66)),
    d=>d.state.connected=local(d.x,()=>{throw Error('読み直し失敗')}),
    d=>d.state.now=Date.parse(d.records.agreement.expires_at),
  ]
  for(const [index,change] of changes.entries()){
    const d=customer(),port=d.open()
    const {intent,confirmation,pending}=await prepare(port)
    d.state.afterSave=()=>change(d)
    const reply=await port.accept(intent,confirmation)
    assert.ok(reply.state==='blocked' || reply.state==='quote','case '+index)
    assert.deepEqual([d.state.saves,d.state.issued,d.rows.length],[1,0,0])
    assert.equal(await port.status(pending.requestId),null)
  }
})

test('期限切れの価格と再照会失敗を新規受付に転用しない。未送信の内容を変更しない',async()=>{
  const d=customer(),port=d.open()
  const {intent,confirmation,pending}=await prepare(port)
  const cart=structuredClone(intent)
  d.state.now=Date.parse(d.records.offer.expires_at)
  const expired=await port.inspect()
  assert.equal(expired.state,'expired')
  assert.equal(expired.shop.offer.price,null)
  assert.equal((await port.accept(intent,confirmation)).state,'blocked')
  const retry=d.open()
  d.x.login=null
  assert.equal(await retry.recover(pending),null)
  d.x.login=actor
  assert.equal((await retry.inspect()).state,'blocked')
  assert.equal((await retry.accept(intent,confirmation)).state,'blocked')
  assert.deepEqual(intent,cart)
  assert.equal(d.state.saves,0)
})

// Synthetic staff evidence from the server's original confirmation. No pending
// browser record, selection, old session or cart is passed to the new reader.
async function lostSession(){
  const d=customer(),port=d.open()
  const {intent,confirmation,issued,pending}=await prepare(port)
  const prior=structuredClone([d.x,d.records,d.signed,d.basis,d.shop,intent])
  d.state.loseReply=true
  await assert.rejects(port.accept(intent,confirmation),/再送せず/)
  const link=d.committedReceipt(issued)
  d.state.connected=local(d.x)
  d.state.receiptReads=0
  const queries:unknown[]=[]
  d.state.readIssued=async(...key)=>{
    queries.push(key)
    return {count:1,rows:[link]}
  }
  return {...d,link,prior,intent,queries,port,confirmation,pending}
}

test('担当側の受付と取消を別端末・再認証・元の番号照会で共通に再確認し、再送しない',async t=>{
  type Data=Awaited<ReturnType<typeof lostSession>>
  const changes:Record<string,(d:Data)=>void>={
    '通常の顧客接続に旧演習の設定が混入':d=>{
      // @ts-expect-error The runtime must also reject a misconfigured untyped adapter.
      d.state.flags={isolatedDraftRecovery:true}
    },
    '発行元の読取なし':d=>d.state.readIssued=undefined,
    '同時保存の指定なし':d=>d.state.configure=tx=>{Reflect.deleteProperty(tx,'issueWithDraft')},
    '保存処理なし':d=>d.state.configure=tx=>{Reflect.deleteProperty(tx,'save')},
    '担当側の原本なし':d=>d.state.configure=tx=>{Reflect.deleteProperty(tx,'records')},
    '受付なし':d=>d.state.readIssued=async()=>({count:0,rows:[]}),
    '同じ受付の重複':d=>d.state.readIssued=async()=>({count:2,rows:[d.link,d.link]}),
    '取消と再発行':d=>d.state.readIssued=async()=>({count:2,rows:[{...d.link,status:'cancelled'},d.link]}),
    '書類再発行':d=>Object.assign(d.x.packets[1].snapshot,{reissue_kind:'replacement'}),
    '請求の原本が別書類':d=>d.x.packets[0].snapshot.document_id=id(97),
    '見積に請求書の写し':d=>d.x.packets[1].snapshot.type='invoice',
    '見積の原本欠落':d=>Reflect.deleteProperty(d.x.packets[1].snapshot,'document_id'),
    '保存後に複数明細':d=>d.rows[0]={...d.rows[0],lines:[d.rows[0].lines[0],d.rows[0].lines[0]]},
    '取消':d=>d.state.readIssued=async()=>({count:1,rows:[{...d.link,status:'cancelled'}]}),
    '照会中に取消':d=>{
      let reads=0
      d.state.readIssued=async()=>({count:1,rows:[{...d.link,status:++reads%2?'accepted':'cancelled'}]})
    },
    '別の受付もある':d=>d.state.readIssued=async()=>({count:2,rows:[d.link,{...d.link,requestId:id(97)}]}),
    '別本人':d=>d.link.actorId=id(97),
    '別番号':d=>d.link.requestId=id(97),
    '別の発行元':d=>d.link.proof='a'.repeat(64),
    '欠測':d=>d.state.readIssued=async()=>null,
    '読取失敗':d=>d.state.readIssued=async()=>{throw Error('staff only')},
    '同額の別版':d=>{
      for(const p of d.x.packets)p.snapshot.revision=id(99)
      const r=d.records
      r.agreement.snapshot.revision=r.offer.snapshot.revision=r.purchase.snapshot.agreement_revision=id(99)
    },
  }
  for(const [name,change] of Object.entries(changes))await t.test(name,async()=>{
    const d=await lostSession()
    const {port,pending,intent,confirmation,state,rows}=d
    const fresh=d.open()
    const receipt={state:'review',requestId:pending.requestId,dealId:d.target,fingerprint:pending.fingerprint}
    assert.deepEqual(await d.receipt(),receipt)
    assert.deepEqual(await fresh.recover(pending),receipt)
    assert.deepEqual(await port.status(pending.requestId),receipt)
    change(d)
    const before=structuredClone([d.x,d.records,d.signed,d.basis,d.shop,rows,intent,pending])
    const local=d.open()
    assert.deepEqual([await d.receipt(),await local.recover(pending),await port.status(pending.requestId)],
      [{state:'held'},null,null])
    for(const reader of [local,fresh,port]){
      assert.equal((await reader.inspect()).state,'blocked')
      assert.equal((await reader.accept(intent,confirmation)).state,'blocked')
    }
    assert.deepEqual([d.x,d.records,d.signed,d.basis,d.shop,rows,intent,pending],before)
    assert.deepEqual([state.saves,state.issued,rows.length],[1,1,1])
  })
})

function memoryCart(t:TestContext){
  // Exercise the real cart serializer and reader. Only the browser's key/value
  // store is in memory; count writes even if the same value is written again.
  const previous=Object.getOwnPropertyDescriptor(globalThis,'indexedDB')
  const rows=new Map<string,unknown>()
  let writes=0
  const db={close(){},transaction(){
    let aborted=false
    const tx={oncomplete(){},onabort(){},abort(){aborted=true;tx.onabort()},objectStore:()=>({
      get(key:string){
        const op={result:undefined as unknown,onsuccess(){}}
        // Consecutive read/write callbacks observe the last committed value.
        queueMicrotask(()=>{op.result=structuredClone(rows.get(key));op.onsuccess();if(!aborted)tx.oncomplete()})
        return op
      },
      put(value:unknown,key:string){writes++;rows.set(key,structuredClone(value))},
    })}
    return tx
  }}
  Object.defineProperty(globalThis,'indexedDB',{configurable:true,value:{open(){
    const op={result:db,onsuccess(){}}
    queueMicrotask(()=>op.onsuccess())
    return op
  }}})
  t.after(()=>{
    if(previous)Object.defineProperty(globalThis,'indexedDB',previous)
    else Reflect.deleteProperty(globalThis,'indexedDB')
  })
  return {get writes(){return writes}}
}

test('同額で発行書類だけが差し替われば復旧を保留。同じ明細の通常カートを変更しない',async t=>{
  const d=await lostSession()
  const cart=memoryCart(t)
  const entry=selectLine(d.shop,100,null)
  assert.equal(entry.state,'line')
  await saveBasket(d.shop,{...emptyBasket,revision:1,lines:[entry]})
  const before=await readBasket(d.shop,[d.shop])
  assert.deepEqual(before.lines[0].selection,d.intent.lines[0])
  assert.ok(before.lines[0].stamp)
  const original=d.x.packets[0].document_id
  const receipt=await d.receipt()
  assert.equal(receipt.state,'review')
  d.x.packets[0].document_id=d.x.packets[0].snapshot.document_id=id(97)
  assert.deepEqual(await d.receipt(),{state:'held'})
  assert.equal(await d.open().recover(d.pending),null)
  assert.equal(await d.port.status(d.pending.requestId),null)
  d.x.packets[0].document_id=d.x.packets[0].snapshot.document_id=original
  assert.deepEqual(await d.receipt(),receipt)
  assert.deepEqual(await readBasket(d.shop,[d.shop]),before)
  assert.deepEqual([cart.writes,d.state.saves,d.rows.length],[1,1,1])
})

test('通常カートで別商品だけを追加・削除しても、再ログイン後に元の再注文を復元できる',async t=>{
  const cart=memoryCart(t)
  const d=customer(),view=await d.open().inspect()
  assert.equal(view.state,'ready')
  const {shop}=view,choices=[shop,sampleChoices[3]]
  const first=selectLine(shop,100,null),added=selectLine(choices[1],5000,null)
  assert.equal(first.state,'line')
  assert.equal(added.state,'line')
  await saveBasket(shop,{...emptyBasket,revision:1,lines:[first]},undefined,deal)
  const ordinary=await readBasket(shop,choices)
  assert.equal(ordinary.lines[0].stamp,'')
  await assert.rejects(saveBasket(shop,{...ordinary,revision:2,
    lines:[{selection:added.selection,stamp:''}]}),/別の画面/)
  const other=putLine(ordinary.lines,added)
  assert.equal(other.state,'cart')
  await saveBasket(shop,{...ordinary,lines:other.lines,revision:2})
  const mixed=await readBasket(shop,choices)
  assert.deepEqual(mixed.lines.map(line=>line.stamp),['',added.stamp])
  assert.equal(reviewCart(shop,mixed.lines,mixed.payment,choices).state,'quote')
  await assert.rejects(saveBasket(shop,{...ordinary,revision:2}),/別の画面/)
  await saveBasket(shop,{...mixed,revision:3,lines:mixed.lines.slice(0,1)})
  assert.equal((await readBasket(shop,choices,id(99))).lines[0].stamp,'')
  assert.equal((await readBasket(shop,choices)).lines[0].stamp,'')
  d.state.connected=local(d.x)
  const fresh=await d.open().inspect()
  assert.equal(fresh.state,'ready')
  const restored=await readBasket(fresh.shop,[fresh.shop],deal)
  assert.deepEqual(restored.lines,[{selection:first.selection,stamp:first.stamp}])
  assert.equal(reviewCart(fresh.shop,restored.lines,restored.payment).state,'summary')
  assert.equal(putLine(restored.lines,first).state,'quote')
  assert.deepEqual([cart.writes,d.state.saves,d.rows.length],[3,0,0])
})

test('応答不明の再注文を別タブで同時照会。解除は1回だけで、その後の通常カートを消さない',async t=>{
  const cart=memoryCart(t),d=customer(),port=d.open()
  const {snapshot,intent,confirmation,pending}=await prepare(port)
  const {shop,agreementTag}=snapshot
  const entry=selectLine(shop,100,null)
  assert.equal(entry.state,'line')
  await saveBasket(shop,{...emptyBasket,revision:1,lines:[entry],pending:{...pending,agreementTag}},undefined,deal)
  d.state.loseReply=true
  await assert.rejects(port.accept(intent,confirmation),/再送せず/)
  d.state.connected=local(d.x)
  assert.equal(await heldReview({...buyer,actorId:id(94)}),null)
  const ordinary=await readBasket(shop,[shop])
  assert.equal(ordinary.lines[0].stamp,'')
  await assert.rejects(saveBasket(shop,{...ordinary,pending:null,revision:2}),/別の画面/)
  const tabs=await Promise.all([heldReview(buyer),heldReview(buyer)])
  const [left,right]=tabs
  assert.ok(left&&right)
  assert.equal(await left.matches(deal),true)
  assert.equal(await right.matches(id(99)),false)
  const receipts=await Promise.all([d.open().recover(pending),d.open().recover(pending)])
  assert.deepEqual(receipts.map(r=>r?.requestId),[pending.requestId,pending.requestId])
  const results=await Promise.allSettled([left,right].map(tab=>finishHeldReview(buyer,tab,()=>true)))
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  const cleared=await readBasket(shop,[shop])
  assert.deepEqual(cleared,{...emptyBasket,revision:2,accepted:[pending.selection]})
  await saveBasket(shop,{...cleared,revision:3,lines:[entry]})
  const before=await readBasket(shop,[shop])
  await assert.rejects(finishHeldReview(buyer,left,()=>true),/別の画面/)
  assert.deepEqual(await d.receipt(),receipts[0])
  assert.deepEqual(await readBasket(shop,[shop]),before)
  assert.deepEqual([cart.writes,d.state.saves,d.state.issued,d.rows.length],[3,1,1,1])
})

test('新規受付の返答が届いても発行元を読めない間は再確認を保留。同じ記録が戻れば再送せず復旧',async()=>{
  const d=customer(),port=d.open(),fresh=d.open()
  const {intent,confirmation,pending,issued}=await prepare(port)
  const receipt=await port.accept(intent,confirmation)
  assert.equal(receipt.state,'review')
  const before=structuredClone([d.records,d.rows,d.x,pending,intent])
  d.state.receiptReads=0
  const reader=d.state.readIssued
  d.state.readIssued=undefined
  assert.deepEqual(await d.receipt(),{state:'held'})
  assert.equal(await port.status(pending.requestId),null)
  assert.equal(await fresh.recover(pending),null)
  for(const reader of [port,fresh]){
    assert.equal((await reader.inspect()).state,'blocked')
    assert.equal((await reader.verify(100)).state,'blocked')
    assert.equal((await reader.accept(intent,confirmation)).state,'blocked')
  }
  assert.equal(d.state.receiptReads,0)
  d.state.readIssued=reader
  d.committedReceipt(issued)
  assert.deepEqual(await fresh.recover(pending),receipt)
  assert.deepEqual(await port.status(pending.requestId),receipt)
  assert.deepEqual(await d.receipt(),receipt)
  assert.deepEqual(await port.inspect(),{state:'checked'})
  assert.deepEqual([d.state.saves,d.state.issued,d.rows.length],[1,1,1])
  assert.deepEqual([d.records,d.rows,d.x,pending,intent],before)
})

test('照会の本人確認が返るまでに取り消された受付はどの入口でも保留',async t=>{
  for(const path of ['元案件','同端末','受付番号','復旧後の再確認','受付後の再確認'])
    await t.test(path,async()=>{
      const d=await lostSession()
      const {pending,port,intent,confirmation,link,state}=d
      const fresh=d.open()
      if(path==='復旧後の再確認')assert.equal((await fresh.recover(pending))?.state,'review')
      if(path==='受付後の再確認')assert.equal((await port.status(pending.requestId))?.state,'review')
      const prior=structuredClone([d.rows,d.records,d.x,intent,pending])
      let cancelled=false
      state.connected=local(d.x,(_,name,n)=>{if(name==='user' && n===2)cancelled=true})
      state.readIssued=async()=>({count:1,rows:[{...link,status:cancelled?'cancelled':'accepted'}]})
      if(path==='元案件')assert.deepEqual(await d.receipt(),{state:'held'})
      if(path==='同端末')assert.equal(await fresh.recover(pending),null)
      if(path==='受付番号')assert.equal(await port.status(pending.requestId),null)
      if(path==='復旧後の再確認')assert.equal((await fresh.inspect()).state,'blocked')
      if(path==='受付後の再確認')assert.equal((await port.inspect()).state,'blocked')
      assert.equal(cancelled,true)
      assert.equal((await port.accept(intent,confirmation)).state,'blocked')
      assert.deepEqual([state.saves,state.issued,d.rows.length],[1,1,1])
      assert.deepEqual([d.rows,d.records,d.x,intent,pending],prior)
    })
})

test('別端末。元案件から同じ本人の確定した受付1件を照会。未送信の内容、旧注文、保存済み明細は不変',async()=>{
  const d=await lostSession()
  const {x,records,signed,basis,shop,rows,intent,state,link,target}=d
  const before=structuredClone(rows)
  assert.deepEqual(await d.receipt(),{state:'review',requestId:link.requestId,dealId:target,fingerprint:rows[0].fingerprint})
  assert.deepEqual(d.queries,[[buyer,deal,target],[buyer,deal,target]])
  assert.equal(state.connected.calls.length,10)
  assert.deepEqual([state.saves,state.issued,state.receiptReads,rows.length],[1,1,2,1])
  assert.deepEqual(rows,before)
  assert.deepEqual([x,records,signed,basis,shop,intent],d.prior)
})

test('担当側に対応記録なし、件数不明・複数、取消、別本人・法人・案件、不完全な番号では受付を探さない',async()=>{
  const {state,receipt,link,rows}=await lostSession()
  const before=structuredClone(rows)
  const readers:HistoryTransaction['readIssued'][]=[
    undefined,async()=>null,async()=>{throw Error('staff only')},async()=>({count:0,rows:[]}),
    async()=>({count:NaN,rows:[link]}),
    async()=>({count:2,rows:[link]}),async()=>({count:1,rows:[link,link]}),
    async()=>({count:2,rows:[link,{...link,requestId:id(97)}]}),
    async()=>({count:1,rows:[{...link,status:'cancelled'}]}),
    ...['actorId','clientId','sourceId','dealId','proof','requestId'].map(field=>
      async()=>({count:1,rows:[{...link,[field]:field==='requestId'?'':id(97)}]})),
  ]
  for(const [i,read] of readers.entries()){
    state.readIssued=read
    assert.deepEqual(await receipt(),{state:'held'},'case '+i)
  }
  assert.deepEqual([state.receiptReads,state.saves],[0,1])
  assert.deepEqual(rows,before)
})

test('再ログイン本人・法人・元案件、割当・権利・価格の有効性を確かめてから対応記録を読む',async()=>{
  type Data=Awaited<ReturnType<typeof lostSession>>
  const edits:((d:Data)=>void)[]=[
    d=>d.x.login=null,d=>d.x.login=d.x.account.payload.id=d.x.account.payload.profileId=id(99),
    d=>d.x.account.company_id=id(99),d=>d.x.case.payload.simple_status='shipped',
    d=>d.state.assigned=id(99),d=>Object.assign(d.state.scope,{actorId:id(99)}),
    d=>Object.assign(d.state.scope,{clientId:id(99)}),
    d=>d.state.signable=false,d=>Object.assign(d.shop.design!,{rights:'pending'}),
    d=>d.state.now=Date.parse(d.records.offer.expires_at),d=>d.state.now=Date.parse(d.records.agreement.expires_at),
  ]
  for(const [i,edit] of edits.entries()){
    const d=await lostSession()
    edit(d)
    assert.deepEqual(await d.receipt(),{state:'held'},'case '+i)
    assert.deepEqual([d.queries.length,d.state.receiptReads,d.state.saves],[0,0,1])
  }
  const other=await lostSession()
  assert.deepEqual(await other.receipt(id(99)),{state:'held'})
  assert.deepEqual(other.queries,[])
})

test('同額の新版・別発行元・複数明細、照会中の取消・原本変更・失効を保留し、再送しない',async()=>{
  type Data=Awaited<ReturnType<typeof lostSession>>
  const edits:((d:Data)=>void)[]=[
    d=>{
      for(const p of d.x.packets)p.snapshot.revision=id(99)
      const r=d.records
      r.agreement.snapshot.revision=r.offer.snapshot.revision=r.purchase.snapshot.agreement_revision=id(99)
    },
    d=>d.link.proof='a'.repeat(64),d=>d.rows[0].historyReview=id(99),
    d=>d.rows[0]={...d.rows[0],actorId:id(99)},d=>d.rows[0]={...d.rows[0],clientId:id(99)},
    d=>d.rows[0]={...d.rows[0],dealId:id(99)},
    d=>d.rows[0]={...d.rows[0],lines:[d.rows[0].lines[0],d.rows[0].lines[0]]},d=>d.rows.pop(),
    d=>{
      let reads=0
      d.state.readIssued=async()=>({count:1,rows:[{...d.link,status:++reads===1?'accepted':'cancelled'}]})
    },
    d=>d.state.readIssued=async()=>{
      d.state.assigned=id(99)
      return {count:1,rows:[d.link]}
    },
    d=>d.state.readIssued=async()=>{
      d.state.now=Date.parse(d.records.offer.expires_at)
      return {count:1,rows:[d.link]}
    },
    d=>d.state.connected=local(d.x,(x,name,n)=>{if(name===packets && n===2)x.packets[0].snapshot.revision=id(99)}),
  ]
  for(const [i,edit] of edits.entries()){
    const d=await lostSession()
    edit(d)
    const before=structuredClone(d.rows)
    assert.deepEqual(await d.receipt(),{state:'held'},'case '+i)
    assert.deepEqual(d.rows,before)
    assert.deepEqual([d.state.saves,d.state.issued],[1,1])
  }
})

// Exercise only the authenticated owner boundary. The fixed statement is
// intercepted, never run on a database. No appointment, price or permission
// is supplied to the action by a browser.
async function ownerAction(){
  const d=await pricedIssuer()
  const {source,session,facts}=d
  const access=new AbortController()
  const state={rows:1,proofs:1,transactions:0,documents:0,assignment:0,adoption:0,pricing:0,reuse:0}
  type Sql=Parameters<PortalOwnerSource['assignment']>[0]
  const active=new Set<Sql>()
  const supplied=<K extends 'assignment'|'adoption'|'pricing'|'reuse'>(sql:Sql,key:K)=>{
    assert.ok(active.has(sql))
    state[key]++
    const record=facts[key]
    return record?{record:structuredClone(record),invalidated:access.signal}:null
  }
  const owner:PortalOwnerSource={
    now:source.now,
    ownerDb:(who,run)=>source.ownerDb(who,async tx=>{
      state.transactions++
      const sql:Sql={async query<T>(query:string,params?:unknown[]){
        if(query!==portalOrderSql)return tx.query<T>(query,params)
        assert.ok(active.has(sql))
        assert.deepEqual(params,[deal,company,actor])
        assert.match(query,/auth.uid\(\)=\$3 and public.my_client_id\(\)=d.client_id/)
        assert.match(query,/public.phase1_proofs\(d.id,f.id\)/)
        assert.match(query,/for share of .* nowait/)
        assert.doesNotMatch(query,/\b(bank|token|unit_price_usd|contact_email)\b/)
        state.documents++
        return {rows:Array.from({length:state.rows},()=>structuredClone({
          records:facts.records,proofs:Array(state.proofs).fill(facts.proof)}) as T)}
      }}
      active.add(sql)
      try{return await run(sql)}finally{active.delete(sql)}
    }),
    async assignment(sql,who,id){
      assert.deepEqual([who,id],[buyer,deal])
      return supplied(sql,'assignment')
    },
    async adoption(sql,who,key){
      assert.deepEqual([who,key.orderId,key.quoteId],[buyer,order,id(10)])
      return supplied(sql,'adoption')
    },
    async pricing(sql,who,key){
      assert.deepEqual([who,key.agreementId,key.variantId],[buyer,id(7),id(11)])
      return supplied(sql,'pricing')
    },
    async reuse(sql,who,key){
      assert.deepEqual([who,key.assignment],[buyer,d.control.assignment])
      return supplied(sql,'reuse')
    },
  }
  const send=(input:Parameters<typeof d.action>[2])=>createOwnerPortalAction(session,owner)(deal,actor,input,company)
  return {...d,send,owner,access,observed:state}
}

test('C04 通常購入 | 本人の合意・発注・顧客校正と別々の権利原本から確定。応答消失後の再照会は一件だけ',async()=>{
  const {send,observed,session,control,facts}=await ownerAction()
  const initial=structuredClone(facts.records)
  assert.deepEqual(await createOwnerPortalAction(session,null)(deal,actor,{action:'inspect'},company),{state:'held'})
  const first=await send({action:'inspect'})
  assert.equal(first.state,'ready')
  assert.deepEqual([first.quantity,first.totalJpy,first.item.cartons],[100,2787,5])
  assert.doesNotMatch(JSON.stringify(first),/10000000-|private|staff|factory|proofId|agreementId|addressId/)
  assert.ok(observed.transactions>0)
  for(const k of ['documents','assignment','adoption','pricing','reuse'] as const)
    assert.equal(observed[k],observed.transactions*2,k)
  const prepared=await send({action:'prepare',quantity:100,version:first.version})
  assert.equal(prepared.state,'ready')
  const accept={action:'accept',quantity:100,version:prepared.version} as const
  control.lost=true
  assert.equal((await send(accept)).state,'lookup')
  control.lost=false
  const receipt=await send({action:'receipt'})
  assert.equal(receipt.state,'review')
  assert.equal(receipt.requestId,control.current?.issued.requestId)
  assert.deepEqual(await send(accept),{state:'held'})
  assert.deepEqual([control.commits,control.saves],[1,1])
  assert.deepEqual(facts.records,initial)
})

test('C04 通常購入 | 本人・割当・原本・校正・金額不一致は未受付、失効は未送信の見積だけ',async()=>{
  const edits:Record<string,(d:Awaited<ReturnType<typeof ownerAction>>)=>void>={
    actor:d=>{d.x.login=id(501)},company:d=>Object.assign(d.facts.assignment,{clientId:id(502)}),
    case:d=>Object.assign(d.facts.records.purchase,{id:id(503)}),
    missing:d=>{d.observed.rows=0},duplicate:d=>{d.observed.rows=2},
    noProof:d=>{d.observed.proofs=0},twoProofs:d=>{d.observed.proofs=2},
    staff:d=>Object.assign(d.facts.proof!,{role:'staff'}),
    adoption:d=>Object.assign(d.facts,{adoption:null}),price:d=>Object.assign(d.facts,{pricing:null}),
    reuse:d=>Object.assign(d.facts,{reuse:null}),
    amount:d=>Object.assign(d.facts.pricing!.price.tiers[0],{grossJpy:2788}),
    stopped:d=>d.access.abort(),
  }
  for(const [label,edit] of Object.entries(edits)){
    const d=await ownerAction()
    edit(d)
    assert.deepEqual(await d.send({action:'inspect'}),{state:'held'},label)
    assert.equal(d.control.saves,0,label)
    if(label==='actor')assert.equal(d.observed.transactions,0)
  }
  const d=await ownerAction()
  d.state.now=Date.parse(d.facts.pricing!.price.expiresAt)
  const result=await d.send({action:'inspect'})
  assert.equal(result.state,'quote')
  assert.ok(!('totalJpy' in result)&&!('cart' in result))
  assert.equal(d.control.saves,0)
})

test('C04 通常購入 | 保存直後の同額改版・顧客校正変更・撤回を再読し控えも下書きも取消',async()=>{
  for(const event of ['pricing','proof','withdrawn']){
    const d=await ownerAction()
    const first=await d.send({action:'inspect'})
    assert.equal(first.state,'ready')
    const prepared=await d.send({action:'prepare',quantity:100,version:first.version})
    assert.equal(prepared.state,'ready')
    d.control.afterSave=()=>{
      if(event==='pricing')Object.assign(d.facts.pricing!,{revision:'2'})
      else if(event==='proof')d.facts.proof!.history[0].decisions.pop()
      else d.access.abort()
    }
    assert.notEqual((await d.send({action:'accept',quantity:100,version:prepared.version})).state,'review')
    assert.deepEqual([d.control.saves,d.control.commits,d.control.current],[1,0,null],event)
  }
})

// The host owns the active publications. The SQL stub serves only the
// signed-in approval; a browser cannot supply a publication or its ID.
async function publishedPurchase(){
  const d=await ownerAction()
  const {facts,owner,session}=d
  const publications:PortalPublicationRecords={
    destination:{purpose:'reorder',subject:structuredClone(facts.adoption!.subject),
      revision:'assigned-1',status:'approved',validFrom:'2027-01-01T00:00:00Z',validUntil:'2027-02-01T00:00:00Z'},
    adoption:facts.adoption!,pricing:facts.pricing!,reuse:facts.reuse!,
  }
  const approval={sourceId:deal,actorId:actor,clientId:company,agreementId:id(7),agreementRevision:id(8),
    agreementUntil:facts.records.agreement.expires_at}
  type Sql=Parameters<PortalOwnerSource['assignment']>[0]
  type Kind=keyof PortalPublicationRecords
  const state={missing:null as Kind|null,duplicate:null as Kind|null,reads:0,beforeCommit:()=>{}}
  const revisions=new Map<Kind,AbortController>()
  const open=new Set<Sql>()
  const host:PortalPublications={
    now:owner.now,
    ownerDb:(who,run,validate)=>owner.ownerDb(who,async tx=>{
      // The surrounding fixture stages the private #9 pair. The shared
      // connection decides whether that staged transaction may commit.
      const client=await session()
      let committed=false
      const shared=createBuyerTransactions(client,{
        now:owner.now,invalidated:new AbortController().signal,
        async begin(){},async commit(){committed=true},async rollback(){},discard(){assert.fail('unexpected discard')},
        async query<T>(command:string,params?:unknown[]){
          if(command===buyerSessionSql)return {rows:[{...buyer,profileVersion:'1',backend:1,started:'synthetic'} as T]}
          if(command!==portalBuyerSql)return tx.query<T>(command,params)
          assert.deepEqual(params,[deal,company,actor])
          assert.match(command,/r.created_by=p.id/)
          assert.match(command,/p.id=auth.uid\(\).*p.client_id=public.my_client_id\(\)/)
          assert.doesNotMatch(command,/parent_deal_id|sales_user_id|bank|token/)
          return {rows:[structuredClone(approval) as T]}
        },
      })
      const result=await shared.ownerDb(who,async sql=>{
        assert.ok(shared.owns(sql))
        open.add(sql)
        try{return await run(sql)}finally{open.delete(sql)}
      },()=>{state.beforeCommit();validate()})
      assert.ok(committed)
      return result
    }),
    async current(sql,kind,origin){
      assert.ok(open.has(sql))
      assert.equal(origin,deal)
      state.reads++
      if(kind===state.missing)return null
      const source=publications[kind],control=new AbortController()
      revisions.set(kind,control)
      return {complete:true,invalidated:control.signal,rows:kind===state.duplicate?[source,source]:[source]}
    },
  }
  const send=(command:Parameters<typeof d.send>[0])=>
    createOwnerPortalAction(session,createPortalOwnerSource(host))(deal,actor,command,company)
  const prepare=async()=>{
    const first=await send({action:'inspect'})
    assert.equal(first.state,'ready')
    const ready=await send({action:'prepare',quantity:100,version:first.version})
    assert.equal(ready.state,'ready')
    assert.equal(ready.totalJpy,2787)
    return {action:'accept',quantity:100,version:ready.version} as const
  }
  return {send,prepare,publications,approval,state,revisions,control:d.control,clock:d.state,records:facts.records}
}

test('C04 発行先 | 単品の本人受付は再照会を含め1件。別の発行版では金額が同じでも旧確認を使わない',async()=>{
  const d=await publishedPurchase()
  const old=await d.prepare()
  Object.assign(d.publications.destination,{revision:'assigned-2'})
  assert.deepEqual(await d.send(old),{state:'held'})
  assert.equal(d.control.saves,0)
  const fresh=await d.prepare()
  const accepted=await d.send(fresh)
  assert.equal(accepted.state,'review')
  assert.deepEqual(await d.send({action:'receipt'}),accepted)
  assert.deepEqual(await d.send(fresh),{state:'held'})
  assert.deepEqual([d.control.commits,d.control.saves],[1,1])
})

test('C04 発行先 | 承認本人違いは原本参照なし。合意の相違、欠測、重複、撤回は保留',async()=>{
  const d=await publishedPurchase()
  const inspect=()=>d.send({action:'inspect'})
  for(const field of ['actorId','clientId','agreementId','agreementRevision'] as const){
    const saved=d.approval[field]
    d.approval[field]=id(810)
    assert.deepEqual(await inspect(),{state:'held'},field)
    if(field==='actorId'||field==='clientId')assert.equal(d.state.reads,0)
    d.approval[field]=saved
  }
  for(const field of ['missing','duplicate'] as const){
    for(const kind of ['destination','adoption','pricing','reuse'] as const){
      d.state[field]=kind
      assert.deepEqual(await inspect(),{state:'held'},field+' '+kind)
    }
    d.state[field]=null
  }
  Object.assign(d.publications.destination,{status:'withdrawn'})
  assert.deepEqual(await inspect(),{state:'held'})
  assert.equal(d.control.saves,0)
})

test('C04 発行先 | 最終再読直後の失効と期限到達は下書きと控えの両方を戻す',async()=>{
  for(const kind of ['destination','pricing','adoption','reuse','until','agreement'] as const){
    const d=await publishedPurchase()
    const next=new Date(d.clock.now+1).toISOString()
    if(kind==='agreement'){
      d.approval.agreementUntil=next
      Object.assign(d.records.agreement,{expires_at:next})
    }
    if(kind==='until')Object.assign(d.publications.destination,{validUntil:next})
    const confirmation=await d.prepare()
    d.state.beforeCommit=()=>{
      if(!d.control.saves)return
      if(kind==='until'||kind==='agreement')d.clock.now=Date.parse(next)
      else d.revisions.get(kind)!.abort()
    }
    assert.notEqual((await d.send(confirmation)).state,'review')
    assert.deepEqual([d.control.saves,d.control.commits,d.control.current],[1,0,null],kind)
  }
})

test('invoice connects the original unpaid order to its own schedule without charging',async t=>{
  const data=example()
  data.account.payload.orders=[]
  data.case.payload.simple_status='quote_confirmed'
  data.case.payload.document.stage='invoice'
  data.documents[0].stage='invoice'
  const {db,calls}=local(data)
  const ref={clientId:company,dealId:deal,agreementId:id(7),seq:1,offerId:order100.offerId,round:1,orderRevision:id(8)}
  const basis={kind:'approved' as const,reference:'isolated cup'}
  const price={...priceBook,basis,tiers:[{...priceBook.tiers[0],quoteId:id(10)}]}
  const shop={...sampleShop,offer:{product:{...paperCup,basis},packing:{...carton,basis},price}}
  const line=selectLine(shop,100,null)
  assert.equal(line.state,'line')
  const cart=[{selection:line.selection,stamp:line.stamp}]
  const financing={...sampleShop.financing!,selections:[line.selection],dueDates:['2027-01-25','2027-02-25','2027-03-25']}
  const contract={...ref,actorId:actor,contractId:id(35),reference:financing.reference,revision:1}
  const grant={actorId:actor,order:ref,invoiceId:invoice,approvalId:quote,issuerId:id(9),variantId:id(11),
    quoteId:id(10),selection:line.selection,openJpy:2787,balanceRevision:1,terms:contract,conditionsVersion:'payer-v1'}
  const assignment={actorId:actor,clientId:company,dealId:deal}
  const controller=new AbortController()
  let fee:number|null=60
  const records:InvoiceInstalments={
    link:async(owner,caseId)=>owner.actorId===actor&&owner.clientId===company&&caseId===deal?{record:grant,invalidated:controller.signal}:null,
    current:async()=>({scope:buyer,assignment,active:true,terms:contract,agreementUntil:financing.expiresAt,
      cart,choices:[{...shop,financing}]}),
    balance:async()=>({state:'read',order:{...order100,...ref,source:'record'},assignedId:id(55),issuerId:id(9),
      revision:id(8),invoiceId:invoice,approvalId:quote,quoteId:id(10),variantId:id(11),
      specRevision:line.selection.specRevision,priceRevision:line.selection.priceRevision,openJpy:2787,canPay:false}),
    offer:async()=>({source:'synthetic',terms:contract,status:'confirmed',selections:financing.selections,
      currency:'JPY',expiresAt:financing.expiresAt,principalJpy:2787,customerFeeJpy:fee,count:3,totalJpy:2847,
      payments:financing.dueDates.map(dueOn=>({dueOn,amountJpy:949}))}),
    nowMs:()=>shop.nowMs,
  }
  const read=(tag?:string)=>readCustomerInstalments(db,deal,records,tag)
  const open=await read()
  assert.equal(open.state,'read')
  assert.deepEqual([open.orderUpfrontJpy,open.principalJpy,open.customerFeeJpy,open.totalJpy,open.canPay,
    open.payments.map(p=>p.amountJpy)],[1394,2787,60,2847,false,[949,949,949]])
  assert.equal((await read(open.tag)).state,'read')
  financing.dueDates[2]='2027-03-26'
  assert.deepEqual(await read(open.tag),{state:'changed',canPay:false})
  const hold={state:'held',canPay:false}
  fee=null
  assert.deepEqual(await read(),hold)
  fee=60
  grant.openJpy=1393
  assert.deepEqual(await read(),hold)
  grant.openJpy=2787
  await t.test('C07 契約と購入者負担を別々に照合。改版・失効後は旧提示を使わない',async t=>{
    const binding=structuredClone({invoiceId:invoice,approvalId:quote,issuerId:id(9),variantId:id(11),quoteId:id(10),
      balanceRevision:1,terms:contract,conditionsVersion:'payer-v1'})
    const lender={source:'synthetic' as const,lenderId:id(62),key:binding,status:'approved' as const,
      validFrom:'2027-01-01T00:00:00Z',validUntil:'2027-01-10T00:00:00Z'}
    const offer={status:'confirmed' as const,currency:'JPY' as const,selections:structuredClone(financing.selections),
      expiresAt:financing.expiresAt,principalJpy:2787,customerFeeJpy:60 as number|null,totalJpy:2847,count:3,
      payments:financing.dueDates.map(dueOn=>({dueOn,amountJpy:949}))}
    const buyerKey=structuredClone(binding)
    let payer:'merchant'|'customer'='customer',revokeAt=0
    const consent=new AbortController(),release=new AbortController()
    let balances=0
    const provider:InvoiceInstalmentRecords={
      link:records.link,current:records.current,nowMs:records.nowMs,
      balance:async(...args)=>{
        if(++balances===revokeAt)release.abort()
        return records.balance(...args)
      },
      contract:async lookup=>lookup.actorId===actor&&lookup.clientId===company&&lookup.dealId===deal&&lookup.invoiceId===invoice?
        {record:lender,invalidated:consent.signal}:null,
      buyerTerms:async()=>({record:{source:'synthetic',lenderId:id(62),key:buyerKey,payer,offer},invalidated:release.signal}),
    }
    const show=(tag?:string)=>readCustomerInstalments(db,deal,provider,tag)
    const changed={state:'changed',canPay:false}
    const original=await show()
    assert.equal(original.state,'read')
    assert.deepEqual([original.source,original.customerFeeJpy,original.totalJpy,original.expiresAt,original.canPay],
      ['synthetic',60,2847,lender.validUntil,false])
    assert.doesNotMatch(JSON.stringify(original),/lenderId|contractId|actorId|invoiceId|assignedId/)
    await t.test('C07 未収請求ごとの割当と両発行元。別会社・同額の差替え・再読中の失効は金額を返さない',async t=>{
      const issuers={source:'synthetic' as const,assignedId:id(55),lenderId:id(62),contract:id(63),buyerTerms:id(64)}
      const link={...structuredClone(grant),issuers}
      const signed={...structuredClone(lender),publisherId:id(63)}
      const terms={source:'synthetic' as const,lenderId:id(62),publisherId:id(64),key:structuredClone(buyerKey),
        payer:'customer' as const,offer:structuredClone(offer)}
      const stop=new AbortController()
      const page=<T>(rows:T[],signal=stop.signal)=>({complete:true as const,rows,invalidated:signal})
      let reads=0
      const publications:PortalInstalmentSources={
        current:provider.current,balance:provider.balance,nowMs:provider.nowMs,
        async assignment(owner,caseId){
          reads++
          return owner.actorId===actor&&owner.clientId===company&&caseId===deal?page([link]):null
        },
        async contract(lookup){
          assert.deepEqual(lookup,{actorId:actor,clientId:company,dealId:deal,invoiceId:invoice})
          return page([signed])
        },
        async buyerTerms(lookup){
          assert.deepEqual(lookup,{actorId:actor,clientId:company,dealId:deal,invoiceId:invoice})
          return page([terms])
        },
      }
      const view=(tag?:string,source=publications)=>readPortalInstalments(db,deal,source,tag)
      const initial=await view()
      assert.equal(initial.state,'read')
      assert.deepEqual(initial,{...original,tag:initial.tag})
      assert.notEqual(initial.tag,original.tag)
      assert.equal(reads,2)
      assert.deepEqual(await view(initial.tag),initial)
      assert.deepEqual(await view(original.tag),changed)
      await t.test('請求書の閲覧からはその原本だけ。旧版、申告中、見本や期日・負担の欠落は非表示',async t=>{
        t.mock.timers.enable({apis:['Date'],now:shop.nowMs})
        const opened=structuredClone(data)
        const setDueDate=(day:string)=>opened.packets.forEach(packet=>Object.assign(packet.snapshot,{due_date:day}))
        setDueDate('2027-02-10')
        const snapshot={...structuredClone(data.packets[0].snapshot),deal_id:deal,client_id:company,due_date:'2027-02-10'}
        const context={packet_id:invoice,snapshot,current_price:true,decision:null,paid_in_full:false,
          confirmed_jpy:'0',reports:[],payment_totals:{gross_jpy:'0',refund_jpy:'0',net_jpy:'0'}}
        const {db}=local(opened,undefined,undefined,()=>context)
        // In-memory stand-ins for the three owners of published records.
        const allocation={...link,issuers:{...issuers,source:'record' as const}}
        const agreement={...signed,source:'record' as const}
        const schedule={...structuredClone(terms),source:'record' as const}
        let assignments=0
        const issued:IssuedInstalmentSources={
          current:provider.current,nowMs:provider.nowMs,
          assignment:async()=>{assignments++;return page([allocation])},
          contract:async()=>page([agreement]),
          buyerTerms:async()=>page([schedule]),
          async balance(owner,caseId){
            const record=await records.balance(owner,caseId)
            assert.equal(record.state,'read')
            return {record,balanceRevision:1,invalidated:stop.signal}
          },
        }
        const show=(tag?:string)=>readInvoiceInstalments(db,invoice,context,issued,tag)
        const due=snapshot.payment_conditions
        const beforeShipment={...due,balance_due:'before_shipment',shipment_required_jpy:'2787'}
        for(const change of [{document_id:id(90)},{revision:id(91)},{client_id:id(92)},{due_date:''},{type:'quotation'},
          {company:{id:id(93)}},{number:'TEST-I2'},{due_date:'2027-02-11'},{payment_conditions:beforeShipment},
          {payment_conditions:{...due,upfront_jpy:'1393'}},{payment_conditions:{...due,shipment_required_jpy:'1393'}},
          {payment_conditions:{...due,rounding:'floor'}},{lines:[{...snapshot.lines[0],variant_id:id(95)}]}]){
          assert.deepEqual(await readInvoiceInstalments(db,invoice,{...context,snapshot:{...snapshot,...change}},issued),hold)
        }
        const old=id(93)
        assert.deepEqual(await readInvoiceInstalments(db,old,{...context,packet_id:old},issued),hold)
        assert.deepEqual(await readInvoiceInstalments(db,invoice,{...context,current_price:false},issued),hold)
        const report={id:id(94),amount_jpy:'80',paid_on:'2027-01-04',status:'pending'}
        assert.deepEqual(await readInvoiceInstalments(db,invoice,{...context,reports:[report]},issued),hold)
        assert.equal(assignments,0)
        assert.deepEqual(await readInvoiceInstalments(db,invoice,context,{...issued,assignment:publications.assignment,
          contract:publications.contract,buyerTerms:publications.buyerTerms}),hold)
        const result=await show()
        assert.equal(result.state,'read')
        assert.deepEqual(result,{...initial,source:'record',tag:result.tag})
        assert.deepEqual(await show(result.tag),result)
        // A plain balance has no finance edition or revocation signal.
        // A clock mismatch must stop before the lender is consulted.
        let requests=0
        const issuedCase={...issued,contract:async()=>{requests++;return page([agreement])}}
        assert.deepEqual(await readPortalInstalments(db,deal,{...issuedCase,balance:provider.balance}),hold)
        assert.deepEqual(await readIssuedInstalments(db,deal,{...issuedCase,nowMs:()=>shop.nowMs+86400000}),hold)
        assert.equal(requests,0)
        assert.deepEqual(await readIssuedInstalments(db,deal,{...issuedCase,contract:async()=>{requests++;return null}}),hold)
        assert.equal(requests,1)
        assert.deepEqual(await readIssuedInstalments(db,deal,issuedCase),result)
        assert.equal(requests,3)
        // Keep the lender's schedule intact. A wrapper cannot turn a
        // demonstration or a different contract edition into this invoice.
        const supplied={...schedule.offer,source:schedule.source,terms:structuredClone(contract)}
        const withSchedule=(offer:PublishedInstalmentOffer)=>
          ({...issued,buyerTerms:async()=>page([{...schedule,offer}])})
        const full=await readInvoiceInstalments(db,invoice,context,withSchedule(supplied))
        assert.equal(full.state,'read')
        assert.deepEqual(full,{...result,tag:full.tag})
        const demo=await records.offer(contract)
        assert.ok(demo)
        for(const wrong of [demo,{...supplied,terms:{...contract,revision:2}}]){
          assert.deepEqual(await readInvoiceInstalments(db,invoice,context,withSchedule(wrong)),hold)
          assert.deepEqual(await readInvoiceInstalments(db,invoice,context,withSchedule(wrong),full.tag),changed)
        }
        const packet:Record<string,unknown>={...snapshot}
        delete packet.deal_id
        delete packet.client_id
        assert.deepEqual(await readInvoiceInstalments(db,invoice,{...context,snapshot:packet},issued,result.tag),result)
        assert.deepEqual(await readInvoiceInstalments(db,invoice,{...context,snapshot:{...packet,deal_id:deal}},issued),hold)
        const pointer={id:invoice,deal,stage:'invoice'}
        const payment={...context,snapshot:packet}
        const paid=local(structuredClone(opened),undefined,undefined,()=>payment)
        const fromCase=(target=paid.db)=>readPaymentInstalments(target,deal,pointer,issued,result.tag)
        assert.deepEqual(await fromCase(),result)
        assert.equal(paid.calls.filter(call=>call==='client_finance_context').length,2)
        const seen=assignments
        for(const change of [{stage:'settled'},{id:old},{deal:old}])
          assert.deepEqual(await readPaymentInstalments(paid.db,deal,{...pointer,...change},issued),hold)
        for(const change of [{reports:[report]},{confirmed_jpy:'80',payment_totals:{gross_jpy:'80',refund_jpy:'0',net_jpy:'80'}},
          {payment_totals:{gross_jpy:'80',refund_jpy:'80',net_jpy:'0'}},{snapshot:{...packet,revision:old}}]){
          const current=local(structuredClone(opened),undefined,undefined,()=>({...payment,...change}))
          assert.deepEqual(await fromCase(current.db),hold)
          // The already opened document is unchanged. A later payment or
          // replacement must still stop both routes before lender assignment.
          assert.deepEqual(await readInvoiceInstalments(current.db,invoice,context,issued,result.tag),hold)
        }
        assert.equal(assignments,seen)
        const fromInvoice=(login:typeof db)=>readInvoiceInstalments(login,invoice,context,issued,result.tag)
        for(const lookup of [fromCase,fromInvoice]){
          let reads=0
          const pending=local(structuredClone(opened),undefined,undefined,()=>++reads===1?payment:{...payment,reports:[report]})
          assert.deepEqual(await lookup(pending.db),hold)
          assert.equal(reads,2)
        }
        assert.deepEqual(await readPaymentInstalments(paid.db,deal,pointer,null),hold)
        // A correction while the last invoice is loading must invalidate
        // the terms even if the finance and payment amounts have not moved.
        const atFinalPacket=(change:()=>void)=>local(structuredClone(opened),(_,name,n)=>{
          if(name===packets&&n===2)change()
        },undefined,()=>payment).db
        const midnight=atFinalPacket(()=>t.mock.timers.setTime(Date.parse('2027-01-06T00:00:00+09:00')))
        assert.deepEqual(await fromCase(midnight),changed)
        t.mock.timers.setTime(shop.nowMs)
        assert.deepEqual(await fromCase(atFinalPacket(()=>{financing.fee=61})),changed)
        financing.fee=60
        const originalDay=financing.dueDates[0]
        financing.dueDates[0]=schedule.offer.payments[0].dueOn='2027-01-05'
        let now=shop.nowMs
        const today={...issued,nowMs:()=>now}
        const before=await readInvoiceInstalments(db,invoice,context,today)
        assert.equal(before.state,'read')
        const rollover=atFinalPacket(()=>{now=Date.parse('2027-01-06T00:00:00+09:00')})
        assert.deepEqual(await readInvoiceInstalments(rollover,invoice,context,today,before.tag),changed)
        financing.dueDates[0]=schedule.offer.payments[0].dueOn=originalDay
        for(const change of [{due_date:'2027-02-11'},{payment_conditions:beforeShipment}]){
          const revised=local(structuredClone(opened),(x,name,n)=>{
            if(name===packets&&n===2)x.packets.forEach(p=>Object.assign(p.snapshot,change))
          },undefined,()=>context)
          assert.deepEqual(await readInvoiceInstalments(revised.db,invoice,context,issued,result.tag),hold)
        }
        snapshot.due_date='2027-02-11'
        assert.deepEqual(await show(result.tag),hold)
        setDueDate(snapshot.due_date)
        assert.deepEqual(await show(result.tag),changed)
        assert.equal((await show()).state,'read')
        const lost=local(structuredClone(opened),(x,name,n)=>{if(name==='user'&&n===2)x.login=null},undefined,()=>context)
        assert.deepEqual(await readInvoiceInstalments(lost.db,invoice,context,issued),hold)
        schedule.offer.customerFeeJpy=null
        assert.deepEqual(await readPaymentInstalments(paid.db,deal,pointer,issued),hold)
        assert.deepEqual(await show(),hold)
        schedule.offer.customerFeeJpy=60
        schedule.offer.payments[0].dueOn=''
        assert.deepEqual(await show(),hold)
      })
      await t.test('独立した経理残高を本人の割当と照合し、同額改版・照会中の撤回を見逃さない',async()=>{
        const assigned=structuredClone(link),agreement=structuredClone(signed),conditions=structuredClone(terms)
        const firstBalance=new AbortController(),secondBalance=new AbortController()
        let edition=1,financeReads=0
        const issued:IssuedInstalmentSources={
          ...publications,
          assignment:async()=>page([assigned]),
          contract:async()=>page([agreement]),
          buyerTerms:async()=>page([conditions]),
          async balance(owner,caseId){
            ++financeReads
            assert.deepEqual([owner.actorId,owner.clientId,caseId],[actor,company,deal])
            const record=await records.balance(owner,caseId)
            assert.equal(record.state,'read')
            return {record,balanceRevision:edition,invalidated:financeReads%2?firstBalance.signal:secondBalance.signal}
          },
        }
        const check=(tag?:string,source=issued)=>readIssuedInstalments(db,deal,source,tag)
        const current=await check()
        assert.deepEqual(current,initial)
        assert.equal(financeReads,2)
        assert.deepEqual(await check(initial.tag,{...issued,balance:async()=>null}),hold)
        assigned.actorId=id(76)
        assert.deepEqual(await check(),hold)
        assigned.actorId=actor
        assert.equal(financeReads,2)
        assigned.issuers.assignedId=id(77)
        assert.deepEqual(await check(),hold)
        assigned.issuers.assignedId=id(55)
        edition=2
        assert.deepEqual(await check(initial.tag),hold)
        assigned.balanceRevision=2
        assert.deepEqual(await check(),hold)
        agreement.key.balanceRevision=conditions.key.balanceRevision=2
        assert.deepEqual(await check(initial.tag),changed)
        const revised=await check()
        assert.equal(revised.state,'read')
        assert.notEqual(revised.tag,initial.tag)
        assert.deepEqual(revised,{...initial,tag:revised.tag})
        financeReads=0
        const revoked=local(structuredClone(data),(_,name,n)=>{if(name==='user'&&n===2)firstBalance.abort()})
        assert.deepEqual(await readIssuedInstalments(revoked.db,deal,issued,revised.tag),changed)
        assert.equal(financeReads,2)
        assert.equal(firstBalance.signal.aborted,true)
        assert.equal(secondBalance.signal.aborted,false)
        assert.deepEqual(await check(),hold)
      })
      for(const assignment of [async()=>null,async()=>page([]),async()=>page([link,link])])
        assert.deepEqual(await view(undefined,{...publications,assignment}),hold)
      assert.deepEqual(await view(undefined,{...publications,contract:async()=>page([signed,signed])}),hold)
      assert.deepEqual(await view(undefined,{...publications,buyerTerms:async()=>page([])}),hold)
      const before=reads
      data.login=null
      assert.deepEqual(await view(),hold)
      data.login=actor
      data.account.company_id=id(70)
      assert.deepEqual(await view(),hold)
      data.account.company_id=company
      assert.equal(reads,before)
      data.login=data.account.payload.id=data.account.payload.profileId=id(71)
      assert.deepEqual(await view(),hold)
      data.login=data.account.payload.id=data.account.payload.profileId=actor
      issuers.assignedId=id(72)
      assert.deepEqual(await view(),hold)
      issuers.assignedId=id(55)
      signed.lenderId=terms.lenderId=id(73)
      assert.deepEqual(await view(),hold)
      signed.lenderId=terms.lenderId=id(62)
      signed.publisherId=id(74)
      assert.deepEqual(await view(initial.tag),changed)
      signed.publisherId=id(63)
      terms.publisherId=id(75)
      assert.deepEqual(await view(),hold)
      issuers.buyerTerms=id(75)
      assert.deepEqual(await view(initial.tag),changed)
      const renewed=await view()
      assert.equal(renewed.state,'read')
      assert.deepEqual(renewed,{...initial,tag:renewed.tag})
      assert.notEqual(initial.tag,renewed.tag)
      assert.deepEqual(await view(renewed.tag),renewed)
      const switched=local(structuredClone(data),(x,name,n)=>{if(name==='user'&&n===2)x.login=null})
      assert.deepEqual(await readPortalInstalments(switched.db,deal,publications,renewed.tag),hold)
      const revoked=local(structuredClone(data),(_,name,n)=>{if(name==='user'&&n===2)stop.abort()})
      assert.deepEqual(await readPortalInstalments(revoked.db,deal,publications,renewed.tag),changed)
      assert.equal(stop.signal.aborted,true)
      assert.deepEqual(await view(),hold)
    })
    payer='merchant'
    assert.deepEqual(await show(),hold)
    payer='customer'
    offer.customerFeeJpy=null
    assert.deepEqual(await show(),hold)
    offer.customerFeeJpy=60
    binding.terms.revision++
    assert.deepEqual(await show(original.tag),changed)
    contract.revision++
    assert.deepEqual(await show(),hold)
    buyerKey.terms.revision++
    grant.conditionsVersion=binding.conditionsVersion=buyerKey.conditionsVersion='payer-v2'
    assert.deepEqual(await show(original.tag),changed)
    const renewed=await show()
    assert.equal(renewed.state,'read')
    assert.notEqual(original.tag,renewed.tag)
    assert.deepEqual(await show(renewed.tag),renewed)
    const corrected=local(structuredClone(data),(_,name,n)=>{
      if(name===packets&&n===2)offer.customerFeeJpy=61
    })
    assert.deepEqual(await readCustomerInstalments(corrected.db,deal,provider,renewed.tag),changed)
    offer.customerFeeJpy=60
    const expired={...provider,nowMs:()=>Date.parse(lender.validUntil)}
    assert.deepEqual(await readCustomerInstalments(db,deal,expired,renewed.tag),changed)
    revokeAt=balances+2
    assert.deepEqual(await show(renewed.tag),changed)
    assert.equal(release.signal.aborted,true)
    assert.deepEqual(await show(),hold)
  })
  data.documents[0].stage='settled'
  assert.deepEqual(await read(),hold)
  assert.equal(calls.includes(queue),false)
})
