import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { SettlementCheck } from '../src/lib/finance/settlement-check'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { readCaseFunding, readCaseReceipts, readPurchaseReceipts } from '../src/lib/finance/customer-receipts'
import { readFactoryReceipts, readInvoicePackets, readReceiptScope, receiptLines } from '../src/lib/finance/factory-receipts'
import { accountingReview, mockAccounting, type JournalApproval, type JournalReceipt } from '../src/lib/finance/accounting'
import { readCaseAccounting, readSupplierAccounting, type CaseAccountingReader, type JournalCorrection,
  type SupplierRecords } from '../src/lib/finance/case-accounting'
import { createJournalApprovals, type ClosingRecords } from '../src/lib/finance/closing-records'
import { createCostCheckedAccounting, type CaseCostRecords, type PostedCosts } from '../src/lib/finance/case-cost'
import { bindCurrentCaseCollections, type CurrentCollectionRecords } from '../src/lib/finance/issued-collections'
import type { CashPosting } from '../src/lib/finance/cash-position'
import { readPurchaseSettlement, type PurchaseSettlementReader } from '../src/lib/finance/purchase-settlement'
import { checkedSettlementIntent, settlementBinding } from '../src/lib/finance/settlement'
import { reviewTransfer, type TransferDraft, type TransferFact, type TreasuryPolicy } from '../src/lib/finance/treasury'

const ref={clientId:'buyer',dealId:'deal',agreementId:'signed',seq:2}
const today='2026-12-31'
const terms={mode:'half_prepaid',balance_due:'after_delivery',upfront_jpy:'1394',
  shipment_required_jpy:'1394',total_jpy:'2787',rounding:'half_upfront_ceil_yen'}
const lines=['a','b'].map((key,i)=>({quote_id:key,quantity:100,quantity_unit:'個',
  unit_jpy:i?15.33:10,net_jpy:i?1533:1000,price_revision:'price-'+key}))
function packet(kind:'quotation'|'invoice'){
  return {id:kind==='invoice'?'doc':'quote',deal_id:'deal',client_id:'buyer',document_type:kind,
    status:'active',approval_packet_id:kind==='invoice'?'quote':null,
    snapshot:{agreement_id:'signed',revision:'rev',subtotal:'2533.00',tax:'254',total:'2787.00',company:{id:'issuer'},payment_conditions:{...terms},
      lines:lines.map(l=>({quote_id:l.quote_id,variant_id:'v-'+l.quote_id,quantity:'100',quantity_unit:'個',
        unit_jpy:l.unit_jpy.toFixed(4),net:String(l.net_jpy)+'.00'}))}}
}
const report=(key:string,n:string,value:string)=>({id:n,order_id:'po-'+key,terms_id:'t-'+key,
  amount_usd:value,reference:'report-'+n,sent_on:'2026-12-20'})
const receipt=(key:string,n:string,reportId:string,value:string,date='2026-12-21')=>({
  id:n,order_id:'po-'+key,report_id:reportId,amount_usd:value,bank_reference:'receipt-'+n,received_on:date})

function records(){
  return structuredClone({
    profiles:[{id:'staff',role:'sales'}],
    deals:[{id:'deal',client_id:'buyer',sales_user_id:'staff',archived_at:null as string|null}],
    order_agreements:[{id:'signed',deal_id:'deal',seq:2,status:'agreed',snapshot:{settlement:'portal',revision:'rev',
      issuer:{id:'issuer'},subtotal_jpy:2533,tax_jpy:254,tax_rate:10,total_jpy:2787,payment_conditions:terms,lines}}],
    client_document_packets:[packet('invoice'),packet('quotation')],
    client_document_responses:[{packet_id:'quote',decision:'approved'}],
    summary:[
      {packet_id:'quote',status:'active',document_type:'quotation',current_price:true,decision:'approved'},
      {packet_id:'doc',status:'active',document_type:'invoice',current_price:true,decision:null,
        payment_totals:{gross_jpy:'1394',refund_jpy:'0',net_jpy:'1394'}},
    ],
    client_payment_reports:[
      {id:'first',packet_id:'doc',paid_on:'2026-12-11',amount_jpy:1394,status:'confirmed'},
      {id:'last',packet_id:'doc',paid_on:'2026-12-20',amount_jpy:1393,status:'pending'},
    ],
    client_payment_receipts:[
      {id:'deposit',packet_id:'doc',report_id:'first',received_on:'2026-12-12',amount_jpy:1394},
    ],
    deal_quotes:lines.map(l=>({id:l.quote_id,deal_id:'deal',status:'approved',factory_id:'f-'+l.quote_id,
      price_revision:l.price_revision,spec_revision:'spec',quantity:100,quantity_unit:'個',
      variant_id:'v-'+l.quote_id,selling_price_jpy:String(l.unit_jpy),
      factory_unit_price_usd:'0.1000',total_billing_jpy:String(l.net_jpy)})),
    factory_purchase_orders:lines.map(l=>({id:'po-'+l.quote_id,deal_id:'deal',factory_id:'f-'+l.quote_id,
      source_quote_id:l.quote_id,status:'ordered',quantity:100,unit_price_usd:'0.10',snapshot:{
        agreement_revision:'rev',variant_id:'v-'+l.quote_id,spec_revision:'spec',quantity:100,quantity_unit:'個',unit_price_usd:'0.1000'}})),
    factory_terms_agreements:lines.map(l=>({order_id:'po-'+l.quote_id,terms_id:'t-'+l.quote_id})),
    factory_final_terms:lines.map(l=>({id:'t-'+l.quote_id,order_id:'po-'+l.quote_id,version:2,total_usd:'10.0000'})),
    factory_transfer_reports:[report('a','1','6.0001'),report('a','2','3.9999'),report('b','3','10')],
    factory_bank_acknowledgments:[receipt('a','1','1','2.0001'),receipt('a','2','1','4','2026-12-24'),
      receipt('a','3','2','1'),receipt('b','4','3','10')]
  })
}

// Use the installed query builder, with all input, authentication and transport in memory.
type Tables=ReturnType<typeof records>
type Page={table:keyof Tables;from:number;read:number;rows:unknown[];count:number}
function local(source:Tables,visit?:(page:Page)=>void,actor:string|null='staff'){
  const requests:Page[]=[]
  const fake:typeof fetch=async(input,init)=>{
    const url=new URL(String(input)),params=url.searchParams
    const table=url.pathname.split('/').pop() as keyof Tables
    assert.equal(init?.method,'GET')
    assert.ok(Object.hasOwn(source,table))
    const fields=params.get('select')!
    if(table==='factory_final_terms'&&Object.hasOwn(source,'factories')&&fields.includes('bank_snapshot'))
      assert.equal(fields,'id,order_id,version,upfront_usd::text,factory:bank_snapshot->>factory_id,'+
        'source:bank_snapshot->>source,stamp:bank_snapshot->>updated_at')
    else assert.doesNotMatch(fields,/\*|bank_snapshot|registered_bank|snapshot->bank|contact|token|email|reference|note/)
    let rows=source[table] as Record<string,unknown>[]
    for(const [name,value] of params){
      if(value.startsWith('eq.'))rows=rows.filter(row=>row[name]===value.slice(3))
      if(value.startsWith('in.('))rows=rows.filter(row=>value.slice(4,-1).split(',').includes(String(row[name])))
    }
    const from=Number(params.get('offset')),limit=Number(params.get('limit'))
    const page={table,read:requests.filter(r=>r.table===table).length+1,from,
      rows:limit?rows.slice(from,from+limit):rows.slice(),count:rows.length}
    requests.push(page)
    visit?.(page)
    const data=page.rows.map(row=>Object.fromEntries(fields.split(',').map(field=>{
      const [first,second]=field.replace('::text','').split(':')
      const path=(second??first).split(/->>?/)
      const value=path.reduce<unknown>((obj,key)=>(obj as Record<string,unknown> | undefined)?.[key],row)
      // Missing JSON paths are returned as SQL NULL by PostgREST.
      return [first,value??null]
    })))
    if(!limit && data.length!==1)return new Response('{}',{status:406})
    if(limit){
      assert.equal(new Headers(init?.headers).get('prefer'),'count=exact')
      const order=table==='client_payment_reports'?'paid_on.asc,id':table==='client_payment_receipts'?'received_on.asc,id':
        table==='factory_terms_agreements'?'order_id':'id'
      assert.equal(params.get('order'),order+'.asc')
    }
    return new Response(JSON.stringify(limit?data:data[0]),{headers:{'content-range':'*/'+page.count}})
  }
  const client=createClient('https://example.invalid','synthetic',{
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},global:{fetch:fake}})
  const db={auth:{getUser:async()=>({data:{user:actor?{id:actor}:null},error:null})},
    rpc:async(name:string,args:unknown)=>{
      assert.equal(name,'staff_client_finance_summary')
      assert.deepEqual(args,{p_deal_id:'deal'})
      const page:Page={table:'summary',read:requests.filter(r=>r.table==='summary').length+1,from:0,
        rows:structuredClone(source.summary),count:source.summary.length}
      requests.push(page)
      visit?.(page)
      return {data:page.rows,error:null}
    },
    from:client.from.bind(client)} as unknown as SupabaseClient
  return {db,requests}
}
function held(result:Awaited<ReturnType<typeof readFactoryReceipts>>){
  assert.equal(result.state,'held')
  assert.deepEqual(Object.keys(result).sort(),['reason','state'])
}

