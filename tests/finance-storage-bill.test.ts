import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { readCompanyStorageBill, readCurrentStorageEstimateByPurchase, readStorageBillByPurchase } from '../src/lib/finance/storage-bill'
import { storageInvoiceAmounts } from '../src/lib/utils/storage-invoice'
import { bill } from './fixtures/finance-warehouse'

const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0')
const [sales,client,deal,other,issuer]=[1,2,3,4,5].map(id)
const month=bill.input.month,held={state:'held'}
const expected={state:'read',scope:'company',month,method:'end_of_month',cartons:2,
  storageJpy:250,inboundJpy:50,outboundJpy:70,taxJpy:37,totalJpy:407}

const orderId=id(10)
function purchase(){
  const [factory_id,quote_id,variant_id,spec_revision,revision,agreementId,price_revision,quotation]=
    [11,12,13,14,15,16,17,18].map(id)
  const core={deal_id:deal,factory_id,quantity:100},quantity_unit='個'
  const terms={mode:'full_prepaid',balance_due:'before_shipment',upfront_jpy:'2787',shipment_required_jpy:'2787',
    total_jpy:'2787',rounding:'half_upfront_ceil_yen'}
  const order={...core,id:orderId,status:'ordered',source_quote_id:quote_id,
    snapshot:{agreement_revision:revision,spec_revision,variant_id,quantity_unit,quantity:100}}
  const quote={...core,id:quote_id,status:'approved',price_revision,variant_id,spec_revision,quantity_unit}
  const agreement={id:agreementId,deal_id:deal,status:'agreed',seq:1,snapshot:{revision,settlement:'portal',issuer:{id:issuer},
    lines:[{quote_id,quantity:100,quantity_unit,price_revision,unit_jpy:25.33,net_jpy:2533}],
    subtotal_jpy:2533,tax_rate:10,tax_jpy:254,total_jpy:2787,payment_conditions:{...terms}}}
  const packets=['quotation','invoice'].map((document_type,i)=>({
    id:i?id(19):quotation,deal_id:deal,client_id:client,document_type,status:'active',approval_packet_id:i?quotation:null,
    snapshot:{agreement_id:agreementId,revision,company:{id:issuer},subtotal:'2533',tax:'254',total:'2787',
      payment_conditions:{...terms},lines:[{quote_id,variant_id,quantity:'100',quantity_unit,unit_jpy:'25.33',net:'2533'}]}
  }))
  return {order,quote,agreement,packets,response:{packet_id:quotation,decision:'approved'}}
}

function example(){
  const {storage,inbound,outbound,...snapshot}=structuredClone(bill)
  const dates={created_at:snapshot.created_at,updated_at:snapshot.created_at}
  const number='STI-202601-001',doc=id(6)
  const issued={...snapshot,client:{...snapshot.client,id:client},issuer:{...snapshot.issuer,registration_number:'demo-id'},
    document_number:number,confirmed_by:issuer}
  return {actor:sales as string|null,profile:{id:sales,role:'sales'},...purchase(),
    company:{id:client,assigned_sales_ids:[sales],uses_storage_service:true,updated_at:'2025-12-01T09:00:00+09:00',
      storage_rate_config:{monthly_per_carton:105.5 as number|null}},
    items:[1,2].map(n=>({id:id(30+n),client_id:client,deal_id:deal as string|null,updated_at:'2025-12-01T00:00:00Z',
      cartons_verified:true,cartons_on_hand:n as number|null})),
    deal:{id:deal,client_id:client,sales_user_id:sales,archived_at:null as string|null},
    count:1 as number|null,missing:false,
    row:{...dates,id:id(7),request_id:id(8),created_by:issuer,client_id:client,
      billing_month:month,status:'invoiced',invoice_document_id:doc,storage_fee:storage,
      handling_fee_in:inbound,handling_fee_out:outbound,total_amount:snapshot.total,
      snapshot:issued,
      document:{...dates,id:doc,document_type:'storage_invoice',deal_id:null as string|null,version:1,document_number:number,
        issued_at:dates.created_at,issued_by_user_id:issuer,
        metadata:{client_id:client,snapshot_version:1,snapshot:structuredClone(issued)}}}}
}
type Data=ReturnType<typeof example>

