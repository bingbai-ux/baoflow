import assert from 'node:assert/strict'
import test from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayInJapan } from '../src/lib/process/stages'
import { bindOpenInstalmentBalance, readCustomerReceipts, readOpenInstalmentBase } from '../src/lib/finance/customer-receipts'
import { buyer, order100, sales } from './fixtures/standard-cup'

const {dealId,clientId,agreementId,seq}=order100
const ref={dealId,clientId,agreementId,seq}
const today='2027-01-07',paid='2027-01-03',received='2027-01-05'
const terms={...order100.invoice.payment_conditions,total_jpy:'2787',rounding:'half_upfront_ceil_yen'}
const line=()=>({quote_id:'q1',variant_id:'cup1',quantity:'100',quantity_unit:'個',
  unit_jpy:'25.3300',net:'2533.00',gross:'2787'})
const packet={deal_id:dealId,client_id:clientId,status:'active',agreement:agreementId,revision:'D1',
  subtotal:'2533',tax:'254',total:'2787',issuer:'issuer',terms,reprices:null,carry:null,reissue:null,
  origin:null as null|string[],replaces:null as null|string}
const receipt={id:'r1',report_id:'p1',packet_id:'inv',amount_jpy:300,received_on:received}
const report={id:'p1',packet_id:'inv',amount_jpy:1394,paid_on:paid,status:'confirmed'}
function example(){
  return structuredClone({
    profiles:[{id:sales.actorId,role:'sales'}],
    deals:[{id:dealId,client_id:clientId,sales_user_id:String(sales.actorId),archived_at:null as string|null}],
    order_agreements:[{id:agreementId,deal_id:dealId,seq,status:'agreed',settlement:'portal',revision:'D1',
      issuer:'issuer',subtotal:2533,total:2787,tax:254,rate:10,terms,
      lines:[{quote_id:'q1',quantity:100,quantity_unit:'個',price_revision:'rev1',unit_jpy:25.33,net_jpy:2533}]}],
    client_document_packets:[
      {...packet,id:'q',lines:[line()],document_type:'quotation',approval_packet_id:null},
      {...packet,id:'inv',lines:[line()],document_type:'invoice',approval_packet_id:'q'},
    ],
    client_payment_reports:[report,{...report,id:'p2',amount_jpy:1393,status:'pending'},
      {...report,id:'p3',status:'rejected'}],
    client_payment_receipts:[receipt,{...receipt,id:'r2',amount_jpy:1094},
      {...receipt,id:'r3',report_id:'p2',amount_jpy:200,received_on:today}],
    summary:[
      {packet_id:'q',document_type:'quotation',status:'active',decision:'approved',current_price:true},
      {packet_id:'inv',document_type:'invoice',status:'active',current_price:true,
        payment_totals:{gross_jpy:'1594',refund_jpy:'200',net_jpy:'1394'}},
    ],
  })
}
type Input=ReturnType<typeof example>
type Hook=(source:Input,table:string,n:number)=>void