test('担当の同一合意から2発注、複数送金と分割受取をUSD小数4桁で別々に返す',async()=>{
  const source=records(),before=structuredClone(source)
  const {db}=local(source)
  assert.deepEqual(await readReceiptScope(db,ref),{actorId:'staff',role:'sales',revision:'rev',issuerId:'issuer',
    subtotalJpy:2533,taxRate:10,taxJpy:254,totalJpy:2787,lines,paymentConditions:terms})
  const result=await readFactoryReceipts(db,ref,today)
  assert.deepEqual(result,{state:'read',orders:[
    {orderId:'po-a',currency:'USD',reportedUsd:'10.0000',receivedUsd:'7.0001',reports:[
      {sentOn:'2026-12-20',amountUsd:'6.0001',receipts:[
        {receivedOn:'2026-12-21',amountUsd:'2.0001'},{receivedOn:'2026-12-24',amountUsd:'4.0000'}]},
      {sentOn:'2026-12-20',amountUsd:'3.9999',receipts:[{receivedOn:'2026-12-21',amountUsd:'1.0000'}]}]},
    {orderId:'po-b',currency:'USD',reportedUsd:'10.0000',receivedUsd:'10.0000',reports:[
      {sentOn:'2026-12-20',amountUsd:'10.0000',receipts:[{receivedOn:'2026-12-21',amountUsd:'10.0000'}]}]}
  ]})
  assert.deepEqual(source,before)
})

test('送金未報告と未着金にゼロを作らず、顧客入金・返金や自社明細を読まない',async()=>{
  const source=records()
  source.profiles[0].role='admin'
  source.factory_bank_acknowledgments=[]
  source.factory_transfer_reports.pop()
  const {db,requests}=local(source)
  const result=await readFactoryReceipts(db,ref,today)
  assert.equal(result.state,'read')
  assert.deepEqual(result.orders.map(r=>[r.reportedUsd,r.receivedUsd]),[['10.0000',null],[null,null]])
  assert.equal(requests.some(r=>/payment|refund|statement/.test(r.table)),false)
})

test('採用順を維持し末尾ゼロを許容。明細の欠落・重複、単価や小計の微差は見逃さない',async()=>{
  const source=records()
  const scope=await readReceiptScope(local(source).db,ref)
  const rows=source.client_document_packets[0].snapshot.lines
  const [a,b]=rows
  const expected=[{quoteId:'a',variantId:'v-a'},{quoteId:'b',variantId:'v-b'}]
  assert.deepEqual(receiptLines(scope,rows),expected)
  assert.deepEqual(await readInvoicePackets(local(source).db,ref,scope),{id:'doc',approvalId:'quote',lines:expected})
  for(const invalid of [null,{},[],[a],[a,a],[b,a],[a,b,a],[a,undefined],[a,{...b,variant_id:a.variant_id}],
    ...[{quote_id:'other'},{variant_id:null},{quantity:'101'},{quantity:100},{quantity_unit:'箱'},
      {unit_jpy:15.33},{unit_jpy:'15.3300000000000001'},{unit_jpy:'15.33e0'},{unit_jpy:'15.34'},
      {net:'1533.000000000000001'},{net:'1534'},{net:' 1533'},{net:null}].map(update=>[a,{...b,...update}])
  ])assert.throws(()=>receiptLines(scope,invalid))
})

test('同額の別明細・別規格、未承認や引継ぎのある請求は工場の送金記録を読む前に保留',async()=>{
  for(const [i,change] of [
    (s:Tables)=>s.order_agreements[0].snapshot.lines[0].unit_jpy=0,
    (s:Tables)=>s.order_agreements[0].snapshot.lines[0].quote_id='different',
    (s:Tables)=>s.client_document_packets[0].snapshot.lines[0].quote_id='different',
    (s:Tables)=>s.client_document_packets[1].snapshot.lines.reverse(),
    (s:Tables)=>s.client_document_packets[1].snapshot.lines[0].variant_id='different',
    (s:Tables)=>s.factory_purchase_orders[0].snapshot.variant_id='other',
    (s:Tables)=>s.deal_quotes[0].variant_id='other',
    (s:Tables)=>{s.deal_quotes[0].variant_id=s.factory_purchase_orders[0].snapshot.variant_id='other'},
    (s:Tables)=>s.deal_quotes[0].selling_price_jpy='10.0000000000000001',
    (s:Tables)=>s.deal_quotes[0].total_billing_jpy='1001',
    (s:Tables)=>s.client_document_packets[0].status='superseded',
    (s:Tables)=>s.client_document_packets[0].approval_packet_id='other',
    (s:Tables)=>s.client_document_packets[1].status='cancelled',
    (s:Tables)=>s.client_document_responses[0].decision='revision_requested',
    (s:Tables)=>s.client_document_responses[0].packet_id='other',
    (s:Tables)=>Object.assign(s.client_document_packets[0].snapshot,{replaces_packet_id:'old'}),
    (s:Tables)=>Object.assign(s.client_document_packets[0].snapshot,{payment_origin_packet_ids:['old']}),
    (s:Tables)=>Object.assign(s.client_document_packets[1].snapshot,{reprices_invoice_id:'old'}),
    (s:Tables)=>Object.assign(s.client_document_packets[1].snapshot,{payment_carry_jpy:'0'}),
    (s:Tables)=>Object.assign(s.client_document_packets[0].snapshot,{reissue_kind:'same_obligation'})
  ].entries()){
    const source=records()
    change(source)
    const before=structuredClone(source),{db,requests}=local(source)
    held(await readFactoryReceipts(db,ref,today))
    assert.equal(requests.some(p=>p.table==='factory_transfer_reports'),false,'case '+i)
    assert.deepEqual(source,before)
  }
})

test('未認証、他権限・担当・法人・案件・合意と請求条件の不一致は保留',async()=>{
  const {db,requests}=local(records(),undefined,null)
  held(await readFactoryReceipts(db,ref,today))
  assert.equal(requests.length,0)
  for(const change of [
    (s:Tables)=>s.profiles[0].role='factory',
    (s:Tables)=>s.deals[0].sales_user_id='other',
    (s:Tables)=>s.deals[0].client_id='other',
    (s:Tables)=>s.deals[0].archived_at=today,
    (s:Tables)=>s.order_agreements[0].id='other',
    (s:Tables)=>s.order_agreements[0].deal_id='other',
    (s:Tables)=>s.order_agreements[0].seq++,
    (s:Tables)=>s.order_agreements[0].status='sent',
    (s:Tables)=>s.order_agreements[0].snapshot.payment_conditions.upfront_jpy='1393',
    (s:Tables)=>s.client_document_packets[0].client_id='other',
    (s:Tables)=>s.client_document_packets[0].snapshot.company.id='other',
    (s:Tables)=>s.client_document_packets[0].snapshot.revision='old',
    (s:Tables)=>s.client_document_packets[0].snapshot.payment_conditions.balance_due='before_shipment'
  ]){
    const source=records()
    change(source)
    const attempt=local(source)
    held(await readFactoryReceipts(attempt.db,ref,today))
    assert.equal(attempt.requests.some(p=>p.table==='factory_transfer_reports'),false)
  }
})

test('発注・見積・条件の版や原価、通貨、金額、日付、重複、他発注の取り違えを許さない',async()=>{
  for(const change of [
    (s:Tables)=>s.factory_purchase_orders.pop(),
    (s:Tables)=>s.factory_purchase_orders[0].snapshot.agreement_revision='old',
    (s:Tables)=>s.factory_purchase_orders[0].factory_id='f-b',
    (s:Tables)=>s.factory_purchase_orders[0].source_quote_id='b',
    (s:Tables)=>s.factory_purchase_orders[0].status='cancelled',
    (s:Tables)=>s.factory_purchase_orders[0].quantity++,
    (s:Tables)=>s.deal_quotes[0].price_revision='old',
    (s:Tables)=>s.deal_quotes[0].spec_revision='old',
    (s:Tables)=>s.deal_quotes[0].factory_unit_price_usd='0.1001',
    (s:Tables)=>s.factory_terms_agreements[0].terms_id='t-b',
    (s:Tables)=>s.factory_final_terms.push({...s.factory_final_terms[0],version:3,id:'new'}),
    (s:Tables)=>s.factory_final_terms[0].total_usd='10.01',
    (s:Tables)=>s.factory_transfer_reports[0].amount_usd='6.0002',
    (s:Tables)=>s.factory_transfer_reports[0].terms_id='t-b',
    (s:Tables)=>s.factory_transfer_reports[0].id='3',
    (s:Tables)=>s.factory_transfer_reports[0].sent_on='2026-02-31',
    (s:Tables)=>s.factory_bank_acknowledgments[0].id='2',
    (s:Tables)=>s.factory_bank_acknowledgments[0].report_id='3',
    (s:Tables)=>s.factory_bank_acknowledgments[0].received_on='2026-12-19',
    (s:Tables)=>s.factory_bank_acknowledgments[0].received_on='2027-01-01',
    (s:Tables)=>s.factory_bank_acknowledgments[0].amount_usd='2.0002',
    (s:Tables)=>s.factory_bank_acknowledgments[0].amount_usd='2.00011',
    (s:Tables)=>Object.assign(s.factory_bank_acknowledgments[0],{amount_usd:undefined,amount_jpy:100})
  ]){
    const source=records()
    change(source)
    held(await readFactoryReceipts(local(source).db,ref,today))
  }
})

