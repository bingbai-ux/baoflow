import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { PurchaseStock } from '../src/lib/finance/purchase-stock'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { readCurrentOrderSupply, readDeliveryBalance, readOrderStock, readOrderStockByPurchase, readOrderSupplyByPurchase,
  readPurchaseDeliveryReview, readPurchaseInboundAllocation, preparePurchaseInboundInput, readCartonSelection, prepareReviewedCarton, readPurchaseInboundReceipt,
  readReplenishmentByPurchase, readSubmittedInboundReceipt } from '../src/lib/finance/delivery-balance'
import { bindAssignedUsageCatalog, bindOrderedStockCatalog, bindStockUsageCatalog, createSupplyReader, issuedCaseSupply, issuedPurchaseSupply, readCaseSupply, readCaseUsageCatalog, readPurchaseSupply,
  type PurchaseSupplyRecords, type SupplyIssuer, type SupplyRecords } from '../src/lib/finance/supply-records'
import { carton, paperCup, priceBook } from './fixtures/standard-cup'

const uuid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const ref={clientId:uuid(1),dealId:uuid(2),agreementId:'signed',seq:1}
const today='2027-01-07',received='2027-01-05'
const terms={mode:'half_prepaid',balance_due:'after_delivery',upfront_jpy:'1394',shipment_required_jpy:'1394',
  total_jpy:'2787',rounding:'half_upfront_ceil_yen'}
const deal={deal_id:ref.dealId},owner={...deal,client_id:ref.clientId}
const plan=(id:string,quantity:number)=>({
  id,...owner,order_id:'po',factory_id:'factory',quantity,created_at:'2027-01-04T14:00:00Z',
  snapshot:{phase1:true,quantity_unit:'個'},fulfillment_loads:{lot_id:'lot',shipping_ref:'ref-'+id,pickup_on:'2027-01-04'},
  shipment_delivery_documents:[{id:'doc-'+id,document_number:'no-'+id,snapshot:{plan_id:id,client_id:ref.clientId,
    quantity,quantity_unit:'個',shipping_ref:'ref-'+id,received_on:received}}],
  shipment_mail_receipts:[{id:'sent-'+id,event_key:id+':delivery',status:'accepted'}]})
const inspect=(id:string,plan_id:string,accepted:number,defective=0,resolves:string|null=null)=>({
  id,plan_id,accepted,defective,resolves,received_on:received,created_by:'buyer'})
const receipt=(row:ReturnType<typeof inspect>)=>({id:row.id,plan_id:row.plan_id,quantity:row.accepted,
  received_on:row.received_on,created_by:row.created_by})
function example(){
  const plans=[plan('p1',20),plan('p2',20),plan('p3',60)]
  const events=plans.flatMap(p=>[
    {id:'s-'+p.id,plan_id:p.id,kind:'factory_dispatched',occurred_at:'2027-01-04T14:59:59.999999Z'},
    {id:'a-'+p.id,plan_id:p.id,kind:'carrier_delivered',occurred_at:'2027-01-04T15:00:00Z'}])
  const inspections=[inspect('i1','p1',9,1),inspect('i2','p1',10),inspect('i3','p1',1,0,'i1'),
    inspect('i4','p2',20),inspect('i5','p3',60)]
  return structuredClone({
    profiles:[{id:'sales',role:'sales'}],
    deals:[{id:ref.dealId,client_id:ref.clientId,sales_user_id:'sales',archived_at:null as string|null,simple_status:'delivered'}],
    order_agreements:[{id:ref.agreementId,...deal,seq:1,status:'agreed',snapshot:{revision:'rev',issuer:{id:'issuer'},
      settlement:'portal',payment_conditions:{...terms},subtotal_jpy:2533,tax_rate:10,tax_jpy:254,total_jpy:2787,
      lines:[{quote_id:'q',price_revision:'price',unit_jpy:25.33,quantity:100,quantity_unit:'個',net_jpy:2533}]}}],
    client_document_packets:['quotation','invoice'].map(kind=>({id:kind,...owner,status:'active',document_type:kind,
      approval_packet_id:kind==='invoice'?'quotation':null,snapshot:{agreement_id:ref.agreementId,revision:'rev',
        company:{id:'issuer'},subtotal:'2533',tax:'254',total:'2787',payment_conditions:{...terms},
        lines:[{quote_id:'q',variant_id:'cup',unit_jpy:'25.330',net:'2533',quantity:'100',quantity_unit:'個'}]}})),
    client_document_responses:[{packet_id:'quotation',decision:'approved'}],
    factory_purchase_orders:[{id:'po',...deal,status:'ordered',factory_id:'factory',source_quote_id:'q',quantity:100,
      snapshot:{variant_id:'cup',agreement_revision:'rev',spec_revision:'spec',quantity_unit:'個',quantity:100}}],
    deal_quotes:[{id:'q',...deal,status:'approved',factory_id:'factory',variant_id:'cup',spec_revision:'spec',
      price_revision:'price',quantity:100,quantity_unit:'個'}],
    fulfillment_lots:[{id:'lot',...deal,order_id:'po',quantity:100,unit:'個'}],
    shipment_plans:plans,fulfillment_reports:events,shipment_milestones:structuredClone(events),
    fulfillment_inspections:inspections,shipment_customer_receipts:inspections.map(receipt),
  })
}
type Data=ReturnType<typeof example>
type Edit=(x:Data)=>void
type Hook=(table:string,n:number,rows:unknown[])=>void

// Read-only installed query builder, with synthetic authentication and transport.
function project(row:unknown,fields:string):unknown{
  if(Array.isArray(row))return row.map(item=>project(item,fields))
  if(!row)return null
  return Object.fromEntries(fields.split(/,(?![^()]*\))/).map(field=>{
    const [key,path]=field.split(/[(:]/)
    if(field.includes('('))return [key,project((row as Record<string,unknown>)[key],field.slice(field.indexOf('(')+1,-1))]
    const value=(path??key).split(/->>?/).reduce<unknown>((v,k)=>(v as Record<string,unknown>)?.[k],row)
    return [key,value==null?null:path?.includes('->>')?String(value):value]
  }))
}
function local(x:Data,hook?:Hook,actor:string|null='sales',noCount?:string){
  const requests:{method:string;table:string;fields:string;from:number}[]=[]
  const fake:typeof fetch=async(input,init)=>{
    const url=new URL(String(input)),query=url.searchParams,table=url.pathname.split('/').at(-1) as keyof Data
    const fields=query.get('select')!,from=Number(query.get('offset')),limit=Number(query.get('limit'))
    requests.push({method:init?.method??'',table,fields,from})
    let rows=x[table] as Record<string,unknown>[]
    for(const [name,filter] of query){
      if(filter.startsWith('eq.'))rows=rows.filter(r=>r[name]===filter.slice(3))
      if(filter.startsWith('in.('))rows=rows.filter(r=>filter.slice(4,-1).split(',').includes(String(r[name])))
    }
    const page=limit?rows.slice(from,from+limit):rows.slice()
    hook?.(table,requests.filter(r=>r.table===table).length,page)
    if(!limit && page.length!==1)return new Response('{}',{status:406})
    if(limit)assert.match(new Headers(init?.headers).get('prefer')??'',/count=exact/)
    return Response.json(project(limit?page:page[0],fields),{
      headers:{'content-range':'*/'+(table===noCount?'*':rows.length)}})
  }
  const client=createClient('https://example.invalid','synthetic',{global:{fetch:fake},
    auth:{autoRefreshToken:false,persistSession:false,detectSessionInUrl:false}})
  const db={auth:{getUser:async()=>({data:{user:actor?{id:actor}:null},error:null})},
    from:client.from.bind(client)} as unknown as SupabaseClient
  return {db,requests,read:()=>readDeliveryBalance(db,ref,today)}
}

// Same signed order as the delivery examples. The last plan sends 20 rather
// than 60, leaving 40 for one warehouse receipt. One defect was rechecked.
function splitOrder(){
  const x=example()
  const actor=uuid(3),po=uuid(4),item=uuid(5),shipment=uuid(6)
  const arrived='2027-01-05T12:00:00Z',shipped='2027-01-06T12:00:00Z'
  x.deals[0].simple_status='in_production'
  x.profiles[0].id=x.deals[0].sales_user_id=actor
  x.shipment_plans[2]=plan('p3',20)
  x.fulfillment_inspections[4].accepted=x.shipment_customer_receipts[4].quantity=20
  x.factory_purchase_orders[0].id=x.fulfillment_lots[0].order_id=po
  for(const p of x.shipment_plans)p.order_id=po
  const selected={id:item,client:ref.clientId,deal:ref.dealId,unit:'個',quantity:30,cartons:null,updatedAt:shipped}
  const movement={item_id:item,quantity_unit:'個',cartons_delta:null,created_by:actor}
  const request=(n:number,quantity:number,sent=false)=>({item_id:item,id:uuid(n),request_id:uuid(100+n),quantity,
    request:{id:uuid(100+n),request_no:'SR-'+uuid(600+n).replaceAll('-',''),client_id:ref.clientId,
      status:sent?'shipped':'confirmed',updated_at:shipped,desired_date:null as string|null,
      confirmed_by:actor as string|null,shipped_by:sent?actor:null,shipped_at:sent?shipped:null}})
  const inbound=(cancelled:boolean)=>{
    const id=cancelled?uuid(7):shipment
    return {id,...owner,purchase_order_id:po,status:cancelled?'cancelled':'received',
      received_by:cancelled?null:actor,received_at:cancelled?null:arrived,
      inbound_shipment_items:[{id:uuid(cancelled?8:9),shipment_id:id,item_id:cancelled?null:item,quantity_unit:'個',
        expected_quantity:40,received_quantity:cancelled?null:40,received_cartons:null as number|null}]}
  }
  const data={...x,inventory_items:[{...owner,id:item,unit:'個',quantity_on_hand:30,cartons_on_hand:null,
    cartons_verified:false,updated_at:shipped}],
    inventory_transactions:[
      {...movement,...deal,id:uuid(10),tx_type:'inbound',quantity_delta:40,occurred_on:received,created_at:arrived},
      {...movement,deal_id:null,id:uuid(11),tx_type:'outbound',quantity_delta:-10,occurred_on:'2027-01-06',created_at:shipped}],
    shipment_request_items:[request(12,4),request(13,10,true)],inbound_shipments:[inbound(false)]}
  return {actor,data,selected,cancelled:inbound(true),extra:request(14,5)}
}

const split={state:'read',unit:'個',ordered:100,
  direct:{planned:60,accepted:60,openDefects:0,resolvedDefects:1,planCount:3,receivedCount:3},
  stock:{received:40,outbound:10,onHand:30,reserved:4,available:26,consumed:null,counted:null,cartons:null,movementCount:2}}

type Split=ReturnType<typeof splitOrder>

// One PO, two separately received consignments on the same item. The
// shipment id order does not imply a posting order.
function twoReceipts(){
  const s=splitOrder()
  const {inventory_transactions:tx,inbound_shipments:shipments}=s.data
  const first=shipments[0],a=first.inbound_shipment_items[0]
  a.expected_quantity=a.received_quantity=tx[0].quantity_delta=20
  const second=structuredClone(first)
  second.id=second.inbound_shipment_items[0].shipment_id=uuid(61)
  second.inbound_shipment_items[0].id=uuid(62)
  second.received_at='2027-01-05T12:00:00.000001Z'
  shipments.unshift(second,s.cancelled)
  tx.splice(1,0,{...tx[0],id:uuid(63),created_at:second.received_at})
  return s
}

test('入庫予定前の発注照合 | 未割当40→20→0。入庫不足は空きに戻さず、取消だけを除く',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,cancelled}=splitOrder()
  const makePlan=(n:number)=>{
    const p=Object.assign(structuredClone(cancelled),{id:uuid(n),status:'in_transit',updated_at:received+'T12:00:00Z'})
    Object.assign(p.inbound_shipment_items[0],{id:uuid(n+10),shipment_id:p.id,expected_quantity:20})
    return p
  }
  const a=makePlan(50),b=makePlan(51),plans:typeof a[]=[]
  const source={...data,inbound_shipments:plans,inventory_items:[],inventory_transactions:[]}
  const read=async()=>{
    const {db,requests}=local(source,undefined,actor)
    const result=await readPurchaseInboundAllocation(db,ref.dealId,uuid(4))
    assert.ok(requests.every(r=>r.method==='GET' && !r.table.startsWith('inventory_') && !r.fields.includes('eta_date')))
    assert.equal(requests.filter(r=>r.table==='inbound_shipments').length,2)
    return result
  }
  const expected=(n:number)=>({state:'read',orderId:uuid(4),unit:'個',ordered:100,
    directPlanned:60,inboundBooked:n,unallocated:40-n})
  assert.deepEqual(await read(),expected(0))
  plans.push(a)
  assert.deepEqual(await read(),expected(20))
  plans.push(b)
  assert.deepEqual(await read(),expected(40))
  Object.assign(a,{status:'received',received_by:actor,received_at:a.updated_at})
  Object.assign(a.inbound_shipment_items[0],{item_id:uuid(5),received_quantity:18})
  assert.deepEqual(await read(),expected(40))
  b.status='cancelled'
  assert.deepEqual(await read(),expected(20))
})

test('分納の準備 | 初回は発注原本、次便は実入庫と同じ品目。選択した数量だけを明細にし、登録はしない',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,cancelled}=splitOrder()
  const name='紙カップ 350ml (標準)', orderId=uuid(4), itemId=uuid(5)
  const snapshot=Object.assign(data.factory_purchase_orders[0].snapshot,{item_name:name,pcs_per_carton:12})
  const first=data.inbound_shipments[0]
  Object.assign(first,{updated_at:first.received_at})
  const [line]=first.inbound_shipment_items
  line.received_quantity=line.expected_quantity=data.inventory_transactions[0].quantity_delta=20
  data.inventory_transactions.pop()
  data.shipment_request_items.length=0
  Object.assign(data.inventory_items[0],{quantity_on_hand:20,updated_at:first.received_at})
  const source={...data,inbound_shipments:[] as typeof data.inbound_shipments,
    inbound_shipment_items:[{...line,inbound_shipments:first}]}
  const qc={approved:100,current:true,evidence:'a'.repeat(64)}
  const readQuality:Parameters<typeof preparePurchaseInboundInput>[6]=async(_db,selected)=>{
    const reserved=60+source.inbound_shipments.reduce((sum,s)=>sum+s.inbound_shipment_items[0].expected_quantity,0)
    return {state:'read',dispatch:false,orderId,specRevision:selected.specRevision,unit:'個',
      quantity:100,unallocated:100-reserved,reserved,...qc,available:qc.current?qc.approved-reserved:null}
  }
  const prepare=async(hook?:Hook)=>{
    const {db,requests}=local(structuredClone(source),hook,actor)
    const result=await readPurchaseInboundAllocation(db,ref.dealId,orderId,readQuality)
    assert.ok(requests.every(r=>r.method==='GET' && !/expected_delivery_date|pcs_per_carton|expected_cartons/.test(r.fields)))
    if(result.state==='read'){
      assert.equal(requests.filter(r=>r.table==='inbound_shipments').length,2)
      assert.equal(requests.filter(r=>r.table==='factory_purchase_orders').length,2)
    }
    return result
  }
  const expected=(booked:number)=>({state:'read',orderId,unit:'個',ordered:100,directPlanned:60,
    inboundBooked:booked,unallocated:40-booked,quality:{current:true,approved:100,available:40-booked},
    preparation:booked===40?null:{
      purchase_order_id:orderId,deal_id:ref.dealId,client_id:ref.clientId,
      line:{item_name:name,quantity_unit:'個',item_id:booked?itemId:null}}})
  type Reader=Parameters<typeof preparePurchaseInboundInput>[5]
  const matched={state:'match',unit:'個',requested:12,reply:12,ordered:12,manufacture:false,purchase:false} as const
  const key={dealId:ref.dealId,companyId:ref.clientId,agreementId:ref.agreementId,quoteId:'q',orderId,specRevision:'spec'}
  const draft=async(review:Awaited<ReturnType<typeof prepare>>,quantity=20,id=orderId,hook?:Hook,
    reader:Reader=async()=>matched,reads=0)=>{
    const {db,requests}=local(structuredClone(source),hook,actor)
    const count=(table:string)=>requests.filter(r=>r.table===table).length
    const calls:unknown[]=[]
    const result=await preparePurchaseInboundInput(db,ref.dealId,id,review,quantity,async (session,selection)=>{
      calls.push([session===db,selection,count('factory_purchase_orders'),count('inbound_shipments')])
      return reader(session,selection)
    },readQuality)
    assert.deepEqual(calls,reads?[[true,key,1,1]]:[])
    assert.ok(requests.every(r=>r.method==='GET'))
    if(result.state==='prepared')assert.deepEqual([count('factory_purchase_orders'),count('inbound_shipments')],[2,2])
    return result
  }
  const checkedDraft=(review:Awaited<ReturnType<typeof prepare>>,reader?:Reader,hook?:Hook)=>
    draft(review,20,orderId,hook,reader,1)
  const prepared=(item_id:string|null)=>({state:'prepared',input:{
    purchase_order_id:orderId,deal_id:ref.dealId,client_id:ref.clientId,
    lines:[{item_name:name,quantity_unit:'個',item_id,expected_quantity:20}]}})
  const held={state:'held'}
  const initial=await prepare()
  assert.ok('reviewKey' in initial && initial.reviewKey)
  assert.deepEqual(initial,{...expected(0),reviewKey:initial.reviewKey})
  assert.deepEqual(await checkedDraft(initial),prepared(null))
  for(const change of [
    {state:'mismatch' as const},{state:'held' as const},{reply:11},{ordered:13},{requested:10},{unit:'巻'},
    {requested:0,reply:0,ordered:0},{requested:0.5,reply:0.5,ordered:0.5},{purchase:true},{manufacture:true},
  ])assert.deepEqual(await checkedDraft(initial,async()=>({...matched,...change})),held)
  assert.deepEqual(await checkedDraft(initial,async()=>null),held)
  assert.deepEqual(await checkedDraft(initial,async()=>{throw Error('unavailable')}),held)
  for(const n of [0,0.5,41,NaN])assert.deepEqual(await draft(initial,n),held)
  assert.deepEqual(await draft(initial,20,uuid(80)),held)
  // A fresh valid edition can look identical in the quantity summary.
  snapshot.spec_revision=data.deal_quotes[0].spec_revision='updated'
  assert.deepEqual(await draft(initial),held)
  snapshot.spec_revision=data.deal_quotes[0].spec_revision='spec'
  const transferred=structuredClone(source)
  const next=transferred.profiles[0].id=transferred.deals[0].sales_user_id=uuid(88)
  const recipient=local(transferred,undefined,next)
  let consulted=false
  assert.deepEqual(await preparePurchaseInboundInput(recipient.db,ref.dealId,orderId,initial,20,
    async()=>{consulted=true;return matched},readQuality),held)
  assert.equal(consulted,false)
  snapshot.item_name=''
  assert.deepEqual(await prepare(),held)
  snapshot.item_name=name
  const pending=Object.assign(cancelled,{status:'in_transit',updated_at:first.received_at})
  pending.inbound_shipment_items[0].expected_quantity=20
  source.inbound_shipments.push(pending)
  assert.deepEqual(await prepare(),held)
  assert.deepEqual(await draft(initial),held)
  source.inbound_shipments[0]=first
  const second=await prepare()
  assert.ok('reviewKey' in second && second.reviewKey && second.preparation?.line.item_id===itemId)
  assert.deepEqual(second,{...expected(20),reviewKey:second.reviewKey})
  assert.deepEqual(await draft(initial),held)
  assert.deepEqual(await checkedDraft(second),prepared(itemId))
  // 20 unallocated but only 12 covered by the current QC approval.
  qc.approved=92
  const partial=await prepare()
  assert.ok('quality' in partial && partial.quality && partial.unallocated===20)
  assert.deepEqual(partial.quality,{current:true,approved:92,available:12})
  assert.deepEqual(await draft(partial,20),held)
  assert.deepEqual(await draft(second),held)
  const within=await draft(partial,12,orderId,undefined,undefined,1)
  assert.ok(within.state==='prepared' && within.input.lines[0].expected_quantity===12)
  qc.current=false
  const stale=await prepare()
  assert.ok('quality' in stale && stale.quality?.available===null && stale.preparation===null)
  assert.deepEqual(await draft(partial,12),held)
  qc.current=true
  qc.approved=100
  qc.evidence='b'.repeat(64)
  assert.deepEqual(await draft(second),held)
  qc.evidence='a'.repeat(64)
  assert.deepEqual(await checkedDraft(second,async()=>{qc.evidence='c'.repeat(64);return matched}),held)
  qc.evidence='a'.repeat(64)
  let packingRead=false
  assert.deepEqual(await checkedDraft(second,async()=>{packingRead=true;return matched},(table,_n,rows)=>{
    if(packingRead&&table==='deals')rows[0]={...data.deals[0],sales_user_id:uuid(91)}
  }),held)
  assert.deepEqual(await checkedDraft(second,undefined,(table,n,rows)=>{
    if(table==='factory_purchase_orders'&&n===2)rows[0]={...data.factory_purchase_orders[0],
      snapshot:{...snapshot,spec_revision:'changed'}}
  }),held)
  assert.deepEqual(await checkedDraft(second,undefined,(table,n,rows)=>{
    if(table==='inbound_shipment_items'&&n===2)rows[0]={...source.inbound_shipment_items[0],item_id:uuid(88)}
  }),held)
  assert.deepEqual(await draft(second,21),held)
  const altered={...second,preparation:{...second.preparation,line:{...second.preparation.line,item_id:uuid(88)}}}
  assert.deepEqual(await draft(altered),held)
  assert.deepEqual(await draft(second,20,orderId,(table,n,rows)=>{
    if(table==='deals'&&n===2)rows[0]={...data.deals[0],sales_user_id:uuid(91)}
  }),held)
  assert.deepEqual(await prepare((table,n,rows)=>{
    if(table==='factory_purchase_orders'&&n===2)rows[0]={...data.factory_purchase_orders[0],snapshot:{...snapshot,item_name:'別の発注品'}}
  }),held)
  assert.deepEqual(await prepare((table,n,rows)=>{
    if(table==='inventory_items'&&n===2)rows[0]={...data.inventory_items[0],client_id:uuid(87)}
  }),held)
  assert.deepEqual(await prepare((table,n,rows)=>{
    if(table==='inbound_shipment_items'&&n===2)rows[0]={...source.inbound_shipment_items[0],item_id:uuid(88)}
  }),held)
  assert.deepEqual(await prepare((table,n,rows)=>{
    if(table==='inventory_transactions'&&n===2)rows[0]={...data.inventory_transactions[0],quantity_delta:19}
  }),held)
  assert.deepEqual(await prepare((table,n,rows)=>{
    if(table==='deals'&&n===2)rows[0]={...data.deals[0],sales_user_id:uuid(91)}
  }),held)
  pending.inbound_shipment_items[0].item_id=itemId
  source.inbound_shipments.push(pending)
  assert.deepEqual(await prepare(),expected(40))
  assert.deepEqual(await draft(second),held)
})