function connect(source:Input,change?:Hook,fail?:string){
  const counts=new Map<string,number>()
  const output=(table:keyof Input)=>{
    const n=1+(counts.get(table)??0)
    counts.set(table,n)
    change?.(source,table,n)
    return structuredClone(source[table])
  }
  const fields:string[]=[]
  const db={
    auth:{getUser:async()=>({data:{user:{id:sales.actorId}},error:null})},
    rpc(name:string,args:unknown){
      assert.equal(name,'staff_client_finance_summary')
      assert.deepEqual(args,{p_deal_id:dealId})
      return {data:output('summary'),error:fail==='summary'?{message:'private'}:null}
    },
    from(table:keyof Input){
      let start=0,end=0
      const page=()=>{
        const rows=output(table)
        return {data:rows.slice(start,end+1),count:fail==='count'?null:rows.length,error:table===fail?{message:'private'}:null}
      }
      const query={
        select(value:string){fields.push(value);return query},
        eq(){return query},in(){return query},order(){return query},
        range(a:number,b:number){start=a;end=b;return query},
        returns:page,
        then(resolve:(v:unknown)=>void){resolve(page())},
        single(){const rows=output(table);return {data:rows.length===1?rows[0]:null,error:null}},
      }
      return query
    },
  } as unknown as SupabaseClient
  return {db,counts,fields}
}
const read=(rows:Input,hook?:Hook,fail?:string)=>readCustomerReceipts(connect(rows,hook,fail).db,ref,today)
test('current customer payment reports, partial deposits and the cross-author refund stay distinct',async()=>{
  const input=example(),before=structuredClone(input),{db,counts,fields}=connect(input)
  const result=await readCustomerReceipts(db,ref,today)
  assert.deepEqual(result,{state:'read',currency:'JPY',invoiceJpy:2787,receivedJpy:1594,
    recordedRefundJpy:200,netReceivedJpy:1394,invoiceDifferenceJpy:1393,reports:[
      {paidOn:paid,reportedJpy:1394,status:'confirmed',receipts:[
        {receivedOn:received,amountJpy:300},{receivedOn:received,amountJpy:1094}]},
      {paidOn:paid,reportedJpy:1393,status:'pending',receipts:[{receivedOn:today,amountJpy:200}]},
      {paidOn:paid,reportedJpy:1394,status:'rejected',receipts:[]},
    ]})
  assert.ok(fields.length && fields.every(f=>!/(reference|bank|note|\*)/.test(f)))
  for(const key of Object.keys(input))assert.equal(counts.get(key),2,key)
  assert.deepEqual(input,before)
})

test('the two empty source tables and explicit zero totals are distinct from a missing statement',async()=>{
  const x=example()
  x.client_payment_reports=[]
  x.client_payment_receipts=[]
  const totals=x.summary[1].payment_totals!
  totals.gross_jpy=totals.refund_jpy=totals.net_jpy='0'
  const zero=await read(x)
  assert.ok(zero.state==='read' && zero.netReceivedJpy===0 && zero.invoiceDifferenceJpy===2787)
  for(const fail of ['count','summary','client_document_packets','client_payment_reports','client_payment_receipts']){
    const result=await read(x,undefined,fail)
    assert.ok(result.state==='held' && !('receivedJpy' in result) && !result.reason.includes('private'))
  }
  delete x.summary[1].payment_totals
  assert.equal((await read(x)).state,'held')
})

test('共有帳票の内訳を合意の税率と照合する。0円の税と1億円の税抜小計も確認',async()=>{
  for(const [subtotal,rate,tax] of [[2533,0,0],[100000000,10,10000000]]){
    const x=example(),a=x.order_agreements[0]
    const total=subtotal+tax
    const conditions={...terms,total_jpy:String(total),upfront_jpy:String(Math.ceil(total/2)),
      shipment_required_jpy:String(Math.ceil(total/2))}
    Object.assign(a,{subtotal,tax,total,rate,terms:conditions})
    Object.assign(a.lines[0],{unit_jpy:subtotal/100,net_jpy:subtotal})
    for(const p of x.client_document_packets){
      Object.assign(p,{subtotal:String(subtotal),tax:String(tax)+'.00',total:String(total),terms:conditions})
      Object.assign(p.lines[0],{unit_jpy:String(subtotal/100),net:String(subtotal),gross:String(total)})
    }
    const result=await read(x)
    assert.equal(result.state,'read')
    assert.equal(result.invoiceJpy,total)
    x.client_document_packets[0].tax=''
    assert.equal((await read(x)).state,'held')
  }
})