test('受取201件の2ページ目まで両回確認、欠落・重複・件数変化で金額を返さない',async()=>{
  const source=records()
  source.factory_bank_acknowledgments=Array.from({length:201},(_,i)=>receipt('a',String(i),'1','0.0001'))
  const {db,requests}=local(source)
  const result=await readFactoryReceipts(db,ref,today)
  assert.equal(result.state,'read')
  assert.equal(result.orders[0].receivedUsd,'0.0201')
  assert.deepEqual(requests.filter(p=>p.table==='factory_bank_acknowledgments').map(p=>p.from),[0,200,0,200])
  for(const change of [(p:Page)=>p.rows.length=0,(p:Page)=>p.count++,
    (p:Page)=>p.rows[0]=source.factory_bank_acknowledgments[0]]){
    const attempt=local(source,page=>{if(page.table==='factory_bank_acknowledgments' && page.from===200)change(page)})
    held(await readFactoryReceipts(attempt.db,ref,today))
  }
})

test('途中の担当交替、同額の証拠の差替え、追加・消失、原本エラーは古い結果を返さない',async()=>{
  for(const change of [
    (s:Tables)=>s.deals[0].sales_user_id='next',
    (s:Tables)=>s.profiles[0].role='admin',
    (s:Tables)=>s.order_agreements[0].seq++,
    (s:Tables)=>s.client_document_packets[0].snapshot.lines[0].quote_id='other',
    (s:Tables)=>s.client_document_responses[0].decision='revision_requested',
    (s:Tables)=>{
      for(const p of s.client_document_packets)p.snapshot.lines[0].variant_id='other'
      s.factory_purchase_orders[0].snapshot.variant_id=s.deal_quotes[0].variant_id='other'
    },
    (s:Tables)=>s.factory_bank_acknowledgments[0].id='other',
    (s:Tables)=>s.factory_bank_acknowledgments[0].received_on='2026-12-22',
    (s:Tables)=>s.factory_transfer_reports[0].sent_on='2026-12-19',
    (s:Tables)=>s.factory_bank_acknowledgments.push(receipt('a','5','2','0.1')),
    (s:Tables)=>s.factory_bank_acknowledgments.pop()
  ]){
    const source=records()
    const {db}=local(source,p=>{if(p.table==='client_document_packets' && p.read===2)change(source)})
    held(await readFactoryReceipts(db,ref,today))
  }
  const failed=local(records(),p=>{if(p.table==='factory_bank_acknowledgments')throw new Error('test read failed')})
  held(await readFactoryReceipts(failed.db,ref,today))
})

test('案件の確認 | 総額が同じでも税抜・税の内訳が合意と異なれば保留',async()=>{
  for(const index of [0,1])for(const change of [
    {subtotal:'2534',tax:'253'},{subtotal:null},{tax:null},{tax:'254.00000000000000001'},
    {subtotal:'2533.00000000000000001'},{tax:'254e0'},{tax:'-254'},{subtotal:2533},
  ]){
    const source=records()
    Object.assign(source.client_document_packets[index].snapshot,change)
    const {db,requests}=local(source)
    const result=await readCaseReceipts(db,'deal',today)
    assert.equal(result.state,'held')
    assert.equal(result.canPay,false)
    assert.ok(!requests.some(r=>r.table==='factory_transfer_reports'))
  }
})

test('案件の確認 | 2行の税込合算が1円違っても合意の税抜合計で一度だけ切り上げる',async()=>{
  const source=records()
  for(const [i,net] of [1001,1532].entries()){
    Object.assign(source.order_agreements[0].snapshot.lines[i],{net_jpy:net,unit_jpy:net/100})
    Object.assign(source.deal_quotes[i],{selling_price_jpy:String(net/100),total_billing_jpy:String(net)})
    for(const p of source.client_document_packets){
      Object.assign(p.snapshot.lines[i],{unit_jpy:String(net/100),net:String(net),gross:i?'1686':'1102'})
      p.snapshot.tax='254.000'
    }
  }
  const ok=await readCaseReceipts(local(source).db,'deal',today)
  assert.equal(ok.state,'read')
  assert.equal(ok.customer.invoiceJpy,2787)
  assert.equal(ok.canPay,false)
  for(const p of source.client_document_packets)Object.assign(p.snapshot,{subtotal:'2532',tax:'255'})
  assert.equal((await readCaseReceipts(local(source).db,'deal',today)).state,'held')
})

test('案件の確認 | 一部だけ送金報告済みで全報告の受取が揃っても、未報告残がある',async()=>{
  const source=records()
  source.factory_transfer_reports.splice(1,1)
  source.factory_bank_acknowledgments.splice(2,1)
  const result=await readCaseReceipts(local(source).db,'deal',today)
  assert.equal(result.state,'read')
  assert.deepEqual(result.supplier,{currency:'USD',orders:2,unreportedOrders:0,unconfirmedReports:0,
    agreedUsd:'20.0000',reportedUsd:'16.0001',unreportedUsd:'3.9999',receivedUsd:'16.0001',unconfirmedUsd:'0.0000'})
  assert.equal(result.canPay,false)
})

test('案件の確認 | 1案件の顧客入金と2発注の工場受取を同時に読み、送金と立替は確定しない',async()=>{
  const source=records(),before=structuredClone(source)
  const {db,requests}=local(source)
  const view=await readCaseReceipts(db,'deal',today)
  assert.deepEqual(view,{
    state:'read',customer:{currency:'JPY',invoiceJpy:2787,receivedJpy:1394,refundedJpy:0,netJpy:1394,
      differenceJpy:1393,pendingReports:1},
    supplier:{currency:'USD',orders:2,unreportedOrders:0,agreedUsd:'20.0000',reportedUsd:'20.0000',
      unreportedUsd:'0.0000',receivedUsd:'17.0001',unconfirmedUsd:'2.9999',unconfirmedReports:1},
    bankDebitJpy:null,peakAdvanceJpy:null,canPay:false,
  })
  assert.deepEqual(source,before)
  for(const table of ['profiles','deals','order_agreements','client_document_packets','summary',
    'client_payment_reports','client_payment_receipts','factory_purchase_orders','factory_bank_acknowledgments']){
    assert.equal(requests.filter(p=>p.table===table).length,2,table)
  }
})

test('案件の確認 | 返金後に請求との差が戻る。工場の記録なしは0にしない',async()=>{
  const input=records()
  input.summary[1].payment_totals={gross_jpy:'1394',refund_jpy:'250',net_jpy:'1144'}
  input.factory_bank_acknowledgments.pop()
  for(const missing of ['ack','report']){
    if(missing==='report')input.factory_transfer_reports.pop()
    const view=await readCaseReceipts(local(input).db,'deal',today)
    assert.equal(view.state,'read')
    assert.equal(view.customer.differenceJpy,1643)
    assert.equal(view.customer.refundedJpy,250)
    assert.equal(view.supplier.receivedUsd,null)
    assert.equal(view.supplier.agreedUsd,'20.0000')
    assert.equal(view.supplier.unreportedUsd,missing==='report'?null:'0.0000')
    assert.equal(view.supplier.unconfirmedUsd,null)
    assert.equal(view.supplier.reportedUsd,missing==='report'?null:'20.0000')
    assert.equal(view.supplier.unreportedOrders,missing==='report'?1:0)
    assert.equal(view.supplier.unconfirmedReports,missing==='report'?1:2)
    assert.equal(view.peakAdvanceJpy,null)
    assert.equal(view.canPay,false)
  }
})

test('案件の確認 | 同じ発注の未受取・一部報告・一部受取の各残額、全額確認後も送金は許可しない',async()=>{
  const x=records()
  const inspect=async(reported:string,missing:string,received:string|null,pending:string|null,count:number)=>{
    const before=structuredClone(x)
    const view=await readCaseReceipts(local(x).db,'deal',today)
    assert.equal(view.state,'read')
    assert.deepEqual(view.supplier,{currency:'USD',orders:2,agreedUsd:'20.0000',
      reportedUsd:reported,unreportedUsd:missing,receivedUsd:received,unconfirmedUsd:pending,
      unreportedOrders:0,unconfirmedReports:count})
    assert.deepEqual([view.canPay,view.bankDebitJpy,view.peakAdvanceJpy],[false,null,null])
    assert.deepEqual(x,before)
  }
  const [part]=x.factory_bank_acknowledgments.splice(2,1)
  await inspect('20.0000','0.0000',null,null,1)
  x.factory_bank_acknowledgments.push(part)
  x.factory_transfer_reports[1].amount_usd='3.9998'
  await inspect('19.9999','0.0001','17.0001','2.9998',1)
  x.factory_transfer_reports[1].amount_usd='3.9999'
  x.factory_bank_acknowledgments.push(receipt('a','5','2','2.9999'))
  x.client_payment_reports[1].status='confirmed'
  x.client_payment_receipts.push({id:'balance',packet_id:'doc',report_id:'last',received_on:today,amount_jpy:1393})
  x.summary[1].payment_totals={gross_jpy:'2787',net_jpy:'2787',refund_jpy:'0'}
  await inspect('20.0000','0.0000','20.0000','0.0000',0)
  x.factory_transfer_reports=[]
  x.factory_bank_acknowledgments=[]
  const empty=await readCaseReceipts(local(x).db,'deal',today)
  assert.equal(empty.state,'read')
  assert.deepEqual(empty.supplier,{currency:'USD',orders:2,agreedUsd:'20.0000',
    reportedUsd:null,unreportedUsd:null,receivedUsd:null,unconfirmedUsd:null,
    unreportedOrders:2,unconfirmedReports:0})
  assert.equal(empty.canPay,false)
})

