import assert from 'node:assert/strict'
import test from 'node:test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { InventoryItemRow } from '../src/lib/actions/inventory'
import type { RequestStatus } from '../src/lib/actions/shipment-requests'
import { readAllocatedStock, readStockSource } from '../src/lib/finance/stock-source'
import { stockVersion } from '../src/lib/warehouse/stock-ledger'

const uid=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const [sales,client,deal,item,worker,other]=[1,2,3,4,5,6].map(uid)
const time=(n:number)=>'2026-12-02T01:02:03.'+String(n).padStart(6,'0')+'+00:00'
const held={state:'held'}
function movement(n:number,kind='inbound',q=1,c:number|null=null){
  return {id:uid(1000+n),item_id:item,deal_id:null as string|null,tx_type:kind,quantity_delta:q,
    quantity_unit:'巻' as string|null,cartons_delta:c,occurred_on:n===1?'2026-11-01':'2026-12-01',
    created_by:n<=51?sales:worker,created_at:time(Math.max(51,n))}
}
function line(n:number,status:RequestStatus='confirmed',quantity=1,request=n){
  const shipped=status==='shipped'||status==='delivered'
  return {id:uid(2000+n),item_id:item,request_id:uid(3000+request),quantity,
    request:{id:uid(3000+request),client_id:client,status,updated_at:time(80),
      confirmed_by:status==='requested'?null:sales,shipped_by:shipped?worker:null,shipped_at:shipped?time(52):null}}
}
function records(n=51){
  const stock:InventoryItemRow={id:item,client_id:client,deal_id:deal,unit:'巻',quantity_on_hand:n,
    cartons_on_hand:null,cartons_verified:false,updated_at:time(n),created_at:time(1),item_name:'見本',
    product_id:null,item_code:null,spec_note:null,warehouse_name:null,location_note:null,thumbnail_url:null,
    first_arrived_at:null,note:null}
  return {profiles:[{id:sales,role:'sales'}],
    deals:[{id:deal,client_id:client,sales_user_id:sales,archived_at:null as string|null}],
    inventory_items:[stock],inventory_transactions:Array.from({length:n},(_,i)=>movement(i+1)),
    shipment_request_items:[] as ReturnType<typeof line>[]}
}
type Tables=ReturnType<typeof records>&{inbound_shipments?:ReturnType<typeof dock>['inbound_shipments']}
type Page={table:keyof Tables;read:number;from:number;limit:number;order:string|null;fields:string;
  rows:Record<string,unknown>[];count:number|null;failure?:boolean}

// Use the same query builder as #9 with a strictly in-memory transport and identity.
function local(data:Tables,visit?:(p:Page)=>void,actor:(read:number)=>string|null=()=>sales){
  const pages:Page[]=[]
  let authReads=0
  const fake:typeof fetch=async(input,init)=>{
    const url=new URL(String(input)),params=url.searchParams
    const table=url.pathname.split('/').pop() as keyof Tables
    const fields=params.get('select')!
    assert.equal(init?.method,'GET')
    assert.ok(Object.hasOwn(data,table))
    let current:Record<string,unknown>[]=data[table] as Record<string,unknown>[]
    for(const [key,val] of params)if(val.startsWith('eq.'))current=current.filter(r=>r[key]===val.slice(3))
    const from=Number(params.get('offset')),limit=Number(params.get('limit'))
    const page:Page={table,read:pages.filter(p=>p.table===table).length+1,from,limit,
      order:params.get('order'),fields,rows:structuredClone(current.slice(from,limit?from+limit:undefined)),
      count:current.length}
    pages.push(page)
    visit?.(page)
    if(page.failure || (!limit && page.rows.length!==1))return new Response('{}',{status:403})
    if(limit)assert.equal(new Headers(init?.headers).get('prefer'),'count=exact')
    const values=page.rows.map(row=>Object.fromEntries(fields.replace(/request:shipment_requests\([^)]+\)/,'request')
      .replace(/inbound_shipment_items\([^)]+\)/,'inbound_shipment_items').split(',').map(key=>{
        const [alias,column]=key.split(':')
        return [alias,row[column??alias]]
      })))
    return new Response(JSON.stringify(limit?values:values[0]),{
      headers:page.count===null?{}:{'content-range':'*/'+page.count}})
  }
  const query=createClient('https://example.invalid','synthetic',{global:{fetch:fake},
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}})
  const db={from:query.from.bind(query),auth:{getUser:async()=>{
    const id=actor(++authReads)
    return {data:{user:id?{id}:null},error:null}
  }}} as unknown as SupabaseClient
  return {db,pages,read:(version=stockVersion(data.inventory_items[0]))=>readStockSource(db,version)}
}