test('入庫予定の原本 | 営業の移管・契約版違い・別会社・重複・過剰・途中の予定差替は保留',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,cancelled}=splitOrder()
  const current=Object.assign(data.inbound_shipments[0],{updated_at:received+'T12:00:00Z'})
  const source={...data,inbound_shipments:[current]}
  const run=(hook?:Hook,orderId=uuid(4))=>
    readPurchaseInboundAllocation(local(structuredClone(source),hook,actor).db,ref.dealId,orderId)
  const held={state:'held'}
  assert.deepEqual(await run(undefined,uuid(88)),held)
  const other=local({...source,profiles:[{id:actor,role:'client'}]},undefined,actor)
  assert.deepEqual(await readPurchaseInboundAllocation(other.db,ref.dealId,uuid(4)),held)
  assert.ok(!other.requests.some(r=>r.table==='inbound_shipments'))
  for(const change of [
    {...current,client_id:uuid(8)},
    {...current,deal_id:uuid(8)},
    {...current,inbound_shipment_items:[{...current.inbound_shipment_items[0],quantity_unit:'巻'}]},
    {...current,inbound_shipment_items:[{...current.inbound_shipment_items[0],expected_quantity:41}]},
    {...cancelled,updated_at:current.updated_at,inbound_shipment_items:[{...cancelled.inbound_shipment_items[0],received_quantity:0}]},
  ])assert.deepEqual(await run((table,_n,rows)=>{if(table==='inbound_shipments')rows[0]=change}),held)
  assert.deepEqual(await run((table,n,rows)=>{
    if(table==='inbound_shipments'&&n===2)rows[0]={...current,updated_at:received+'T12:00:01Z'}
  }),held)
  assert.deepEqual(await run((table,n,rows)=>{
    if(table==='factory_purchase_orders'&&n===2)rows[0]={...data.factory_purchase_orders[0],
      snapshot:{...data.factory_purchase_orders[0].snapshot,agreement_revision:'old'}}
  }),held)
  assert.deepEqual(await run((table,n,rows)=>{
    if(table==='deals'&&n===2)rows[0]={...data.deals[0],sales_user_id:uuid(88)}
  }),held)
  source.inbound_shipments.push(structuredClone(current))
  assert.deepEqual(await run(),held)
})

test('入庫受付の再照会 | 同一発注の20個ずつを本人の受付だけで区別し、予定と倉庫の受領記録を分ける',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,cancelled}=splitOrder()
  const orderId=uuid(4),held={state:'held',canResend:false}
  const make=(n:number)=>({
    ...cancelled,id:uuid(n),created_by:actor,source_request_key:uuid(n+10),status:'in_transit',
    updated_at:received+'T12:00:00Z',
    inbound_shipment_items:[{...cancelled.inbound_shipment_items[0],shipment_id:uuid(n),id:uuid(n+20),expected_quantity:20}],
  })
  const a=make(50),b=make(51),key=a.source_request_key
  const source={...data,inbound_shipments:[b,a]}
  const run=async(request=key,hook?:Hook,order=orderId)=>{
    const {db,requests}=local(structuredClone(source),hook,actor)
    const result=await readPurchaseInboundReceipt(db,ref.dealId,order,request)
    assert.ok(requests.every(r=>r.method==='GET' &&
      !/source_input_digest|note|eta_date|shipped_on|tracking_number/.test(r.fields)))
    if(result.state==='read'){
      const plans=requests.filter(r=>r.table==='inbound_shipments')
      assert.equal(plans.length,2)
      assert.ok(plans.every(p=>p.fields.includes('source_request_key') && p.fields.includes('created_by')))
      assert.equal(requests.filter(r=>r.table==='factory_purchase_orders').length,2)
    }
    return result
  }
  const expected=(p:typeof a)=>({state:'read',orderId,canResend:false,shipmentId:p.id,
    lineId:p.inbound_shipment_items[0].id,status:'in_transit',unit:'個',expectedQuantity:20,receivedQuantity:null})
  assert.deepEqual(await run(),expected(a))
  assert.deepEqual(await run(b.source_request_key),expected(b))
  assert.deepEqual(await run(uuid(90)),held)
  assert.deepEqual(await run(key,undefined,uuid(40)),held)
  const invalid=local(source,undefined,actor)
  assert.deepEqual(await readPurchaseInboundReceipt(invalid.db,ref.dealId,orderId,'legacy-20'),held)
  assert.equal(invalid.requests.length,0)
  const other=local({...source,profiles:[{id:actor,role:'client'}]},undefined,actor)
  assert.deepEqual(await readPurchaseInboundReceipt(other.db,ref.dealId,orderId,key),held)
  assert.ok(!other.requests.some(r=>r.table==='inbound_shipments'))
  const [line]=a.inbound_shipment_items
  for(const change of [
    {source_request_key:null},{created_by:null},{created_by:uuid(33)},{client_id:uuid(94)},{deal_id:uuid(93)},
    {status:'cancelled'},{inbound_shipment_items:[]},{inbound_shipment_items:[line,{...line,id:uuid(99)}]},
    {inbound_shipment_items:[{...line,quantity_unit:'巻'}]},{inbound_shipment_items:[{...line,expected_quantity:21}]},
  ])assert.deepEqual(await run(key,(table,_n,rows)=>{
    if(table==='inbound_shipments')rows[1]={...a,...change}
  }),held)
  assert.deepEqual(await run(key,(table,_n,rows)=>{
    if(table==='inbound_shipments')rows[0]={...b,source_request_key:key}
  }),held)
  assert.deepEqual(await run(key,(table,n,rows)=>{
    if(table==='inbound_shipments'&&n===2){
      rows[0]={...b,source_request_key:key}
      rows[1]={...a,source_request_key:b.source_request_key}
    }
  }),held)
  for(const [name,change] of [
    ['deals',{...data.deals[0],sales_user_id:uuid(94)}],
    ['factory_purchase_orders',{...data.factory_purchase_orders[0],source_quote_id:'changed'}],
    ['inbound_shipments',{...b,inbound_shipment_items:[{...b.inbound_shipment_items[0],id:uuid(92)}]}],
  ] as const)assert.deepEqual(await run(key,(table,n,rows)=>{
    if(table===name&&n===2)rows[0]=change
  }),held)
  Object.assign(a,{status:'received',received_by:uuid(23),received_at:a.updated_at})
  Object.assign(line,{item_id:uuid(5),received_quantity:18})
  assert.deepEqual(await run(),{...expected(a),status:'received',receivedQuantity:18})
  assert.deepEqual(await run(b.source_request_key),expected(b))
  const allocation=local(source,undefined,actor)
  await readPurchaseInboundAllocation(allocation.db,ref.dealId,orderId)
  assert.ok(!allocation.requests.some(r=>r.fields.includes('source_request_key')))
})

test('分納受付の原文照合 | 同じ受付・宛先・内容だけを読取専用で確認し、再送は許可しない',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,cancelled}=splitOrder()
  const orderId=uuid(4),key=uuid(60),shipmentId=uuid(50),lineId=uuid(70)
  const line={item_id:null,item_name:'紙カップ',quantity_unit:'個',expected_quantity:20,expected_cartons:1}
  const input={request_key:key,purchase_order_id:orderId,...owner,lines:[line]}
  Object.assign(data.factory_purchase_orders[0].snapshot,{item_name:line.item_name})
  // Independent fixture for #9's jsonb_strip_nulls(p_input)::text. The null item_id is absent.
  const original='{"lines": [{"item_name": "紙カップ", "quantity_unit": "個", "expected_cartons": 1, "expected_quantity": 20}], '+
    `"deal_id": "${ref.dealId}", "client_id": "${ref.clientId}", "request_key": "${key}", "purchase_order_id": "${orderId}"}`
  const plan={...cancelled,id:shipmentId,shipment_no:'TEST-50',created_by:actor,source_request_key:key,status:'in_transit',
    updated_at:received+'T12:00:00Z',source_input_digest:'\\x'+createHash('sha256').update(original,'utf8').digest('hex'),
    inbound_shipment_items:[{...cancelled.inbound_shipment_items[0],...line,id:lineId,shipment_id:shipmentId}]}
  const run=async(submitted:Parameters<typeof readSubmittedInboundReceipt>[3]=input,change:Record<string,unknown>={},hook?:Hook)=>{
    const source={...data,inbound_shipments:[{...plan,...change}]}
    const {db,requests}=local(source,hook,actor)
    const result=await readSubmittedInboundReceipt(db,ref.dealId,orderId,submitted)
    assert.ok(requests.every(r=>r.method==='GET'))
    if(result.state==='read')assert.ok(requests.some(r=>r.table==='inbound_shipments'&&r.fields.includes('source_input_digest')))
    return result
  }
  const held={state:'held',canResend:false}
  const matched={state:'read',original:'matched',canResend:false,orderId,shipmentId,lineId,
    status:'in_transit',unit:'個',expectedQuantity:20,receivedQuantity:null}
  assert.deepEqual(await run(),matched)
  for(const change of [{status:'cancelled'},{status:'received'},{updated_at:received+'T12:00:01Z'}]){
    let last=false
    const actual=await run(input,{},(table,n,rows)=>{
      if(table==='inbound_shipments' && n===4){
        rows[0]={...plan,...change}
        last=true
      }
    })
    assert.ok(last)
    assert.deepEqual(actual,held)
  }
  // A missing carton count is not a submitted count of zero.
  for(const count of [null,0]){
    const json=original.replace('"expected_cartons": 1, ',count===null?'':'"expected_cartons": 0, ')
    const saved={source_input_digest:'\\x'+createHash('sha256').update(json,'utf8').digest('hex')}
    const submitted=(n:number|null)=>({...input,lines:[{...line,expected_cartons:n}]})
    assert.deepEqual(await run(submitted(count),saved),matched)
    assert.deepEqual(await run(submitted(count===0?null:0),saved),held)
  }
  assert.deepEqual(await run({...input,lines:[{...line,expected_cartons:2}]}),held)
  assert.deepEqual(await run({...input,client_id:uuid(94)}),held)
  assert.deepEqual(await run(input,{shipment_no:'IB-P1-000000000000'}),held)
  assert.deepEqual(await run({...input,partial:undefined}),held)
  for(const change of [{status:'cancelled'},{created_by:uuid(33)},{source_input_digest:null}])
    assert.deepEqual(await run(input,change),held)
})

function cartonBookings(){
  const {actor,data,cancelled}=splitOrder()
  const orderId=uuid(4),item=uuid(5),agreement=uuid(44),price=uuid(45),quality='ab'.repeat(32)
  data.order_agreements[0].id=agreement
  for(const packet of data.client_document_packets)packet.snapshot.agreement_id=agreement
  data.order_agreements[0].snapshot.lines[0].price_revision=data.deal_quotes[0].price_revision=price
  Object.assign(data.factory_purchase_orders[0].snapshot,{item_name:'紙カップ'})
  const booking=(second:boolean)=>{
    const key=uuid(second?62:61),lineId=uuid(second?72:71)
    const shipmentId=second?'abcde012-3456-4000-8000-000000000052':'12345abc-7890-4000-8000-000000000051'
    const number=second?'IB-P1-ABCDE0123456':'IB-P1-12345ABC7890'
    const line={item_id:second?item:null,item_name:'紙カップ',quantity_unit:'個',expected_quantity:20,expected_cartons:1}
    const partial={version:1 as const,quality,agreement_id:agreement,price_revision:price,direct:60,
      booked:second?20:0,approved:100,...(second?{origin_line:uuid(71)}:{})}
    const input={request_key:key,...owner,purchase_order_id:orderId,lines:[line],partial}
    // Fixed #9 jsonb field order, independent of the reader. No item_id on the first payload after stripping nulls.
    const json='{"lines": [{'+(second?'"item_id": "'+item+'", ':'')+
      '"item_name": "紙カップ", "quantity_unit": "個", "expected_cartons": 1, "expected_quantity": 20}], '+
      '"deal_id": "'+ref.dealId+'", "partial": {"booked": '+partial.booked+', "direct": 60, "quality": "'+quality+
      '", "version": 1, "approved": 100, '+(second?'"origin_line": "'+uuid(71)+'", ':'')+
      '"agreement_id": "'+agreement+'", "price_revision": "'+price+'"}, "client_id": "'+ref.clientId+
      '", "request_key": "'+key+'", "purchase_order_id": "'+orderId+'"}'
    const plan={...cancelled,id:shipmentId,shipment_no:number,source_request_key:key,created_by:actor,
      status:'in_transit',updated_at:received+'T12:00:00Z',
      source_input_digest:'\\x'+createHash('sha256').update(json,'utf8').digest('hex'),
      inbound_shipment_items:[{...cancelled.inbound_shipment_items[0],...line,id:lineId,shipment_id:shipmentId}]}
    const expected={state:'read',original:'matched',canResend:false,orderId,shipmentId,lineId,unit:'個',
      status:'in_transit',expectedQuantity:20,receivedQuantity:null}
    return {input,plan,expected}
  }
  const first=booking(false),second=booking(true)
  const posted={...first.plan,status:'received',received_by:uuid(89),received_at:first.plan.updated_at,
    inbound_shipment_items:[{...first.plan.inbound_shipment_items[0],item_id:item,received_quantity:20,received_cartons:1}]}
  return {actor,data,orderId,agreement,quality,first,second,posted}
}

test('版付き分納受付 | 初便の元明細と次の同一品目を区別し、提出値・番号・担当を前後に照合',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,orderId,first,second,posted}=cartonBookings()
  const held={state:'held',canResend:false}
  type Input=Parameters<typeof readSubmittedInboundReceipt>[3]
  type Saved=Omit<typeof first.plan,'source_input_digest'>&{source_input_digest:string|null}
  const run=async(input:Input,plans:Saved[],hook?:Hook)=>{
    const source={...data,inbound_shipments:plans}
    const {db,requests}=local(source,hook,actor)
    const result=await readSubmittedInboundReceipt(db,ref.dealId,orderId,input)
    assert.ok(requests.every(r=>r.method==='GET'))
    return result
  }
  assert.deepEqual(await run(first.input,[first.plan]),first.expected)
  const {partial}=first.input
  for(const changed of [{...first.input,eta_date:null},{...first.input,shipped_on:null},
    {...first.input,partial:{...partial,origin_line:undefined}},
    {...first.input,partial:{...partial,quality:'c'.repeat(64)}},
    {...first.input,partial:{...partial,version:2}},{...first.input,partial:null}]){
    assert.deepEqual(await run(changed as Input,[first.plan]),held)
  }
  for(const change of [{created_by:uuid(88)},{shipment_no:'TEST-51'},{shipment_no:second.plan.shipment_no},
    {status:'cancelled'},{source_input_digest:null}]){
    assert.deepEqual(await run(first.input,[{...first.plan,...change}]),held)
  }
  assert.deepEqual(await run(first.input,[first.plan],(table,n,rows)=>{
    if(table==='inbound_shipments'&&n===4)rows[0]={...first.plan,shipment_no:second.plan.shipment_no}
  }),held)
  const plans=[posted,second.plan]
  assert.deepEqual(await run(first.input,plans),{...first.expected,status:'received',receivedQuantity:20})
  assert.deepEqual(await run(second.input,plans),second.expected)
  assert.deepEqual(await run(second.input,[second.plan]),held)
  for(const wrong of [{item_id:uuid(94)},{received_quantity:19},{received_cartons:0},{id:uuid(95)}]){
    const changed={...posted,inbound_shipment_items:[{...posted.inbound_shipment_items[0],...wrong}]}
    assert.deepEqual(await run(second.input,[changed,second.plan]),held)
  }
  assert.deepEqual(await run({...second.input,partial:{...second.input.partial,origin_line:uuid(81)}},plans),held)
  assert.deepEqual(await run({...second.input,partial:{...second.input.partial,approved:92}},plans),held)
  data.deals[0].sales_user_id=uuid(88)
  assert.deepEqual(await run(second.input,plans),held)
})

