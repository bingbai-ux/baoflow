import test from 'node:test'
import assert from 'node:assert/strict'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { readCompanyStorageBill, readCurrentStorageEstimateByPurchase, readStorageBillByPurchase,
  readStorageAccounting, type StorageAccountingRecords, type StorageReportApproval } from '../src/lib/finance/storage-bill'
import { accountingReview, mockAccounting, type JournalApproval, type JournalReceipt } from '../src/lib/finance/accounting'
import { storageInvoiceAmounts } from '../src/lib/utils/storage-invoice'
import { bill, terms, statement } from './fixtures/finance-warehouse'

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
function local(x:Data,visit?:(table:string,n:number)=>void,actual?:ReturnType<typeof posted>,
  linked?:Pick<Data,'order'|'quote'>){
  const calls:string[]=[]
  const touch=(table:string)=>{
    calls.push(table)
    visit?.(table,calls.filter(t=>t===table).length)
  }
  const fake:typeof fetch=async(raw,init)=>{
    const url=new URL(String(raw)),table=url.pathname.split('/').at(-1)!,q=url.searchParams
    if(actual?.delivery && init?.method==='GET' && q.has('limit') &&
      (table in actual.delivery || table==='factory_purchase_orders' || table==='deal_quotes')){
      touch(table)
      const fields=q.get('select')!
      assert.doesNotMatch(fields,/quantity_on_hand|cartons_on_hand|contact|bank|address|note|evidence/)
      assert.match(new Headers(init.headers).get('prefer')!,/count=exact/)
      const rows=table==='factory_purchase_orders'?[project(x.order,fields)]:
        table==='deal_quotes'?[project(x.quote,fields)]:actual.delivery[table as keyof typeof actual.delivery]
      if(table==='inbound_shipments'){
        assert.equal(q.get('purchase_order_id'),'eq.'+orderId)
        assert.match(fields,/inbound_shipment_items\(/)
      }else if(q.has('plan_id')){
        assert.equal(q.get('plan_id'),'in.('+id(51)+')')
        assert.match(fields,/created_at/)
      }else assert.equal(q.get('deal_id'),'eq.'+deal)
      return Response.json(rows,{headers:{'content-range':'*/'+rows.length}})
    }
    if(actual && ['inventory_items','inbound_shipment_items','inventory_transactions',
      'shipment_plans','inbound_shipments'].includes(table)){
      touch(table)
      const fields=q.get('select')!
      assert.doesNotMatch(fields,/quantity_on_hand|cartons_on_hand|contact|price|bank|address|note/)
      if(table==='inventory_items'){
        assert.equal(init?.method,'GET')
        assert.equal(q.get('id'),'eq.'+item)
        return Response.json(actual.item)
      }
      assert.match(new Headers(init?.headers).get('prefer')!,/count=exact/)
      if(table==='shipment_plans'||table==='inbound_shipments'){
        assert.equal(init?.method,'HEAD')
        assert.equal(q.get(table==='shipment_plans'?'order_id':'purchase_order_id'),'eq.'+orderId)
        return new Response(null,{headers:{'content-range':'*/'+(table==='shipment_plans'?actual.direct:actual.forward)}})
      }
      assert.equal(init?.method,'GET')
      assert.equal(q.get('item_id'),'eq.'+item)
      if(table==='inventory_transactions')assert.equal(q.get('occurred_on'),'lt.2026-01-01')
      const rows=table==='inventory_transactions'?actual.movement:actual.lines
      return Response.json(rows,{headers:{'content-range':'*/'+rows.length}})
    }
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
        const source=linked&&q.get('id')==='eq.'+linked.quote.id?linked:x
        assert.equal(q.get('id'),'eq.'+source.order.source_quote_id)
        return Response.json(project(source.quote,fields))
      }
      assert.equal(table,'factory_purchase_orders')
      assert.match(q.get('id')!,/^eq\./)
      return Response.json(project(linked&&q.get('id')==='eq.'+linked.order.id?linked.order:x.order,fields))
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
  return {db,calls,read:(key=deal,period=month)=>readCompanyStorageBill(db,key,period),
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

const item=id(31),officer=id(22),asOf='2026-01-08',officeId='office'
function delivery(){
  const plan_id=id(51),lot_id=id(52),created_by=id(53)
  const lot={id:lot_id,deal_id:deal,order_id:orderId,quantity:60,unit:'個'}
  const plan={...lot,id:plan_id,client_id:client,factory_id:id(11),phase1:true,created_at:'2025-12-01T03:00:00Z',
    fulfillment_loads:{lot_id,shipping_ref:'separate-direct',pickup_on:'2025-12-02'},
    shipment_delivery_documents:null,shipment_mail_receipts:[]}
  const events=['factory_dispatched','carrier_delivered'].map((kind,i)=>({
    id:id(54+i),kind,plan_id,occurred_at:'2025-12-0'+(2+i)+'T03:00:00Z',created_at:'2025-12-0'+(2+i)+'T04:00:00Z'}))
  const receipt={id:id(56),plan_id,created_by,received_on:'2025-12-04',created_at:'2025-12-04T01:30:00Z'}
  const shipment={client_id:client,deal_id:deal,purchase_order_id:orderId,eta_date:null,shipped_on:null}
  const units={quantity_unit:'個',expected_quantity:40,received_cartons:null}
  const inbound_shipments=[
    {...shipment,id:id(34),status:'cancelled',received_at:null,received_by:null,updated_at:'2025-12-02T01:00:00Z',
      inbound_shipment_items:[{...units,id:id(35),shipment_id:id(34),item_id:null,received_quantity:null}]},
    {...shipment,id:id(32),status:'received',received_at:'2025-12-03T18:00:00+09:00',received_by:id(45),
      updated_at:'2025-12-03T18:00:00+09:00',
      inbound_shipment_items:[{...units,id:id(33),shipment_id:id(32),item_id:item,received_quantity:40}]},
  ]
  return {inbound_shipments,fulfillment_lots:[lot],shipment_plans:[plan],fulfillment_reports:events,shipment_milestones:structuredClone(events),
    shipment_customer_receipts:[{...receipt,quantity:60}],fulfillment_inspections:[{...receipt,accepted:60,defective:0,resolves:null}]}
}
function posted(mixed=false){
  const units=mixed?40:100
  const movement=[units,-8,-2].map((quantity_delta,i)=>({id:id(40+i),item_id:item,quantity_unit:'個',
    quantity_delta,tx_type:i?'outbound':'inbound',occurred_on:statement.movements[i].occurred_on,
    created_at:statement.movements[i].created_at,created_by:id(45),deal_id:i?null:deal}))
  return {item:{id:item,client_id:client,deal_id:deal,unit:'個'},movement,forward:mixed?2:1,direct:mixed?1:0,
    delivery:mixed?delivery():null,
    lines:[{id:id(33),shipment_id:id(32),item_id:item,quantity_unit:'個',expected_quantity:units,received_quantity:units,
      inbound_shipments:{id:id(32),client_id:client,deal_id:deal,purchase_order_id:orderId,status:'received',
        received_at:'2025-12-03T18:00:00+09:00',received_by:id(45)}}]}
}

function storageCase(last:'correct'|'cancel'='correct',mixed=false){
  const data=example(),actual=posted(mixed)
  if(mixed)Object.assign(data.deal,{simple_status:'in_production'})
  Object.assign(data.order.snapshot,{pcs_per_carton:100,carton_width_cm:23,carton_height_cm:33,carton_depth_cm:23,
    gross_weight_kg:1.38})
  Object.assign(data.quote,{factory_response:{line:{pcs_per_carton:100,carton_w_cm:23,carton_h_cm:33,
    carton_d_cm:23,gross_weight_kg:1.38}}})
  data.actor=data.deal.sales_user_id=officer
  data.profile={id:officer,role:'admin'}
  // The warehouse and the accounts office retain their own signed reference.
  // No value is reconstructed by echoing the application's lookup request.
  const key={actorId:officer,companyId:issuer,dealId:deal,clientId:client,orderId,agreementId:id(16),seq:1,
    agreementRevision:id(15),variantId:id(13),specRevision:id(14),quoteId:id(12),supplierId:id(11),
    priceRevision:id(17),units:100,unit:'個',billingId:id(7),invoiceId:id(6),invoiceVersion:1,requestId:id(8),confirmedBy:issuer,
    number:'STI-202601-001',issuedAt:'2026-01-05T00:00:00Z',issuer:'BAO demo',registration:'demo-id',
    issueDate:'2026-01-05',dueDate:'2026-01-31',reportId:'warehouse-ledger-12',totalJpy:407,month,asOf}
  const holding={...terms.holding,clientId:client,itemId:item,specRevision:id(14)}
  const product={...terms.master.product,specRevision:id(14),basis:{kind:'approved' as const,reference:'test-product'}}
  const packing={...terms.master.packing,specRevision:id(14),basis:{kind:'approved' as const,reference:'test-pack'}}
  const contract={terms:{...terms,clientId:client,holding,master:structuredClone({product,packing})},
    offer:{product,packing,price:null}}
  const report={...statement,...holding,closingUnits:mixed?30:90,movements:statement.movements.map((m,i)=>({
    ...m,id:id(40+i),item_id:item,quantity_delta:[mixed?40:100,-8,-2][i]}))}
  const monthly={scope:'company',complete:true,statement:report,reportRevision:3,
    receipts:[{shipmentId:id(32),lineId:id(33),movementId:id(40)}]} as const
  const actor={role:'admin' as const,actorId:officer}
  const mapping={companyId:issuer,officeId,partyId:client,dealId:deal,bankCompanyId:issuer,
    partner:'test',project:'test',department:'test',account:'storage',taxCategory:'test',closedThrough:'2026-01-05'}
  const versions:JournalApproval[]=[],entries:JournalReceipt[]=[]
  for(const revision of [1,2]){
    const map={...mapping,closedThrough:revision===1?'2025-12-31':mapping.closedThrough}
    const source={companyId:issuer,kind:'storage',sourceId:id(6),revision,partyId:client,dealId:deal,
      originalId:'warehouse-ledger-12',bankReference:null,postedOn:revision===1?'2026-01-05':'2026-01-07',
      amount:{currency:'JPY',minor:407},carryingJpy:407,settledJpy:407,feeJpy:0,state:'matched',
      action:revision===1?'propose':last,replaces:entries.at(-1)?.externalId??null} as const
    const draft=accountingReview(actor,source,map,mockAccounting(officeId,entries),[])
    assert.equal(draft.state,'draft')
    const externalId='storage-test-'+revision
    entries.push({...draft.candidate,externalId})
    versions.push({approvalId:'test-'+revision,status:'approved',source,mapping:map,externalId})
  }
  const book=structuredClone({mapping,source:versions[1].source,entries,prior:entries.map(attempt=>({attempt,result:'accepted' as const}))})
  const changes=structuredClone([{evidenceId:'correction',status:'approved' as const,coverage:'whole' as const,
    before:versions[0],after:versions[1]}])
  const history:StorageReportApproval[]=[1,2,3].map(reportRevision=>({
    approvalId:'report-'+reportRevision,approvedOn:'2026-01-0'+reportRevision,
    action:reportRevision===1?'approve':'correct',replaces:reportRevision===1?null:'report-'+(reportRevision-1),
    status:'approved',coverage:'whole',monthly:structuredClone({...monthly,reportRevision,
      statement:{...report,countedCartons:[4,3,2][reportRevision-1]}}),
  }))
  const reports={complete:true as const,versions:history}
  const approvals={complete:true as const,officeId,closedThrough:mapping.closedThrough,reportApprovalId:'report-3',
    monthly:structuredClone(monthly),terms:structuredClone(contract.terms),versions,corrections:changes}
  const grant=new AbortController()
  const calls:string[]=[]
  function owner<T>(name:string,record:T,binding=structuredClone(key)){
    return async (lookup:Parameters<StorageAccountingRecords['book']>[0])=>{
      calls.push(name)
      assert.deepEqual(lookup,{dealId:deal,orderId,month,asOf})
      return {key:binding,invalidated:grant.signal,record}
    }
  }
  const sources:StorageAccountingRecords={contract:owner('contract',contract),warehouse:owner('warehouse',monthly),
    reports:owner('reports',reports),approvals:owner('approvals',approvals),book:owner('book',book,key)}
  const open=(visit?:(table:string,n:number)=>void)=>{
    const {db,calls}=local(data,visit,actual)
    return {calls,read:(input:StorageAccountingRecords|null=sources)=>readStorageAccounting(db,deal,orderId,month,asOf,input)}
  }
  return {data,actual,contract,monthly,book,approvals,history,grant,calls,sources,open,key,owner}
}

test('担当管理者 | 発注100個の実入庫・月末90個2箱と法人請求407円。会計訂正後も1件で仕入・着金に加えない',async()=>{
  const {open,actual,data,monthly,approvals,book,calls}=storageCase()
  const before=structuredClone({actual,data,monthly,approvals,book})
  const session=open(),result=await session.read()
  assert.equal(result.state,'read')
  assert.deepEqual([result.scope,result.invoiceJpy,result.matchedInvoiceJpy,result.invoiceVersion,result.reportRevision,
    result.activeCount,result.bankReceivedJpy,result.orderShareJpy,result.canPost,result.canIssue,result.canPay,result.canRetry],
  ['company',407,407,1,3,1,null,null,false,false,false,false])
  assert.deepEqual(result.journal.versions.map(v=>[v.action,v.afterClose]),[['propose',false],['correct',true]])
  assert.doesNotMatch(JSON.stringify(result),/email|payment_details|evidenceId|buyer|usage|00000000-|consent/i)
  for(const name of ['contract','warehouse','reports','approvals','book'])assert.equal(calls.filter(v=>v===name).length,2)
  for(const name of ['inventory_transactions','inbound_shipment_items','factory_purchase_orders','storage_billing'])
    assert.equal(session.calls.filter(v=>v===name).length,2)
  assert.deepEqual(await session.read(),result)
  assert.deepEqual({actual,data,monthly,approvals,book},before)
  const cancel=await storageCase('cancel').open().read()
  assert.equal(cancel.state,'read')
  assert.deepEqual([cancel.journal.state,cancel.invoiceJpy,cancel.matchedInvoiceJpy,cancel.activeCount],['cancelled',407,null,0])
})

test('O10/O11 | 直送60の確定と実入庫40を別照合し、出庫10の月報だけで法人の保管料を照合',async()=>{
  const mixed=()=>storageCase('correct',true)
  const x=mixed(),session=x.open()
  const result=await session.read()
  assert.equal(result.state,'read')
  assert.deepEqual([result.invoiceJpy,result.activeCount,result.orderShareJpy,x.monthly.statement.closingUnits],
    [407,1,null,30])
  assert.equal(session.calls.filter(t=>t==='fulfillment_inspections').length,2)
  assert.doesNotMatch(JSON.stringify(result),/separate-direct|00000000-|created_by/)
  const edits:((data:ReturnType<typeof delivery>)=>void)[]=[
    d=>d.shipment_plans[0].client_id=other,
    d=>d.inbound_shipments[0].received_at='2025-12-02T00:30:00Z',
    d=>d.inbound_shipments[1].inbound_shipment_items.pop(),
    d=>d.inbound_shipments[1].updated_at='2025-12-31T15:00:00Z',
    d=>d.shipment_customer_receipts.pop(),
    d=>{d.fulfillment_inspections[0].accepted=d.shipment_customer_receipts[0].quantity=59
      d.fulfillment_inspections[0].defective=1},
    d=>{d.shipment_customer_receipts[0].created_at=d.fulfillment_inspections[0].created_at='2025-12-31T15:00:00Z'},
  ]
  for(const edit of edits){
    const y=mixed()
    edit(y.actual.delivery!)
    assert.equal((await y.open().read()).state,'held')
  }
  const replaced=mixed(),direct=replaced.actual.delivery!
  assert.equal((await replaced.open((table,n)=>{
    if(table==='inventory_transactions'&&n===2)
      direct.fulfillment_inspections[0].id=direct.shipment_customer_receipts[0].id=id(57)
  }).read()).state,'held')
})

test('O09/K07 | 2発注が同じ訂正済み保管仕訳を参照する場合、法人1件で発注への配賦なし',async()=>{
  const x=storageCase(),{data,actual}=x
  const key={...x.key,orderId:id(52),quoteId:id(53),variantId:id(54),priceRevision:id(55)}
  const linked=structuredClone({order:data.order,quote:data.quote})
  linked.order.id=key.orderId
  linked.order.source_quote_id=linked.quote.id=key.quoteId
  linked.order.snapshot.variant_id=linked.quote.variant_id=key.variantId
  linked.quote.price_revision=key.priceRevision
  const [line]=data.agreement.snapshot.lines
  data.agreement.snapshot.lines=[{...line,unit_jpy:12,net_jpy:1200},
    {...line,quote_id:key.quoteId,price_revision:key.priceRevision,unit_jpy:13.33,net_jpy:1333}]
  for(const packet of data.packets){
    const [first]=packet.snapshot.lines
    packet.snapshot.lines=[{...first,unit_jpy:'12',net:'1200'},
      {...first,quote_id:key.quoteId,variant_id:key.variantId,unit_jpy:'13.33',net:'1333'}]
  }
  const stop=new AbortController(),book=structuredClone(x.book)
  let reads=0
  type Lookup=Parameters<StorageAccountingRecords['book']>[0]
  type Bound=NonNullable<Awaited<ReturnType<StorageAccountingRecords['book']>>>
  function reference<T>(owner:(lookup:Lookup)=>Promise<(Omit<Bound,'record'>&{record:T})|null>,record:T){
    return async (lookup:Lookup)=>{
      if(lookup.orderId===orderId)return owner(lookup)
      reads++
      assert.deepEqual(lookup,{dealId:deal,orderId:key.orderId,asOf,month})
      return {key,record,invalidated:stop.signal}
    }
  }
  const records:StorageAccountingRecords={contract:reference(x.sources.contract,x.contract),
    warehouse:reference(x.sources.warehouse,x.monthly),
    reports:reference(x.sources.reports,{complete:true as const,versions:x.history}),
    approvals:reference(x.sources.approvals,x.approvals),book:reference(x.sources.book,book)}
  const {db}=local(data,undefined,actual,linked)
  const references=new Map<string,StorageAccountingRecords|null>([[key.orderId,records]])
  const storage={orderId,records:x.sources,references}
  const open=()=>readStorageAccounting(db,deal,orderId,month,asOf,storage)
  const result=await open()
  assert.equal(result.state,'read')
  assert.deepEqual([result.activeCount,result.matchedInvoiceJpy,result.journal.currentExternalId,
    result.orderShareJpy,result.bankReceivedJpy,reads],[1,407,'storage-test-2',null,null,10])
  assert.deepEqual(await readStorageAccounting(db,deal,orderId,month,asOf,records,[key.orderId,orderId,key.orderId]),result)
  const before=[x.calls.length,reads]
  assert.equal((await readStorageAccounting(db,deal,orderId,month,asOf,storage,[key.orderId])).state,'held')
  references.set(key.orderId,null)
  assert.equal((await open()).state,'held')
  references.set(key.orderId,records)
  data.deal.sales_user_id=other
  assert.equal((await open()).state,'held')
  assert.deepEqual([x.calls.length,reads],before)
  data.deal.sales_user_id=x.key.actorId
  book.entries[1]={...book.entries[1],externalId:'other'}
  assert.equal((await open()).matchedInvoiceJpy,null)
  book.entries[1]=x.book.entries[1]
  stop.abort()
  assert.equal((await open()).state,'held')
})

test('月報の全訂正を照合し、再取込も法人1件。会計原本の未着と取消済みを区別する',async()=>{
  const x=storageCase()
  x.history.reverse()
  const session=x.open(),result=await session.read()
  assert.deepEqual([result.reportRevision,result.reportAction,result.bookStatus,result.activeCount,
    result.matchedInvoiceJpy,result.orderShareJpy],[3,'correct','matched',1,407,null])
  assert.deepEqual(await session.read(),result)
  const absent=await session.read({...x.sources,book:x.owner('book',null)})
  assert.deepEqual([absent.state,absent.reportRevision,absent.reportAction,absent.bookStatus,
    absent.activeCount,absent.invoiceJpy,absent.matchedInvoiceJpy],['held',3,'correct','missing',null,null,null])
  const wrong=await session.read({...x.sources,book:x.owner('book',null,{...x.key,actorId:other})})
  assert.deepEqual([wrong.bookStatus,wrong.reportRevision],['unverified',null])
  for(const action of ['cancel','correct'] as const){
    const y=storageCase(action)
    y.history.push({...y.history[2],approvalId:'cancelled',approvedOn:'2026-01-07',action:'cancel',replaces:'report-3'})
    y.approvals.reportApprovalId='cancelled'
    const cancelled=await y.open().read()
    assert.deepEqual([cancelled.state,cancelled.reportAction,cancelled.activeCount,cancelled.matchedInvoiceJpy],
      action==='cancel'?['read','cancel',0,null]:['held',null,null,null])
  }
})

test('月報の欠版・重複・異なる担当や原本・未承認・失効は請求と仕訳を確定しない',async()=>{
  type Case=ReturnType<typeof storageCase>
  const edits:((x:Case)=>void)[]=[
    x=>x.history.splice(1,1),x=>x.history.push(x.history[2]),
    x=>x.history[1]={...x.history[1],coverage:'partial'},
    x=>x.history[1]={...x.history[1],status:'withdrawn'},
    x=>x.history[1]={...x.history[1],replaces:'unknown'},
    x=>x.history[2]={...x.history[2],approvedOn:'2026-01-08'},
    x=>Object.assign(x.history[0].monthly.statement,{clientId:other}),
    x=>Object.assign(x.history[2].monthly.statement,{countedCartons:3}),
    x=>x.approvals.reportApprovalId='report-2',
    x=>x.sources.reports=x.owner('reports',{complete:true,versions:x.history},{...x.key,actorId:other}),
    x=>x.sources.book=async lookup=>{x.grant.abort();return x.owner('book',null)(lookup)},
    x=>x.sources.book=async lookup=>{x.history[0]={...x.history[0],status:'pending'};return x.owner('book',x.book)(lookup)},
  ]
  for(const [i,edit] of edits.entries()){
    const x=storageCase()
    edit(x)
    const result=await x.open().read()
    assert.deepEqual([result.state,result.reportRevision,result.bookStatus,result.activeCount,result.invoiceJpy],
      ['held',null,'unverified',null,null],String(i))
  }
})

test('担当管理者 | 権限外の会計開示なし。営業の同意・実棚照会を代行せず、原本なしは保留',async()=>{
  for(const role of ['sales','client','factory','other-admin']){
    const x=storageCase()
    if(role==='other-admin')x.data.deal.sales_user_id=other
    else x.data.profile.role=role
    const s=x.open()
    assert.equal((await s.read()).state,'held')
    assert.ok(!s.calls.includes('storage_billing'))
    assert.deepEqual(x.calls,[])
  }
  const x=storageCase()
  assert.deepEqual(await local(x.data).byOrder(),held)
  assert.equal((await x.open().read(null)).state,'held')
  for(const owner of ['contract','warehouse','reports','book','approvals'] as const){
    const result=await x.open().read({...x.sources,[owner]:async()=>null})
    assert.deepEqual([result.state,result.matchedInvoiceJpy,result.activeCount,result.journal],['held',null,null,null])
  }
})

test('担当管理者 | 同額の別原本・入庫付替え・合意版・訂正根拠・未着や全数入庫との直送重複を拒否',async()=>{
  type Example=ReturnType<typeof storageCase>
  const edits:((x:Example)=>void)[]=[
    x=>x.key.orderId=other,x=>x.key.agreementRevision=other,x=>x.key.invoiceId=other,x=>x.key.registration='other',
    x=>x.data.row.request_id=other,x=>Object.assign(x.data.order.snapshot,{pcs_per_carton:200}),
    x=>Object.assign(x.data.order.snapshot,{gross_weight_kg:1.3}),
    x=>{
      Object.assign(x.data.order.snapshot,{carton_width_cm:30})
      Object.assign(x.data.quote,{factory_response:{line:{pcs_per_carton:100,carton_w_cm:30,carton_h_cm:33,
        carton_d_cm:23,gross_weight_kg:1.38}}})
    },
    x=>x.data.order.snapshot.agreement_revision=other,x=>x.actual.forward++,x=>x.actual.direct++,
    x=>x.actual.item.client_id=other,x=>x.actual.lines[0].inbound_shipments.status='in_transit',
    x=>x.actual.lines[0].inbound_shipments.purchase_order_id=other,
    x=>x.actual.lines[0].shipment_id=x.actual.lines[0].inbound_shipments.id=other,
    x=>x.actual.lines[0].inbound_shipments.received_by=other,x=>x.actual.movement[2].id=other,
    x=>{x.actual.movement[1].quantity_delta++;x.actual.movement[2].quantity_delta--},
    x=>x.monthly.statement.movements[0].id=other,x=>x.monthly.statement.countedCartons++,
    x=>x.contract.terms.revision='other',x=>x.contract.terms.monthly_rate=126,
    x=>x.approvals.corrections.pop(),x=>x.approvals.versions.reverse().pop(),
    x=>x.approvals.closedThrough='2026-01-06',x=>x.book.entries.push(x.book.entries[0]),
    x=>x.book.entries.pop(),x=>x.book.mapping.officeId='other',x=>x.grant.abort(),
  ]
  for(const [i,edit] of edits.entries()){
    const x=storageCase()
    edit(x)
    const result=await x.open().read()
    assert.deepEqual([result.state,result.invoiceJpy,result.matchedInvoiceJpy,result.activeCount],['held',null,null,null],String(i))
  }
  for(const table of ['storage_billing','inventory_transactions','factory_purchase_orders','profiles','deal_quotes']){
    const x=storageCase()
    const s=x.open((name,n)=>{
      if(name!==table || n!==2)return
      if(name==='storage_billing')x.data.row.request_id=other
      if(name==='inventory_transactions')x.actual.movement[0].created_by=other
      if(name==='factory_purchase_orders')x.grant.abort()
      if(name==='deal_quotes')x.data.deal.sales_user_id=other
      if(name==='profiles')x.data.profile.role='sales'
    })
    const result=await s.read()
    assert.equal(result.state,'held',table)
    assert.equal(s.calls.filter(n=>n===table).length,2)
  }
})
