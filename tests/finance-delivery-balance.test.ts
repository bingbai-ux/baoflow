import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { readDeliveryBalance } from '../src/lib/finance/delivery-balance'

const ref={clientId:'client',dealId:'case',agreementId:'signed',seq:1}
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
    if(field.includes('('))return [key,project((row as Record<string,unknown>)[key],field.slice(key.length+1,-1))]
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
  return {requests,read:()=>readDeliveryBalance(db,ref,today)}
}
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