test('営業本人の51件を照合し、52件目と過去日付の53件目は選び直した版だけで読める',async()=>{
  const source=records(),snapshot=structuredClone(source)
  const {read,pages}=local(source)
  const original=stockVersion(source.inventory_items[0])
  const expected={state:'read',unit:'巻',onHand:51,reserved:0,available:51,
    movementCount:51,consumed:null,counted:null,cartons:null}
  assert.deepEqual(await read(original),expected)
  assert.deepEqual(source,snapshot)
  assert.equal(pages.length,10)
  for(const p of pages){
    assert.doesNotMatch(p.fields,/\*|note|name|location|email|destination|thumbnail|token/)
    if(p.table==='shipment_request_items')assert.match(p.fields,
      /request:shipment_requests\(id,client_id,status,updated_at,confirmed_by,shipped_at,shipped_by\)/)
  }
  for(const [n,delta,onHand] of [[52,5,56],[53,1,57]]){
    const prior=stockVersion(source.inventory_items[0])
    const m=movement(n,'inbound',delta)
    m.occurred_on=n===52?'2026-12-02':'2026-11-30'
    source.inventory_transactions.push(m)
    Object.assign(source.inventory_items[0],{quantity_on_hand:onHand,updated_at:time(n)})
    assert.deepEqual(await read(prior),held)
    assert.deepEqual(await read(),{...expected,onHand,available:onHand,movementCount:n})
  }
  source.inventory_transactions.push(movement(54,'inbound',7,2))
  Object.assign(source.inventory_items[0],{quantity_on_hand:64,cartons_on_hand:2,updated_at:time(54)})
  assert.deepEqual(await read(),{...expected,onHand:64,available:64,movementCount:54})
})

test('承認済の複数行だけ確保。完了した出庫、手動の出庫と正負の訂正は一度だけ残数へ反映',async()=>{
  const data=records()
  data.inventory_transactions.push(movement(52,'outbound',-10),movement(53,'adjust',3),
    movement(54,'adjust',-1),movement(55,'outbound',-5))
  Object.assign(data.inventory_items[0],{quantity_on_hand:38,updated_at:time(55)})
  data.shipment_request_items.push(line(1,'requested',50),line(2,'confirmed',6),line(3,'confirmed',4,2),
    line(4,'cancelled',10),line(5,'shipped',4),line(6,'shipped',6,5))
  const {read}=local(data)
  const expected={state:'read',unit:'巻',onHand:38,reserved:10,available:28,movementCount:55,
    consumed:null,counted:null,cartons:null}
  assert.deepEqual(await read(),expected)
  for(const l of data.shipment_request_items){
    if(l.request.status==='confirmed')l.request.status='cancelled'
    if(l.request.status==='shipped')l.request.status='delivered'
  }
  assert.deepEqual(await read(),{...expected,reserved:0,available:38})
})

test('入庫から箱数が照合できた場合と残数ゼロ。箱数を実棚・消費へ転記しない',async()=>{
  const data=records()
  data.inventory_transactions=[movement(51,'inbound',51,3),movement(52,'outbound',-51,-3)]
  Object.assign(data.inventory_items[0],{quantity_on_hand:0,updated_at:time(52),cartons_verified:true,cartons_on_hand:0})
  const {read}=local(data)
  assert.deepEqual(await read(),{state:'read',unit:'巻',onHand:0,reserved:0,available:0,
    movementCount:2,consumed:null,counted:null,cartons:0})
  data.inventory_items[0].cartons_on_hand=3
  assert.deepEqual(await read(),held)
})