test('stop on an unassigned deal, carry-forward, wrong edition, rejected quote, missing or contradictory amount',async()=>{
  const edits:((x:Input)=>void)[]=[
    x=>x.profiles[0].role='client',x=>x.deals[0].sales_user_id='another',
    x=>x.deals[0].archived_at=today,x=>x.order_agreements[0].seq++,
    x=>x.client_document_packets[1].origin=['old'],x=>x.client_document_packets[1].replaces='prior',
    x=>x.client_document_packets[1].approval_packet_id='unrelated',x=>x.client_document_packets[1].issuer='other',
    x=>x.client_document_packets[1].revision='D2',x=>x.client_document_packets[0].total='2788',
    x=>x.client_document_packets[0].terms={...terms,upfront_jpy:'0'},
    x=>x.order_agreements[0].lines[0].quote_id='same-amount',
    x=>x.client_document_packets[0].lines[0].quantity='101',
    x=>x.client_document_packets[1].lines[0].unit_jpy='25.3301',
    x=>x.client_document_packets[1].lines[0].quantity_unit='枚',
    x=>x.client_document_packets[0].lines[0].variant_id='other',
    x=>x.client_document_packets[1].lines[0].net='2532.99',
    x=>x.client_document_packets[0].lines.push(line()),
    x=>x.client_payment_receipts[0].received_on='2027-01-02',
    x=>{
      x.order_agreements[0].lines[0].unit_jpy=100
      for(const p of x.client_document_packets)p.lines[0].unit_jpy='100.00'
    },
    x=>x.summary[0].decision='revision_requested',x=>x.summary[1].current_price=false,
    x=>x.client_payment_reports[0].status='pending',x=>x.client_payment_reports[1].status='confirmed',
    x=>x.client_payment_receipts[0].report_id='unknown',x=>x.client_payment_receipts[0].packet_id='other',
    x=>x.client_payment_receipts[2].received_on='2027-01-08',x=>x.client_payment_receipts[2].amount_jpy=-1,
    x=>x.client_payment_receipts[2].id='r1',x=>x.client_payment_receipts.pop(),
    x=>x.summary[1].payment_totals!.net_jpy='1393',x=>x.summary[1].payment_totals!.refund_jpy='',
    x=>x.summary[1].payment_totals!.net_jpy='9007199254740993',x=>x.summary.push(x.summary[1]),
  ]
  for(const [n,edit] of edits.entries()){
    const input=example()
    edit(input)
    assert.equal((await read(input)).state,'held','case '+n)
  }
})

test('read every page and recheck the assigned staff, refund and declarations even at an equal gross amount',async()=>{
  const x=example()
  x.client_payment_reports.push(...Array.from({length:201},(_,i)=>({...report,id:'rest'+i,status:'pending'})))
  const {db,counts}=connect(x)
  const result=await readCustomerReceipts(db,ref,today)
  assert.ok(result.state==='read' && result.reports.length===204)
  assert.equal(counts.get('client_payment_reports'),4)
  for(const key of ['deals','client_payment_reports','client_payment_receipts','summary']){
    const r=await read(example(),(data,table,n)=>{
      if(n!==2||key!==table)return
      if(table==='deals')data.deals[0].sales_user_id='changed'
      if(table==='client_payment_reports')data.client_payment_reports[0].paid_on=received
      if(table==='client_payment_receipts')data.client_payment_receipts[0].received_on=today
      if(table==='summary')Object.assign(data.summary[1].payment_totals!,{refund_jpy:'201',net_jpy:'1393'})
    })
    assert.equal(r.state,'held',key)
  }
  assert.equal((await read(x,(data,t,n)=>{
    if(t==='client_payment_reports'&&n===2)data.client_payment_reports.pop()
  })).state,'held')
})