test('案件の確認 | 合意の差替え、担当交代、同額の訂正、返金の不整合、旧受領は内訳も保留',async()=>{
  const blocked=async(db:SupabaseClient,dealId='deal',asOf=today)=>{
    const view=await readCaseReceipts(db,dealId,asOf)
    assert.equal(view.state,'held')
    assert.equal(view.canPay,false)
    assert.deepEqual(Object.keys(view).sort(),['canPay','reason','state'])
  }
  for(const change of [
    (s:Tables)=>{s.order_agreements[0].seq++},
    (s:Tables)=>{s.order_agreements[0].snapshot.revision='changed'},
    (s:Tables)=>{s.order_agreements[0].snapshot.tax_rate=10.01},
    (s:Tables)=>{s.client_document_packets[1].snapshot.tax='253'},
    (s:Tables)=>{s.deals[0].sales_user_id='colleague'},
    (s:Tables)=>{s.profiles[0].role='client'},
    (s:Tables)=>{s.client_payment_receipts[0].id='correction'},
    (s:Tables)=>{s.client_payment_reports[0].paid_on='2026-12-10'},
    (s:Tables)=>{s.factory_bank_acknowledgments[0].id='correction'},
  ]){
    const input=records()
    await blocked(local(input,row=>{
      // The first response is already serialized when the second summary starts.
      if(row.table==='summary' && row.read===2)change(input)
    }).db)
  }
  for(const change of [
    (s:Tables)=>{s.summary[1].payment_totals!.refund_jpy='42'},
    (s:Tables)=>{s.summary[0].decision='declined'},
    (s:Tables)=>{s.order_agreements.push({...s.order_agreements[0]})},
    (s:Tables)=>{s.client_payment_receipts[0].packet_id='superseded'},
    (s:Tables)=>{s.client_payment_reports.push({...s.client_payment_reports[1]})},
    (s:Tables)=>{s.client_payment_receipts.push({...s.client_payment_receipts[0]})},
    (s:Tables)=>{s.deals[0].archived_at='2026-12-15'},
    (s:Tables)=>{s.deals[0].client_id='other'},
    (s:Tables)=>{s.factory_final_terms.push({...s.factory_final_terms[0],id:'new',version:3})},
    (s:Tables)=>{s.factory_final_terms[1].total_usd=''},
    (s:Tables)=>{s.factory_terms_agreements.pop()},
  ]){
    const source=records()
    change(source)
    await blocked(local(source).db)
  }
  await blocked(local(records()).db,'missing')
  await blocked(local(records()).db,'deal','2026-12-09')
  await blocked(local(records(),undefined,null).db)
  await blocked(local(records(),row=>{if(row.table==='summary')throw Error('unavailable')}).db)
})


test('製造画面 | 2つの発注のうち片方を選んでも、共通の入金をその発注の金額として返さない',async()=>{
  const rows=records()
  const total=await readCaseReceipts(local(rows).db,'deal',today)
  assert.equal(total.state,'read')
  assert.equal(total.supplier.orders,2)
  for(const order of ['po-a','po-b']){
    const {db,requests}=local(rows)
    const result=await readCaseFunding(db,{id:'deal',order},today,null)
    assert.equal(result.receipts.state,'held')
    assert.equal(result.receipts.canPay,false)
    assert.equal('customer' in result.receipts,false)
    assert.deepEqual(result.funding,{state:'unverified',position:null})
    assert.equal(requests.find(p=>p.table==='factory_purchase_orders')?.count,2)
    assert.ok(!requests.some(p=>['summary','client_payment_receipts','factory_transfer_reports'].includes(p.table)))
  }
})

function pairedPurchases(){
  const x=records(),signed=x.order_agreements[0].snapshot
  const payment={...terms,mode:'full_prepaid',balance_due:'before_shipment',upfront_jpy:'5573',
    shipment_required_jpy:'5573',total_jpy:'5573'}
  Object.assign(signed,{subtotal_jpy:5066,tax_jpy:507,total_jpy:5573,payment_conditions:payment})
  for(const [i,spec_revision] of ['350ml','400ml'].entries()){
    Object.assign(signed.lines[i],{spec_revision,unit_jpy:25.33,net_jpy:2533})
    Object.assign(x.deal_quotes[i],{spec_revision,factory_id:'same',selling_price_jpy:'25.33',total_billing_jpy:'2533'})
    x.factory_purchase_orders[i].factory_id='same'
    x.factory_purchase_orders[i].snapshot.spec_revision=spec_revision
  }
  // The invoice puts the second purchase first. Both have identical prices.
  signed.lines.reverse()
  for(const {snapshot} of x.client_document_packets){
    Object.assign(snapshot,{subtotal:'5066',tax:'507',total:'5573',payment_conditions:{...payment}})
    for(const line of snapshot.lines)Object.assign(line,{unit_jpy:'25.3300',net:'2533'})
    snapshot.lines.reverse()
  }
  x.client_payment_reports.length=1
  x.client_payment_reports[0].amount_jpy=x.client_payment_receipts[0].amount_jpy=5573
  x.summary[1].payment_totals={gross_jpy:'5573',refund_jpy:'0',net_jpy:'5573'}
  return x
}

test('発注別 | 同工場・同額の別規格で合意順に依存せず、工場側だけを返し、顧客や自社の金額を配賦しない',async()=>{
  const x=pairedPurchases(),before=structuredClone(x)
  for(const [order,receivedUsd,unconfirmedUsd,unconfirmedReports] of [
    ['po-a','7.0001','2.9999',1],['po-b','10.0000','0.0000',0]
  ] as const){
    const {db,requests}=local(x)
    const selected={id:'deal',order}
    assert.deepEqual(await readPurchaseReceipts(db,selected,today),{
      state:'read',supplier:{currency:'USD',orders:1,agreedUsd:'10.0000',reportedUsd:'10.0000',
        unreportedOrders:0,unreportedUsd:'0.0000',receivedUsd,unconfirmedUsd,unconfirmedReports},
      customer:null,bankDebitJpy:null,peakAdvanceJpy:null,canPay:false})
    for(const table of ['factory_purchase_orders','factory_final_terms','factory_transfer_reports','factory_bank_acknowledgments']){
      const count=x[table as keyof Tables].length
      assert.deepEqual(requests.filter(p=>p.table===table).map(p=>p.count),[count,count])
    }
    assert.ok(!requests.some(p=>/summary|payment|statement|journal/.test(p.table)))
    assert.equal((await readCaseFunding(db,selected,today,null)).receipts.state,'held')
  }
  assert.deepEqual(x,before)
})

test('発注別 | 未報告と未確認を0にせず、もう一方の受取で補わない',async()=>{
  const x=pairedPurchases()
  x.factory_bank_acknowledgments.splice(2,1)
  const inspect=async(order:string)=>{
    const view=await readPurchaseReceipts(local(x).db,{id:'deal',order},today)
    assert.equal(view.state,'read')
    const s=view.supplier
    return [s.reportedUsd,s.unreportedUsd,s.receivedUsd,s.unconfirmedUsd,s.unreportedOrders,s.unconfirmedReports]
  }
  assert.deepEqual(await inspect('po-a'),['10.0000','0.0000',null,null,0,1])
  assert.deepEqual(await inspect('po-b'),['10.0000','0.0000','10.0000','0.0000',0,0])
  x.factory_transfer_reports.splice(1,1)
  assert.deepEqual(await inspect('po-a'),['6.0001','3.9999','6.0001','0.0000',0,0])
  x.factory_transfer_reports.shift()
  x.factory_bank_acknowledgments.splice(0,2)
  assert.deepEqual(await inspect('po-a'),[null,null,null,null,1,0])
})