test('1箱の準備 | 同じ発注の選択、承認版、梱包と初便の実入庫が一致するときだけ次便へ渡す',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,orderId,agreement,quality,first,second,posted}=cartonBookings()
  const quoteId=uuid(46),dealId=ref.dealId,held={state:'held'}
  data.order_agreements[0].snapshot.lines[0].quote_id=data.deal_quotes[0].id=
    data.factory_purchase_orders[0].source_quote_id=quoteId
  for(const packet of data.client_document_packets)packet.snapshot.lines[0].quote_id=quoteId
  const source={...data,inbound_shipments:[] as (typeof first.plan)[],
    inbound_shipment_items:[{...posted.inbound_shipment_items[0],inbound_shipments:posted}],
    inventory_items:[{...data.inventory_items[0],quantity_on_hand:20,updated_at:posted.updated_at,
      cartons_on_hand:1,cartons_verified:true}],
    inventory_transactions:[{...data.inventory_transactions[0],quantity_delta:20,cartons_delta:1,created_by:posted.received_by}],
    shipment_request_items:[]}
  type Choice=Parameters<typeof prepareReviewedCarton>[1]
  let evidence=quality,approved=100
  const qc:Parameters<typeof prepareReviewedCarton>[3]=async(_db,key)=>{
    const reserved=source.inbound_shipments.some(row=>row.status!=='cancelled')?80:60
    return {state:'read',dispatch:false,orderId,specRevision:key.specRevision,unit:'個',quantity:100,
      unallocated:100-reserved,reserved,approved,current:true,available:approved-reserved,evidence}
  }
  const view=()=>readPurchaseInboundAllocation(local(source,undefined,actor).db,dealId,orderId,qc)
  const select=async(units=20,again=units,hook?:Hook)=>{
    const {db,requests}=local(structuredClone(source),hook,actor)
    let reads=0
    const result=await readCartonSelection(db,dealId,orderId,async(_db,key)=>{
      assert.deepEqual(key,{dealId,companyId:ref.clientId,agreementId:agreement,quoteId,orderId,
        specRevision:data.factory_purchase_orders[0].snapshot.spec_revision})
      const count=reads++?again:units
      return {state:'match',unit:'個',requested:count,reply:count,ordered:count,purchase:false,manufacture:false}
    },qc)
    assert.ok(requests.every(r=>r.method==='GET'))
    if(result.state==='reviewed')assert.equal(reads,2)
    return result
  }
  const run=async(choice:Choice,units=20,hook?:Hook)=>{
    const {db,requests}=local(structuredClone(source),hook,actor)
    const result=await prepareReviewedCarton(db,choice,async()=>({state:'match',unit:'個',requested:units,
      reply:units,ordered:units,purchase:false,manufacture:false}),qc)
    assert.ok(requests.every(r=>r.method==='GET'))
    if(result.state==='prepared')assert.equal(requests.filter(r=>r.table==='factory_purchase_orders').length,2)
    return result
  }
  const initial=await select()
  assert.ok(initial.state==='reviewed')
  assert.deepEqual(initial.selection,{actorId:actor,dealId,company:ref.clientId,orderId,agreementId:agreement,quoteId,
    quantity:20,view:await view()})
  assert.deepEqual(await select(12),{state:'reviewed',selection:{...initial.selection,quantity:12}})
  assert.deepEqual(await select(20,12),held)
  assert.deepEqual(await select(20,20,(table,n,rows)=>{
    if(table==='factory_purchase_orders' && n===2)rows[0]={...data.factory_purchase_orders[0],source_quote_id:uuid(97)}
  }),held)
  const start={...initial.selection,requestKey:first.input.request_key,first:null}
  assert.deepEqual(await run(start),{state:'prepared',input:first.input})
  assert.deepEqual(await run(start,12),held)
  const dozen=await run({...start,quantity:12},12)
  assert.ok(dozen.state==='prepared' && dozen.input.lines[0].expected_quantity===12)
  const changed=structuredClone(start)
  assert.deepEqual(await run(changed,20,(table,n)=>{
    if(table==='factory_purchase_orders' && n===2)changed.quantity=12
  }),held)
  source.inbound_shipments.push({...first.plan,status:'cancelled'})
  assert.deepEqual(await select(),held)
  assert.deepEqual(await run(start),held)
  source.inbound_shipments.pop()
  for(const field of ['actorId','company','agreementId','quoteId','orderId'])
    assert.deepEqual(await run({...start,[field]:uuid(93)}),held)
  evidence='c'.repeat(64)
  assert.deepEqual(await run(start),held)
  evidence=quality
  source.inbound_shipments.push(first.plan)
  assert.deepEqual(await select(),held)
  source.inbound_shipments.pop()
  source.inbound_shipments.push(posted)
  const original={shipmentId:posted.id,lineId:posted.inbound_shipment_items[0].id,input:first.input}
  const subsequent=await select()
  assert.ok(subsequent.state==='reviewed')
  assert.deepEqual(subsequent.selection,{...initial.selection,view:await view()})
  // The same posted item and quantity do not identify the salesperson's
  // original split booking. Keep the private receipt out of the selection.
  for(const changed of [{shipment_no:'TEST-51'},{created_by:uuid(88)},
    {source_request_key:null},{source_input_digest:null}]){
    assert.deepEqual(await select(20,20,(table,_n,rows)=>{
      if(table==='inbound_shipments')rows[0]={...posted,...changed}
    }),held)
  }
  assert.deepEqual(await select(20,20,(table,n,rows)=>{
    if(table==='inbound_shipments' && n===3)rows[0]={...posted,source_request_key:uuid(97)}
  }),held)
  const next={...subsequent.selection,requestKey:second.input.request_key,first:original}
  assert.deepEqual(await run(next),{state:'prepared',input:second.input})
  for(const change of [{first:null},{view:start.view},{requestKey:start.requestKey},
    {first:{...original,lineId:uuid(95)}},{first:{...original,shipmentId:uuid(96)}},
    {first:{...original,input:{...first.input,request_key:uuid(97)}}}])
    assert.deepEqual(await run({...next,...change}),held)
  assert.deepEqual(await run(next,20,(table,n,rows)=>{
    if(table==='inbound_shipments' && n===3)rows[0]={...posted,source_input_digest:null}
  }),held)
  assert.deepEqual(await run(structuredClone(next),20,(table,n,rows)=>{
    if(table==='inbound_shipments' && n===2)rows[0]={...posted,inbound_shipment_items:[
      {...posted.inbound_shipment_items[0],received_cartons:0}]}
  }),held)
  approved=92
  assert.deepEqual(await select(),held)
  assert.deepEqual(await run({...next,view:await view()}),held)
})

test('入庫受付の再照会 | 全量用は選択した発注の明示受付と直送なしの全量1便だけ',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,cancelled}=splitOrder()
  const orderId=uuid(4),key=orderId+':full',held={state:'held',canResend:false}
  const line={...cancelled.inbound_shipment_items[0],expected_quantity:100}
  const plan={...cancelled,status:'in_transit',created_by:actor,updated_at:received+'T12:00:00Z',
    source_request_key:key,inbound_shipment_items:[line]}
  const source={...data,shipment_plans:[],fulfillment_reports:[],shipment_milestones:[],
    fulfillment_inspections:[],shipment_customer_receipts:[],inbound_shipments:[plan]}
  const run=async(request:string,hook?:Hook)=>{
    const {db,requests}=local(structuredClone(source),hook,actor)
    const result=await readPurchaseInboundReceipt(db,ref.dealId,orderId,request)
    assert.ok(requests.every(r=>r.method==='GET'))
    if(result.state==='read'){
      assert.equal(requests.filter(r=>r.table==='factory_purchase_orders').length,2)
      assert.equal(requests.filter(r=>r.table==='inbound_shipments').length,2)
    }
    return result
  }
  const expected={state:'read',canResend:false,orderId,shipmentId:plan.id,lineId:line.id,unit:'個',
    status:'in_transit',expectedQuantity:100,receivedQuantity:null}
  assert.deepEqual(await run(key),expected)
  for(const wrong of ['',uuid(71),uuid(77)+':full',orderId+':FULL',key+' '])assert.deepEqual(await run(wrong),held)
  for(const change of [
    {created_by:uuid(55)},{client_id:uuid(66)},{purchase_order_id:uuid(77)},{status:'cancelled'},
    {source_request_key:uuid(77)+':full'},{inbound_shipment_items:[{...line,expected_quantity:40}]},
  ])assert.deepEqual(await run(key,(table,_n,rows)=>{
    if(table==='inbound_shipments')rows[0]={...plan,...change}
  }),held)
  assert.deepEqual(await run(key,(table,n,rows)=>{
    if(table==='inbound_shipments'&&n===2)rows[0]={...plan,source_request_key:uuid(77)}
  }),held)
  assert.deepEqual(await run(key,(table,n,rows)=>{
    if(table==='factory_purchase_orders'&&n===2)rows[0]={...data.factory_purchase_orders[0],
      snapshot:{...data.factory_purchase_orders[0].snapshot,agreement_revision:'changed'}}
  }),held)
  const partial={...plan,inbound_shipment_items:[{...line,expected_quantity:40}]}
  const splitSource={...data,inbound_shipments:[partial]}
  const split=local(splitSource,undefined,actor)
  assert.deepEqual(await readPurchaseInboundReceipt(split.db,ref.dealId,orderId,key),held)
  const second={...plan,id:uuid(56),source_request_key:uuid(57),
    inbound_shipment_items:[{...line,id:uuid(58),shipment_id:uuid(56),expected_quantity:60}]}
  const pairSource={...source,inbound_shipments:[partial,second]}
  const pair=local(pairSource,undefined,actor)
  assert.deepEqual(await readPurchaseInboundReceipt(pair.db,ref.dealId,orderId,key),held)
  Object.assign(plan,{status:'received',received_at:plan.updated_at,received_by:uuid(25)})
  Object.assign(line,{item_id:uuid(5),received_quantity:100})
  assert.deepEqual(await run(key),{...expected,status:'received',receivedQuantity:100})
})

test('発注ごとの納品照合 | 直送検収60、倉庫40の確保・出庫・配達10。検収と納品書の不足を分ける',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data}=twoReceipts()
  for(const p of data.inbound_shipments)Object.assign(p,{updated_at:p.received_at??received+'T00:00:00Z'})
  const indexed={...data,inbound_shipment_items:data.inbound_shipments.flatMap(
    p=>p.inbound_shipment_items.map(item=>({...item,inbound_shipments:p})))}
  const run=(hook?:Hook,user=actor)=>readPurchaseDeliveryReview(local(indexed,hook,user).db,ref.dealId,uuid(4))
  const current=(hook?:Hook,user=actor)=>readCurrentOrderSupply(local(indexed,hook,user).db,ref.dealId,uuid(4))
  async function sameReview(expected:Awaited<ReturnType<typeof run>>){
    const {db,requests}=local(indexed,undefined,actor)
    const view=await readCurrentOrderSupply(db,ref.dealId,uuid(4))
    assert.ok(view.state==='read' && expected.state==='read')
    assert.deepEqual(view.deliveryReview,{direct:expected.direct,stock:expected.stock,unverified:expected.unverified})
    assert.doesNotMatch(JSON.stringify(view),/00000000-|actorId|shipmentId|itemId|SR-|outboundRequests/)
    assert.ok(requests.every(q=>!q.fields.includes('request_no')))
    const detail=local(indexed,undefined,actor)
    const lookup=await readCurrentOrderSupply(detail.db,ref.dealId,uuid(4),'outbound-requests')
    assert.ok(lookup.state==='read' && 'outboundRequests' in lookup)
    assert.deepEqual(lookup,{...view,orderId:uuid(4),outboundRequests:expected.outboundRequests})
    assert.equal(lookup.outboundRequests.length,expected.outboundRequests.length)
    assert.equal(detail.requests.filter(q=>q.fields.includes('request_no')).length,2)
    assert.ok(detail.requests.every(q=>q.method==='GET' && !/destination|note|email/.test(q.fields)))
    for(const table of ['factory_purchase_orders','fulfillment_inspections','inbound_shipments',
      'inbound_shipment_items','inventory_transactions','shipment_request_items']){
      assert.equal(requests.filter(q=>q.table===table).length,2,table)
      assert.equal(detail.requests.filter(q=>q.table===table).length,2,table)
    }
    const html=renderToStaticMarkup(await PurchaseStock({db,dealId:ref.dealId,orderId:uuid(4),open:true}))
    assert.match(html,/直送検収 60個／60個　入庫 40個　倉庫出庫 /)
    assert.doesNotMatch(html,/SR-|outboundRequests/)
    if(expected.stock.outbound===0)assert.match(html,/倉庫出庫 0個<\/p>/)
    else assert.match(html,/倉庫出庫 10個（顧客の検収は未確認）/)
  }
  const lines=data.shipment_request_items
  lines.shift()
  const [line]=lines,sent=structuredClone(line.request)
  line.quantity=4
  lines.push({...line,id:uuid(41),quantity:6})
  const outbound=data.inventory_transactions.pop()!
  data.inventory_items[0].quantity_on_hand=40
  Object.assign(line.request,{status:'confirmed',shipped_at:null,shipped_by:null})
  const reserved=await run()
  assert.ok(reserved.state==='read')
  assert.deepEqual(reserved.stock,{received:40,onHand:40,reserved:10,available:30,outbound:0,
    shipped:0,deliveryRecorded:0,unmatchedOutbound:0,accepted:null,documented:null})
  assert.deepEqual(reserved.unverified,{customerInspection:0,deliveryNote:0})
  assert.deepEqual(reserved.outboundRequests,[])
  await sameReview(reserved)
  data.inventory_transactions.push(outbound)
  data.inventory_items[0].quantity_on_hand=30
  Object.assign(line.request,sent)
  const shipped=await run()
  assert.ok(shipped.state==='read')
  assert.deepEqual(shipped.stock,{received:40,onHand:30,reserved:0,available:30,outbound:10,
    shipped:10,deliveryRecorded:0,unmatchedOutbound:0,accepted:null,documented:null})
  assert.deepEqual(shipped.unverified,{customerInspection:10,deliveryNote:10})
  const requestNo=sent.request_no
  assert.deepEqual(shipped.outboundRequests,[{requestNo,quantity:10,status:'shipped'}])
  await sameReview(shipped)
  for(const plan of data.shipment_plans){
    plan.shipment_delivery_documents=[]
    plan.shipment_mail_receipts=[]
  }
  line.request.status='delivered'
  const arrived=await run()
  assert.ok(arrived.state==='read')
  assert.deepEqual(arrived.direct,{planned:60,accepted:60,openDefects:0,documented:0})
  assert.deepEqual(arrived.stock,{...shipped.stock,shipped:0,deliveryRecorded:10})
  assert.deepEqual(arrived.unverified,{customerInspection:10,deliveryNote:70})
  assert.deepEqual(arrived.outboundRequests,[{requestNo,quantity:10,status:'delivered'}])
  await sameReview(arrived)
  assert.deepEqual(await current(undefined,uuid(91)),{state:'held'})
  assert.deepEqual(await current((table,n,rows)=>{
    if(table==='fulfillment_inspections' && n===2)rows[0]={...data.fulfillment_inspections[0],id:'replaced'}
  }),{state:'held'})
  assert.deepEqual(await run(undefined,uuid(91)),{state:'held'})
  assert.deepEqual(await run((table,n)=>{
    if(table==='shipment_request_items' && n===2)line.request.status='shipped'
  }),{state:'held'})
  const extra=structuredClone(indexed.inbound_shipment_items[0])
  extra.id=uuid(70)
  extra.inbound_shipments.purchase_order_id=uuid(71)
  indexed.inbound_shipment_items.push(extra)
  assert.deepEqual(await run(),{state:'held'})
  assert.deepEqual(await current(),{state:'held'})
})

test('出庫の手動照合 | 担当品目の依頼番号だけを明細から再読し、欠落・重複・変更は保留',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data,extra}=splitOrder()
  const [arrival]=data.inbound_shipments
  Object.assign(arrival,{updated_at:arrival.received_at})
  const indexed={...data,inbound_shipment_items:arrival.inbound_shipment_items.map(
    item=>({...item,inbound_shipments:arrival}))}
  const lines=data.shipment_request_items
  extra.request.status='cancelled'
  lines.push(extra,{...lines[1],id:uuid(87),item_id:uuid(88),quantity:7})
  const run=(hook?:Hook)=>readPurchaseDeliveryReview(local(indexed,hook,actor).db,ref.dealId,uuid(4))
  const lookup=(hook?:Hook)=>readCurrentOrderSupply(local(indexed,hook,actor).db,ref.dealId,uuid(4),'outbound-requests')
  const posted=lines[1],requestNo=posted.request.request_no
  const {db,requests}=local(indexed,undefined,actor)
  const result=await readPurchaseDeliveryReview(db,ref.dealId,uuid(4))
  assert.equal(result.state,'read')
  assert.deepEqual(result.outboundRequests,[{requestNo,quantity:10,status:'shipped'}])
  assert.deepEqual([result.stock.reserved,result.stock.onHand,result.stock.outbound,
    result.unverified.customerInspection,result.stock.accepted],[4,30,10,10,null])
  assert.equal(requests.filter(q=>q.fields.includes('request_no')).length,2)
  assert.ok(requests.every(q=>q.method==='GET'&&!/destination|note|email/.test(q.fields)))
  const held={state:'held'}
  const customer=local({...indexed,profiles:[{id:actor,role:'client'}]},undefined,actor)
  assert.deepEqual(await readCurrentOrderSupply(customer.db,ref.dealId,uuid(4),'outbound-requests'),held)
  assert.ok(customer.requests.every(q=>!q.fields.includes('request_no')))
  assert.deepEqual(await lookup((table,n,rows)=>{
    if(table==='shipment_request_items' && n===2)rows[1]={...posted,request:{...posted.request,request_no:'SR-'+uuid(301).replaceAll('-','')}}
  }),held)
  assert.deepEqual(await lookup((table,n,rows)=>{
    if(table==='shipment_request_items' && n===1)rows[1]={...posted,request:{...posted.request,client_id:uuid(89)}}
  }),held)
  assert.deepEqual(await lookup((table,n)=>{
    if(table==='shipment_request_items' && n===2)data.deals[0].sales_user_id=uuid(91)
  }),held)
  data.deals[0].sales_user_id=actor
  assert.deepEqual(await run((table,n)=>{
    if(table==='shipment_request_items' && n===2)posted.request.request_no='SR-'+uuid(301).replaceAll('-','')
  }),held)
  for(const value of ['',uuid(90),extra.request.request_no]){
    posted.request.request_no=value
    assert.deepEqual(await run(),held)
    assert.deepEqual(await lookup(),held)
  }
  lines.splice(1,1)
  assert.deepEqual(await run(),held)
  assert.deepEqual(await lookup(),held)
})

test('通常の在庫照会 | 入庫中は予定だけを残し、未割当や入庫不足を検収数にしない',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const {actor,data}=partialSupply()
  const run=()=>readCurrentOrderSupply(local(data,undefined,actor).db,ref.dealId,uuid(4))
  const partial=await run()
  assert.ok(partial.state==='read' && !partial.deliveryReview)
  assert.deepEqual(await readCurrentOrderSupply(local(data,undefined,actor).db,ref.dealId,uuid(4),'outbound-requests'),{state:'held'})
  assert.equal(partial.stock.received,30)
  const html=renderToStaticMarkup(await PurchaseStock({db:local(data,undefined,actor).db,
    dealId:ref.dealId,orderId:uuid(4),open:true}))
  assert.match(html,/未入庫 10個/)
  assert.doesNotMatch(html,/直送検収|直送なし|倉庫出庫/)
  data.inbound_shipments.pop()
  assert.deepEqual(await run(),{state:'held'})
  data.inbound_shipments[0].inbound_shipment_items[0].expected_quantity=40
  assert.deepEqual(await run(),{state:'held'})
})

test('発注ごとの納品照合 | 同量の別発注、未着や単位違いを他の品目で埋めない',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T10:00:00+09:00')})
  const data=twoOrders()
  const run=(id:string)=>readPurchaseDeliveryReview(local(data,undefined,uuid(3)).db,ref.dealId,id)
  assert.deepEqual(await run(uuid(4)),{state:'held'})
  const second=await run(uuid(30))
  assert.ok(second.state==='read')
  assert.deepEqual([second.orderId,second.direct.accepted,second.stock.onHand],[uuid(30),0,100])
  data.inventory_items[1].unit='巻'
  assert.deepEqual(await run(uuid(30)),{state:'held'})
})

test('同じ発注・品目への入庫20個を2回。2回目の到着と出荷を1件ずつ照合し、引当を再度引かない',async()=>{
  const s=twoReceipts(),before=structuredClone(s.data)
  const {db,requests}=local(s.data,undefined,s.actor)
  const expected={...split,stock:{...split.stock,movementCount:3}}
  assert.deepEqual(await readOrderStockByPurchase(db,ref.dealId,uuid(4),today),expected)
  assert.equal(requests.filter(r=>r.table==='inbound_shipments').length,2)
  assert.deepEqual(await readOrderStock(db,ref,today,s.selected),expected)
  assert.deepEqual(s.data,before)
})

test('複数入庫で未着・数量の相殺・別品目・曖昧な時刻・重複・箱数不明への差替えは合計が同じでも保留',async()=>{
  const changes:((s:Split)=>void)[]=[
    s=>s.data.inbound_shipments[0].status='in_transit',
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].received_quantity=null,
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].item_id=uuid(64),
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].received_cartons=0,
    s=>s.data.inbound_shipments[0].received_by=uuid(66),
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].id=uuid(9),
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].expected_quantity=19,
    s=>s.data.inbound_shipments[0].received_at=s.data.inventory_transactions[1].created_at=s.data.inventory_transactions[0].created_at,
    s=>s.data.inventory_transactions[1].created_at=s.data.inventory_transactions[0].created_at,
    s=>{s.data.inventory_transactions[0].quantity_delta++;s.data.inventory_transactions[1].quantity_delta--},
    s=>{s.data.inventory_transactions[0].quantity_delta=40;s.data.inventory_transactions.splice(1,1)},
  ]
  for(const [i,change] of changes.entries()){
    const s=twoReceipts()
    change(s)
    const {db}=local(s.data,undefined,s.actor)
    assert.deepEqual(await readOrderStockByPurchase(db,ref.dealId,uuid(4),today),{state:'held'},String(i))
  }
  const s=twoReceipts()
  const {db}=local(s.data,(table,n)=>{
    if(table==='inbound_shipments'&&n===2)s.data.inbound_shipments[0].inbound_shipment_items[0].id=uuid(67)
  },s.actor)
  assert.deepEqual(await readOrderStock(db,ref,today,s.selected),{state:'held'})
})