function project(record:unknown,projection:string){
  return Object.fromEntries(projection.split(',').map(field=>{
    const [alias,path]=field.split(':')
    const value=(path??alias).split(/->>?/).reduce<unknown>((obj,key)=>
      (obj as Record<string,unknown>|null)?.[key],record)
    return [alias,value==null?null:path?.includes('->>')?String(value):value]
  }))
}

// The real query builder uses only this local read transport. Deliberately
// allow an out-of-scope row to test independent checks on the returned data.
function local(x:Data,visit?:(table:string,n:number)=>void){
  const calls:string[]=[]
  const touch=(table:string)=>{
    calls.push(table)
    visit?.(table,calls.filter(t=>t===table).length)
  }
  const fake:typeof fetch=async(raw,init)=>{
    const url=new URL(String(raw)),table=url.pathname.split('/').at(-1)!,q=url.searchParams
    if(table==='inventory_items'){
      assert.equal(q.get('client_id'),'eq.'+client)
      assert.match(new Headers(init?.headers).get('prefer')!,/count=exact/)
      if(init?.method==='HEAD'){
        touch('company-count')
        assert.equal(q.get('select'),'id')
        assert.ok(!q.has('deal_id'))
        return new Response(null,{headers:{'content-range':'*/'+x.items.length}})
      }
      touch(table)
      assert.equal(init?.method,'GET')
      assert.equal(q.get('select'),'id,client_id,deal_id,updated_at,cartons_verified,cartons_on_hand')
      assert.equal(q.get('deal_id'),'eq.'+deal)
      assert.equal(q.get('order'),'id.asc')
      const rows=x.items.filter(item=>item.deal_id===deal)
      const from=Number(q.get('offset'))
      return Response.json(rows.slice(from,from+Number(q.get('limit'))),{headers:{'content-range':'*/'+rows.length}})
    }
    assert.equal(init?.method,'GET')
    touch(table)
    if(table==='clients'){
      assert.equal(q.get('id'),'eq.'+client)
      assert.equal(q.get('uses_storage_service'),'eq.true')
      assert.equal(q.get('assigned_sales_ids'),'cs.{'+sales+'}')
      const fields=q.get('select')!
      assert.equal(fields,'id,updated_at,monthly:storage_rate_config->monthly_per_carton')
      if(!x.company.uses_storage_service || !x.company.assigned_sales_ids.includes(sales))
        return Response.json(null,{status:406})
      return Response.json(project(x.company,fields))
    }
    if(table==='profiles')return Response.json(x.profile)
    if(table==='deals')return Response.json(x.deal)
    if(table!=='storage_billing'){
      const fields=q.get('select')!
      assert.doesNotMatch(fields,/\*|\bsnapshot(?:,|$)|address|phone|recipient|bank|token|payment_details/)
      if(table==='client_document_responses'){
        assert.equal(q.get('packet_id'),'eq.'+x.packets[0].id)
        return Response.json(project(x.response,fields))
      }
      assert.equal(q.get('deal_id'),'eq.'+x.deal.id)
      if(table==='client_document_packets'){
        assert.equal(q.get('status'),'eq.active')
        assert.match(new Headers(init?.headers).get('prefer')!,/count=exact/)
        return Response.json(x.packets.map(p=>project(p,fields)),{headers:{'content-range':'*/'+x.packets.length}})
      }
      if(table==='order_agreements'){
        assert.equal(q.get('status'),'eq.agreed')
        return Response.json(project(x.agreement,fields))
      }
      if(table==='deal_quotes'){
        assert.equal(q.get('id'),'eq.'+x.order.source_quote_id)
        return Response.json(project(x.quote,fields))
      }
      assert.equal(table,'factory_purchase_orders')
      assert.match(q.get('id')!,/^eq\./)
      return Response.json(project(x.order,fields))
    }
    assert.equal(table,'storage_billing')
    assert.equal(q.get('client_id'),'eq.'+client)
    assert.equal(q.get('billing_month'),'eq.'+month)
    assert.equal(q.has('status'),false)
    assert.equal(q.get('limit'),'2')
    const projection=q.get('select')!.match(/document:documents\(([^)]+)\)$/)![1]
    assert.doesNotMatch(projection,/\*|recipient|payment_details|address|phone|\bmetadata(?:,|$)|metadata->snapshot(?:,|$)|->input(?:,|$)/)
    const document=x.row.document && project(x.row.document,projection)
    assert.match(new Headers(init?.headers).get('prefer')!,/count=exact/)
    return Response.json(x.missing?[]:[{...x.row,document}],{headers:x.count===null?{}:{'content-range':'*/'+x.count}})
  }
  const api=createClient('https://example.invalid','synthetic',{global:{fetch:fake},
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false}})
  const db={from:api.from.bind(api),auth:{getUser:async()=>{
    touch('user')
    return {data:{user:x.actor?{id:x.actor}:null},error:null}
  }}} as unknown as SupabaseClient
  return {calls,read:(key=deal,period=month)=>readCompanyStorageBill(db,key,period),
    estimate:(period=month)=>readCurrentStorageEstimateByPurchase(db,deal,orderId,period),
    byOrder:(key=orderId,period=month)=>readStorageBillByPurchase(db,deal,key,period)}
}

