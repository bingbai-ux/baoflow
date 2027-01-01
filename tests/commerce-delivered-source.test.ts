import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient } from '@supabase/supabase-js'
import { readDeliveredSource } from '../src/lib/commerce/delivered-source'

const id=(n:number)=>'10000000-0000-4000-8000-'+String(n).padStart(12,'0')
const actor=id(1),company=id(2),deal=id(3),order=id(4),quote=id(5),invoice=id(6)
const account='phase1_customer_workspace',queue='phase1_shipping_queue'
const documents='phase1_customer_documents',packets='client_document_packets'
const terms={mode:'half_prepaid',balance_due:'after_delivery',upfront_jpy:'1394',
  shipment_required_jpy:'1394',total_jpy:'2787',rounding:'half_upfront_ceil_yen'}
const expected={state:'read',quantity:100,unit:'個',previousTotalJpy:2787,receivedCount:3,canReorder:false}

function packet(kind:'invoice'|'quotation'){
  return {id:kind==='invoice'?invoice:quote,client_id:company,deal_id:deal,document_type:kind,
    status:'active',approval_packet_id:kind==='invoice'?quote:null,snapshot:{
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
      document_type:kind,status:'active',stage:i?'approved':'settled',total:'2787'}))}
}
type Input=ReturnType<typeof example>
type Change=(x:Input)=>void
type Visit=(x:Input,table:string,number:number)=>void

// Exercise the installed PostgREST query builder. Authentication and every
// GET or read-only RPC are supplied by this in-memory transport.
function local(x:Input,visit?:Visit,missingCount?:string){
  const calls:string[]=[]
  const touch=(name:string)=>{
    calls.push(name)
    visit?.(x,name,calls.filter(n=>n===name).length)
  }
  const fake:typeof fetch=async(input,init)=>{
    const url=new URL(String(input)),name=url.pathname.split('/').at(-1)!
    const params=url.searchParams
    touch(name)
    assert.ok([account,documents,packets,queue].includes(name))
    assert.equal(init?.method,name===packets?'GET':'POST')
    if(name!==packets){
      const args=JSON.parse(String(init?.body))
      assert.deepEqual(args,name===account?{p_dates:true}:name===documents?{p_active_only:true}:
        {p_actor:'client',p_order_id:order})
    }
    if(name===queue)return Response.json(x.orders)
    assert.match(new Headers(init?.headers).get('prefer')??'',/count=exact/)
    let rows:unknown[]=[x.account,x.case]
    if(name!==account){
      assert.equal(params.get('deal_id'),'eq.'+deal)
      assert.equal(params.get(name===packets?'client_id':'company_id'),'eq.'+company)
      assert.equal(params.get('limit'),'2')
      const fields=params.get('select')!
      assert.doesNotMatch(fields,/\*|bank|token|private|note|reference|factory|contact|email|cost|\bsnapshot(,|$)/)
      if(name===packets)assert.equal(params.get('status'),'eq.active')
      rows=(name===packets?x.packets:x.documents).map(row=>Object.fromEntries(fields.split(',').map(field=>{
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
  return {calls,read:(sourceId=deal)=>readDeliveredSource(db,sourceId)}
}

test('本人が全3便を検収。承認済みの1明細の前回金額だけを返し、購入・保存を許可しない',async()=>{
  const x=example(),before=structuredClone(x)
  const {calls,read}=local(x)
  assert.deepEqual(await read(),expected)
  for(const name of ['user',account,documents,packets,queue])assert.equal(calls.filter(k=>k===name).length,2,name)
  assert.equal(calls.length,10)
  assert.deepEqual(x,before)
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