test('案件画面の案件・発注番号から直送60、入庫40、出庫10、確保4を照会。版指定と同じ結果で原本不変',async()=>{
  const s=splitOrder()
  s.data.inbound_shipments.unshift(s.cancelled)
  const before=structuredClone(s.data)
  const {db,requests}=local(s.data,undefined,s.actor)
  const {id,deal_id}=s.data.factory_purchase_orders[0]
  assert.deepEqual(await readOrderStockByPurchase(db,deal_id,id,today),split)
  for(const table of ['factory_purchase_orders','inbound_shipments','inventory_items',
    'inventory_transactions','shipment_request_items'])
    assert.equal(requests.filter(r=>r.table===table).length,2,table)
  assert.deepEqual(requests.filter(r=>r.table==='order_agreements').map(r=>r.fields.includes('lines:snapshot')),
    [false,true,true])
  assert.ok(requests.every(r=>r.method==='GET' && !/\*|email|phone|address|token|note|bank/.test(r.fields)))
  assert.deepEqual(s.data,before)
})

test('案件・発注からの期間照会でも当日の更新は不明、前日まで10、その後は出庫ゼロ。消費・補充は不明',async()=>{
  const s=splitOrder(),{id,deal_id}=s.data.factory_purchase_orders[0]
  const {db}=local(s.data,undefined,s.actor)
  for(const [day,from,expected] of [['2027-01-06',received,null],[today,'2027-01-06',10],['2027-01-08',today,0]] as const){
    const view=await readOrderStockByPurchase(db,deal_id,id,day,from)
    assert.deepEqual(view,await readOrderStock(db,ref,day,s.selected,from))
    assert.equal(view.state,'read')
    const review=view.stock.dispatchReview
    assert.ok(review)
    assert.deepEqual([review.outbound,review.usage.quantity,view.stock.consumed,view.stock.counted],[expected,null,null,null])
    assert.match(review.usage.reason,/使用量と対象期間.*所要日数.*製造.*通関.*入荷予定.*数量・到着日・確度/)
    assert.ok(review.usage.reason.includes(from+'～'+review.through))
  }
  assert.deepEqual(await readOrderStockByPurchase(db,deal_id,id,today,today),{state:'held'})
  assert.deepEqual(await readOrderStockByPurchase(db,deal_id,id,'2027-02-29'),{state:'held'})
})

function withRequests(){
  const s=splitOrder(),lines=s.data.shipment_request_items
  // The first open request has two lines for the same item.
  for(const [n,key,quantity] of [[20,120,14],[21,120,12],[22,122,5]]){
    lines.push({...s.extra,id:uuid(n),request_id:uuid(key),quantity,
      request:{...s.extra.request,id:uuid(key),status:'requested',confirmed_by:null}})
  }
  return s
}

function partialSupply(){
  const s=withRequests(),{data}=s
  const [arrived]=data.inbound_shipments
  const posted=arrived.inbound_shipment_items[0]
  posted.received_quantity=posted.expected_quantity=data.inventory_transactions[0].quantity_delta=30
  data.inventory_items[0].quantity_on_hand=s.selected.quantity=20
  Object.assign(arrived,{updated_at:arrived.received_at})
  const transit=Object.assign(structuredClone(s.cancelled),{status:'in_transit',updated_at:'2027-01-06T11:00:00Z',
    shipped_on:'2027-01-05',eta_date:'2027-01-08' as string|null})
  const line=transit.inbound_shipment_items[0]
  line.expected_quantity=10
  line.item_id=s.selected.id
  data.inbound_shipments.push(transit)
  return {...s,transit,line}
}
const supply=(db:SupabaseClient)=>readOrderSupplyByPurchase(db,ref.dealId,uuid(4),today,received)

// Equal order totals, different variants. The PO list arrives in reverse
// agreement order. The second order's entire quantity has been posted.
function twoOrders(){
  const {data}=partialSupply()
  const paid={...terms,upfront_jpy:'2787',shipment_required_jpy:'2787',total_jpy:'5573'}
  const agreed=data.order_agreements[0].snapshot
  Object.assign(agreed,{subtotal_jpy:5066,tax_jpy:507,total_jpy:5573,payment_conditions:paid})
  Object.assign(agreed.lines[0],{spec_revision:'spec'})
  agreed.lines.push(Object.assign({...agreed.lines[0],quote_id:'q2'},{spec_revision:'spec2'}))
  for(const {snapshot} of data.client_document_packets){
    Object.assign(snapshot,{subtotal:'5066',tax:'507',total:'5573',payment_conditions:paid})
    snapshot.lines.push({...snapshot.lines[0],quote_id:'q2',variant_id:'cup2'})
  }
  const order=data.factory_purchase_orders[0]
  const variant={variant_id:'cup2',spec_revision:'spec2'}
  data.factory_purchase_orders.unshift({...order,id:uuid(30),source_quote_id:'q2',snapshot:{...order.snapshot,...variant}})
  data.deal_quotes.push({...data.deal_quotes[0],id:'q2',...variant})
  data.inventory_items.push({...data.inventory_items[0],id:uuid(31),quantity_on_hand:100})
  data.inventory_transactions.push({...data.inventory_transactions[0],id:uuid(34),item_id:uuid(31),quantity_delta:100})
  const first=data.inbound_shipments[0]
  data.inbound_shipments.push({...first,id:uuid(32),purchase_order_id:uuid(30),
    inbound_shipment_items:[{...first.inbound_shipment_items[0],id:uuid(33),shipment_id:uuid(32),item_id:uuid(31),
      expected_quantity:100,received_quantity:100}]})
  return structuredClone({...data,inbound_shipment_items:data.inbound_shipments.flatMap(
    p=>p.inbound_shipment_items.map(item=>({...item,inbound_shipments:p})))})
}