test('営業の担当2案件から同一法人の発行済み月額407円を照合。案件への配賦、宛先、口座、伝票番号は返さない',async()=>{
  const x=example()
  for(const key of [deal,other]){
    x.deal.id=key
    const before=structuredClone(x),session=local(x)
    assert.deepEqual(await session.read(key),expected)
    assert.deepEqual(session.calls,['user','profiles','deals','storage_billing','storage_billing','user','profiles','deals'])
    assert.deepEqual(x,before)
  }
  const s=x.row.snapshot
  s.input={...s.input,method:'mid_month_avg',cartons:1.5,in_count:0,out_count:0}
  const {storage,inbound,outbound,subtotal,tax,total}=storageInvoiceAmounts(s.input)
  Object.assign(s,{subtotal,tax,total})
  x.row.document.metadata.snapshot=structuredClone(s)
  Object.assign(x.row,{storage_fee:storage,handling_fee_in:inbound,handling_fee_out:outbound,total_amount:total})
  assert.deepEqual(await local(x).read(other),{...expected,method:'mid_month_avg',cartons:1.5,
    storageJpy:187,inboundJpy:0,outboundJpy:0,taxJpy:18,totalJpy:205})
  Reflect.deleteProperty(x.row,'handling_fee_out')
  assert.deepEqual(await local(x).read(other),held)
})

test('月の誤り・未認証・権限外・担当外のときは法人請求を読まない',async()=>{
  const session=local(example())
  for(const bad of ['0000-12','2025-13','2025-00','2025-1','2025-12-01',' 2025-12'])
    assert.deepEqual(await session.read(deal,bad),held)
  assert.deepEqual(session.calls,[])
  const changes:((x:Data)=>void)[]=[
    x=>x.actor=null,x=>x.profile.id=other,x=>x.profile.role='client',x=>x.profile.role='logistics',
    x=>x.deal.sales_user_id=other,x=>x.deal.archived_at=bill.created_at,x=>x.deal.id=other]
  for(const edit of changes){
    const x=example()
    edit(x)
    const view=local(x)
    assert.deepEqual(await view.read(),held)
    assert.equal(view.calls.includes('storage_billing'),false)
  }
})

test('DBの発行時刻が先の間だけ保留し、発行済みの原本をそのまま再照合する',async t=>{
  const x=example(),{row}=x
  const stamp='2026-01-05T00:00:00.033001Z'
  row.created_at=row.updated_at=row.snapshot.created_at=stamp
  row.document.created_at=row.document.updated_at=row.document.issued_at=stamp
  row.document.metadata.snapshot.created_at=stamp
  const initial=structuredClone(x),issuedMs=Date.parse(stamp)
  let current=issuedMs-33
  t.mock.method(Date,'now',()=>current)
  assert.deepEqual(await local(x).read(),held)
  current=issuedMs
  assert.deepEqual(await local(x).read(),held)
  current=issuedMs+1
  assert.deepEqual(await local(x).read(),expected)
  assert.deepEqual(x,initial)
})