test('発注別 | 他社・別担当・片方の取消や版違い、途中の選択変更や別発注の欠落で金額は保留',async()=>{
  const reject=async(db:SupabaseClient,selected={id:'deal',order:'po-a'})=>{
    const view=await readPurchaseReceipts(db,selected,today)
    assert.equal(view.state,'held')
    assert.equal(view.canPay,false)
    assert.deepEqual(Object.keys(view).sort(),['canPay','reason','state'])
  }
  for(const change of [
    (x:Tables)=>x.deals[0].sales_user_id='another',
    (x:Tables)=>x.deals[0].client_id='another',
    (x:Tables)=>x.factory_purchase_orders[1].status='cancelled',
    (x:Tables)=>x.factory_purchase_orders[0].snapshot.agreement_revision='old',
    (x:Tables)=>x.factory_purchase_orders[0].source_quote_id='b',
    (x:Tables)=>x.deal_quotes[1].price_revision='obsolete',
    (x:Tables)=>Object.assign(x.order_agreements[0].snapshot.lines[0],{spec_revision:'old'}),
    (x:Tables)=>x.factory_terms_agreements[0].terms_id='t-b',
    (x:Tables)=>x.factory_bank_acknowledgments[3].report_id='1',
    (x:Tables)=>x.factory_final_terms.pop(),
    (x:Tables)=>x.factory_purchase_orders.pop(),
  ]){
    const x=pairedPurchases()
    change(x)
    await reject(local(x).db)
  }
  await reject(local(pairedPurchases(),undefined,null).db)
  await reject(local(pairedPurchases()).db,{id:'deal',order:'missing'})
  for(const change of [
    (x:Tables)=>x.deals[0].sales_user_id='next',
    (x:Tables)=>x.order_agreements[0].seq++,
    (x:Tables)=>x.factory_bank_acknowledgments[3].id='changed',
    (_x:Tables,selected:{order:string})=>selected.order='po-b',
  ]){
    const x=pairedPurchases(),selected={id:'deal',order:'po-a'}
    const {db}=local(x,p=>{
      if(p.table==='factory_purchase_orders' && p.read===2)change(x,selected)
    })
    await reject(db,selected)
  }
})

function supplierSources(side:'a'|'b',repeat?:'statement'|'journal'|'correction'){
  const actor={role:'admin',actorId:'staff'} as const
  const companyId='issuer',supplierId='same',accountId='destination',officeId='office',fundingId='fund'
  const stamp='2026-12-10T09:00:00+09:00',nowMs=Date.parse('2026-12-19T14:00:00+09:00')
  const x=records()
  x.profiles[0].role='admin'
  const items=lines.map((line,i)=>{
    const tax_jpy=i?1687:1100
    Object.assign(x.deal_quotes[i],{factory_id:supplierId,total_billing_tax_jpy:String(tax_jpy)})
    x.factory_purchase_orders[i].factory_id=supplierId
    Object.assign(x.factory_final_terms[i],{payment_mode:'full_prepaid',upfront_usd:'10.0000',
      balance_due:'before_shipment',bank_snapshot:{factory_id:supplierId,source:'factories.bank_info',updated_at:stamp}})
    return {product_id:'item-'+line.quote_id,options:[{...line,spec_revision:'spec',tax_jpy}]}
  })
  x.factory_transfer_reports=[report('a','sent-a','10'),report('b','sent-b','10')]
  x.factory_bank_acknowledgments=[receipt('a','ack-a','sent-a','10'),receipt('b','ack-b','sent-b','10')]
  Object.assign(x,{factories:[{id:supplierId,updated_at:stamp}],
    deal_product_variants:x.deal_quotes.map(q=>({id:q.variant_id,product_id:'item-'+q.id,spec_revision:'spec',quantity_unit:'個'})),
    price_offers:[{id:'offer',deal_id:'deal',status:'approved',round:1,choices:['a','b'],snapshot:{revision:'rev',round:1,tax_rate:10,items}}]})
  const suffix=side==='a'?'':'-b'
  const statementId='statement'+(repeat==='statement'?'':suffix)
  const journal=(n:number)=>'journal-'+n+(repeat==='journal'?'':suffix)
  const selected={id:'deal',order:'po-'+side}
  const order={...ref,source:'record',status:'agreed',currency:'JPY',offerId:'offer',round:1,
    invoice:{subtotal_jpy:2533,tax_jpy:254,tax_rate:10,total_jpy:2787,payment_conditions:terms}} as const
  const policy:TreasuryPolicy={companyId,supplierId,accountId,fundingId,routeId:'route',revision:4,
    independentlyVerified:true,accountChanged:true,stopped:false,remainingDailyJpy:2100,fundsJpy:5000,
    maxOutlayJpy:2000,dualFromJpy:1900,allowedApprovers:['first','second'],nowMs}
  const requestId='transfer'+suffix,invoiceId='bill'+suffix,total={currency:'USD',minor:1000} as const
  const line={orderId:selected.order,dealId:'deal',payableId:'payable'+suffix,revision:3,minor:1000,units:100,unit:'個'}
  const draft:TransferDraft={requestId,bill:{companyId,supplierId,accountId,invoiceId,creatorId:'creator',
    version:2,total,lines:[line],originalId:'document'+suffix,digest:side.repeat(64),receivedOn:'2026-12-18'},
    quote:{kind:'overseas',routeId:'route',quoteId:'fx',destination:total,quotedMs:nowMs-100,expiresMs:nowMs+100,
      principalJpy:1500,feeJpy:40,intermediaryJpy:10,recipientJpy:0,fixedAllocationJpy:5,midpointJpy:1490,arrivalOn:'2026-12-23'},
    payables:[{companyId,units:100,unit:'個',termsId:'t-'+side,match:{kind:'deposit',termsApproved:true},
      payable:{...line,invoiceId,supplierId,amount:total,dueOn:'2026-12-25',state:'approved'}}]}
  const {bill,quote,payables}=draft
  const reviewKey=settlementBinding(reviewTransfer(actor,draft,policy).reviewKey,order)
  const approvals=policy.allowedApprovers.map(actorId=>({actor:{...actor,actorId},approvedMs:nowMs-50,
    mfa:true,reviewKey,approvalId:'sign-'+actorId+suffix}))
  const intent=checkedSettlementIntent(actor,draft,order,policy,approvals,[])
  const record={bill,quote,intent,order,operatorId:'operator',policyRevision:4,approvals}
  const approval=structuredClone({policy,approvals,operatorId:'operator',factoryUpdatedAt:stamp,
    status:'approved' as const,accountRevision:5,termsVersion:2,requestId,asOf:today})
  const fact:TransferFact={requestId,companyId,accountId,routeId:'route',amount:total,revision:2,
    verified:true,returnedMinor:0,state:'settled',reference:'transfer-'+side}
  const proof={companyId,accountId,fundingId,reviewer:actor,recipientReceiptId:'ack-'+side,statementId,
    bankDebitJpy:1550,received:total,receivedOn:'2026-12-21',reference:'transfer-'+side}
  const mapping={companyId,officeId,partyId:supplierId,dealId:'deal',partner:'p',department:'d',account:'bank',
    project:'project',taxCategory:'tax',bankCompanyId:companyId,closedThrough:'2026-12-25'}
  const entries:JournalReceipt[]=[],versions:JournalApproval[]=[]
  for(const revision of [1,2]){
    const map={...mapping,closedThrough:revision===1?'2026-11-30':'2026-12-25'}
    const source={companyId,kind:'supplier-settlement',partyId:supplierId,sourceId:requestId,dealId:'deal',
      originalId:bill.originalId,bankReference:proof.statementId,amount:total,settledJpy:1500,carryingJpy:1490,feeJpy:50,
      state:'reconciled',revision,action:revision===1?'propose':'correct',replaces:entries.at(-1)?.externalId??null,
      postedOn:revision===1?proof.receivedOn:'2026-12-26'} as const
    const projected=accountingReview(actor,source,map,mockAccounting(officeId,entries),[])
    assert.equal(projected.state,'draft')
    const externalId=journal(revision)
    entries.push({...projected.candidate,externalId})
    versions.push({approvalId:'book-'+revision+suffix,externalId,status:'approved',source,mapping:map})
  }
  const debit:CashPosting={...ref,companyId,fundingId,requestId,statementId,providerId:'transfer-'+side,
    version:2,state:'confirmed',currency:'JPY',day:'2026-12-20',changeJpy:-1550,
    book:{source:versions[1].source,mapping,entries,prior:entries.map(attempt=>({attempt,result:'unknown'}))}}
  const controller=new AbortController(),invalidated=controller.signal
  const scope={...ref,actorId:'staff',companyId,orderId:selected.order,supplierId,termsId:'t-'+side}
  const settlement:PurchaseSettlementReader={
    file:async()=>({key:scope,invalidated,requests:[requestId],record,policy,payables,prior:[],invoiceDigest:bill.digest,
      accountRevision:5,reportId:'sent-'+side}),
    destination:async key=>({key,invalidated,accountId,revision:5,factoryUpdatedAt:stamp,independentlyVerified:true}),
    decision:async key=>({key,invalidated,...approval}),
    lookup:async key=>({key,invalidated,current:fact,notices:[fact],previous:null,receipt:proof}),
    bank:async key=>({key,invalidated,officeId,debit}),
  }
  const periods=[{externalId:journal(1),closedThrough:'2026-11-30'},{externalId:journal(2),closedThrough:'2026-12-25'}]
  // Separate, retained test document. Re-reading the import must not change
  // either of the accounting versions originally cited by the correction.
  const correction:JournalCorrection=structuredClone({evidenceId:'adjustment-1'+(repeat==='correction'?'':suffix),statementId,bankVersion:2,
    status:'approved',coverage:'whole',before:versions[0],after:versions[1]})
  const closing:ClosingRecords={
    approvals:async(key,asOf)=>({key,asOf,officeId,invalidated,complete:true,
      statements:[{statementId,bankVersion:2,versions}]}),
    periods:async(key,asOf)=>({key,asOf,officeId,invalidated,closedThrough:'2026-12-25',complete:true,atApproval:periods}),
    corrections:async(key,asOf)=>({key,asOf,officeId,invalidated,complete:true,corrections:[correction]}),
  }
  const reader:CaseAccountingReader={settlement,approvals:createJournalApprovals(closing)}
  return {x,selected,settlement,closing,reader,actor,officeId,invalidated,controller,entries,versions,
    correction,periods,debit,mapping,fact,proof,approval,policy,approvals}
}