test('担当発注から補充を再照会。実消費の増加、入荷遅延と確度、予約取消、出庫推定と許諾を分ける',async t=>{
  // At 01:00 in Japan the database still has the previous UTC date.
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T01:00:00+09:00')})
  const startMs=Date.parse(received+'T00:00:00+09:00')
  let fromMs=startMs,untilMs=Date.parse('2027-01-08T00:00:00+09:00')
  const {data,transit,actor,selected,line}=partialSupply()
  const subject={clientId:ref.clientId,sku:paperCup.sku,specRevision:'spec',packingRevision:carton.packingRevision,unit:'個'} as const
  const holding={...subject,itemId:selected.id,locationId:'warehouse'}
  const buyer={clientId:ref.clientId,role:'client',actorId:'buyer'} as const
  const product={...paperCup,specRevision:'spec',basis:{kind:'approved' as const,reference:'test-product'}}
  const packing={...carton,specRevision:'spec',basis:{kind:'approved' as const,reference:'test-packing'}}
  const grant=new AbortController()
  let used=4,eta='2027-01-08',version=1,reported=false,allowed=true,verified=true
  let confidence:'tentative'|'confirmed'='confirmed'
  let otherOrder=false,usageReads=0,recordedAt='2027-01-06T15:01:00Z'
  const invalidated=grant.signal
  const entries=()=>{
    const common={...holding,consentId:'grant',consentRevision:1,evidenceId:'usage',revision:version,
      recordedAt,scope:'stock-item',from:received,through:'2027-01-06'} as const
    const signal=reported?{...common,source:'dispatch-estimate' as const,quantity:10,ids:[uuid(11)],
      complete:true,returnsExcluded:true,transfersExcluded:true,assumption:'same-pace' as const}:
      {...common,source:'pos' as const,quantity:4+used,ids:['first','second']}
    const history=reported?[]:[received,common.through].map((from,i)=>({...holding,from,through:from,
      quantity:i?used:4,consentId:'grant',evidenceId:i?'second':'first',source:'pos' as const}))
    return {signal,history}
  }
  const sources:SupplyRecords={
    permission:async purchase=>({purchase,invalidated,record:{buyer,stopped:false,
      authority:{...holding,actorId:buyer.actorId,salesId:actor,purpose:'replenishment',record:entries().signal,
        consentId:'grant',consentRevision:1,active:allowed,scope:'stock-item',evidenceId:'usage',
        fromMs,untilMs,allSitesPool:false}}}),
    catalog:async purchase=>({purchase,invalidated,record:{master:{product,packing},offer:{product,packing,price:null},
      adopted:{...holding,orderId:uuid(4),variantId:'cup',productReference:'test-product',packingReference:'test-packing'}}}),
    warehouse:async purchase=>({purchase,invalidated,record:{
      count:{...holding,verified,evidenceId:'warehouse-count',quantity:20,asOf:today,updatedAt:selected.updatedAt},
      links:[{movementId:uuid(11),requestId:uuid(113)}]}}),
    inbound:async purchase=>({purchase:otherOrder?{...purchase,orderId:uuid(6)}:purchase,invalidated,
      record:{ordersVerified:true,arrivals:[{...holding,shipmentId:transit.id,orderId:uuid(4),
        updatedAt:transit.updated_at,confidence,status:'in_transit',quantity:10,eta}]}}),
    planning:async purchase=>({purchase,invalidated,record:{...holding,asOf:today,revision:version,consentId:'grant',
      consentActive:true,leadDays:{approval:0,artwork:0,production:1,inspection:0,freight:0,customs:0,local:1,buffer:0},
      safetyUnits:4,warningDays:7,coverDays:2,minimumUnits:4,multiple:4}}),
    async usage(purchase){usageReads++;return {purchase,invalidated,record:entries()}},
  }
  await t.test('営業の採用品を倉庫の発注・工場・顧客と照合し、取下げ後の復活では旧照会を無効にする',async()=>{
    const assignment={salesId:actor,dealId:ref.dealId,orderId:uuid(4),from:received}
    const purchase={...ref,...assignment,agreementRevision:'rev',variantId:'cup',specRevision:'spec',
      itemId:selected.id,updatedAt:selected.updatedAt,unit:'個',asOf:today}
    const first=await sources.catalog(purchase)
    assert.ok(first)
    const {adopted,master}=first.record
    const key={companyId:buyer.clientId,dealId:ref.dealId,variantId:'cup',specRevision:'spec',quantity:100,
      factoryId:'factory',productId:'cup-line',quoteId:'quote',priceRevision:'price'}
    const entry={key,originalId:'original',decisionId:'adopted'}
    const adoption={...entry,...master,salesId:actor,orderId:purchase.orderId,agreementRevision:'rev'}
    const withdrawn=new AbortController()
    let current:typeof adoption&{invalidated?:AbortSignal}=adoption,signal=withdrawn.signal
    const issue=bindOrderedStockCatalog(async selection=>{
      assert.deepEqual(selection,{id:ref.dealId,order:purchase.orderId})
      return current
    },async scope=>{
      assert.deepEqual(scope,assignment)
      return {...structuredClone(entry),purchase,adopted,invalidated:signal}
    })
    assert.equal(await issue('permission',assignment),null)
    const {records}=issuedPurchaseSupply(assignment,issue)
    const snapshot=await records.catalog(purchase)
    assert.ok(snapshot)
    assert.deepEqual(snapshot.record,{master,adopted,offer:{...master,price:null}})
    const lookup=bindStockUsageCatalog(buyer,purchase,snapshot,records)
    const found=await lookup(buyer,purchase.itemId)
    assert.ok(found)
    for(const change of [{salesId:'another'},{orderId:uuid(6)},{agreementRevision:'revision-2'},
      {key:{...key,companyId:'billing'}},{key:{...key,factoryId:'elsewhere'}},{originalId:'other'},
      {decisionId:'other'},{packing:{...packing,packingRevision:'other'}}]){
      current={...adoption,...change}
      assert.equal(await records.catalog(purchase),null)
    }
    current=adoption
    withdrawn.abort()
    assert.equal(await records.catalog(purchase),null)
    const warehouse=new AbortController()
    signal=warehouse.signal
    assert.ok(await records.catalog(purchase))
    assert.equal(found.invalidated.aborted,true)
    assert.equal(await lookup(buyer,purchase.itemId),null)

    const supplier=new AbortController()
    current={...adoption,invalidated:supplier.signal}
    const linked=await records.catalog(purchase)
    assert.ok(linked)
    assert.deepEqual(linked.record,snapshot.record)
    const use=bindStockUsageCatalog(buyer,purchase,linked,records)
    const displayed=await use(buyer,purchase.itemId)
    assert.ok(displayed&&!displayed.invalidated.aborted)
    supplier.abort()
    assert.ok(!signal.aborted&&displayed.invalidated.aborted)
    assert.equal(await records.catalog(purchase),null)
    current={...adoption,invalidated:new AbortController().signal}
    assert.equal(await use(buyer,purchase.itemId),null)
    const reissued=await records.catalog(purchase)
    assert.ok(reissued&&!reissued.invalidated.aborted)
    current={...adoption,invalidated:undefined}
    assert.equal(await records.catalog(purchase),null)
    current={...adoption,get invalidated(){return new AbortController().signal}}
    assert.equal(await records.catalog(purchase),null)
    warehouse.abort()
    assert.ok(reissued.invalidated.aborted)
  })
  await t.test('本人の在庫商品を採用版で再読。許諾・申告・売価を渡さず、同一在庫の版違いは保留',async()=>{
    const purchase={...ref,salesId:actor,orderId:uuid(4),agreementRevision:'rev',variantId:'cup',specRevision:'spec',
      itemId:selected.id,updatedAt:selected.updatedAt,unit:'個',asOf:today,from:received}
    const first=await sources.catalog(purchase)
    assert.ok(first)
    const retained=new AbortController(),live=new AbortController()
    const original={...first,invalidated:retained.signal}
    const {adopted,master}=original.record
    let current:typeof first|null={purchase,invalidated:live.signal,record:{adopted,master,
      offer:{...master,price:{...priceBook,clientId:buyer.clientId,specRevision:product.specRevision}}}}
    let reads=0
    const resolve=bindStockUsageCatalog(buyer,purchase,original,{async catalog(){
      reads++
      return current
    }})
    const {itemId}=purchase
    assert.equal(await resolve({...buyer,actorId:'another'},itemId),null)
    assert.equal(await resolve({...buyer,clientId:'other'},itemId),null)
    assert.equal(await resolve(buyer,uuid(99)),null)
    const otherUnit={...purchase,unit:'kg'}
    assert.equal(await bindStockUsageCatalog(buyer,otherUnit,{...original,purchase:otherUnit},
      {catalog:async()=>({...original,purchase:otherUnit})})(buyer,itemId),null)
    assert.equal(reads,0)
    const found=await resolve(buyer,itemId)
    assert.ok(found)
    assert.deepEqual(found,{scope:buyer,itemId,offer:{product,packing,price:null},invalidated:found.invalidated})
    const issued=current
    for(const next of [
      {product:{...product,material:'別の紙'},packing},
      {product,packing:{...packing,unitsPerCarton:packing.unitsPerCarton+1}},
      {product,packing:{...packing,packingRevision:'other'}},
    ]){
      current={...issued,record:{master:next,offer:{...next,price:null},
        adopted:{...adopted,packingRevision:next.packing.packingRevision}}}
      assert.equal(await resolve(buyer,itemId),null)
    }
    current={...issued,purchase:{...purchase,orderId:uuid(77)}}
    assert.equal(await resolve(buyer,itemId),null)
    current=null
    assert.equal(await resolve(buyer,itemId),null)
    current=issued
    live.abort()
    assert.equal(found.invalidated.aborted,true)
    assert.equal(await resolve(buyer,itemId),null)
    current={...issued,invalidated:new AbortController().signal}
    const reread=await resolve(buyer,itemId)
    assert.ok(reread)
    retained.abort()
    assert.equal(reread.invalidated.aborted,true)
    assert.equal(await resolve(buyer,itemId),null)
  })
  await t.test('O10/O11 発注から品目を逆引きし、直送・入庫・実棚・消費を分けて照会',async()=>{
    const purchase={...ref,salesId:actor,orderId:uuid(4),agreementRevision:'rev',variantId:'cup',specRevision:'spec',
      itemId:selected.id,updatedAt:selected.updatedAt,unit:'個',asOf:today,from:received}
    // No ETA or quantity in the external confirmation. Both are owned by #9.
    const confirmed={...holding,orderId:uuid(4),shipmentId:transit.id,lineId:line.id,
      updatedAt:transit.updated_at,confidence:'confirmed' as const}
    const approvals={ordersVerified:true,confirmations:[confirmed]}
    const owners={...sources,receiving:async()=>({purchase,invalidated,record:approvals})}
    const indexed=()=>structuredClone({...data,inbound_shipment_items:data.inbound_shipments.flatMap(
      p=>p.inbound_shipment_items.map(item=>({...item,inbound_shipments:p})))})
    const inspect=async(x=indexed(),hook?:Hook,viewer=actor)=>{
      const source=local(x,hook,viewer)
      const result=await readPurchaseSupply(source.db,ref.dealId,uuid(4),received,owners)
      assert.ok(source.requests.every(q=>q.method==='GET' && !/email|phone|bank|destination|note/.test(q.fields)))
      return {result,requests:source.requests}
    }
    const original=indexed(),before=structuredClone(original)
    const {result,requests}=await inspect(original)
    assert.equal(result.state,'read')
    assert.equal(result.deliveryReview,undefined)
    const {direct,stock,replenishment:p}=result
    assert.ok(p)
    assert.deepEqual([direct.accepted,direct.resolvedDefects,stock.received,stock.outbound,p.onHand,
      p.counted,p.reserved,p.available,p.usage.consumed,p.quantity,p.canOrder,p.canSend],
      [60,1,30,10,20,20,4,16,8,8,false,false])
    assert.deepEqual(p.arrivals,[{quantity:10,eta:'2027-01-08',confidence:'confirmed'}])
    assert.doesNotMatch(JSON.stringify(result),/00000000-|actorId|shipmentId|consentId|evidenceId/)
    assert.deepEqual(original,before)
    for(const table of ['inbound_shipments','inbound_shipment_items','fulfillment_inspections','inventory_transactions'])
      assert.equal(requests.filter(q=>q.table===table).length,2)
    const consent=new AbortController()
    const supply={from:received,records:{...owners,async permission(key:typeof purchase){
      const part=await owners.permission(key)
      return part && {...part,invalidated:consent.signal}
    }}}
    const render=async (viewer=actor,orderId=uuid(4),hook?:Hook)=>{
      const {db}=local(indexed(),hook,viewer)
      return renderToStaticMarkup(await PurchaseStock({db,dealId:ref.dealId,orderId,open:true,supply}))
    }
    const page=await render()
    assert.match(page,/試算用データ　実棚 20個　実消費 8個.*確認期限 2027-01-10.*補充の目安 8個/)
    assert.doesNotMatch(page,/00000000-|actorId|consentId|evidenceId/)
    const hidden=/この発注に対応する在庫を確認できません/
    const unauthorized=usageReads
    assert.match(await render(uuid(92)),hidden)
    assert.match(await render(actor,uuid(90)),hidden)
    const conflict=local(indexed(),undefined,actor)
    assert.match(renderToStaticMarkup(await PurchaseStock({db:conflict.db,dealId:ref.dealId,orderId:uuid(4),open:true,
      supply,reader:{nowMs:Date.now,current:async()=>null}})),hidden)
    assert.equal(conflict.requests.length,0)
    assert.equal(usageReads,unauthorized)
    assert.match(await render(actor,uuid(4),(name,n)=>{
      if(name==='inventory_transactions' && n===2)consent.abort()
    }),hidden)
    assert.ok(consent.signal.aborted)
    const held={state:'held'}
    const reads=usageReads
    // A customer's monthly declaration is neither the POS observations
    // nor the ten dispatched units of the same stock item.
    const declared={...subject,source:'declared-estimate',scope:'all-sites',period:'month',quantity:120,scale:1,
      consentId:'grant',consentRevision:1,evidenceId:'customer-use',revision:2,recordedAt} as const
    const authority={...holding,actorId:buyer.actorId,salesId:actor,purpose:'replenishment' as const,
      scope:'all-sites' as const,consentId:'grant',consentRevision:1,evidenceId:'customer-use',
      active:true,fromMs,untilMs,allSitesPool:true,record:structuredClone(declared)}
    const withdrawn=new AbortController()
    let declarationReads=0
    let current:{statement:typeof declared;invalidated:AbortSignal}|null=null
    const issued=issuedPurchaseSupply(purchase,async name=>{
      const part=name==='permission'?{record:{buyer,stopped:false,authority}}:await owners[name](purchase)
      return part&&{rows:[{purchase,records:{[name]:part.record}}],invalidated}
    },async(owner,master)=>{
      declarationReads++
      assert.deepEqual(owner,buyer)
      assert.deepEqual(master,{product,packing})
      return current
    })
    const forecast=(viewer=actor,hook?:Hook)=>readPurchaseSupply(local(indexed(),hook,viewer).db,
      ref.dealId,purchase.orderId,issued.from,issued.records)
    assert.deepEqual(await forecast(uuid(92)),held)
    authority.allSitesPool=false
    assert.deepEqual(await forecast(),held)
    authority.allSitesPool=true
    authority.consentRevision++
    assert.deepEqual(await forecast(),held)
    authority.consentRevision--
    assert.equal(declarationReads,0,'no declaration read before matching the retained consent and the shared shelf')
    assert.deepEqual(await forecast(),held)
    current={statement:declared,invalidated:withdrawn.signal}
    const projected=await forecast()
    assert.ok(projected.state==='read'&&projected.replenishment)
    const proposal=projected.replenishment
    const standalone=await PurchaseStock({db:local(indexed(),undefined,actor).db,dealId:ref.dealId,
      orderId:purchase.orderId,open:true,supply:issued})
    assert.match(renderToStaticMarkup(standalone),/実棚 20個　推計消費 120個/)
    assert.deepEqual(proposal.usage,{source:'declared-estimate',confidence:'reported',days:30,
      estimated:120,consumed:null,recent:[]})
    assert.deepEqual([proposal.available,proposal.stockoutOn,proposal.quantity,proposal.canOrder,proposal.canSend],
      [16,p.stockoutOn,p.quantity,false,false])
    // The latest count is after the ten shipped units. The same posting
    // can have yesterday's DB date, but it cannot establish yesterday's close.
    const live=indexed(),stamp='2027-01-06T15:30:00Z',previous=purchase.updatedAt
    live.inventory_items[0].updated_at=stamp
    live.inventory_transactions[1].created_at=stamp
    Object.assign(live.shipment_request_items[1].request,{shipped_at:stamp,updated_at:stamp})
    const afterShipment=(hook?:Hook)=>readPurchaseSupply(local(live,hook,actor).db,
      ref.dealId,purchase.orderId,issued.from,issued.records)
    assert.deepEqual(await afterShipment(),held)
    purchase.updatedAt=selected.updatedAt=stamp
    for(const day of ['2027-01-06',today]){
      live.inventory_transactions[1].occurred_on=day
      const view=await afterShipment()
      assert.ok(view.state==='read' && view.replenishment)
      const livePlan=view.replenishment
      assert.deepEqual([view.stock.outbound,view.stock.dispatchReview?.outbound,livePlan.dispatch.outbound,
        livePlan.counted,livePlan.available,livePlan.requested,livePlan.quantity,livePlan.stockoutOn,livePlan.usage,
        livePlan.canOrder,livePlan.canSend],[10,null,null,20,16,31,p.quantity,p.stockoutOn,proposal.usage,false,false])
    }
    const pos=await readPurchaseSupply(local(live,undefined,actor).db,ref.dealId,purchase.orderId,issued.from,
      {...owners,usage:async()=>({purchase,invalidated,record:entries()})})
    assert.ok(pos.state==='read' && !pos.replenishment)
    assert.deepEqual(await afterShipment((name,n)=>{
      if(name==='shipment_request_items' && n===2)live.shipment_request_items[2].quantity++
    }),held)
    purchase.updatedAt=selected.updatedAt=previous
    current={...current,statement:{...declared,packingRevision:'other'}}
    assert.deepEqual(await forecast(),held)
    current={...current,statement:declared}
    assert.deepEqual(await forecast(actor,(name,n)=>{
      if(name==='inventory_transactions' && n===2)withdrawn.abort()
    }),held)
    assert.ok(withdrawn.signal.aborted)
    assert.equal(usageReads,reads)
    assert.deepEqual((await inspect(indexed(),undefined,uuid(92))).result,held)
    for(const field of ['client_id','deal_id','purchase_order_id'] as const){
      const mixed=indexed(),extra=structuredClone(mixed.inbound_shipment_items[1])
      extra.id=uuid(88)
      extra.shipment_id=extra.inbound_shipments.id=uuid(89)
      extra.inbound_shipments[field]=uuid(90)
      mixed.inbound_shipment_items.push(extra)
      assert.deepEqual((await inspect(mixed)).result,held,field)
    }
    approvals.ordersVerified=false
    assert.deepEqual((await inspect()).result,held)
    approvals.ordersVerified=true
    confirmed.updatedAt='2027-01-06T11:00:00.000001Z'
    assert.deepEqual((await inspect()).result,held)
    confirmed.updatedAt=transit.updated_at
    purchase.agreementRevision='previous'
    assert.deepEqual((await inspect()).result,held)
    purchase.agreementRevision='rev'
    assert.equal(usageReads,reads)
    const changed=indexed()
    changed.inbound_shipment_items[1].expected_quantity=11
    assert.deepEqual((await inspect(changed)).result,held)
    for(const table of ['fulfillment_inspections','factory_purchase_orders','inbound_shipment_items']){
      const copy=indexed()
      assert.deepEqual((await inspect(copy,(name,n)=>{
        if(name!==table||n!==2)return
        if(name==='fulfillment_inspections')copy.fulfillment_inspections[0].id=copy.shipment_customer_receipts[0].id='other'
        else if(name==='factory_purchase_orders')copy.factory_purchase_orders[0].snapshot.agreement_revision='v2'
        else copy.inbound_shipment_items[0].id=uuid(95)
      })).result,held,table)
    }
  })
  await t.test('O10/O11 営業本人の案件で複数発注の入庫・予定・実棚・消費訂正を合意行ごとに照合',async suite=>{
    const shared=new AbortController()
    const a:PurchaseSupplyRecords={...sources,receiving:async purchase=>({purchase,invalidated:shared.signal,
      record:{ordersVerified:true,confirmations:[{...holding,orderId:uuid(4),shipmentId:transit.id,
        lineId:line.id,updatedAt:transit.updated_at,confidence:'confirmed'}]}})}
    const b={...holding,sku:'CUP-2',specRevision:'spec2',itemId:uuid(31)}
    const master={product:{...product,sku:b.sku,specRevision:b.specRevision},
      packing:{...packing,sku:b.sku,specRevision:b.specRevision}}
    const signed={...ref,salesId:actor,orderId:uuid(30),agreementRevision:'rev',variantId:'cup2',specRevision:'spec2',
      itemId:b.itemId,updatedAt:selected.updatedAt,unit:'個',asOf:today,from:received}
    const signal={...b,consentId:'grant2',consentRevision:1,evidenceId:'usage2',revision:1,
      recordedAt:'2027-01-06T15:02:00Z',scope:'stock-item' as const,source:'pos' as const,from:received,
      through:'2027-01-06',quantity:5,ids:['third']}
    const count={...b,verified:true,evidenceId:'count2',quantity:100,asOf:today,updatedAt:signed.updatedAt}
    let current=structuredClone(signal)
    const second:PurchaseSupplyRecords={
      permission:async()=>({purchase:signed,invalidated,record:{buyer,stopped:false,authority:{...b,actorId:'buyer',
        salesId:actor,purpose:'replenishment',record:current,consentId:'grant2',consentRevision:1,active:true,
        scope:'stock-item',evidenceId:'usage2',fromMs:startMs,untilMs,allSitesPool:false}}}),
      catalog:async()=>({purchase:signed,invalidated,record:{master,offer:{...master,price:null},
        adopted:{...b,orderId:uuid(30),variantId:'cup2',productReference:'test-product',packingReference:'test-packing'}}}),
      warehouse:async()=>({purchase:signed,invalidated,record:{count,links:[]}}),
      receiving:async()=>({purchase:signed,invalidated,record:{ordersVerified:true,confirmations:[]}}),
      planning:async()=>({purchase:signed,invalidated,record:{...b,asOf:today,revision:signal.revision,consentId:'grant2',
        consentActive:true,leadDays:{approval:0,artwork:0,production:1,inspection:0,freight:0,customs:0,local:1,buffer:0},
        safetyUnits:4,warningDays:7,coverDays:2,minimumUnits:4,multiple:4}}),
      usage:async()=>({purchase:signed,invalidated,record:{signal,history:[{...b,from:received,through:signal.through,
        quantity:signal.quantity,consentId:'grant2',evidenceId:signal.ids[0],source:'pos'}]}}),
    }
    const owners=(id:string)=>id===uuid(4)?a:id===uuid(30)?second:null
    const inspect=(data=twoOrders(),hook?:Hook,actorId=actor,resolve:(id:string)=>PurchaseSupplyRecords|null=owners)=>
      readCaseSupply(local(data,hook,actorId).db,ref.dealId,received,resolve)
    const original=twoOrders(),before=structuredClone(original)
    const {db,requests}=local(original,undefined,actor)
    const view=await readCaseSupply(db,ref.dealId,received,owners)
    assert.equal(view.state,'read')
    assert.equal(view.orders[0].deliveryReview,undefined)
    assert.deepEqual(view.orders[1].deliveryReview?.unverified,{customerInspection:0,deliveryNote:0})
    assert.equal(view.orders[1].deliveryReview?.stock.received,100)
    assert.equal(requests.filter(r=>r.table==='inbound_shipment_items').length,4)
    assert.deepEqual(view.orders.map(({orderId,direct,stock,replenishment:r})=>[orderId,direct.accepted,stock.received,
      stock.onHand,r?.counted,r?.usage.consumed,r?.arrivals.map(a=>a.quantity),r?.canOrder,r?.canSend]),
    [[uuid(4),60,30,20,20,8,[10],false,false],[uuid(30),0,100,100,100,5,[],false,false]])
    assert.deepEqual(original,before)
    assert.ok(requests.every(r=>r.method==='GET'))
    assert.equal(requests.filter(r=>r.table==='factory_purchase_orders').length,2)
    assert.doesNotMatch(JSON.stringify(view),/actorId|shipmentId|consentId|evidenceId|itemId|salesId/)
    const {orderId,...expected}=view.orders[1]
    assert.deepEqual(await readPurchaseSupply(db,ref.dealId,orderId,received,second),expected)
    const held={state:'held'}
    await suite.test('同じ案件の全量直送は倉庫の対象外。直送分の入庫や照会中の追加は保留',async()=>{
      const mixed=twoOrders()
      mixed.shipment_plans[2]={...plan('p3',60),order_id:uuid(4)}
      mixed.fulfillment_inspections[4].accepted=mixed.shipment_customer_receipts[4].quantity=60
      const called:string[]=[]
      const source={from:received,forOrder:(id:string)=>{called.push(id);return id===orderId?second:null}}
      const show=(selected:string,hook?:Hook)=>readCaseSupply(local(mixed,hook,actor).db,ref.dealId,
        {orderId:selected,resolve:()=>source})
      assert.deepEqual(await show(orderId),held)
      const duplicate=mixed.inbound_shipments[0]
      mixed.inbound_shipments=mixed.inbound_shipments.filter(p=>p.purchase_order_id===orderId)
      mixed.inbound_shipment_items=mixed.inbound_shipment_items.filter(p=>p.inbound_shipments.purchase_order_id===orderId)
      mixed.inventory_items=mixed.inventory_items.filter(item=>item.id===b.itemId)
      mixed.inventory_transactions=mixed.inventory_transactions.filter(tx=>tx.item_id===b.itemId)
      mixed.shipment_request_items=[]
      assert.deepEqual(await show(uuid(4)),held)
      assert.deepEqual(called,[])
      assert.deepEqual(await show(orderId),{state:'read',orders:[view.orders[1]]})
      assert.deepEqual(called,[orderId])
      assert.deepEqual(await show(orderId,(table,n)=>{
        if(table==='factory_purchase_orders'&&n===2)mixed.inbound_shipments.push(duplicate)
      }),held)
    })
    await suite.test('申告を案件に再照会。異なる商品だけ併記し、同じ全拠点合計の再発行と集計中の撤回を保留',async()=>{
      const stopped=new AbortController()
      function monthly(records:PurchaseSupplyRecords,item:typeof b,consentId:string):PurchaseSupplyRecords{
        const {itemId,locationId,...subject}=item
        const statement={...subject,source:'declared-estimate' as const,scope:'all-sites' as const,
          period:'month' as const,quantity:120,scale:1,consentId,consentRevision:1,
          evidenceId:consentId+'-report',revision:1,recordedAt}
        const authority={...item,actorId:buyer.actorId,salesId:actor,purpose:'replenishment' as const,
          scope:statement.scope,consentId,consentRevision:1,evidenceId:statement.evidenceId,active:true,
          fromMs,untilMs,allSitesPool:true,record:structuredClone(statement)}
        return {...records,permission:async purchase=>({purchase,invalidated,record:{buyer,stopped:false,authority}}),
          declaration:async()=>({statement,invalidated:itemId===holding.itemId&&locationId===holding.locationId?
            stopped.signal:invalidated})}
      }
      const first=monthly(a,holding,'grant')
      const resolve=(id:string)=>id===uuid(4)?first:monthly(second,b,'grant2')
      const distinct=await inspect(twoOrders(),undefined,actor,resolve)
      assert.equal(distinct.state,'read')
      assert.deepEqual(distinct.orders.map(row=>row.replenishment?.usage.estimated),[120,120])
      const all={from:received,forOrder:resolve}
      const display=async (supply:Parameters<typeof PurchaseStock>[0]['supply'],selected=orderId,
        data=twoOrders(),viewer=actor)=>renderToStaticMarkup(await PurchaseStock({db:local(data,undefined,viewer).db,
          dealId:ref.dealId,orderId:selected,open:true,supply}))
      const resolved:string[]=[]
      const showAssigned=async (source:ReturnType<typeof issuedCaseSupply>|null,selected=orderId,
        data=twoOrders(),viewer=actor,change?:()=>void)=>renderToStaticMarkup(await PurchaseStock({
          db:local(data,undefined,viewer).db,dealId:ref.dealId,orderId:selected,open:true,
          async resolve(salesId,dealId,id,key){
            resolved.push(id)
            assert.deepEqual([salesId,dealId,id],[actor,ref.dealId,selected])
            assert.deepEqual(key,{...ref,salesId,orderId:id,companyId:'issuer',agreementRevision:'rev'})
            change?.()
            return source
          },
        }))
      const hidden=/この発注に対応する在庫を確認できません/
      const page=await display(all)
      assert.match(page,/実棚 100個　推計消費 120個/)
      assert.match(page,/直送なし　入庫 100個　倉庫出庫 0個<\/p>/)
      assert.doesNotMatch(page,/実棚 20個|00000000-|consentId|evidenceId/)
      assert.match(await display(all,uuid(4)),/実棚 20個　推計消費 120個/)
      assert.match(await showAssigned(all,uuid(90)),hidden)
      assert.match(await showAssigned(all,orderId,twoOrders(),uuid(92)),hidden)
      assert.deepEqual(resolved,[])
      assert.equal(await showAssigned(all),page)
      assert.match(await showAssigned(null),hidden)
      const replaced=twoOrders()
      assert.match(await showAssigned(all,orderId,replaced,actor,()=>{replaced.factory_purchase_orders[0].id=uuid(89)}),hidden)
      assert.deepEqual(resolved,[orderId,orderId,orderId])
      assert.match(await display({...all,records:first},uuid(4)),hidden)
      assert.match(await display({from:received,records:first},uuid(4)),hidden)
      assert.match(await showAssigned({from:received,forOrder:id=>id===uuid(4)?first:null},uuid(4)),hidden)
      assert.match(await display({from:received,records:second}),/実棚 100個　実消費 5個/)
      // The same case has one declaration and an independently measured
      // item. Only each order's permission can select the respective owner.
      const scope={dealId:ref.dealId,salesId:actor,from:received}
      const firstKey={...signed,orderId:uuid(4),variantId:'cup',specRevision:holding.specRevision,itemId:holding.itemId}
      const usageOrders:string[]=[]
      let initial=first
      const issue:SupplyIssuer=async(name,selector)=>{
        const other=selector.orderId===signed.orderId
        const key=other?signed:firstKey
        assert.deepEqual(selector,{...scope,orderId:key.orderId})
        if(name==='usage')usageOrders.push(key.orderId)
        const part=await (other?second:initial)[name](key)
        return part&&{rows:[{purchase:part.purchase,records:{[name]:part.record}}],invalidated:part.invalidated}
      }
      // The customer selects a stock unit. Only the assignee's reconciled
      // receipts select its PO, independently of consent or consumption.
      const selections:string[]=[]
      const catalog:SupplyIssuer=(name,key)=>{
        selections.push(name+':'+key.orderId)
        return issue(name,key)
      }
      const lookup=await readCaseUsageCatalog(db,ref.dealId,received,buyer,b.itemId,catalog)
      assert.ok(lookup)
      assert.equal(await lookup({...buyer,actorId:'other'},b.itemId),null)
      assert.deepEqual((await lookup(buyer,b.itemId))?.offer,{...master,price:null})
      assert.equal(await readCaseUsageCatalog(db,ref.dealId,received,{...buyer,clientId:uuid(98)},b.itemId,catalog),null)
      const moved=twoOrders()
      const staff=local(moved,undefined,actor).db
      assert.equal(await readCaseUsageCatalog(staff,ref.dealId,received,buyer,b.itemId,(name,key)=>{
        moved.deals[0].sales_user_id=uuid(98)
        return catalog(name,key)
      }),null)
      assert.deepEqual(selections,Array(3).fill('catalog:'+signed.orderId))
      // The customer supplies no trusted sales or case selector. The
      // independently assigned login still has to own this exact shelf.
      const assigned=new AbortController()
      const binding={...scope,scope:buyer,itemId:b.itemId,db,issue:catalog,invalidated:assigned.signal}
      const readCatalog=bindAssignedUsageCatalog(async(owner,itemId)=>{
        assert.deepEqual([owner,itemId],[buyer,b.itemId])
        return binding
      })
      const extra={...buyer,salesId:uuid(97),dealId:uuid(98),orderId:uuid(4)}
      const selected=await readCatalog(extra,b.itemId)
      assert.ok(selected)
      assert.deepEqual(selected,{scope:buyer,itemId:b.itemId,offer:{...master,price:null},invalidated:selected.invalidated})
      const lookupAssigned=bindAssignedUsageCatalog(async()=>binding)
      assert.equal(await lookupAssigned({...buyer,actorId:'other'},b.itemId),null)
      assert.equal(await lookupAssigned({...buyer,clientId:uuid(98)},b.itemId),null)
      assert.equal(await lookupAssigned(buyer,holding.itemId),null)
      const wrongStaff=bindAssignedUsageCatalog(async()=>({...binding,salesId:uuid(98)}))
      assert.equal(await wrongStaff(buyer,b.itemId),null)
      assigned.abort()
      assert.equal(selected.invalidated.aborted,true)
      assert.equal(await readCatalog(buyer,b.itemId),null)
      assert.deepEqual(selections,Array(5).fill('catalog:'+signed.orderId))
      // Another PO may name the same shelf without posting any stock.
      // Such a plan is absent from the current agreement's forward read.
      const shared=twoOrders()
      const extraLine=structuredClone(shared.inbound_shipment_items[2])
      extraLine.id=uuid(81)
      extraLine.shipment_id=extraLine.inbound_shipments.id=uuid(82)
      extraLine.inbound_shipments.purchase_order_id=uuid(83)
      extraLine.received_quantity=0
      shared.inbound_shipment_items.push(extraLine)
      const trial=(hook?:Hook)=>{
        const read=bindAssignedUsageCatalog(async()=>({...scope,scope:buyer,itemId:b.itemId,issue,
          db:local(shared,hook,actor).db,invalidated}))
        return read(buyer,b.itemId)
      }
      assert.ok(await trial()) // confirmed zero
      extraLine.received_quantity=null
      assert.equal(await trial(),null) // unconfirmed receipt
      Object.assign(extraLine.inbound_shipments,{status:'cancelled',received_by:null,received_at:null})
      assert.ok(await trial())
      extraLine.inbound_shipments.client_id=uuid(84)
      assert.equal(await trial(),null)
      extraLine.inbound_shipments.client_id=ref.clientId
      const incoming=structuredClone(shared.inbound_shipment_items[1])
      incoming.id=uuid(85)
      incoming.shipment_id=incoming.inbound_shipments.id=uuid(86)
      incoming.inbound_shipments.purchase_order_id=uuid(83)
      incoming.item_id=b.itemId
      assert.equal(await trial((table,n)=>{
        if(table==='inbound_shipment_items'&&n===1)shared.inbound_shipment_items.push(incoming)
      }),null) // new allocation while the catalog was open
      const declaration=first.declaration
      assert.ok(typeof declaration==='function')
      let lookups=0
      const mixed=issuedCaseSupply(scope,issue,async(owner,selected)=>{
        lookups++
        assert.deepEqual([owner,selected],[buyer,{product,packing}])
        return declaration(owner,selected)
      })
      assert.match(await showAssigned(mixed,uuid(4)),/実棚 20個　推計消費 120個/)
      assert.deepEqual([lookups,usageOrders],[2,[orderId,orderId]])
      usageOrders.length=0
      assert.match(await display(issuedCaseSupply({...scope,salesId:uuid(98)},issue,declaration)),hidden)
      assert.match(await display(issuedCaseSupply(scope,issue)),hidden)
      assert.match(await showAssigned(issuedCaseSupply(scope,issue,async()=>null)),hidden)
      assert.deepEqual(usageOrders,[])
      initial=a
      const pos=issuedCaseSupply(scope,issue)
      assert.match(await showAssigned(pos,uuid(4)),/実棚 20個　実消費 8個/)
      assert.deepEqual(usageOrders.sort(),[uuid(4),uuid(4),orderId,orderId].sort())
      const same=twoOrders()
      function select(sku:string,specRevision:string){
        for(const item of [b,master.product,master.packing,count])Object.assign(item,{sku,specRevision})
        signed.specRevision=specRevision
      }
      try{
        select(subject.sku,subject.specRevision)
        for(const row of [same.order_agreements[0].snapshot.lines[1],same.deal_quotes[1],
          same.factory_purchase_orders[0].snapshot])Object.assign(row,{spec_revision:subject.specRevision})
        // Individually the second grant and item are valid. Both refer to
        // the same total so neither can be assigned a share of that rate.
        const single=await readPurchaseSupply(local(same,undefined,actor).db,ref.dealId,orderId,received,resolve(orderId))
        assert.ok(single.state==='read'&&single.replenishment?.usage.estimated===120)
        assert.deepEqual(await inspect(same,undefined,actor,resolve),held)
        assert.match(await showAssigned(all,orderId,same),hidden)
      }finally{select('CUP-2','spec2')}
      // The first order's stock has already been reread. A new owner
      // supplying the identical quantity and revision cannot take its place.
      const originalWarehouse=first.warehouse
      assert.deepEqual(await inspect(twoOrders(),(name,n)=>{
        if(name==='inventory_transactions'&&n===4)first.warehouse=key=>originalWarehouse(key)
      },actor,resolve),held)
      assert.notEqual(first.warehouse,originalWarehouse)
      first.warehouse=originalWarehouse
      assert.deepEqual(await inspect(twoOrders(),(name,n)=>{
        if(name==='inventory_transactions'&&n===4)stopped.abort()
      },actor,resolve),held)
      assert.equal(stopped.signal.aborted,true)
      assert.match(await showAssigned(all),hidden)
    })
    await suite.test('O04/O11 2便の遅れ・日付未定・取消・受取不足・代替便を同一発注の残数だけに反映',async()=>{
      const s=twoOrders(),[posted,early]=s.inbound_shipments
      const late=structuredClone(early),part=late.inbound_shipment_items[0]
      early.inbound_shipment_items[0].expected_quantity=4
      late.id=part.shipment_id=uuid(71)
      part.id=uuid(72)
      part.expected_quantity=6
      s.inbound_shipments.push(late)
      const confirmation={...holding,orderId:uuid(4),shipmentId:early.id,lineId:line.id,
        updatedAt:transit.updated_at,confidence:'confirmed' as 'confirmed'|'tentative'}
      const confirmations=[confirmation,{...confirmation,shipmentId:late.id,lineId:part.id}]
      const timed:PurchaseSupplyRecords={...a,receiving:async purchase=>({purchase,invalidated:shared.signal,
        record:{ordersVerified:true,confirmations}})}
      const published={...ref,salesId:actor,orderId:uuid(4),agreementRevision:'rev',variantId:'cup',specRevision:'spec',
        itemId:selected.id,updatedAt:selected.updatedAt,unit:'個',asOf:today,from:received}
      let fault:'missing'|'withdrawn'|'mixed'|'duplicate'|null=null
      const {records}=issuedPurchaseSupply(published,async(name,selector)=>{
        assert.deepEqual(selector,{salesId:actor,dealId:ref.dealId,orderId:uuid(4),from:received})
        const part=await timed[name]({...published})
        if(!part || fault==='missing' && name==='warehouse')return null
        const row={purchase:fault==='mixed' && name==='receiving'?signed:part.purchase,records:{[name]:part.record}}
        return {rows:fault==='duplicate' && name==='receiving'?[row,row]:[row],
          invalidated:fault==='withdrawn' && name==='permission'?AbortSignal.abort():part.invalidated}
      })
      const readSplit=(hook?:Hook)=>{
        s.inbound_shipment_items=s.inbound_shipments.flatMap(p=>p.inbound_shipment_items.map(item=>
          ({...item,inbound_shipments:p})))
        return inspect(s,hook,actor,id=>id===uuid(4)?records:owners(id))
      }
      const readFirst=async()=>{
        const result=await readSplit()
        assert.equal(result.state,'read')
        assert.deepEqual(result.orders[1],view.orders[1])
        const r=result.orders[0].replenishment
        assert.ok(r?.inbound)
        assert.deepEqual([result.orders[0].stock.received,r.available,r.usage.consumed,r.canOrder,r.canSend],
          [30,16,8,false,false])
        assert.doesNotMatch(JSON.stringify(r),/shipmentId|lineId|evidenceId/)
        return r
      }
      const originalPlan=await readFirst()
      assert.deepEqual([originalPlan.inbound?.remaining,originalPlan.inbound?.confirmed,
        originalPlan.stockoutOn,originalPlan.reorderBy,originalPlan.quantity],[10,10,'2027-01-13','2027-01-10',8])
      // A change today can affect the next arrival without rewriting yesterday's POS history.
      const update=(eta_date:string|null,minute:number)=>{
        const updated_at=today+'T00:'+minute+':00+09:00'
        Object.assign(late,{eta_date,updated_at})
        return updated_at
      }
      const stamp=update('2027-01-14',10)
      assert.deepEqual(await readSplit(),held)
      confirmations[1].updatedAt=stamp
      const delayed=await readFirst()
      assert.deepEqual([delayed.stockoutOn,delayed.reorderBy,delayed.quantity],['2027-01-12','2027-01-09',8])
      confirmations[1].updatedAt=update('2027-01-08',11)
      confirmations[1].confidence='tentative'
      const tentative=await readFirst()
      assert.deepEqual([tentative.inbound?.confirmed,tentative.tentativeUnits,tentative.stockoutOn],[4,6,'2027-01-12'])
      confirmations[1].confidence='confirmed'
      for(const date of [null,'2027-01-06']){
        confirmations[1].updatedAt=update(date,date?13:12)
        const unknown=await readFirst()
        assert.deepEqual([unknown.inbound?.undated,unknown.inbound?.overdue,unknown.inbound?.confirmed,
          unknown.inbound?.held,unknown.stockoutOn,unknown.reorderBy,unknown.quantity,unknown.deadlinePassed],
        [date?0:6,date?6:0,4,true,null,null,null,null])
        assert.ok(unknown.arrivals.some(r=>r.quantity===6 && r.eta===date && r.confidence===null))
      }
      late.status='cancelled'
      update(null,14)
      assert.deepEqual(await readSplit(),held) // old confirmation still claims the cancelled shipment
      confirmations.pop()
      const cancelled=await readFirst()
      assert.deepEqual([cancelled.inbound?.remaining,cancelled.inbound?.cancelledCount,cancelled.inbound?.unplanned,
        cancelled.arrivals.map(x=>x.quantity),cancelled.quantity],[10,1,6,[4],null])
      const receipt=posted.inbound_shipment_items[0]
      receipt.expected_quantity=36
      const partial=await readFirst()
      assert.deepEqual([partial.inbound?.remaining,partial.inbound?.shortReceived,partial.inbound?.unplanned,
        partial.inbound?.confirmed,partial.quantity],[10,6,0,4,null])
      receipt.expected_quantity=37
      assert.deepEqual(await readSplit(),held)
      receipt.expected_quantity=30
      const replacement=structuredClone(late),last=replacement.inbound_shipment_items[0]
      replacement.id=last.shipment_id=uuid(73)
      last.id=uuid(74)
      const updatedAt=today+'T00:15:00+09:00'
      Object.assign(replacement,{status:'in_transit',updated_at:updatedAt,eta_date:'2027-01-08'})
      s.inbound_shipments.push(replacement)
      confirmations.push({...confirmation,shipmentId:replacement.id,lineId:last.id,updatedAt})
      const beforeUsage=usageReads
      for(fault of ['missing','withdrawn','mixed','duplicate'] as const)assert.deepEqual(await readSplit(),held,fault)
      fault=null
      assert.equal(usageReads,beforeUsage)
      const restored=await readFirst()
      assert.deepEqual([restored.inbound?.remaining,restored.inbound?.confirmed,restored.inbound?.unplanned,
        restored.inbound?.held,restored.stockoutOn,restored.quantity],[10,10,0,false,'2027-01-13',8])
      assert.deepEqual(await readSplit((name,n)=>{
        if(name==='inbound_shipments' && n===3)replacement.status='cancelled'
      }),held)

      // Reopen the original plan without the race. Six are now received
      // on the replacement, the cancelled six and the old ETA cannot count.
      const receiptAt=today+'T00:16:00+09:00'
      Object.assign(replacement,{status:'received',updated_at:receiptAt,received_at:receiptAt,received_by:actor})
      last.received_quantity=6
      s.inventory_transactions.push({...s.inventory_transactions[0],id:uuid(75),quantity_delta:6,
        occurred_on:'2027-01-06',created_at:receiptAt})
      Object.assign(s.inventory_items[0],{quantity_on_hand:26,updated_at:receiptAt})
      published.updatedAt=receiptAt
      timed.warehouse=async purchase=>{
        const row=await a.warehouse(purchase)
        return row && {...row,record:{...row.record,count:{...row.record.count,quantity:26,updatedAt:receiptAt}}}
      }
      assert.deepEqual(await readSplit(),held) // original confirmation still counts six in transit
      confirmations.pop()
      const afterReceipt=async()=>{
        const result=await readSplit()
        assert.equal(result.state,'read')
        assert.deepEqual(result.orders[1],view.orders[1])
        const {stock,replenishment:p}=result.orders[0]
        assert.ok(p?.inbound)
        assert.deepEqual([stock.received,stock.onHand,p.counted,p.available,p.inbound.remaining,p.inbound.cancelledCount,
          p.inbound.confirmed,p.arrivals.map(x=>x.quantity),p.canOrder,p.canSend],[36,26,26,22,4,1,4,[4],false,false])
        return [p.usage.consumed,p.stockoutOn,p.reorderBy,p.quantity]
      }
      assert.deepEqual(await afterReceipt(),[8,'2027-01-13','2027-01-10',8])
      const saved={used,version,recordedAt}
      try{
        used=12;version++
        recordedAt=new Date(Date.now()+1000).toISOString()
        // The correction arrives between observing stock and reading usage.
        assert.deepEqual(await readSplit((table,n)=>{
          if(table==='inbound_shipments' && n===1)t.mock.timers.setTime(Date.parse(recordedAt))
        }),held)
        assert.deepEqual(await afterReceipt(),[16,'2027-01-10','2027-01-07',12])
        used=20;version++
        assert.deepEqual(await afterReceipt(),[24,'2027-01-09','2027-01-06',28])
        timed.usage=async()=>null
        assert.deepEqual(await readSplit(),held)
      }finally{
        used=saved.used;version=saved.version;recordedAt=saved.recordedAt
      }
    })
    await suite.test('O04/O11 日本の午前0時に入庫。1時と10時の照会で予定から実在庫へ一度だけ移す',async()=>{
      const s=twoOrders(),arrived=s.inbound_shipments[1],stamp='2027-01-06T15:00:00Z'
      Object.assign(arrived,{status:'received',updated_at:stamp,received_at:stamp,received_by:actor})
      arrived.inbound_shipment_items[0].received_quantity=10
      s.inbound_shipment_items=s.inbound_shipments.flatMap(p=>p.inbound_shipment_items.map(item=>
        ({...item,inbound_shipments:p})))
      s.inventory_transactions.push({...s.inventory_transactions[0],id:uuid(84),quantity_delta:10,
        occurred_on:'2027-01-06',created_at:stamp})
      Object.assign(s.inventory_items[0],{quantity_on_hand:30,updated_at:stamp})
      const posted:PurchaseSupplyRecords={...a,receiving:async purchase=>({purchase,invalidated:shared.signal,
        record:{ordersVerified:true,confirmations:[]}})}
      const read=()=>inspect(s,undefined,actor,id=>id===uuid(4)?posted:owners(id))
      assert.deepEqual(await read(),held) // stale count
      posted.warehouse=async purchase=>{
        const row=await a.warehouse(purchase)
        return row && {...row,record:{...row.record,count:{...row.record.count,quantity:30,updatedAt:stamp}}}
      }
      const result=await read()
      assert.equal(result.state,'read')
      assert.deepEqual(result.orders[1],view.orders[1])
      const {stock,replenishment:r}=result.orders[0]
      assert.ok(r?.inbound)
      assert.deepEqual([stock.received,r.onHand,r.counted,r.available,r.bookShortfall,r.inbound.remaining,
        r.inbound.confirmed,r.arrivals,r.dispatch.outbound,r.usage.consumed],[40,30,30,26,5,0,0,[],10,8])
      assert.deepEqual([r.stockoutOn,r.reorderBy,r.quantity,r.canOrder,r.canSend],['2027-01-13','2027-01-10',8,false,false])
      assert.equal(stock.dispatchReview?.outbound,null) // the previous close is not reconstructed
      fromMs=startMs+1
      assert.deepEqual(await read(),held)
      fromMs=startMs
      const expires=untilMs
      untilMs=Date.now()
      assert.deepEqual(await read(),held)
      untilMs=expires
      t.mock.timers.setTime(Date.parse(today+'T10:00:00+09:00'))
      assert.deepEqual(await read(),result)
      posted.receiving=a.receiving
      assert.deepEqual(await read(),held) // the old ETA still includes the posted ten
      posted.receiving=async purchase=>({purchase,invalidated:shared.signal,record:{ordersVerified:true,confirmations:[]}})
      s.shipment_request_items[0].request.updated_at=stamp
      assert.deepEqual(await read(),held)
    })
    let opened=0
    const noAccess=()=>{opened++;return null}
    for(const role of ['admin','client']){
      const other=twoOrders()
      other.profiles[0].role=role
      assert.deepEqual(await inspect(other,undefined,actor,noAccess),held)
    }
    const reassigned=twoOrders()
    reassigned.deals[0].sales_user_id=uuid(93)
    assert.deepEqual(await inspect(reassigned,undefined,actor,noAccess),held)
    assert.equal(opened,0)
    assert.deepEqual(await inspect(twoOrders(),undefined,actor,()=>a),held)
    assert.deepEqual(await inspect(twoOrders(),undefined,actor,id=>id===uuid(4)?a:null),held)
    const cross=twoOrders()
    cross.inbound_shipment_items[2].inbound_shipments.purchase_order_id=uuid(4)
    assert.deepEqual(await inspect(cross),held)
    const stale=twoOrders()
    Object.assign(stale.order_agreements[0].snapshot.lines[1],{spec_revision:'spec'})
    assert.deepEqual(await inspect(stale),held)
    signed.agreementRevision='old'
    assert.deepEqual(await inspect(),held)
    signed.agreementRevision='rev'
    count.quantity=99
    assert.deepEqual(await inspect(),held)
    count.quantity=100
    count.evidenceId='warehouse-count'
    assert.deepEqual(await inspect(),held)
    count.evidenceId='count2'
    signal.ids=['first']
    current=structuredClone(signal)
    assert.deepEqual(await inspect(),held)
    signal.ids=['third']
    current={...signal,revision:2,quantity:7}
    assert.deepEqual(await inspect(),held)
    Object.assign(signal,current)
    const corrected=await inspect()
    assert.equal(corrected.state,'read')
    assert.deepEqual(corrected.orders[0],view.orders[0])
    assert.equal(corrected.orders[1].replenishment?.usage.consumed,7)
    const changed=twoOrders()
    assert.deepEqual(await inspect(changed,(table,n)=>{
      if(table==='factory_purchase_orders' && n===2)changed.factory_purchase_orders[0].snapshot.agreement_revision='old'
    }),held)
    // Revocation during the last movement read still invalidates the first PO.
    assert.deepEqual(await inspect(twoOrders(),(table,n)=>{
      if(table==='inventory_transactions' && n===4)shared.abort()
    }),held)
    assert.equal(shared.signal.aborted,true)
  })
  const reader=createSupplyReader(received,sources)
  const read=async(hook?:Hook)=>{
    const source=local(data,hook,actor)
    const result=await readCurrentOrderSupply(source.db,ref.dealId,uuid(4),reader)
    assert.ok(source.requests.every(r=>r.method==='GET'))
    return result.state==='read'?result.replenishment:null
  }
  const first=await read()
  assert.ok(first)
  // An explicit window for the same record-backed PO has the same Tokyo
  // business day as the current view, even for a POS correction before 09:00.
  assert.deepEqual(await readReplenishmentByPurchase(local(data,undefined,actor).db,
    ref.dealId,uuid(4),today,received,reader),first)
  assert.deepEqual([first.source,first.counted,first.reserved,first.available,first.usage.consumed,
    first.stockoutOn,first.reorderBy,first.quantity,first.canOrder,first.canSend],
  ['record',20,4,16,8,'2027-01-13','2027-01-10',8,false,false])
  used=12;version++
  const surge=await read()
  assert.deepEqual([surge?.dailyUseChange,surge?.stockoutOn,surge?.quantity],['up','2027-01-10',12])
  transit.eta_date='2027-01-11'
  assert.equal(await read(),null)
  eta=transit.eta_date;version++
  const delayed=await read()
  assert.deepEqual([delayed?.stockoutOn,delayed?.reorderBy,delayed?.quantity],['2027-01-09','2027-01-06',20])
  eta=transit.eta_date='2027-01-08';confidence='tentative';version++
  assert.equal((await read())?.stockoutOn,'2027-01-09')
  data.shipment_request_items[0].request.status='cancelled'
  assert.equal((await read())?.available,20)
  reported=true;version++
  const proxy=await read()
  assert.deepEqual([proxy?.usage.consumed,proxy?.usage.estimated,proxy?.usage.confidence],[null,10,'proxy'])
  const before=usageReads
  otherOrder=true
  assert.equal(await read(),null)
  otherOrder=false;verified=false
  assert.equal(await read(),null)
  verified=true;allowed=false
  assert.equal(await read(),null)
  assert.equal(usageReads,before)
  allowed=true
  assert.equal(await read((table,n)=>{if(table==='shipment_request_items'&&n===2)grant.abort()}),null)
  assert.ok(grant.signal.aborted)
})