test('別法人・未発行・取消・件数不明・版や費目の不一致では金額を返さない',async()=>{
  const changes:((x:Data)=>void)[]=[
    x=>x.missing=true,x=>x.count=null,x=>x.count=2,x=>x.row.client_id=other,x=>x.row.snapshot.client.id=other,
    x=>x.row.billing_month='2025-11',x=>x.row.snapshot.input.month='2025-11',x=>x.row.status='calculated',
    x=>x.row.status='cancelled',x=>Reflect.deleteProperty(x.row,'snapshot'),x=>Reflect.deleteProperty(x.row,'request_id'),
    x=>x.row.snapshot.input.confirmed=false,x=>x.row.snapshot.version=2,x=>x.row.snapshot.confirmed_by=other,
    x=>x.row.snapshot.currency='USD',x=>x.row.snapshot.input.cartons=1,x=>x.row.snapshot.tax++,
    x=>x.row.total_amount++,x=>{x.row.handling_fee_in++;x.row.handling_fee_out--},
    x=>Reflect.deleteProperty(x.row,'document'),x=>x.row.document.id=other,x=>x.row.document.deal_id=deal,
    x=>x.row.document.version=2,x=>x.row.document.document_type='invoice',x=>x.row.document.document_number+='1',
    x=>x.row.document.updated_at='2026-01-05T00:00:00.000001Z']
  for(const edit of changes){
    const x=example()
    edit(x)
    assert.deepEqual(await local(x).read(),held,String(edit))
  }
})

test('保管料が同額でも書類側だけの根拠変更・旧版・発行者相違は保留',async()=>{
  const changes:((d:Data['row']['document'])=>void)[]=[
    d=>d.metadata.snapshot.input.basis='changed',d=>d.metadata.snapshot.input.month='2025-11',
    d=>{d.metadata.snapshot.input.cartons=1;d.metadata.snapshot.input.monthly_rate=250},
    d=>d.metadata.client_id=other,d=>d.metadata.snapshot.client.id=other,
    d=>d.metadata.snapshot_version=2,d=>d.metadata.snapshot.version=2,
    d=>d.issued_by_user_id=other,d=>d.metadata.snapshot.confirmed_by=other,
    d=>d.metadata.snapshot.issuer.name='other',d=>d.metadata.snapshot.issuer.registration_number='other',
    d=>d.metadata.snapshot.document_number+='1',d=>d.metadata.snapshot.currency='USD',
    d=>d.metadata.snapshot.tax++,d=>d.metadata.snapshot.subtotal++,d=>d.metadata.snapshot.total++,
    d=>d.issued_at='2026-01-05T00:00:00.000001Z',d=>Reflect.deleteProperty(d,'issued_by_user_id'),
    d=>Reflect.deleteProperty(d,'metadata'),d=>Reflect.deleteProperty(d.metadata,'snapshot')]
  for(const edit of changes){
    const x=example()
    edit(x.row.document)
    const before=structuredClone(x)
    assert.deepEqual(await local(x).read(),held,String(edit))
    assert.deepEqual(x,before)
  }
  const x=example()
  x.row.snapshot.input.basis='changed'
  assert.deepEqual(await local(x).read(),held)
})

test('同額の発行元差替え・再読失敗・担当移管・権限喪失で初回請求を返さない',async()=>{
  for(const key of ['id','request','role','actor','deal','client','error']){
    const x=example()
    let changed=false
    const session=local(x,(table,n)=>{
      if(table!=='storage_billing' || n!==2)return
      changed=true
      if(key==='id')x.row.id=other
      if(key==='request')x.row.request_id=other
      if(key==='role')x.profile.role='factory'
      if(key==='actor')x.deal.sales_user_id=x.profile.id=x.actor=other
      if(key==='deal')x.deal.sales_user_id=other
      if(key==='client')x.deal.client_id=other
      if(key==='error')throw Error('synthetic unavailable')
    })
    assert.deepEqual(await session.read(),held,key)
    assert.equal(changed,true)
  }
})