test('案件仕入 | 担当管理者が全発注の請求・受取・出金を照合。訂正前後を足さず各1件',async()=>{
  const a=supplierSources('a'),b=supplierSources('b'),before=structuredClone(a.x)
  const {db,requests}=local(a.x)
  const records=new Map([['po-b',b],['po-a',a]])
  const read=()=>readSupplierAccounting(db,'deal',today,order=>records.get(order)??null)
  const result=await read()
  assert.equal(result.state,'read')
  assert.equal(result.activeCount,2)
  assert.equal(result.canPay||result.canPost||result.canRetry||result.canIssue,false)
  assert.deepEqual(result.orders?.map(row=>[row.orderId,row.invoice,row.purchase.receivedUsd,
    row.settlement?.receivedOn,row.settlement?.bank?.debitedJpy,row.activeCount,
    row.journals?.[0].versions.map(v=>[v.externalId,v.correctionId,v.afterClose])]),[
    ['po-a',{version:2,amount:{currency:'USD',minor:1000}},'10.0000','2026-12-21',1550,1,
      [['journal-1',null,false],['journal-2','adjustment-1',true]]],
    ['po-b',{version:2,amount:{currency:'USD',minor:1000}},'10.0000','2026-12-21',1550,1,
      [['journal-1-b',null,false],['journal-2-b','adjustment-1-b',true]]],
  ])
  for(const table of ['factory_purchase_orders','price_offers'])
    assert.equal(requests.filter(p=>p.table===table).length,2)
  assert.deepEqual(await read(),result)
  assert.deepEqual(a.x,before)
  const empty=await readSupplierAccounting(db,'deal',today,null)
  assert.equal(empty.state,'held')
  assert.equal(empty.activeCount,null)
  assert.deepEqual(empty.orders?.map(o=>[o.purchase.receivedUsd,o.invoice,o.settlement,o.journals]),
    [['10.0000',null,null,null],['10.0000',null,null,null]])
})

test('O07/O08 | 同じ管理者の照合欄で2発注の訂正・欠測・失効を顧客入金と分けて表示',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T12:00:00+09:00')})
  const a=supplierSources('a'),b=supplierSources('b')
  const owners=new Map<string,SupplierRecords>([['po-a',a],['po-b',b]])
  let reads=0,resolutions=0
  const supplierRecords=(orderId:string)=>{reads++;return owners.get(orderId)??null}
  const render=async(x=a.x,visit?:Parameters<typeof local>[1])=>{
    const {db}=local(x,visit)
    return renderToStaticMarkup(await SettlementCheck({db,dealId:'deal',async resolveSupplier(key,day,session){
      resolutions++
      assert.ok(Object.isFrozen(key))
      assert.deepEqual(key,{...ref,actorId:'staff',companyId:'issuer',agreementRevision:'rev',
        approvalId:'quote',invoiceId:'doc'})
      assert.equal(day,today)
      assert.equal(session,db)
      return supplierRecords
    }}))
  }
  const plain=renderToStaticMarkup(await SettlementCheck({db:local(a.x).db,dealId:'deal'}))
  assert.doesNotMatch(plain,/工場への支払い/)
  for(const role of ['sales','client']){
    const x=structuredClone(a.x)
    x.profiles[0].role=role
    assert.equal(await render(x),'')
  }
  const other=structuredClone(a.x)
  other.deals[0].sales_user_id='someone-else'
  assert.doesNotMatch(await render(other),/工場への支払い|入金記録/)
  assert.deepEqual([resolutions,reads],[0,0])
  const page=await render()
  assert.deepEqual([resolutions,reads],[1,2])
  assert.match(page,/工場への支払い・仕訳　2件照合済み（訂正反映 2件）/)
  assert.match(page,/顧客の差引入金記録 1,394円/)
  assert.equal(page.match(/経理担当/g)?.length,1)
  assert.doesNotMatch(page,/1,550|1550|USD|po-a|journal-|statement|transfer|destination|original|approval|adjustment/)
  assert.equal(await render(),page)
  assert.deepEqual([resolutions,reads],[2,4])
  const direct={db:local(a.x).db,dealId:'deal',supplierRecords}
  assert.equal(renderToStaticMarkup(await SettlementCheck(direct)),page)
  const before=reads
  for(const source of [
    {resolveSupplier:()=>null},
    {resolveSupplier:async()=>{throw Error('withdrawn')}},
    {supplierRecords,resolveSupplier:()=>{resolutions++;return supplierRecords}},
  ]){
    const missing=renderToStaticMarkup(await SettlementCheck({db:local(a.x).db,dealId:'deal',...source}))
    assert.match(missing,/工場への支払い・仕訳　未確認/)
    assert.match(missing,/顧客の差引入金記録 1,394円/)
  }
  assert.deepEqual([resolutions,reads],[2,before])
  owners.set('po-b',{...b,closing:null})
  const partial=await render()
  assert.match(partial,/工場への支払い・仕訳　1件照合済み（訂正反映 1件）　未確認 1件/)
  assert.match(partial,/顧客の差引入金記録 1,394円/)
  owners.set('po-b',b)
  const revoked=await render(a.x,p=>{if(p.table==='summary'&&p.read===2)a.controller.abort()})
  assert.equal(a.controller.signal.aborted,true)
  assert.match(revoked,/工場への支払い・仕訳　未確認/)
  assert.doesNotMatch(revoked,/照合済み|訂正反映/)
})