test('補充前の希望日 | 同一依頼の複数行と同日分を合算。入庫予定日が動いても帳簿や発注数に足さない',async()=>{
  const {actor,data,transit}=partialSupply()
  const [held,shipped,a,b,c]=data.shipment_request_items
  held.request.desired_date=shipped.request.desired_date=received
  a.request.desired_date=b.request.desired_date='2027-01-09'
  c.request.desired_date=today
  async function inspect(){
    const before=structuredClone(data),source=local(data,undefined,actor)
    const current=await supply(source.db)
    assert.equal(current.state,'read')
    const {stock}=current,review=stock.dispatchReview
    assert.ok(review?.timing)
    assert.deepEqual([stock.onHand,stock.reserved,stock.available,stock.outbound],[20,4,16,10])
    assert.deepEqual([stock.consumed,stock.counted,review.usage.quantity,review.usage.reorderBy],[null,null,null,null])
    assert.equal(review.usage.state,'unknown')
    assert.equal(review.usage.action,'review')
    assert.deepEqual(before,data)
    assert.equal(source.requests.filter(r=>r.table==='shipment_request_items' && r.fields.includes('desired_date')).length,2)
    assert.ok(source.requests.every(r=>r.method==='GET' && !/destination|email|phone|address|note/.test(r.fields)))
    return review
  }
  const desiredDate='2027-01-09'
  for(const [date,later] of [['2027-01-08',0],[desiredDate,0],['2027-01-10',10],[null,null]] as const){
    transit.eta_date=date
    const review=await inspect()
    assert.deepEqual(review.pending,{asOf:today,requestCount:2,requested:31,bookShortfall:15})
    assert.deepEqual(review.timing,{undatedUnits:0,firstDatedGap:{
      desiredDate,requestedThrough:31,bookShortfall:15,arrivingLater:later}})
    assert.equal(review.next.action.includes('希望日より遅い'),later===10)
  }
  transit.eta_date='2027-01-10'
  c.request.desired_date=desiredDate
  assert.equal((await inspect()).timing?.firstDatedGap?.bookShortfall,15)
  c.request.desired_date=null
  assert.deepEqual((await inspect()).timing,{undatedUnits:5,firstDatedGap:{
    desiredDate,requestedThrough:26,bookShortfall:10,arrivingLater:10}})
  a.request.status=b.request.status='cancelled'
  const after=await inspect()
  assert.deepEqual(after.pending,{asOf:today,requestCount:1,requested:5,bookShortfall:0})
  assert.deepEqual(after.timing,{undatedUnits:5,firstDatedGap:null})
  c.request.status='cancelled'
  assert.deepEqual((await inspect()).timing,{undatedUnits:0,firstDatedGap:null})
})