const expectedByOrder={state:'read',scope:'company',month:'2025-12',correctionHistory:'unknown',
  plannedJpy:null,bankReceivedJpy:null,
  issued:{version:1,issueDate:'2026-01-05',dueDate:'2026-01-31',method:'end_of_month',cartons:2,
    storageJpy:250,inboundJpy:50,outboundJpy:70,taxJpy:37,totalJpy:407}}

test('発注から照合しても法人の12月分の初版407円。商品代、配賦、予定、訂正履歴や口座着金と混同しない',async()=>{
  const x=example(),before=structuredClone(x),session=local(x)
  assert.deepEqual(await session.byOrder(),expectedByOrder)
  assert.deepEqual(x,before)
  for(const table of ['factory_purchase_orders','deal_quotes','client_document_packets','client_document_responses','storage_billing'])
    assert.equal(session.calls.filter(t=>t===table).length,2,table)
  assert.ok(!session.calls.some(t=>/payment|mail|bank/.test(t)))
  const invalid=local(x)
  for(const key of ['',null,'not-an-order'])assert.deepEqual(await invalid.byOrder(key as string),held)
  assert.deepEqual(await invalid.byOrder(orderId,'2025-13'),held)
  assert.deepEqual(invalid.calls,[])
  const wrong=local(x)
  assert.deepEqual(await wrong.byOrder(other),held)
  assert.equal(wrong.calls.includes('storage_billing'),false)
})

test('取消、見積・合意版違い、別法人・未承認、担当外は法人請求の取得前に保留',async()=>{
  const edits:((x:Data)=>void)[]=[
    x=>x.actor=null,x=>x.profile.role='client',x=>x.profile.role='admin',x=>x.deal.sales_user_id=other,
    x=>x.order.deal_id=other,x=>x.order.status='cancelled',x=>x.order.source_quote_id=other,
    x=>x.order.snapshot.agreement_revision=other,x=>x.order.snapshot.spec_revision=other,
    x=>x.order.snapshot.quantity++,x=>x.quote.status='drafting',x=>x.quote.price_revision=other,
    x=>x.agreement.status='cancelled',x=>x.agreement.snapshot.revision=other,
    x=>x.packets[1].client_id=other,x=>x.packets[0].client_id=other,x=>x.packets[1].snapshot.agreement_id=other,
    x=>x.packets[1].snapshot.lines[0].variant_id=other,x=>x.packets.pop(),
    x=>x.response.decision='revision_requested',x=>x.deal.client_id=other,
  ]
  for(const [i,edit] of edits.entries()){
    const x=example()
    edit(x)
    const session=local(x)
    assert.deepEqual(await session.byOrder(),held,String(i))
    assert.equal(session.calls.includes('storage_billing'),false,String(i))
  }
})

test('発行版と対象月を再読。計算中、入金表示だけ、書類欠損、同額差替え・途中移管も金額保留',async()=>{
  const changes:((x:Data)=>void)[]=[
    x=>x.row.status='calculated',x=>x.row.status='paid',x=>x.row.status='cancelled',
    x=>x.row.billing_month='2026-01',x=>x.row.document.version=2,x=>x.row.snapshot.version=2,
    x=>Reflect.deleteProperty(x.row,'document'),x=>x.row.request_id=other,x=>x.count=2,
    x=>x.order.status='cancelled',x=>x.order.id=other,x=>x.deal.sales_user_id=other,x=>x.profile.role='factory',
    x=>x.agreement.seq++,x=>x.packets[1].id=other,x=>x.response.decision='revision_requested',
    x=>x.actor=x.profile.id=x.deal.sales_user_id=other,
    x=>x.order.snapshot.spec_revision=x.quote.spec_revision=other,
    x=>{x.order.snapshot.agreement_revision=x.agreement.snapshot.revision=other
      for(const packet of x.packets)packet.snapshot.revision=other},
    ()=>{throw Error('not available')},
  ]
  for(const [i,edit] of changes.entries()){
    const x=example()
    const session=local(x,(table,n)=>{if(table==='storage_billing' && n===2)edit(x)})
    assert.deepEqual(await session.byOrder(),held,String(i))
    assert.equal(session.calls.filter(t=>t==='storage_billing').length,2,String(i))
  }
})