test('営業以外、認証切れ、別担当・法人・案件・品目、終了案件には明細を読まない',async()=>{
  for(const role of ['admin','client','logistics','factory','']){
    const data=records()
    data.profiles[0].role=role
    const {read,pages}=local(data)
    assert.deepEqual(await read(),held)
    assert.deepEqual(pages.map(p=>p.table),['profiles'])
  }
  for(const first of [null,other]){
    assert.deepEqual(await local(records(),undefined,()=>first).read(),held)
  }
  for(const change of [{client_id:other},{sales_user_id:other},{id:other},{archived_at:time(60)}]){
    const data=records()
    Object.assign(data.deals[0],change)
    assert.deepEqual(await local(data).read(),held)
  }
  const data=records(),version=stockVersion(data.inventory_items[0])
  const {read,pages}=local(data)
  for(const change of [{client:other},{deal:other},{id:other},{client:null},{deal:null},
    {unit:'個'},{quantity:52},{cartons:0},{updatedAt:time(50)},{updatedAt:'2026-02-30T00:00:00Z'}]){
    assert.deepEqual(await read({...version,...change}),held)
  }
  assert.ok(!pages.some(p=>p.limit))
})

test('台帳の欠測・別品目、単位、訂正符号、数量、箱、日付と版の矛盾は保留',async()=>{
  for(const change of [{id:uid(1002)},{item_id:other},{deal_id:other},{quantity_unit:null},{quantity_unit:'kg'},
    {tx_type:'outbound'},{tx_type:'transfer'},{tx_type:'adjust',quantity_delta:0},{quantity_delta:2},
    {quantity_delta:1.5},{cartons_delta:1},{occurred_on:'2026-02-30'},{created_at:time(52)}]){
    const data=records()
    Object.assign(data.inventory_transactions[0],change)
    assert.deepEqual(await local(data).read(),held)
  }
  const data=records()
  data.inventory_transactions.pop()
  assert.deepEqual(await local(data).read(),held)
  data.inventory_transactions=[]
  data.inventory_items[0].quantity_on_hand=0
  assert.deepEqual(await local(data).read(),held)
})

test('不足、別会社・品目の予約、重複行、未確認の承認、出庫欠落と二重割当を保留',async()=>{
  const a=line(1)
  for(const rows of [[line(1,'confirmed',52)],[{...a,request_id:other}],[a,a],
    [line(1,'confirmed',0)],[line(1,'shipped')],[line(1,'delivered')],[a,line(2,'cancelled',1,1)],
    ...[{client_id:other},{confirmed_by:null},{shipped_at:time(51)}].map(change=>[{...a,request:{...a.request,...change}}])]){
    const data=records()
    data.shipment_request_items=rows
    assert.deepEqual(await local(data).read(),held)
  }
  const data=records()
  data.shipment_request_items=[a,{...line(2,'confirmed',50),item_id:other}]
  assert.deepEqual(await local(data).read(),{state:'read',unit:'巻',onHand:51,reserved:1,available:50,
    movementCount:51,consumed:null,counted:null,cartons:null})
  for(const table of ['inventory_transactions','shipment_request_items']){
    assert.deepEqual(await local(data,p=>{if(p.table===table)p.rows[0].item_id=other}).read(),held)
  }
  data.shipment_request_items=[line(1,'shipped',10),line(2,'shipped',10)]
  data.inventory_transactions.push(movement(52,'outbound',-10))
  Object.assign(data.inventory_items[0],{quantity_on_hand:41,updated_at:time(52)})
  assert.deepEqual(await local(data).read(),held)
})

test('入出庫と確保の201件目まで毎回照合。境界の重複・件数変化・空ページ・件数不明は保留',async()=>{
  const data=records(201)
  data.shipment_request_items=Array.from({length:201},(_,i)=>line(i+1))
  const {read,pages}=local(data)
  assert.deepEqual(await read(),{state:'read',unit:'巻',onHand:201,reserved:201,available:0,
    movementCount:201,consumed:null,counted:null,cartons:null})
  for(const table of ['inventory_transactions','shipment_request_items'] as const){
    const seen=pages.filter(p=>p.table===table)
    assert.deepEqual(seen.map(p=>p.from),[0,200,0,200])
    assert.ok(seen.every(p=>p.limit===200 && p.order===(table==='inventory_transactions'?'created_at.asc,id.asc':'id.asc')))
    for(const change of [(p:Page)=>{p.rows[0].id=data[table][0].id},(p:Page)=>{p.count=202},
      (p:Page)=>{p.rows=[]},(p:Page)=>{p.count=null}]){
      assert.deepEqual(await local(data,p=>{if(p.table===table && p.from===200)change(p)}).read(),held)
    }
  }
})