test('案件原価 | 売上側の計上と別原本の税抜原価を発注別に照合。支払・旧訂正・別案件は代用不可',async t=>{
  const a=supplierSources('a'),b=supplierSources('b'),before=structuredClone(a.x)
  const db=local(a.x).db,period={from:'2026-12-01',through:today}
  const key={directorId:'staff',ref,period,invoiceRevision:'rev',saleRevision:5}
  const statement={...key,revision:8,ownerId:'sales',operationRevision:1,invalidated:new AbortController().signal,
    lines:[{...lines[0],returnedNetJpy:100,bookedJpy:900,costJpy:650},
      {...lines[1],returnedNetJpy:0,bookedJpy:1533,costJpy:975}]}
  // Independent synthetic books. Each bank debit is 1550. Neither the bank
  // amounts nor the 1490 carrying values are the recognized cost of sales.
  const costs:PostedCosts={...key,companyId:'issuer',officeId:'office',statementRevision:8,
    complete:true,kind:'cost-of-sales',currency:'JPY',tax:'excluded',invalidated:new AbortController().signal,
    lines:[{orderId:'po-b',quoteId:'b',invoiceId:'bill-b',invoiceVersion:2,invoiceDigest:'b'.repeat(64),
      settlementId:'journal-2-b',journalId:'cost-b',revision:3,status:'posted',postedOn:'2026-12-29',netJpy:975},
    {orderId:'po-a',quoteId:'a',invoiceId:'bill',invoiceVersion:2,invoiceDigest:'a'.repeat(64),
      settlementId:'journal-2',journalId:'cost-a',revision:1,status:'posted',postedOn:'2026-12-30',netJpy:650}]}
  const [originalB,originalA]=structuredClone(costs.lines)
  const publications={...key,companyId:'issuer',officeId:'office',statementRevision:8,
    complete:true,kind:'cost-of-sales',currency:'JPY',tax:'excluded',publisherId:'exercise-office',
    invalidated:new AbortController().signal,versions:[
      {issueId:'a1',replaces:null,status:'issued',line:originalA},
      {issueId:'b1',replaces:null,status:'issued',line:{...originalB,revision:1,journalId:'b-initial',netJpy:null}},
      {issueId:'b2',replaces:'b1',status:'issued',line:{...originalB,revision:2,journalId:'b-updated',netJpy:900}},
      {issueId:'b3',replaces:'b2',status:'issued',line:originalB},
    ]} as const
  const records:CaseCostRecords={supplier:order=>order==='po-a'?a:order==='po-b'?b:null,
    publisher:{id:'exercise-office',originals:async()=>publications},
    sales:{revision:async()=>8,statement:async()=>statement},costs:async()=>costs}
  const checked=createCostCheckedAccounting(db,records)
  const args=[a.actor,'deal',period] as const
  assert.equal(await checked.revision(...args),8)
  const verified=await checked.statement(...args)
  assert.ok(verified&&!verified.invalidated.aborted)
  assert.deepEqual(verified.lines,statement.lines)
  assert.equal('journals' in verified,false)
  const inspect=(current:PostedCosts|null)=>createCostCheckedAccounting(db,{...records,costs:async()=>current}).inspect(...args)
  assert.deepEqual(await inspect(null),{state:'held',need:'costs'})
  const [second,first]=costs.lines
  for(const row of [{...costs,ref:{...ref,dealId:'other'}},
    {...costs,lines:[{...second,quoteId:'a'},{...first,quoteId:'b'}]},
    {...costs,lines:[{...second,netJpy:1550},first]},
    {...costs,lines:[{...second,settlementId:'journal-1-b'},first]}])
    assert.deepEqual(await inspect(row),{state:'held',need:'mismatch'})
  const wrong=createCostCheckedAccounting(db,{...records,supplier:()=>b})
  assert.deepEqual(await wrong.inspect(...args),{state:'held',need:'journals'})
  assert.equal(await checked.statement(a.actor,'other',period),null)
  assert.equal(await checked.statement({...a.actor,actorId:'sales'},'deal',period),null)
  await t.test('O09 | 管理者の1請求と2発注の訂正後原価。未取得の会社保管料は配賦しない',async t=>{
    t.mock.timers.enable({apis:['Date'],now:Date.parse(today+'T12:00:00+09:00')})
    const invoice={...ref,actorId:'staff',companyId:'issuer',agreementRevision:'rev',invoiceId:'doc',approvalId:'quote'}
    let reads=0
    const owners:CurrentCollectionRecords={
      costs:{period,records:{...records,costs:async()=>{reads++;return costs}}},
      calendar:{sample:async()=>({key:invoice,databaseDay:today,observedAt:new Date().toISOString(),
        invalidated:new AbortController().signal})},
      provider:{nowMs:Date.now,payments:async()=>null,approval:async()=>null,inbox:async()=>null,verify:async()=>null},
      bank:{credits:async()=>null},accounting:{journals:async()=>null},
      closing:{approvals:async()=>null,periods:async()=>null,corrections:async()=>null},
      funding:async()=>null,
    }
    for(const role of ['sales','client']){
      const x=structuredClone(a.x)
      x.profiles[0].role=role
      const result=await bindCurrentCaseCollections(local(x).db,owners)('deal')
      assert.equal(result.invoice,null)
      assert.equal('orderCosts' in result,false)
    }
    assert.equal(reads,0)
    const joined=await bindCurrentCaseCollections(db,owners)('deal')
    assert.ok('orderCosts' in joined&&joined.orderCosts)
    assert.deepEqual([joined.invoice?.totalJpy,joined.invoice?.netJpy,joined.payment,joined.finance],
      [2787,1394,null,null])
    assert.deepEqual(joined.orderCosts,{period,currency:'JPY',tax:'excluded',statementRevision:8,lines:[
      {orderId:'po-a',state:'confirmed',costJpy:650},{orderId:'po-b',state:'confirmed',costJpy:975},
    ]})
    assert.equal(reads,2)
    const screen=renderToStaticMarkup(await SettlementCheck({db,dealId:'deal',resolve:()=>owners}))
    assert.equal(reads,4)
    assert.match(screen,/顧客の差引入金記録 1,394円/)
    assert.doesNotMatch(screen,/650|975|po-a|journal|保管/)
    const missing={...records,sales:{...records.sales,statement:async()=>({...statement,
      lines:statement.lines.map((row,i)=>i===1?{...row,costJpy:null}:row)})}}
    const partial=await bindCurrentCaseCollections(db,{...owners,costs:{period,records:missing}})('deal')
    assert.ok('orderCosts' in partial)
    assert.deepEqual(partial.orderCosts?.lines,[joined.orderCosts.lines[0],{orderId:'po-b',state:'missing',costJpy:null}])
    const stopped=new AbortController()
    const changed={...records,costs:async()=>({...costs,invalidated:stopped.signal})}
    const revoked=await bindCurrentCaseCollections(local(a.x,p=>{
      if(p.table==='summary'&&p.read===2)stopped.abort()
    }).db,{...owners,costs:{period,records:changed}})('deal')
    assert.ok(stopped.signal.aborted&&'orderCosts' in revoked)
    assert.equal(revoked.orderCosts,null)
    assert.deepEqual(revoked.invoice,joined.invoice)
  })
  assert.deepEqual(a.x,before)
  b.controller.abort()
  assert.equal(verified.invalidated.aborted,true)
})

test('案件仕入 | 同額の別発注の原本や失効した訂正は使用せず、一部だけの件数を確定しない',async()=>{
  const a=supplierSources('a'),b=supplierSources('b'),{db}=local(a.x)
  const read=(second:SupplierRecords)=>readSupplierAccounting(db,'deal',today,id=>id==='po-a'?a:second)
  const swapped=await read(a)
  assert.equal(swapped.activeCount,null)
  assert.equal(swapped.orders?.[1].settlement,null)
  assert.equal(swapped.orders?.[1].invoice,null)
  for(const corrections of [undefined,a.closing.corrections]){
    const missing=await read({...b,closing:{...b.closing,corrections}})
    assert.equal(missing.activeCount,null)
    assert.equal(missing.orders?.[0].activeCount,1)
    assert.equal(missing.orders?.[1].journals,null)
    assert.equal(missing.orders?.[1].settlement?.bank?.debitedJpy,1550)
  }
  const mismatch=await read({...b,settlement:{...b.settlement,bank:async(key,request)=>{
    const entry=await b.settlement.bank(key,request)
    return entry&&{...entry,debit:{...entry.debit,changeJpy:-1549}}
  }}})
  assert.equal(mismatch.activeCount,null)
  assert.equal(mismatch.orders?.[1].settlement?.bank,null)
  assert.equal(mismatch.orders?.[1].journals,null)
  for(const repeat of ['statement','journal','correction'] as const){
    const conflict=await read(supplierSources('b',repeat))
    assert.equal(conflict.state,'held')
    assert.equal(conflict.activeCount,null)
    assert.equal(conflict.orders,null)
  }
  const revoked=await read({...b,settlement:{...b.settlement,file:async key=>{
    a.controller.abort()
    return b.settlement.file(key)
  }}})
  assert.equal(revoked.activeCount,null)
  assert.equal(revoked.orders?.[0].settlement,null)
  assert.equal(revoked.orders?.[1].activeCount,1)
})

test('案件仕入 | 別担当や営業からは原本を読まず、読取途中の交替では両方を伏せる',async()=>{
  const a=supplierSources('a'),b=supplierSources('b')
  for(const change of [(x:Tables)=>x.profiles[0].role='sales',(x:Tables)=>x.deals[0].sales_user_id='other']){
    const x=structuredClone(a.x)
    change(x)
    let consulted=false
    const denied=await readSupplierAccounting(local(x).db,'deal',today,()=>{consulted=true;return a})
    assert.equal(consulted,false)
    assert.equal(denied.orders,null)
    assert.equal(denied.activeCount,null)
  }
  const changed=await readSupplierAccounting(local(a.x).db,'deal',today,id=>{
    if(id==='po-a')return a
    a.x.deals[0].sales_user_id='other'
    return b
  })
  assert.equal(changed.state,'held')
  assert.equal(changed.orders,null)
})