test('補充前の希望日 | 担当違い・途中変更・同じ依頼の不一致・重複は保留。基準日後は不明',async()=>{
  const {actor,data}=partialSupply()
  const lines=data.shipment_request_items,[,,a,b]=lines
  const read=(hook?:Hook,viewer=actor)=>supply(local(data,hook,viewer).db)
  a.request.desired_date=b.request.desired_date=today
  const hold={state:'held'}
  assert.deepEqual(await read(undefined,uuid(86)),hold)
  assert.deepEqual(await read((table,n)=>{
    if(table==='shipment_request_items'&&n===2)a.request.desired_date=b.request.desired_date='2027-01-08'
  }),hold)
  a.request.desired_date=null
  assert.deepEqual(await read(),hold)
  a.request.desired_date=b.request.desired_date='2027-02-29'
  assert.deepEqual(await read(),hold)
  a.request.desired_date=b.request.desired_date=today
  lines.push(structuredClone(a))
  assert.deepEqual(await read(),hold)
  lines.pop()
  a.request.updated_at=b.request.updated_at=today+'T00:00:00.000001Z'
  const late=await read()
  assert.equal(late.state,'read')
  assert.equal(late.stock.dispatchReview?.timing,null)
  assert.equal(late.stock.dispatchReview?.pending,null)
  const old=local(withRequests().data,undefined,actor)
  const strict=await readOrderStockByPurchase(old.db,ref.dealId,uuid(4),today,received)
  assert.equal(strict.state,'read')
  assert.ok(strict.stock.dispatchReview && !('timing' in strict.stock.dispatchReview))
  assert.ok(old.requests.every(r=>!r.fields.includes('desired_date')))
})

test('補充前の分納 | 直送60、入庫30、輸送中10。予定と確保を二重計上せず、予定日不明と遅れを区別',async()=>{
  const s=partialSupply(),{data,transit}=s
  assert.deepEqual(await readOrderStockByPurchase(local(data,undefined,s.actor).db,ref.dealId,uuid(4),today,received),
    {state:'held'})
  for(const eta of ['2027-01-08',today,null,'2027-01-06']){
    transit.eta_date=eta
    const before=structuredClone(data),{db,requests}=local(data,undefined,s.actor)
    const view=await supply(db)
    assert.equal(view.state,'read')
    const {stock}=view,review=stock.dispatchReview
    assert.ok(review)
    assert.deepEqual([view.direct.accepted,stock.received,stock.outbound,stock.onHand,stock.reserved,stock.available],
      [60,30,10,20,4,16])
    assert.deepEqual(review.inTransit,[{quantity:10,eta}])
    assert.deepEqual(review.pending,{asOf:today,requestCount:2,requested:31,bookShortfall:15})
    assert.equal(review.missingInputs.arrivals,eta && eta<today?'overdue':'missing')
    assert.equal(review.next.record,'入庫予定')
    assert.match(review.usage.reason,/不足.*使用量.*所要日数.*未入庫/)
    if(eta && eta<today)assert.match(review.next.action,/受取記録/)
    assert.deepEqual([stock.counted,stock.consumed,review.usage.quantity,review.usage.reorderBy],[null,null,null,null])
    assert.doesNotMatch(JSON.stringify(view),/00000000-|actorId|request_id|consentId/)
    assert.deepEqual(data,before)
    assert.equal(requests.filter(r=>r.table==='inbound_shipments' && r.fields.includes('eta_date')).length,2)
  }
})

test('補充前の分納 | 取消だけで残数を埋めず、代替便の実入庫と記帳を照合して初めて加算する',async()=>{
  const {actor,data,transit}=partialSupply()
  const load=()=>supply(local(data,undefined,actor).db)
  transit.status='cancelled'
  assert.deepEqual(await load(),{state:'held'})
  const replacement=structuredClone(transit)
  replacement.id=replacement.inbound_shipment_items[0].shipment_id=uuid(66)
  replacement.inbound_shipment_items[0].id=uuid(67)
  replacement.status='received'
  replacement.received_by=actor
  replacement.received_at=replacement.updated_at='2027-01-06T13:00:00Z'
  replacement.inbound_shipment_items[0].received_quantity=10
  data.inbound_shipments.push(replacement)
  assert.deepEqual(await load(),{state:'held'})
  data.inventory_items[0].updated_at=replacement.received_at
  data.inventory_items[0].quantity_on_hand=30
  data.inventory_transactions.push({...data.inventory_transactions[0],id:uuid(68),quantity_delta:10,
    occurred_on:'2027-01-06',created_at:replacement.received_at})
  const view=await load()
  assert.equal(view.state,'read')
  const review=view.stock.dispatchReview
  assert.ok(review)
  assert.deepEqual(review.inTransit,[])
  assert.deepEqual([view.stock.received,view.stock.available,review.pending?.bookShortfall,review.usage.quantity],[40,26,5,null])
  assert.equal(review.missingInputs.arrivals,'missing')
  assert.equal(review.next.record,'出荷依頼')
})

test('補充前の分納 | 未着時の実数0・重複・別規格・移管・読取中の予定日変更を保留',async()=>{
  type Supply=ReturnType<typeof partialSupply>
  const changes:((s:Supply)=>void)[]=[
    s=>s.line.received_quantity=0,
    s=>s.line.item_id=null,
    s=>s.line.item_id=uuid(80),
    s=>s.line.quantity_unit='巻',
    s=>s.line.expected_quantity++,
    s=>s.transit.purchase_order_id=uuid(81),
    s=>s.transit.client_id=uuid(82),
    s=>s.transit.updated_at=today+'T00:00:00.000001Z',
    s=>s.transit.eta_date='2027-02-29',
    s=>s.transit.eta_date='2027-01-04',
    s=>s.data.inbound_shipments.push(structuredClone(s.transit)),
    s=>s.data.factory_purchase_orders[0].snapshot.spec_revision='other',
    s=>s.data.factory_purchase_orders[0].status='cancelled',
    s=>s.data.profiles[0].role='client',
  ]
  for(const [i,edit] of changes.entries()){
    const s=partialSupply()
    edit(s)
    assert.deepEqual(await supply(local(s.data,undefined,s.actor).db),{state:'held'},String(i))
  }
  for(const change of [(s:Supply)=>s.transit.eta_date='2027-01-09',(s:Supply)=>s.data.deals[0].sales_user_id=uuid(83)]){
    const s=partialSupply()
    const {db}=local(s.data,(table,n)=>{if(table==='inbound_shipments' && n===2)change(s)},s.actor)
    assert.deepEqual(await supply(db),{state:'held'})
  }
})

test('分納の未確保31個に対し帳簿上26個。確保・出庫・取消を再照会し、不足5個を補充量にしない',async()=>{
  const {actor,data}=withRequests()
  const {shipment_request_items:lines,inventory_items:[item],inventory_transactions:moves}=data
  const read=async(day=today,from=received)=>{
    const before=structuredClone(data)
    const {db,requests}=local(data,undefined,actor)
    const view=await readOrderStockByPurchase(db,ref.dealId,uuid(4),day,from)
    assert.equal(view.state,'read')
    assert.equal(requests.filter(r=>r.table==='shipment_request_items').length,2)
    assert.ok(requests.every(r=>r.method==='GET'))
    assert.deepEqual(data,before)
    const {stock}=view,review=stock.dispatchReview
    assert.ok(review)
    assert.deepEqual([view.direct.accepted,stock.received,stock.counted,stock.consumed],[60,40,null,null])
    assert.deepEqual([review.usage.state,review.usage.action,review.usage.quantity],['unknown','review',null])
    assert.match(review.usage.reason,/同意と期限.*実棚/)
    assert.doesNotMatch(JSON.stringify(view),/00000000-|request_id|actorId|consentId/)
    return {amounts:[stock.onHand,stock.reserved,stock.available,review.outbound],...review}
  }
  const first=await read()
  assert.deepEqual(first.amounts,[30,4,26,10])
  assert.deepEqual(first.pending,{asOf:today,requestCount:2,requested:31,bookShortfall:5})
  assert.deepEqual(first.next,{role:'sales',record:'出荷依頼',action:'未確保の依頼ごとの数量と帳簿上の不足を照合'})
  assert.match(first.usage.reason,/帳簿上.*使用量と対象期間.*所要日数.*入荷予定/)
  assert.match(first.usage.reason,/不足/)
  const newer=await read('2027-01-08',today)
  assert.equal(newer.outbound,0)
  assert.deepEqual(newer.pending,{...first.pending,asOf:'2027-01-08'})
  const gap={asOf:today,requestCount:1,requested:5,bookShortfall:5}
  for(const row of lines.slice(2,4))Object.assign(row.request,{status:'confirmed',confirmed_by:actor})
  const held=await read()
  assert.deepEqual(held.amounts,[30,30,0,10])
  assert.deepEqual(held.pending,gap)
  const at='2027-01-06T13:00:00Z'
  for(const row of lines.slice(2,4))Object.assign(row.request,{status:'shipped',shipped_by:actor,shipped_at:at,updated_at:at})
  moves.push({...moves[1],id:uuid(27),quantity_delta:-26,created_at:at})
  item.quantity_on_hand=4
  item.updated_at=at
  const shipped=await read()
  assert.deepEqual(shipped.amounts,[4,4,0,36])
  assert.deepEqual(shipped.pending,gap)
  lines[4].request.status='cancelled'
  const cancelled=await read()
  assert.deepEqual(cancelled.pending,{asOf:today,requestCount:0,requested:0,bookShortfall:0})
  assert.deepEqual(cancelled.next,{role:'sales',record:'出荷依頼',action:'確保中の数量と出荷状況を照合'})
  assert.doesNotMatch(cancelled.usage.reason,/不足/)
})

test('担当営業の確認先は一度に1件。基準時点・未確保・取消後の同意を再読し、移管後には案内しない',async()=>{
  const s=splitOrder(),{data,actor}=s
  const pending=data.shipment_request_items[0].request
  Object.assign(pending,{status:'requested',confirmed_by:null})
  const read=(db:SupabaseClient)=>readOrderStockByPurchase(db,ref.dealId,uuid(4),'2027-01-08',today)
  async function next(){
    const before=structuredClone(data)
    const source=local(data,undefined,actor)
    const view=await read(source.db)
    assert.equal(view.state,'read')
    const review=view.stock.dispatchReview
    assert.ok(review)
    assert.deepEqual(data,before)
    assert.ok(source.requests.every(r=>r.method==='GET'))
    assert.deepEqual([view.stock.counted,view.stock.consumed,review.usage.quantity,review.usage.reorderBy],[null,null,null,null])
    assert.match(review.usage.reason,/実棚.*使用量と対象期間.*所要日数.*入荷予定/)
    return review
  }
  const open=await next()
  assert.equal(open.outbound,0)
  assert.deepEqual(open.pending,{asOf:'2027-01-08',requestCount:1,requested:4,bookShortfall:0})
  assert.equal(open.previousProductionDays,null)
  assert.deepEqual(open.next,{role:'sales',record:'出荷依頼',action:'未確保の依頼ごとの数量と確保状況を照合'})
  pending.status='cancelled'
  const closed=await next()
  assert.equal(closed.outbound,0)
  assert.deepEqual(closed.next,{role:'sales',record:'顧客の利用同意',action:'補充検討への同意の有無と対象品目・有効期間を確認'})
  const late='2027-01-08T00:00:00.000001Z'
  pending.updated_at=late
  const changed=await next()
  assert.deepEqual([changed.pending,changed.outbound],[null,null])
  assert.deepEqual(changed.next,{role:'sales',record:'出荷依頼',action:'基準時点を過ぎて更新された依頼の確保状況を照合'})
  data.inventory_items[0].updated_at=late
  const stale=await next()
  assert.deepEqual([stale.pending,stale.outbound],[null,null])
  assert.deepEqual(stale.next,{role:'sales',record:'入出庫履歴',action:'基準日前日までの入出庫と記帳時点を照合'})
  const transfer=local(data,(table,n)=>{
    if(table==='order_agreements' && n===3)data.deals[0].sales_user_id=uuid(87)
  },actor)
  assert.deepEqual(await read(transfer.db),{state:'held'})
  assert.equal(data.deals[0].sales_user_id,uuid(87))
  assert.deepEqual(await read(local(data,undefined,actor).db),{state:'held'})
})

test('当時の工場回答と発注で日数を照合。前回の製造日数や帳簿不足は次回の所要日数・需要に転記しない',async()=>{
  const s=withRequests(),{data,actor}=s
  const order=data.factory_purchase_orders[0].snapshot
  const line={production_lead_days:20 as number|null}
  Object.assign(data.deal_quotes[0],{factory_response:{line}})
  const read=(db:SupabaseClient)=>readOrderStockByPurchase(db,ref.dealId,uuid(4),today,received)
  for(const [prior,reply,expected] of [[20,20,20],[0,0,0],[null,0,null],[20,null,null]] as const){
    Object.assign(order,{production_lead_days:prior})
    line.production_lead_days=reply
    const source=local(data,undefined,actor),before=structuredClone(data)
    const view=await read(source.db)
    assert.equal(view.state,'read')
    const review=view.stock.dispatchReview
    assert.ok(review)
    assert.deepEqual([review.pending?.bookShortfall,review.outbound,review.previousProductionDays],[5,10,expected])
    assert.deepEqual(review.missingInputs,{counted:true,history:true,arrivals:'missing',
      leadDays:['approval','artwork','production','inspection','freight','customs','local','buffer']})
    assert.deepEqual([review.usage.quantity,review.usage.reorderBy,view.stock.counted,view.stock.consumed],[null,null,null,null])
    assert.deepEqual(data,before)
    const fields=source.requests.filter(r=>r.fields.includes('production_lead_days'))
    assert.equal(fields.length,4)
    assert.ok(fields.every(r=>r.method==='GET' && !/\*|factory_response(,|$)|snapshot(,|$)/.test(r.fields)))
  }
  line.production_lead_days=19
  assert.deepEqual(await read(local(data,undefined,actor).db),{state:'held'})
  line.production_lead_days=20
  const changed=local(data,(table,n)=>{
    if(table==='deal_quotes' && n===2)line.production_lead_days=0
  },actor)
  assert.deepEqual(await read(changed.db),{state:'held'})
  assert.equal(line.production_lead_days,0)
})

test('未確保依頼の版違い・他社・品目違い・未入庫・途中変更・件数欠落で不足をゼロ扱いしない',async()=>{
  const edits:((s:Split)=>void)[]=[
    s=>s.data.shipment_request_items[2].request.status='cancelled',
    s=>s.data.shipment_request_items[4].request.client_id=uuid(66),
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].item_id=uuid(67),
    s=>s.data.inbound_shipments[0].status='in_transit',
    s=>s.data.inbound_shipments[0].purchase_order_id=uuid(68),
    s=>s.data.profiles[0].role='client',
  ]
  for(const edit of edits){
    const s=withRequests()
    edit(s)
    const {db}=local(s.data,undefined,s.actor)
    assert.deepEqual(await readOrderStockByPurchase(db,ref.dealId,uuid(4),today,received),{state:'held'})
  }
  const s=withRequests(),last=s.data.shipment_request_items[4]
  const read=(db:SupabaseClient)=>readOrderStockByPurchase(db,ref.dealId,uuid(4),today,received)
  assert.deepEqual(await read(local(s.data,undefined,s.actor,'shipment_request_items').db),{state:'held'})
  const changed=local(s.data,(table,n)=>{
    if(table==='shipment_request_items' && n===2)last.quantity++
  },s.actor)
  assert.deepEqual(await read(changed.db),{state:'held'})
  last.request.updated_at=today+'T00:00:00.000001Z'
  const late=await read(local(s.data,undefined,s.actor).db)
  assert.equal(late.state,'read')
  assert.equal(late.stock.dispatchReview?.pending,null)
  assert.equal(late.stock.dispatchReview?.outbound,null)
})

test('画面の発注違い・別担当・取消・欠測・複数の合意や入庫では在庫を探し直さない',async()=>{
  const edits:((s:Split)=>void)[]=[
    s=>s.data.profiles[0].role='client',s=>s.data.profiles[0].role='admin',
    s=>s.data.deals[0].sales_user_id=uuid(81),s=>s.data.deals[0].archived_at=today,
    s=>s.data.order_agreements[0].status='cancelled',
    s=>s.data.order_agreements.push({...s.data.order_agreements[0],id:uuid(82),seq:2}),
    s=>s.data.factory_purchase_orders[0].status='cancelled',
    s=>s.data.factory_purchase_orders[0].snapshot.agreement_revision='old',
    s=>Object.assign(s.data.order_agreements[0].snapshot.lines[0],{spec_revision:'other'}),
    s=>s.data.factory_purchase_orders.push({...s.data.factory_purchase_orders[0],id:uuid(83)}),
    s=>s.data.inbound_shipments[0].purchase_order_id=uuid(84),
    s=>s.data.inbound_shipments.splice(0,1,s.cancelled),
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].item_id=null,
    s=>s.data.inbound_shipments[0].inbound_shipment_items=[],
    s=>s.data.inbound_shipments.push({...s.data.inbound_shipments[0],id:uuid(85),inbound_shipment_items:[
      {...s.data.inbound_shipments[0].inbound_shipment_items[0],id:uuid(86),shipment_id:uuid(85)}]}),
    s=>s.data.inventory_items[0].client_id=uuid(87),s=>s.data.inventory_items[0].deal_id=uuid(88),
    s=>s.data.inventory_items[0].unit='巻',s=>s.data.inventory_items[0].updated_at='',
    s=>s.data.inventory_items.pop(),
  ]
  for(const [index,edit] of edits.entries()){
    const s=splitOrder()
    edit(s)
    const source=local(s.data,undefined,s.actor)
    assert.deepEqual(await readOrderStockByPurchase(source.db,ref.dealId,uuid(4),today),{state:'held'},'case '+index)
    if(index<4)assert.ok(source.requests.every(r=>r.table==='profiles' || r.table==='deals'))
  }
  const s=splitOrder(),source=local(s.data,undefined,s.actor)
  assert.deepEqual(await readOrderStockByPurchase(source.db,ref.dealId,uuid(89),today),{state:'held'})
  assert.ok(!source.requests.some(r=>r.table==='inbound_shipments'))
  const unknown=local(s.data,undefined,s.actor,'inbound_shipments')
  assert.deepEqual(await readOrderStockByPurchase(unknown.db,ref.dealId,uuid(4),today),{state:'held'})
})