// Use the existing authenticated staff projection. No synthetic bank details
// or observations are delegated to the buyer.
test('C07 担当者が同じ請求の未収を確認し、別会社・旧残高版・入金申告と撤回を保留',async()=>{
  const rows=example()
  rows.client_payment_reports=[]
  rows.client_payment_receipts=[]
  rows.summary[1].payment_totals={gross_jpy:'0',refund_jpy:'0',net_jpy:'0'}
  const [signed]=rows.order_agreements[0].lines
  const {db}=connect(Object.assign(rows,{
    deal_quotes:[{id:'q1',deal_id:dealId,status:'approved',variant_id:'cup1',spec_revision:'cup',price_revision:'rev1',
      quantity:100,quantity_unit:'個',selling_price_jpy:'25.33',total_billing_jpy:'2533',total_billing_tax_jpy:'2787'}],
    deal_product_variants:[{id:'cup1',product_id:'cup',spec_revision:'cup',quantity_unit:'個'}],
    price_offers:[{id:'offer',deal_id:dealId,status:'approved',round:1,offeredRound:1,choices:['q1'],revision:'D1',
      rate:10,items:[{product_id:'cup',options:[{...signed,spec_revision:'cup',tax_jpy:2787}]}]}],
  }))
  const asOf=todayInJapan(),record=await readOpenInstalmentBase(db,dealId,asOf)
  assert.ok(record.state==='read'&&record.openJpy===2787)
  const live=new AbortController()
  const profile={id:buyer.actorId,role:'client',client_id:String(clientId)}
  const client={auth:{getUser:async()=>({data:{user:{id:buyer.actorId}},error:null})},
    from(){return {select(){return this},eq(){return this},single:async()=>({data:profile,error:null})}}} as unknown as SupabaseClient
  const original={owner:buyer,record,asOf,balanceRevision:5,invalidated:live.signal}
  let calls=0
  const issuer={current:async()=>{calls++;return original}}
  const key={...ref,actorId:sales.actorId,companyId:'issuer',invoiceId:'inv',agreementRevision:'D1',approvalId:'q'}
  const sample=()=>({key,databaseDay:asOf,observedAt:new Date().toISOString(),invalidated:new AbortController().signal})
  const observed:unknown[]=[]
  const calendar={async sample(request:unknown){observed.push(request);return sample()}}
  const read=bindOpenInstalmentBalance(client,db,issuer,calendar)
  assert.equal(await read({...buyer,clientId:'other'},dealId),null)
  assert.equal(await bindOpenInstalmentBalance(client,db,issuer)(buyer,dealId),null)
  assert.deepEqual([calls,observed],[0,[]])
  const value=await read(buyer,dealId)
  assert.ok(value&&value.balanceRevision===5)
  assert.deepEqual(value.record,record)
  assert.equal(value.invalidated.aborted,false)
  assert.deepEqual(observed,[key,key])
  const wrong=bindOpenInstalmentBalance(client,db,issuer,{sample:async()=>({...sample(),key:{...key,invoiceId:'other'}})})
  assert.equal(await wrong(buyer,dealId),null)
  for(const change of ['day','revoked','first','last']){
    let reads=0
    const stop=new AbortController()
    const retry=bindOpenInstalmentBalance(client,db,issuer,{async sample(){
      if(++reads===1)return change==='last'?sample():{...sample(),invalidated:stop.signal}
      if(change==='day')return {...sample(),databaseDay:'2000-01-01'}
      if(change==='revoked')stop.abort()
      return change==='last'?{...sample(),invalidated:stop.signal}:sample()
    }})
    const latest=await retry(buyer,dealId)
    assert.equal(reads,2)
    if(change==='first'||change==='last'){
      assert.equal(latest?.invalidated.aborted,false)
      stop.abort()
      assert.equal(latest?.invalidated.aborted,true)
    }else assert.equal(latest,null)
  }
  const before=calls
  const amended=bindOpenInstalmentBalance(client,db,{current:async()=>{
    return ++calls===before+1?original:{...original,balanceRevision:6}
  }},calendar)
  assert.equal(await amended(buyer,dealId),null)
  rows.client_payment_reports.push({...report,status:'pending'})
  assert.equal(await read(buyer,dealId),null)
  live.abort()
  assert.equal(value.invalidated.aborted,true)
  assert.equal(await read(buyer,dealId),null)
})