test('K05/O07 | 当時の本人任命と照会時の撤回を別に検証。過去の出金・工場受取と訂正は維持',async()=>{
  const a=supplierSources('a'),b=supplierSources('b')
  const {db}=local(a.x)
  const {approval,selected,policy}=a
  const appointmentLinks=['first','second'].map(name=>({approvalId:'sign-'+name,
    appointmentId:'appointment-'+name,appointmentRevision:3}))
  const edition={decisionId:'decision-a',decisionRevision:6,appointments:appointmentLinks}
  const at=policy.nowMs,checkedMs=Date.parse(today+'T12:00:00+09:00')
  const appointments=['first','second'].map(name=>({approvalId:'sign-'+name,actor:{actorId:name,role:'admin' as const},
    appointmentId:'appointment-'+name,appointmentRevision:3,kind:'supplier-settlement' as const,direct:true as const,
    fromMs:at-1000,untilMs:checkedMs+1,withdrawnMs:null as number|null}))
  const stop=new AbortController()
  const source={decisionId:'decision-a',decisionRevision:6,operator:{actorId:'operator',role:'admin' as const},
    requestId:'transfer',policyRevision:4,termsVersion:2,accountRevision:5,asOf:today,checkedMs,
    complete:true as const,invalidated:stop.signal,appointments}
  let reads=0
  const settlement:PurchaseSettlementReader={...a.settlement,
    decision:async key=>({key,...approval,edition,invalidated:a.invalidated}),
    async authority(key,id,day){
      assert.deepEqual([key.actorId,key.orderId,id,day],['staff','po-a','transfer',today])
      reads++
      return {key,...source}
    }}
  const direct=(changes:Partial<PurchaseSettlementReader>={})=>
    readPurchaseSettlement(db,selected,today,{...settlement,...changes})
  const unknown={atDecision:'held',asOf:'held'}
  const missing=await direct({authority:undefined})
  assert.deepEqual(missing.authority,unknown)
  assert.equal(missing.review?.bank?.debitedJpy,1550)
  assert.deepEqual((await direct({decision:a.settlement.decision})).authority,unknown)
  assert.equal(reads,0)
  const verified=await readCaseAccounting(db,selected,today,{...a.reader,settlement})
  assert.ok('authority' in verified)
  assert.deepEqual(verified.authority,{atDecision:'matched',asOf:'matched'})
  assert.equal(verified.canPay||verified.canPost||verified.canRetry,false)
  assert.doesNotMatch(JSON.stringify(verified.authority),/decision-a|sign-|actorId|operator|appointment/)
  for(const change of [{decisionRevision:5},{operator:{...a.actor}},{policyRevision:3},
    {appointments:[appointments[0],appointments[0]]},
    ...[{appointmentRevision:4},{actor:a.actor},{direct:false},{withdrawnMs:at},{fromMs:at}].map(values=>
      ({appointments:[{...appointments[0],...values},appointments[1]]}))]){
    const result=await direct({authority:async key=>({key,...source,...change})})
    assert.deepEqual(result.authority,unknown)
    assert.deepEqual(result.review,missing.review)
  }
  appointments[1].untilMs=checkedMs
  assert.deepEqual((await direct()).authority,{atDecision:'matched',asOf:'expired'})
  appointments[1].untilMs++
  appointments[0].withdrawnMs=at+1
  const withdrawn=await readCaseAccounting(db,selected,today,{...a.reader,settlement})
  assert.ok('authority' in withdrawn)
  assert.deepEqual(withdrawn.authority,{atDecision:'matched',asOf:'withdrawn'})
  assert.deepEqual(withdrawn.settlement,verified.settlement)
  assert.deepEqual(withdrawn.journals,verified.journals)
  const joined=await readSupplierAccounting(db,'deal',today,id=>id==='po-a'?{...a,settlement}:
    {...b,settlement:{...b.settlement,file:async key=>{stop.abort();return b.settlement.file(key)}}})
  assert.deepEqual(joined.orders?.[0].authority,unknown)
  assert.deepEqual(joined.orders?.[0].settlement,verified.settlement)
  assert.equal(joined.activeCount,2)
  const previous=reads
  a.x.profiles[0].role='sales'
  assert.equal((await direct()).purchase,null)
  assert.equal(reads,previous)
})

test('仕入照会 | 同工場同額2発注、承認原本・受付・出金・着金と締め後の訂正を同じ管理者が照合',async()=>{
  const {x,selected,settlement,closing,reader,actor,officeId,invalidated,entries,versions,
    correction,periods,debit,mapping,fact,proof,approval,policy,approvals}=supplierSources('a')
  const {db}=local(x),before=structuredClone(x)
  const open=(changes:Partial<PurchaseSettlementReader>={},target=selected)=>
    readCaseAccounting(db,target,today,{...reader,settlement:{...settlement,...changes}})
  const a=await open()
  assert.equal(a.state,'read',a.next??'')
  assert.deepEqual(a.settlement,{invoiceVersion:2,accountRevision:5,policyRevision:4,termsVersion:2,
    approvals:2,requiredApprovals:2,approvedOn:'2026-12-19',outlayJpy:1555,maxOutlayJpy:2000,state:'reconciled',
    bank:{debitedOn:'2026-12-20',debitedJpy:1550},receivedOn:'2026-12-21'})
  assert.equal(a.activeCount,1)
  assert.equal(a.journals?.[0].originalExternalId,'journal-1')
  assert.equal(a.journals?.[0].currentExternalId,'journal-2')
  assert.equal(a.journals?.[0].versions[1].afterClose,true)
  assert.deepEqual(a.journals?.[0].versions.map(v=>v.correctionId),[null,'adjustment-1'])
  const trace=(corrections:ClosingRecords['corrections'])=>readCaseAccounting(db,selected,today,
    {settlement,approvals:createJournalApprovals({...closing,corrections})})
  const withdrawn=new AbortController()
  withdrawn.abort()
  const changes=(...items:JournalCorrection[]):NonNullable<ClosingRecords['corrections']>=>
    async(key,asOf)=>({key,asOf,officeId,invalidated,complete:true,corrections:items})
  const invalid:ClosingRecords['corrections'][]=[
    undefined,changes(),changes(correction,correction),changes({...correction,status:'withdrawn'}),
    changes({...correction,coverage:'partial'}),changes({...correction,bankVersion:1}),
    changes({...correction,before:{...correction.before,approvalId:'other'}}),
    changes({...correction,after:{...correction.after,source:{...correction.after.source,settledJpy:1499}}}),
    async(key,asOf)=>({key:{...key,orderId:'po-b'},asOf,officeId,invalidated,complete:true,corrections:[correction]}),
    async(key,asOf)=>({key,asOf,officeId,invalidated:withdrawn.signal,complete:true,corrections:[correction]}),
  ]
  for(const source of invalid){
    const failed=await trace(source)
    assert.equal(failed.state,'held')
    assert.equal(failed.settlement?.bank?.debitedJpy,1550)
    assert.equal(failed.journals,null)
    assert.equal(failed.activeCount,null)
  }
  entries.push(entries[1])
  assert.equal((await open()).journals,null)
  entries.pop()
  assert.deepEqual(await open(),a)
  // An approved full cancellation closes the journal only. It cannot
  // reverse the independently observed debit or the factory's receipt.
  const originalHead=debit.book!,last=versions[1]
  const cancelled={...last.source,action:'cancel' as const}
  const cancellation=accountingReview(actor,cancelled,mapping,mockAccounting(officeId,[entries[0]]),[])
  assert.equal(cancellation.state,'draft')
  versions[1]={...last,source:cancelled}
  const replaced=[entries[0],{...cancellation.candidate,externalId:last.externalId}]
  const cancelledDebit={...debit,book:{...originalHead,source:cancelled,entries:replaced,prior:[]}}
  const reverse=(coverage:JournalCorrection['coverage'])=>readCaseAccounting(db,selected,today,{
    settlement:{...settlement,bank:async key=>({key,invalidated,officeId,debit:cancelledDebit})},
    approvals:createJournalApprovals({...closing,corrections:changes({...correction,coverage,after:versions[1]})}),
  })
  assert.equal((await reverse('partial')).journals,null)
  const reversed=await reverse('whole')
  assert.equal(reversed.journals?.[0].state,'cancelled')
  assert.equal(reversed.journals?.[0].currentExternalId,null)
  assert.equal(reversed.activeCount,0)
  assert.deepEqual(reversed.settlement,a.settlement)
  versions[1]=last
  periods[1].closedThrough='2026-12-19'
  const different=await open()
  assert.equal(different.journals,null)
  assert.equal(different.settlement?.bank?.debitedJpy,1550)
  periods[1].closedThrough='2026-12-25'
  assert.deepEqual(await open(),a)
  assert.equal(a.canPay||a.canPost||a.canRetry||a.canIssue,false)
  const noApproval=await readCaseAccounting(db,selected,today,{settlement,approvals:async()=>null})
  assert.equal(noApproval.state,'held')
  assert.equal(noApproval.settlement?.bank?.debitedJpy,1550)
  assert.equal(noApproval.journals,null)
  for(const state of ['accepted','unknown','settled'] as const){
    const stage={...fact,state}
    const view=await open({lookup:async key=>({key,invalidated,current:stage,notices:[stage],previous:null,receipt:null})})
    assert.equal(view.state,'held')
    assert.equal(view.settlement?.state,state==='unknown'?'review':state==='settled'?'awaiting-receipt':'accepted')
    assert.equal(view.settlement?.bank?.debitedJpy,state==='settled'?1550:undefined)
    assert.equal(view.settlement?.receivedOn,null)
    assert.equal(view.canRetry||view.canPay||view.canPost,false)
    assert.equal(view.journals,null)
  }
  for(const check of [
    open({}, {id:'deal',order:'po-b'}),
    open({decision:undefined}),
    open({decision:async key=>({key,invalidated,...approval,status:'withdrawn'})}),
    open({decision:async key=>({key,invalidated,...approval,accountRevision:4})}),
    open({lookup:async key=>({key,invalidated,current:fact,notices:[fact],previous:null,
      receipt:{...proof,recipientReceiptId:'ack-b'}})}),
  ]){
    const view=await check
    assert.equal(view.state,'held')
    assert.equal(view.settlement,null)
    assert.equal(view.journals,null)
    assert.equal(view.canRetry||view.canPay,false)
  }
  assert.deepEqual(x,before)
  const direct=()=>readPurchaseSettlement(db,selected,today,settlement)
  assert.equal((await direct()).state,'read')
  for(const p of [policy,approval.policy])Object.assign(p,{remainingDailyJpy:1554})
  assert.equal((await direct()).review,null)
  for(const p of [policy,approval.policy])Object.assign(p,{remainingDailyJpy:2100})
  approval.approvals.pop()
  approvals.pop()
  assert.equal((await direct()).review,null)
  x.profiles[0].role='sales'
  assert.equal((await direct()).purchase,null)
  let called=false
  const denied=await trace(async()=>{called=true;return null})
  assert.equal(called,false)
  assert.equal(denied.settlement,null)
  assert.equal(denied.journals,null)
})