test('同量の合意・発注・入庫・在庫を差し替え、途中で担当移管または引当変更なら元の版を返さない',async()=>{
  const changes:[string,number,(s:Split)=>void][]=[
    ['order_agreements',2,s=>s.data.order_agreements[0].id=uuid(82)],
    ['order_agreements',2,s=>s.data.order_agreements[0].seq++],
    ['order_agreements',2,s=>{
      s.data.order_agreements[0].snapshot.revision=s.data.factory_purchase_orders[0].snapshot.agreement_revision='new'
      for(const p of s.data.client_document_packets)p.snapshot.revision='new'
    }],
    ['factory_purchase_orders',2,s=>s.data.factory_purchase_orders[0].id=uuid(83)],
    ['inbound_shipments',2,s=>{
      const a=s.data.inbound_shipments[0]
      a.id=a.inbound_shipment_items[0].shipment_id=uuid(84)
    }],
    ['inbound_shipments',2,s=>s.data.inbound_shipments[0].inbound_shipment_items[0].id=uuid(85)],
    ['inventory_items',2,s=>s.data.inventory_items[0].updated_at='2027-01-06T12:00:00.000001Z'],
    ['shipment_request_items',2,s=>s.data.shipment_request_items[0].quantity++],
    ['order_agreements',3,s=>s.data.deals[0].sales_user_id=uuid(86)],
  ]
  for(const [name,read,edit] of changes){
    const s=splitOrder()
    let changed=false
    const {db}=local(s.data,(table,n)=>{
      if(table===name && n===read){edit(s);changed=true}
    },s.actor)
    assert.deepEqual(await readOrderStockByPurchase(db,ref.dealId,uuid(4),today),{state:'held'},name)
    assert.equal(changed,true,name)
  }
})

async function dispatchReview(s:Split,from:string,asOf=today){
  const original=structuredClone(s)
  const source=local(s.data,undefined,s.actor)
  const view=await readOrderStock(source.db,ref,asOf,s.selected,from)
  assert.equal(view.state,'read')
  assert.deepEqual(s,original)
  assert.ok(source.requests.every(r=>r.method==='GET'))
  for(const table of ['inventory_transactions','shipment_request_items','order_agreements'])
    assert.equal(source.requests.filter(r=>r.table===table).length,2)
  const {dispatchReview:review,...stock}=view.stock
  assert.ok(review)
  assert.deepEqual([view.ordered,view.direct.accepted,stock.received,stock.counted,stock.consumed],[100,60,40,null,null])
  assert.match(review.usage.reason,/同意と期限.*実棚.*商品・梱包版.*他の発注/)
  assert.deepEqual(review.usage,{state:'unknown',confidence:'unknown',source:null,action:'review',reason:review.usage.reason,
    stockoutOn:null,reorderBy:null,quantity:null})
  assert.doesNotMatch(JSON.stringify(view),/00000000-|actor|consentId|request_id|evidenceId/)
  return {stock,review}
}

test('担当営業の補充前確認。直送60と入庫40、確保10から出庫10へ移っても帳簿残30。実棚・同意・実消費は不明',async()=>{
  const s=splitOrder()
  const {inventory_items:[item],inventory_transactions:movements,shipment_request_items:requests}=s.data
  const shipped=requests[1],dispatch=movements[1]
  requests.splice(0,2,{...shipped,request:{...shipped.request,status:'confirmed',shipped_by:null,shipped_at:null}})
  movements.pop()
  item.quantity_on_hand=s.selected.quantity=40
  item.updated_at=s.selected.updatedAt=movements[0].created_at
  const first=await dispatchReview(s,received)
  assert.deepEqual([first.stock.onHand,first.stock.reserved,first.stock.available,first.review.outbound],[40,10,30,0])
  assert.match(first.review.usage.reason,/確保中/)
  const previous={...s.selected}
  requests[0]=shipped
  movements.push(dispatch)
  item.quantity_on_hand=s.selected.quantity=30
  item.updated_at=s.selected.updatedAt=dispatch.created_at
  assert.deepEqual(await readOrderStock(local(s.data,undefined,s.actor).db,ref,today,previous,received),{state:'held'})
  const {stock,review}=await dispatchReview(s,'2027-01-06')
  assert.deepEqual([stock.onHand,stock.reserved,stock.available,stock.outbound],[30,0,30,10])
  assert.deepEqual([review.from,review.through,review.outbound],['2027-01-06','2027-01-06',10])
  assert.match(review.usage.reason,/移動や返品/)
  const later=await dispatchReview(s,today,'2027-01-08')
  assert.deepEqual([later.stock.outbound,later.review.outbound],[10,0])
  assert.match(later.review.usage.reason,/消費ゼロとは限りません/)
})

test('出庫日、記帳時刻、引当更新が基準より新しければ現残を過去の根拠にしない',async()=>{
  for(const edit of [
    (s:Split)=>s.data.inventory_transactions[1].occurred_on=today,
    (s:Split)=>s.data.inventory_items[0].updated_at=s.selected.updatedAt=today+'T00:00:00.000001Z',
    (s:Split)=>s.data.shipment_request_items[0].request.updated_at=today+'T09:00:00.000001+09:00'
  ]){
    const s=splitOrder()
    edit(s)
    const {stock,review}=await dispatchReview(s,received)
    assert.deepEqual([stock.available,stock.outbound,review.outbound],[26,10,null])
    assert.match(review.usage.reason,/基準日/)
  }
})

test('補充前の読取も未入庫・別発注・過剰確保・規格欠落・案件移管・顧客本人・期間不明で数量を返さない',async()=>{
  const edits:((s:Split)=>void)[]=[
    s=>s.data.inbound_shipments[0].status='in_transit',
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].received_quantity=null,
    s=>s.data.inbound_shipments[0].purchase_order_id=uuid(77),
    s=>s.data.shipment_request_items[0].quantity=31,
    s=>s.data.factory_purchase_orders[0].snapshot.spec_revision='',
    s=>s.data.deals[0].sales_user_id=uuid(90),
    s=>s.data.profiles[0].role='client'
  ]
  for(const edit of edits){
    const s=splitOrder()
    edit(s)
    assert.deepEqual(await readOrderStock(local(s.data,undefined,s.actor).db,ref,today,s.selected,received),{state:'held'})
  }
  const s=splitOrder()
  for(const from of ['',today,'2027-01-08','2026-02-31'])
    assert.deepEqual(await readOrderStock(local(s.data,undefined,s.actor).db,ref,today,s.selected,from),{state:'held'})
  const changed=local(s.data,(table,n)=>{
    if(table==='order_agreements' && n===2)s.data.shipment_request_items.push(s.extra)
  },s.actor)
  assert.deepEqual(await readOrderStock(changed.db,ref,today,s.selected,received),{state:'held'})
})

for(const cancelled of [false,true])test('同一発注の直送60個と入庫40個。'+(cancelled?'未入庫の取消後に作り直した予定':'通常の入庫'),async()=>{
  const s=splitOrder()
  if(cancelled)s.data.inbound_shipments.push(s.cancelled)
  const source=local(s.data,undefined,s.actor)
  assert.deepEqual(await readOrderStock(source.db,ref,today,s.selected),split)
  for(const table of ['order_agreements','shipment_plans','inbound_shipments','inventory_transactions','shipment_request_items'])
    assert.equal(source.requests.filter(r=>r.table===table).length,2,table)
  const reads=source.requests.map(r=>r.table).filter(t=>t==='order_agreements'||t==='shipment_request_items')
  assert.deepEqual(reads,['order_agreements','shipment_request_items','order_agreements','shipment_request_items'])
})

for(const change of ['引当追加','在庫選択変更'])test('同一発注の注文再照合中に'+change+'で保留',async()=>{
  const s=splitOrder()
  let changed=false
  const source=local(s.data,(table,n)=>{
    if(table!=='order_agreements'||n!==2)return
    changed=true
    if(change==='引当追加')s.data.shipment_request_items.push(s.extra)
    else s.selected.id=uuid(42)
  },s.actor)
  const result=await readOrderStock(source.db,ref,today,s.selected)
  assert.ok(changed)
  assert.deepEqual(result,{state:'held'})
  if(change==='引当追加'){
    const next=local(s.data,undefined,s.actor)
    assert.deepEqual(await readOrderStock(next.db,ref,today,s.selected),{
      ...split,stock:{...split.stock,reserved:9,available:21}})
  }
})

test('同一発注でも取消に受入記録が残る、別の納品先、実績不明、追加入庫は保留',async()=>{
  const edits:((s:ReturnType<typeof splitOrder>)=>void)[]=[
    s=>s.cancelled.received_by=s.actor,
    s=>s.cancelled.received_at=s.selected.updatedAt,
    s=>s.cancelled.client_id=uuid(50),
    s=>s.cancelled.deal_id=uuid(51),
    s=>s.cancelled.inbound_shipment_items[0].item_id=uuid(52),
    s=>s.cancelled.inbound_shipment_items[0].received_quantity=0,
    s=>s.cancelled.inbound_shipment_items[0].received_quantity=40,
    s=>s.cancelled.inbound_shipment_items[0].received_cartons=1,
    s=>s.cancelled.inbound_shipment_items=[],
    s=>s.cancelled.status='in_transit',
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].received_quantity=null,
    s=>s.data.inbound_shipments[0].inbound_shipment_items[0].received_quantity=39,
    s=>s.data.inbound_shipments[0].purchase_order_id=uuid(53),
    s=>s.data.inbound_shipments.splice(0,1),
    s=>s.data.inventory_transactions.push({...s.data.inventory_transactions[0],id:uuid(54)}),
    s=>s.data.inbound_shipments.push({...s.data.inbound_shipments[0],id:uuid(55),inbound_shipment_items:[
      {...s.data.inbound_shipments[0].inbound_shipment_items[0],id:uuid(56),shipment_id:uuid(55)}]}),
  ]
  for(const [n,edit] of edits.entries()){
    const s=splitOrder()
    s.data.inbound_shipments.push(s.cancelled)
    edit(s)
    const src=local(s.data,undefined,s.actor)
    assert.deepEqual(await readOrderStock(src.db,ref,today,s.selected),{state:'held'},'case '+n)
  }
})

test('同一発注の再読で取消行だけが変化した場合や審査対象の変更も保留',async()=>{
  for(const change of ['cancelled','agreement','selection']){
    const s=splitOrder()
    s.data.inbound_shipments.push(s.cancelled)
    const src=local(s.data,(table,n)=>{
      if(n!==2)return
      if(table==='inbound_shipments'&&change==='cancelled')s.cancelled.inbound_shipment_items[0].expected_quantity--
      if(table==='order_agreements'&&change==='agreement')s.data.order_agreements[0].snapshot.revision='new'
      if(table==='inventory_items'&&change==='selection')s.selected.quantity--
    },s.actor)
    assert.deepEqual(await readOrderStock(src.db,ref,today,s.selected),{state:'held'},change)
  }
})
const line={unit:'個',ordered:100,planned:100,accepted:100,openDefects:0,resolvedDefects:1,planCount:3,receivedCount:3}
const expected={state:'read',delivery:'delivered',warehouseOnHand:null,lines:[line]}
async function held(edits:Edit[]){
  for(const [i,edit] of edits.entries()){
    const x=example()
    edit(x)
    const before=structuredClone(x)
    assert.deepEqual(await local(x).read(),{state:'held'},'case '+i)
    assert.deepEqual(x,before)
  }
}

test('本人担当の3便20・20・60個。不良1個の再検収と受取を重複せず納品100個、倉庫数は不明',async()=>{
  const x=example(),before=structuredClone(x)
  const source=local(x)
  assert.deepEqual(await source.read(),expected)
  assert.deepEqual(x,before)
  for(const r of source.requests){
    assert.equal(r.method,'GET')
    assert.doesNotMatch(r.fields,/\*|\bsnapshot(,|$)|bank|email|address|phone|recipient|note|evidence|source:|payload|tracking|token|cost|provider/)
    assert.doesNotMatch(r.table,/inventory|warehouse|consumption|freight|transfer|payment/)
  }
  for(const table of Object.keys(x))assert.ok(source.requests.filter(r=>r.table===table).length>=2,table)
  x.profiles[0].role='admin'
  assert.deepEqual(await local(x).read(),expected)
})

test('配送会社の配達、検収の一部、不良保留、案件への反映待ちを納品済みにしない',async()=>{
  const x=example()
  x.deals[0].simple_status='shipped'
  const pending={...expected,delivery:'pending'}
  assert.deepEqual(await local(x).read(),pending)
  const p=x.shipment_plans[0]
  p.shipment_mail_receipts=[]
  p.shipment_delivery_documents=[]
  x.fulfillment_inspections.splice(2,1)
  x.shipment_customer_receipts.splice(2,1)
  assert.deepEqual(await local(x).read(),{...pending,lines:[{...line,accepted:99,receivedCount:2,openDefects:1,resolvedDefects:0}]})
  x.fulfillment_inspections.splice(0,2)
  x.shipment_customer_receipts.splice(0,2)
  const partial={...line,accepted:80,resolvedDefects:0,receivedCount:2}
  assert.deepEqual(await local(x).read(),{...pending,lines:[partial]})
  x.deals[0].simple_status='in_production'
  x.shipment_plans.shift()
  x.fulfillment_reports.splice(0,2)
  x.shipment_milestones.splice(0,2)
  assert.deepEqual(await local(x).read(),{...pending,lines:[{...partial,planned:80,planCount:2}]})
})

test('201便の最終ページ、64便ごとの個別記録を両回照合。途中の重複と最後の受取欠落で保留',async()=>{
  const x=example()
  const a=x.order_agreements[0].snapshot
  Object.assign(a,{subtotal_jpy:7599,tax_jpy:760,total_jpy:8359})
  Object.assign(a.payment_conditions,{total_jpy:'8359',upfront_jpy:'4180',shipment_required_jpy:'4180'})
  Object.assign(a.lines[0],{quantity:300,net_jpy:7599})
  for(const p of x.client_document_packets){
    p.snapshot.payment_conditions={...a.payment_conditions}
    Object.assign(p.snapshot,{subtotal:'7599',tax:'760',total:'8359'})
    Object.assign(p.snapshot.lines[0],{quantity:'300',net:'7599'})
  }
  x.deal_quotes[0].quantity=x.factory_purchase_orders[0].quantity=x.factory_purchase_orders[0].snapshot.quantity=300
  x.fulfillment_lots[0].quantity=300
  x.shipment_plans=Array.from({length:201},(_,i)=>plan('p'+String(i).padStart(3,'0'),i===200?100:1))
  x.fulfillment_reports=x.shipment_plans.flatMap(p=>[
    {id:'a-'+p.id,plan_id:p.id,kind:'carrier_delivered',occurred_at:'2027-01-04T15:00:00Z'},
    {id:'s-'+p.id,plan_id:p.id,kind:'factory_dispatched',occurred_at:'2027-01-04T14:59:59Z'}])
  x.shipment_milestones=structuredClone(x.fulfillment_reports)
  x.fulfillment_inspections=x.shipment_plans.map(p=>inspect('i-'+p.id,p.id,p.quantity))
  x.shipment_customer_receipts=x.fulfillment_inspections.map(receipt)
  const source=local(x)
  assert.deepEqual(await source.read(),{...expected,lines:[{...line,ordered:300,planned:300,accepted:300,
    resolvedDefects:0,planCount:201,receivedCount:201}]})
  assert.deepEqual(source.requests.filter(r=>r.table==='shipment_plans').map(r=>r.from),[0,200,0,200])
  assert.equal(source.requests.filter(r=>r.table==='shipment_customer_receipts').length,8)
  const duplicate=local(x,(table,n,rows)=>{if(table==='shipment_plans' && n===2)rows[0]=x.shipment_plans[0]})
  assert.deepEqual(await duplicate.read(),{state:'held'})
  x.shipment_customer_receipts.pop()
  assert.deepEqual(await local(x).read(),{state:'held'})
})

test('未認証、別権限・担当・法人・合意、取下げ、発注取消、見積・規格差替えは保留',async()=>{
  const guest=local(example(),undefined,null)
  assert.deepEqual(await guest.read(),{state:'held'})
  assert.equal(guest.requests.length,0)
  await held([
    x=>x.profiles[0].role='client',x=>x.profiles[0].role='factory',x=>x.deals[0].sales_user_id='other',
    x=>x.deals[0].client_id='other',x=>x.deals[0].archived_at=today,x=>x.deals[0].simple_status='cancelled',
    x=>x.order_agreements[0].seq++,x=>x.order_agreements[0].status='cancelled',
    x=>x.client_document_packets[1].status='superseded',x=>x.client_document_responses[0].decision='revision_requested',
    x=>Object.assign(x.client_document_packets[1].snapshot,{subtotal:'2534',tax:'253'}),
    x=>x.factory_purchase_orders[0].status='cancelled',x=>x.factory_purchase_orders[0].snapshot.variant_id='other',
    x=>x.factory_purchase_orders[0].snapshot.agreement_revision='new',x=>x.factory_purchase_orders[0].factory_id='other',
    x=>x.deal_quotes[0].price_revision='old',x=>x.deal_quotes[0].spec_revision='other',
  ])
})

test('別案件・便・ロット、数量、日付、受取、検収・再検収の矛盾、納品書や送付受付の欠測で保留',async()=>{
  await held([
    x=>x.shipment_plans.pop(),x=>x.shipment_plans[0].deal_id='other',x=>x.shipment_plans[0].order_id='other',
    x=>x.shipment_plans[0].factory_id='other',x=>x.shipment_plans[0].client_id='other',
    x=>x.shipment_plans[0].snapshot.phase1=false,x=>x.shipment_plans[0].snapshot.quantity_unit='kg',
    x=>x.shipment_plans[0].quantity++,x=>x.shipment_plans[0].fulfillment_loads.lot_id='other',
    x=>x.fulfillment_lots[0].quantity--,x=>x.fulfillment_lots[0].unit='巻',x=>x.fulfillment_lots[0].order_id='other',
    x=>x.fulfillment_reports.pop(),x=>x.shipment_milestones[0].id='different',
    x=>[x.fulfillment_reports,x.shipment_milestones].forEach(rows=>rows[1].occurred_at='2027-01-04T14:59:59.999998Z'),
    x=>[x.fulfillment_reports,x.shipment_milestones].forEach(rows=>rows[1].occurred_at='2027-02-30T00:00:00Z'),
    x=>x.shipment_customer_receipts[0].quantity++,x=>x.shipment_customer_receipts[0].created_by='other',
    x=>x.shipment_customer_receipts[0].plan_id='p3',x=>x.shipment_customer_receipts.pop(),
    x=>x.shipment_customer_receipts.push({...x.shipment_customer_receipts[0],id:'duplicate'}),
    x=>x.fulfillment_inspections[2].resolves='i4',x=>x.fulfillment_inspections[0].defective=2,
    x=>x.fulfillment_inspections[0].resolves='i3',x=>x.fulfillment_inspections[2].resolves=null,
    x=>x.fulfillment_inspections[0].received_on='2027-01-04',x=>x.fulfillment_inspections[0].accepted=-1,
    x=>{x.fulfillment_inspections[0].received_on=x.shipment_customer_receipts[0].received_on='2027-01-04'},
    x=>{x.fulfillment_inspections[0].received_on=x.shipment_customer_receipts[0].received_on='2027-01-08'},
    x=>x.shipment_plans[0].shipment_delivery_documents.pop(),
    x=>x.shipment_plans[0].shipment_delivery_documents[0].snapshot.client_id='other',
    x=>x.shipment_plans[0].shipment_delivery_documents[0].snapshot.received_on='2027-01-04',
    x=>x.shipment_plans[0].shipment_mail_receipts[0].status='unknown',
    x=>x.shipment_plans[0].shipment_mail_receipts[0].event_key='p2:delivery',
    x=>x.shipment_plans[0].shipment_mail_receipts[0].id=x.shipment_plans[1].shipment_mail_receipts[0].id,
  ])
})

test('全資料再読で同数の差替え、担当交替、原本失敗と件数欠落を保留',async()=>{
  for(const [table,change] of [
    ['deals',x=>x.deals[0].sales_user_id='other'],
    ['shipment_plans',x=>x.shipment_plans[0].shipment_delivery_documents[0].id='other'],
    ['shipment_plans',x=>x.shipment_plans[0].shipment_mail_receipts[0].id='other'],
    ['shipment_plans',x=>x.shipment_plans[0].fulfillment_loads.pickup_on='2027-01-03'],
    ['fulfillment_inspections',x=>{x.fulfillment_inspections[4].id=x.shipment_customer_receipts[4].id='other'}],
  ] as [string,Edit][]){
    const x=example()
    const db=local(x,(t,n)=>{if(t===table && n===2)change(x)})
    assert.deepEqual(await db.read(),{state:'held'},table)
  }
  for(const table of ['shipment_plans','fulfillment_inspections','shipment_customer_receipts','fulfillment_lots']){
    assert.deepEqual(await local(example(),undefined,'sales',table).read(),{state:'held'})
    const failed=local(example(),(t,n)=>{if(t===table && n===2)throw Error('private')})
    assert.deepEqual(await failed.read(),{state:'held'})
  }
})