test('発注起点でも発行記録の時差を照合。1マイクロ秒だけ進んだ書類は保留',async()=>{
  const x=example(),{row}=x
  row.document.issued_at='2026-01-05T09:00:00+09:00'
  assert.deepEqual(await local(x).byOrder(),expectedByOrder)
  row.document.issued_at='2026-01-05T09:00:00.000001+09:00'
  assert.deepEqual(await local(x).byOrder(),held)
})

test('保管料参考額 | 当月の保存単価と確認済み箱数に限る。配賦・料金設定・予定総額・発行・入金を返さない',async t=>{
  let now=Date.parse('2025-12-31T14:59:59.999Z')
  t.mock.method(Date,'now',()=>now)
  const x=example(),before=structuredClone(x),view=local(x)
  const reference={state:'reference',scope:'company',month,basis:'current-cartons',storageJpy:317}
  assert.deepEqual(await view.estimate(),reference)
  assert.deepEqual(x,before)
  for(const table of ['clients','inventory_items','company-count'])assert.equal(view.calls.filter(n=>n===table).length,2)
  assert.equal(view.calls.some(n=>/storage_billing|payment|journal|bank/.test(n)),false)
  x.company.storage_rate_config.monthly_per_carton=0
  assert.deepEqual(await view.estimate(),{...reference,storageJpy:0})
  now++
  const later=local(before)
  assert.deepEqual(await later.estimate(),held)
  assert.deepEqual(later.calls,[])
  now=Date.parse('2026-01-06T00:00:00Z')
  assert.deepEqual(await later.byOrder(),expectedByOrder)
  assert.deepEqual(await later.estimate('2026-02'),held)
})

test('保管料参考額 | 別担当・他案件・担当なし・法人違いと未確認の箱数は0箱でも保留',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2025-12-30T00:00:00Z'))
  const edits:((x:Data)=>void)[]=[
    x=>x.actor=null,x=>x.profile.role='client',x=>x.deal.sales_user_id=other,x=>x.order.status='cancelled',
    x=>x.company.assigned_sales_ids=[other],x=>x.company.uses_storage_service=false,
    x=>x.company.id=other,x=>x.company.storage_rate_config.monthly_per_carton=null,
    x=>x.items[0].client_id=other,x=>x.items[0].cartons_on_hand=null,x=>x.items[0].cartons_verified=false,
    x=>x.items[0].updated_at='2025-12-30T00:00:00.000001Z',x=>x.items.length=0,
  ]
  for(const [i,edit] of edits.entries()){
    const x=example()
    edit(x)
    assert.deepEqual(await local(x).estimate(),held,String(i))
  }
  for(const otherDeal of [null,other]){
    const x=example()
    x.items[0].deal_id=otherDeal
    x.items[0].cartons_on_hand=0
    const view=local(x)
    assert.deepEqual(await view.estimate(),held)
    assert.equal(view.calls.includes('clients'),false)
  }
})

test('保管料参考額 | 201件を再読。合計不変の訂正・料金変更・担当交代・月替わりは保留',async t=>{
  const date=Date.parse('2025-12-30T00:00:00Z')
  let now=date
  t.mock.method(Date,'now',()=>now)
  const x=example()
  x.items=Array.from({length:201},(_,i)=>({...x.items[0],id:id(100+i)}))
  const view=local(x)
  assert.deepEqual(await view.estimate(),{state:'reference',scope:'company',month,basis:'current-cartons',storageJpy:21206})
  assert.equal(view.calls.filter(n=>n==='inventory_items').length,4)
  const changes:((x:Data)=>void)[]=[
    x=>{x.items[0].cartons_on_hand=2;x.items[1].cartons_on_hand=1},
    x=>x.items[0].deal_id=other,x=>x.company.storage_rate_config.monthly_per_carton=300,
    x=>x.company.assigned_sales_ids=[],x=>x.deal.sales_user_id=other,x=>x.agreement.seq++,
    ()=>{now=Date.parse('2025-12-31T15:00:00Z')},
  ]
  for(const [i,change] of changes.entries()){
    now=date
    const y=example()
    const session=local(y,(name,n)=>{if(name==='company-count' && n===2)change(y)})
    assert.deepEqual(await session.estimate(),held,String(i))
  }
})