test('再読時の担当交替・旧版、同じ残数での記録差替え、予約取消、親の欠落と各取得失敗は保留',async()=>{
  const data=records()
  data.shipment_request_items=[line(1)]
  assert.deepEqual(await local(data,undefined,n=>n===1?sales:other).read(),held)
  for(const [table,changes] of Object.entries({
    profiles:[{role:'client'}],deals:[{sales_user_id:other},{client_id:other}],
    inventory_items:[{updated_at:time(52)},{cartons_verified:true},{unit:'個'}],
    inventory_transactions:[{id:uid(9000)},{tx_type:'adjust'},{quantity_unit:null}],
    shipment_request_items:[{request:null},{quantity:2},{request:line(1,'cancelled').request}]
  })){
    for(const change of changes){
      const {read}=local(data,p=>{if(p.table===table && p.read===2)Object.assign(p.rows[0],change)})
      assert.deepEqual(await read(),held)
    }
    for(const n of [1,2]){
      assert.deepEqual(await local(data,p=>{if(p.table===table && p.read===n)p.failure=true}).read(),held)
    }
  }
  assert.deepEqual(await local(data).read(),{state:'read',unit:'巻',onHand:51,reserved:1,available:50,
    movementCount:51,consumed:null,counted:null,cartons:null})
})

const po=uid(10)
function dock(){
  const input=records(1)
  input.inventory_items[0].updated_at=time(52)
  input.inventory_items[0].quantity_on_hand=30
  input.inventory_items[0].cartons_on_hand=2
  input.inventory_transactions=[{...movement(51,'inbound',40,2),deal_id:deal},movement(52,'outbound',-10)]
  input.shipment_request_items=[line(1,'confirmed',4),line(2,'shipped',10)]
  const receipt={id:uid(11),deal_id:deal,client_id:client,purchase_order_id:po,
    status:'received',received_by:sales,received_at:time(51),
    inbound_shipment_items:[{shipment_id:uid(11),item_id:item,id:uid(12),quantity_unit:'巻',
      expected_quantity:40,received_quantity:40,received_cartons:2}]}
  return {...input,inbound_shipments:[receipt]}
}
test('1発注から直送と分けた40巻の入庫。10巻出庫済み。別の確保4巻だけを控除する',async()=>{
  const source=dock(),version=stockVersion(source.inventory_items[0])
  const input={actor:sales,orderId:po,due:40,unit:'巻'}
  const {db,pages}=local(source)
  assert.deepEqual(await readAllocatedStock(db,version,input),{
    received:40,outbound:10,onHand:30,reserved:4,available:26,consumed:null,counted:null,cartons:null,movementCount:2})
  assert.equal(pages.filter(p=>p.table==='inbound_shipments').length,2)
  for(const change of [{actor:other},{unit:'個'},{orderId:other},{due:39},{due:41},{due:0}])
    await assert.rejects(readAllocatedStock(db,version,{...input,...change}))
  for(const edit of [{client_id:other},{deal_id:other},{received_by:other},{received_at:time(52)},
    {status:'cancelled'},{status:'in_transit'},{inbound_shipment_items:[]}]){
    const x=dock()
    Object.assign(x.inbound_shipments[0],edit)
    await assert.rejects(readAllocatedStock(local(x).db,version,input))
  }
  for(const edit of [{item_id:other},{shipment_id:other},{expected_quantity:39},{received_quantity:39},
    {quantity_unit:'個'},{received_cartons:null},{received_cartons:3}]){
    const x=dock()
    Object.assign(x.inbound_shipments[0].inbound_shipment_items[0],edit)
    await assert.rejects(readAllocatedStock(local(x).db,version,input))
  }
  for(const change of ['second','adjust','changed','hidden']){
    const x=dock()
    if(change==='second')x.inbound_shipments.push({...x.inbound_shipments[0],id:other})
    if(change==='adjust')x.inventory_transactions[1].tx_type='adjust'
    const page=local(x,p=>{
      if(p.table==='inbound_shipments'&&p.read===2){
        if(change==='hidden')p.count=null
        if(change==='changed')p.rows[0].inbound_shipment_items=[
          {...x.inbound_shipments[0].inbound_shipment_items[0],id:other}]
      }
    })
    await assert.rejects(readAllocatedStock(page.db,version,input))
  }
})
