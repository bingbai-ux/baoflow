import assert from 'node:assert/strict'
import test from 'node:test'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OrderCostTarget } from '../src/lib/contracts/order-cost'
import { accountingReview, mockAccounting, type JournalApproval, type JournalReceipt } from '../src/lib/finance/accounting'
import type { SupplierRecords } from '../src/lib/finance/case-accounting'
import { createCostCheckedAccounting, publishedOrderCosts, publishedCostAccess, type CostAccessOriginals,
  type CostPublications, type CaseCostRecords, type CostOriginals, type PostedCosts } from '../src/lib/finance/case-cost'
import { checkedSettlementIntent, settlementBinding } from '../src/lib/finance/settlement'
import { reviewTransfer, type TransferDraft, type TreasuryPolicy } from '../src/lib/finance/treasury'

const actor={role:'admin',actorId:'director'} as const
const ref={clientId:'buyer',dealId:'case',agreementId:'signed',seq:2}
const period={from:'2026-12-01',through:'2026-12-31'}
const terms={mode:'full_prepaid',balance_due:'before_shipment',upfront_jpy:'2200',
  shipment_required_jpy:'2200',total_jpy:'2200',rounding:'half_upfront_ceil_yen'}
const stamp='2026-12-10T00:00:00Z'
const orders=['a','b'].map(quoteId=>({quoteId,orderId:'po-'+quoteId,priceRevision:'price-'+quoteId}))
const target:OrderCostTarget={ref,period,invoiceRevision:'agreed',statementRevision:3,orders}
const lines=orders.map(o=>({quote_id:o.quoteId,price_revision:o.priceRevision,quantity:100,quantity_unit:'個',
  unit_jpy:10,net_jpy:1000}))

// Memory-only projection of the columns selected from #9. Both purchases
// have the same customer price, factory, quantities and supplier payments.
function local(){
  const deal={id:'case',client_id:'buyer',sales_user_id:'director',archived_at:null}
  const tables:Record<string,Record<string,unknown>[]>={
    profiles:[{id:'director',role:'admin'}],deals:[deal],
    order_agreements:[{id:'signed',deal_id:'case',seq:2,status:'agreed',settlement:'portal',revision:'agreed',
      issuer:'company',subtotal:2000,tax:200,rate:10,total:2200,terms,lines}],
    client_document_packets:['quotation','invoice'].map((kind,i)=>({id:kind,document_type:kind,status:'active',
      client_id:'buyer',deal_id:'case',agreement:'signed',revision:'agreed',issuer:'company',approval_packet_id:i?'quotation':null,
      subtotal:'2000',tax:'200',total:'2200',terms,replaces:null,reprices:null,carry:null,reissue:null,origin:null,
      lines:orders.map(o=>({quote_id:o.quoteId,variant_id:'v-'+o.quoteId,quantity:'100',quantity_unit:'個',unit_jpy:'10',net:'1000'}))})),
    client_document_responses:[{packet_id:'quotation',decision:'approved'}],
    factories:[{id:'factory',updated_at:stamp}],
    factory_purchase_orders:orders.map(o=>({id:o.orderId,deal_id:'case',source_quote_id:o.quoteId,factory_id:'factory',
      status:'ordered',quantity:100,unit_price_usd:'0.1',revision:'agreed',variant:'v-'+o.quoteId,spec:o.quoteId,
      units:'個',frozenQuantity:100,frozenPrice:'0.1'})),
    factory_terms_agreements:orders.map(o=>({id:o.orderId,order_id:o.orderId,terms_id:'terms-'+o.quoteId})),
    factory_final_terms:orders.map(o=>({id:'terms-'+o.quoteId,order_id:o.orderId,version:1,total_usd:'10',
      payment_mode:'full_prepaid',upfront_usd:'10',balance_due:'before_shipment',factory:'factory',source:'factories.bank_info',stamp})),
    factory_transfer_reports:orders.map(o=>({id:'sent-'+o.quoteId,order_id:o.orderId,terms_id:'terms-'+o.quoteId,
      amount_usd:'10',sent_on:'2026-12-20'})),
    factory_bank_acknowledgments:orders.map(o=>({id:'ack-'+o.quoteId,order_id:o.orderId,report_id:'sent-'+o.quoteId,
      amount_usd:'10',received_on:'2026-12-21'})),
    deal_quotes:orders.map(o=>({id:o.quoteId,deal_id:'case',status:'approved',factory_id:'factory',variant_id:'v-'+o.quoteId,
      price_revision:o.priceRevision,spec_revision:o.quoteId,quantity:100,quantity_unit:'個',factory_unit_price_usd:'0.1',
      selling_price_jpy:'10',total_billing_jpy:'1000',total_billing_tax_jpy:'1100'})),
    deal_product_variants:orders.map(o=>({id:'v-'+o.quoteId,product_id:o.quoteId,spec_revision:o.quoteId,quantity_unit:'個'})),
    price_offers:[{id:'offer',deal_id:'case',status:'approved',round:1,offeredRound:1,rate:10,choices:['a','b'],
      revision:'agreed',items:lines.map(l=>({product_id:l.quote_id,options:[{...l,spec_revision:l.quote_id,tax_jpy:1100}]}))}],
  }
  const db={auth:{getUser:async()=>({data:{user:{id:'director'}},error:null})},from(name:string){
    let rows=tables[name]
    return {select(){return this},order(){return this},range(){return this},
      eq(k:string,v:string){rows=rows.filter(r=>r[k]===v);return this},
      in(k:string,values:unknown[]){rows=rows.filter(r=>values.includes(r[k]));return this},
      async single(){return {data:rows.length===1?structuredClone(rows[0]):null,error:null}},
      async returns(){return {data:structuredClone(rows),count:rows.length,error:null}}}
  }} as unknown as SupabaseClient
  return {db,deal,tables}
}

// Reconstruct the two independently approved supplier accounting versions.
// The old and corrected postings concern one payment, not two items of cost.
function supplier(side:string,invalidated:AbortSignal):SupplierRecords{
  const companyId='company',supplierId='factory',accountId='account',fundingId='fund',officeId='office'
  const requestId='transfer-'+side,invoiceId='bill-'+side,statementId='debit-'+side
  const total={minor:1000,currency:'USD'} as const,nowMs=Date.parse('2026-12-19T01:00:00Z')
  const policy:TreasuryPolicy={companyId,supplierId,accountId,fundingId,routeId:'route',revision:4,
    independentlyVerified:true,accountChanged:true,stopped:false,remainingDailyJpy:2100,fundsJpy:5000,
    maxOutlayJpy:2000,dualFromJpy:1900,allowedApprovers:['first','second'],nowMs}
  const order={...ref,source:'record',status:'agreed',currency:'JPY',offerId:'offer',round:1,
    invoice:{subtotal_jpy:2000,tax_jpy:200,tax_rate:10,total_jpy:2200,payment_conditions:terms}} as const
  const line={orderId:'po-'+side,dealId:'case',payableId:'debt-'+side,revision:1,minor:1000,units:100,unit:'個'}
  const draft:TransferDraft={requestId,bill:{companyId,supplierId,accountId,invoiceId,creatorId:'creator',version:1,
    total,lines:[line],originalId:'document-'+side,digest:side.repeat(64),receivedOn:'2026-12-18'},
    quote:{kind:'overseas',routeId:'route',quoteId:'fx',destination:total,quotedMs:nowMs-100,expiresMs:nowMs+100,
      principalJpy:1500,feeJpy:40,intermediaryJpy:10,recipientJpy:0,fixedAllocationJpy:5,midpointJpy:1490,arrivalOn:'2026-12-23'},
    payables:[{companyId,units:100,unit:'個',termsId:'terms-'+side,match:{kind:'deposit',termsApproved:true},
      payable:{...line,invoiceId,supplierId,amount:total,dueOn:'2026-12-25',state:'approved'}}]}
  const {bill,quote,payables}=draft
  const reviewKey=settlementBinding(reviewTransfer(actor,draft,policy).reviewKey,order)
  const approvals=policy.allowedApprovers.map(actorId=>({actor:{...actor,actorId},approvedMs:nowMs-50,
    mfa:true,reviewKey,approvalId:actorId+'-'+side}))
  const intent=checkedSettlementIntent(actor,draft,order,policy,approvals,[])
  const record={bill,quote,intent,order,operatorId:'operator',policyRevision:4,approvals}
  const fact={requestId,companyId,accountId,routeId:'route',amount:total,revision:2,
    verified:true,returnedMinor:0,state:'settled',reference:'paid-'+side} as const
  const receipt={companyId,accountId,fundingId,reviewer:actor,recipientReceiptId:'ack-'+side,statementId,
    bankDebitJpy:1550,received:total,receivedOn:'2026-12-21',reference:fact.reference}
  const entries:JournalReceipt[]=[],versions:JournalApproval[]=[]
  for(const revision of [1,2]){
    const mapping={companyId,officeId,partyId:supplierId,dealId:'case',partner:'p',department:'d',account:'bank',
      project:'project',taxCategory:'tax',bankCompanyId:companyId,closedThrough:revision===1?'2026-11-30':'2026-12-25'}
    const source={companyId,kind:'supplier-settlement',partyId:supplierId,sourceId:requestId,dealId:'case',
      originalId:bill.originalId,bankReference:statementId,amount:total,settledJpy:1500,carryingJpy:1490,feeJpy:50,
      state:'reconciled',revision,action:revision===1?'propose':'correct',replaces:entries.at(-1)?.externalId??null,
      postedOn:revision===1?receipt.receivedOn:'2026-12-26'} as const
    const projected=accountingReview(actor,source,mapping,mockAccounting(officeId,entries),[])
    assert.equal(projected.state,'draft')
    const externalId='journal-'+side+revision
    entries.push({...projected.candidate,externalId})
    versions.push({approvalId:'book-'+side+revision,externalId,status:'approved',source,mapping})
  }
  const {source,mapping}=versions[1]
  const key={...ref,actorId:'director',companyId,orderId:line.orderId,supplierId,termsId:'terms-'+side}
  return {settlement:{
    file:async()=>({key,invalidated,requests:[requestId],record,policy,payables,prior:[],invoiceDigest:bill.digest,
      accountRevision:5,reportId:'sent-'+side}),
    destination:async()=>({key,invalidated,accountId,revision:5,factoryUpdatedAt:stamp,independentlyVerified:true}),
    decision:async()=>({key,invalidated,policy,approvals,operatorId:'operator',factoryUpdatedAt:stamp,
      status:'approved',accountRevision:5,termsVersion:1,requestId,asOf:period.through}),
    lookup:async()=>({key,invalidated,current:fact,notices:[fact],previous:null,receipt}),
    bank:async()=>({key,invalidated,officeId,debit:{...ref,companyId,fundingId,requestId,statementId,providerId:fact.reference,
      version:2,state:'confirmed',currency:'JPY',day:'2026-12-20',changeJpy:-1550,
      book:{source,mapping,entries,prior:entries.map(attempt=>({attempt,result:'unknown'}))}}}),
  },closing:{
    approvals:async(key,asOf)=>({key,asOf,officeId,invalidated,complete:true,statements:[{statementId,bankVersion:2,versions}]}),
    periods:async(key,asOf)=>({key,asOf,officeId,invalidated,complete:true,closedThrough:'2026-12-25',
      atApproval:versions.map(v=>({externalId:v.externalId,closedThrough:v.mapping.closedThrough}))}),
    corrections:async(key,asOf)=>({key,asOf,officeId,invalidated,complete:true,corrections:[{evidenceId:'fix-'+side,
      statementId,bankVersion:2,status:'approved',coverage:'whole',before:versions[0],after:versions[1]}]}),
  }}
}

function example(){
  const {db,deal,tables}=local()
  const sales=new AbortController(),costs=new AbortController(),journals=new AbortController()
  const scope={directorId:'director',ref,period,invoiceRevision:'agreed',saleRevision:1}
  const sale={...scope,ownerId:'sales',revision:3,operationRevision:2,invalidated:sales.signal,
    lines:lines.map((line,i)=>({...line,returnedNetJpy:0,bookedJpy:1000,costJpy:(i?0:700) as number|null}))}
  const postings=orders.map(({orderId,quoteId},i)=>({orderId,quoteId,invoiceId:'bill-'+quoteId,
    invoiceVersion:1,invoiceDigest:quoteId.repeat(64),journalId:'cost-'+quoteId,settlementId:'journal-'+quoteId+'2',
    revision:2,postedOn:'2026-12-28',status:'posted' as const,netJpy:(i?0:700) as number|null}))
  const ledger:PostedCosts={...scope,companyId:'company',officeId:'office',statementRevision:3,kind:'cost-of-sales',
    complete:true,currency:'JPY',tax:'excluded',invalidated:costs.signal,lines:[postings[1],postings[0]]}
  // Independent synthetic retained publications, including the replaced version.
  const publication=new AbortController()
  const history:CostOriginals['versions'][number][]=postings.flatMap((row,i)=>[
    {issueId:row.quoteId+'-1',status:'issued',replaces:null,line:{...row,revision:1,
      journalId:'old-'+row.quoteId,postedOn:'2026-12-27',netJpy:i?null:650}},
    {issueId:row.quoteId+'-2',status:'issued',replaces:row.quoteId+'-1',line:structuredClone(row)},
  ])
  const originals:CostOriginals={...scope,companyId:'company',officeId:'office',statementRevision:3,
    complete:true,kind:'cost-of-sales',currency:'JPY',tax:'excluded',publisherId:'cost-office',
    versions:history,invalidated:publication.signal}
  const sources=new Map(orders.map(o=>[o.orderId,supplier(o.quoteId,journals.signal)]))
  const calls:string[]=[]
  const records:CaseCostRecords={sales:{revision:async()=>sale.revision,statement:async()=>sale},
    publisher:{id:'cost-office',originals:async()=>originals},
    costs:async()=>ledger,supplier:id=>{calls.push(id);return sources.get(id)??null}}
  return {db,checked:createCostCheckedAccounting(db,records),records,deal,tables,sales,costs,journals,sale,postings,calls,
    ledger,history,originals,publication}
}

test('O09/G07 本人に当該発注の訂正後税抜原価のみ。並び順、確定0円、金額の欠測を区別',async()=>{
  const x=example(),{orderCosts}=x.checked
  const read=()=>orderCosts(actor,{...target,orders:[orders[1],orders[0]]})
  const result=await read()
  assert.ok(result&&!result.invalidated.aborted)
  const {invalidated,...view}=result
  assert.deepEqual(view,{directorId:'director',ref,period,invoiceRevision:'agreed',statementRevision:3,
    currency:'JPY',tax:'excluded',lines:[{...orders[0],state:'confirmed',costJpy:700},{...orders[1],state:'confirmed',costJpy:0}]})
  assert.deepEqual(x.calls,['po-a','po-b'])
  x.costs.abort()
  assert.equal(invalidated.aborted,true)
  assert.equal(await read(),null)
  const returned=example()
  returned.sale.lines[0].returnedNetJpy=100
  assert.equal(await returned.checked.orderCosts(actor,target),null)
  returned.sale.lines[0].bookedJpy=900
  assert.deepEqual((await returned.checked.orderCosts(actor,target))?.lines,view.lines)
  for(const source of ['sale','ledger']){
    const y=example()
    if(source==='sale')y.sale.lines[1].costJpy=null
    else{
      y.postings[1].netJpy=null
      Object.assign(y.history[3].line,{netJpy:null})
    }
    const partial=await y.checked.orderCosts(actor,target)
    assert.deepEqual(partial?.lines,[view.lines[0],{...orders[1],state:'missing',costJpy:null}])
    assert.equal(await y.checked.statement(actor,ref.dealId,period),null)
    y.journals.abort()
    assert.equal(partial?.invalidated.aborted,true)
  }
})

test('発注範囲・担当・版違いと訂正前の仕訳は拒否。別人へ仕訳も部分結果も渡さない',async()=>{
  const x=example(),{orderCosts}=x.checked
  for(const user of [{...actor,actorId:'other'},{...actor,role:'sales' as const}])
    assert.equal(await orderCosts(user,target),null)
  assert.deepEqual(x.calls,[])
  const [a,b]=orders
  for(const change of [{ref:{...ref,dealId:'other'}},{ref:{...ref,clientId:'other'}},{invoiceRevision:'old'},
    {statementRevision:2},{orders:[a]},{orders:[a,a]},{orders:[{...a,priceRevision:'old'},b]},
    {orders:[{...a,orderId:b.orderId},{...b,orderId:a.orderId}]}])
    assert.equal(await orderCosts(actor,{...target,...change}),null)
  const result=await orderCosts(actor,target)
  assert.ok(result)
  x.sales.abort()
  x.deal.sales_user_id='other'
  assert.equal(result.invalidated.aborted,true)
  assert.equal(await orderCosts(actor,target),null)
  for(const change of [{settlementId:'journal-a1'},{journalId:'cost-b'},{netJpy:1550}]){
    const y=example()
    Object.assign(y.postings[0],change)
    assert.equal(await y.checked.orderCosts(actor,target),null)
  }
  const crossed=example()
  crossed.tables.factory_purchase_orders[0].source_quote_id='b'
  assert.equal(await crossed.checked.orderCosts(actor,target),null)
  const absent=example()
  absent.records.costs=async()=>null
  assert.equal(await absent.checked.orderCosts(actor,target),null)
  const changed=example()
  const old=await changed.checked.orderCosts(actor,target)
  assert.ok(old)
  const load=changed.records.costs
  changed.records.costs=async(...args)=>{
    const current=await load(...args)
    changed.costs.abort()
    return current
  }
  assert.equal(await changed.checked.orderCosts(actor,target),null)
  assert.equal(old.invalidated.aborted,true)
})

test('担当管理者の2発注 | 同じ合意版の発注取消だけを仕訳未確認と区別し、原価は持ち出さない',async()=>{
  const x=example()
  const inspect=()=>x.checked.inspect(actor,ref.dealId,period)
  const pending={state:'held',need:'journals'}
  const b=x.tables.factory_purchase_orders[1]
  const supplier=x.records.supplier
  x.records.supplier=()=>null
  assert.deepEqual(await inspect(),pending)
  x.records.supplier=supplier
  b.status='cancelled'
  assert.deepEqual(await inspect(),{state:'held',need:'order-cancelled'})
  assert.equal(await x.checked.orderCosts(actor,target),null)
  assert.equal(await x.checked.statement(actor,ref.dealId,period),null)
  b.revision='prior'
  assert.deepEqual(await inspect(),pending)
  b.revision='agreed'
  x.deal.sales_user_id='another'
  assert.deepEqual(await inspect(),{state:'held',need:'assignment'})
})

test('担当管理者の2発注 | 片方の欠測から原価原本を訂正。旧結果は失効し同じ売上版でも再照会できる',async()=>{
  const x=example()
  x.postings[1].netJpy=null
  Object.assign(x.history[3].line,{netJpy:null})
  const inspect=()=>x.checked.orderCosts(actor,target)
  const partial=await inspect()
  assert.deepEqual(partial?.lines,[{...orders[0],state:'confirmed',costJpy:700},{...orders[1],state:'missing',costJpy:null}])
  assert.equal(await x.checked.statement(actor,ref.dealId,period),null)
  x.publication.abort()
  assert.equal(partial?.invalidated.aborted,true)
  assert.equal(await inspect(),null)
  const live=new AbortController()
  const corrected={...x.postings[1],revision:3,journalId:'cost-b3',postedOn:'2026-12-29',netJpy:0}
  const next:CostOriginals={...x.originals,invalidated:live.signal,versions:[
    {issueId:'b-3',replaces:'b-2',status:'issued',line:structuredClone(corrected)},...x.history,
  ]}
  x.records.publisher={id:'cost-office',originals:async()=>next}
  x.records.costs=async()=>({...x.ledger,lines:[corrected,x.postings[0]]})
  const verified=await inspect()
  assert.deepEqual(verified?.lines,[partial?.lines[0],{...orders[1],state:'confirmed',costJpy:0}])
  assert.equal(verified?.invalidated.aborted,false)
  const statement=await x.checked.statement(actor,ref.dealId,period)
  assert.ok(statement&&!statement.invalidated.aborted)
  assert.doesNotMatch(JSON.stringify(verified),/publisher|issueId|journal|office|invoiceDigest|cost-b3/)
  live.abort()
  assert.equal(verified.invalidated.aborted,true)
  assert.equal(statement.invalidated.aborted,true)
  assert.equal(await inspect(),null)
})

test('原価の発行元不明・訂正の欠落や取違え・再読時の差替えでは一部も返さない',async()=>{
  const unavailable=example()
  unavailable.records.publisher=null
  assert.equal(await unavailable.checked.orderCosts(actor,target),null)
  assert.deepEqual(await unavailable.checked.inspect(actor,ref.dealId,period),{state:'held',need:'costs'})
  assert.deepEqual(unavailable.calls,[])
  type Example=ReturnType<typeof example>
  const edits:((x:Example)=>void)[]=[
    x=>x.records.publisher={id:'other',originals:async()=>x.originals},
    x=>x.records.publisher={id:'cost-office',originals:async()=>null},
    // Same edition and amounts do not let a different owner finish the read.
    x=>x.records.sales.statement=async()=>{
      x.records.publisher={id:'cost-office',originals:async()=>x.originals}
      return x.sale
    },
    x=>x.records.costs=async()=>{
      x.records.sales={...x.records.sales}
      return x.ledger
    },
    x=>{
      const supplier=x.records.supplier
      x.records.supplier=id=>{x.records.supplier=supplier;return supplier(id)}
    },
    x=>x.records.costs=async()=>{x.records.costs=async()=>x.ledger;return x.ledger},
    x=>Object.assign(x.history[0].line,{invoiceDigest:'c'.repeat(64)}),
    x=>x.history.shift(),
    x=>x.history.push(x.history[0]),
    x=>x.history[1]={...x.history[1],replaces:'b-1'},
    x=>x.history[1]={...x.history[1],status:'withdrawn'},
    x=>Object.assign(x.history[1].line,{netJpy:null}),
    x=>Object.assign(x.originals,{directorId:'other'}),
    x=>{
      let reads=0
      x.records.publisher={id:'cost-office',originals:async()=>++reads===1?x.originals:
        {...x.originals,versions:x.history.slice(1)}}
    },
    x=>{
      let reads=0
      x.records.costs=async()=>++reads===1?x.ledger:{...x.ledger,lines:[x.postings[0]]}
    },
  ]
  for(const [i,edit] of edits.entries()){
    const x=example()
    edit(x)
    assert.equal(await x.checked.orderCosts(actor,target),null,String(i))
  }
})

test('G07/K08 営業と異なる管理者に発行した対象期間・成約だけを照会し同額差替えを区別',async t=>{
  const x=example(),permission=new AbortController()
  x.deal.sales_user_id='sales'
  assert.equal(await x.checked.orderCosts(actor,target),null)
  const scope={ref,period,invoiceRevision:target.invoiceRevision,statementRevision:3,companyId:'company'}
  const release={...scope,ownerId:'sales',directorId:'director',officeId:'office',publisherId:'cost-office',
    evidenceId:'cost-release',revision:2,saleRevision:1}
  const issue=orders.map((o,i)=>({...o,issueId:o.quoteId+'-2',costJpy:i?0:700}))
  const approved=structuredClone(release),now=Date.now()
  const inspection={actor,approvalId:'inspect-A',purpose:'case-contribution' as const}
  const archive=new AbortController()
  const decision={...inspection,release:approved,status:'approved' as const,approvedMs:now-1000,invalidated:archive.signal}
  const live={...inspection,release:structuredClone(release),direct:true,complete:true as const,checkedMs:now,
    fromMs:now-2000,untilMs:now+60000,withdrawnMs:null,invalidated:permission.signal}
  type Current=NonNullable<Awaited<ReturnType<CostAccessOriginals['current']>>>
  let right:Current|null=live,publications=0
  const resources:CostPublications={
    publisher:x.records.publisher,costs:x.records.costs,
    access:publishedCostAccess({decision:async()=>decision,current:async()=>right}),
    publication:async()=>{publications++;return {release,state:'issued',orders:issue,invalidated:x.publication.signal}},
  }
  const read=publishedOrderCosts(x.db,resources)
  const value=await read(actor,scope)
  assert.ok(value)
  const {invalidated,...result}=value
  assert.deepEqual(result,{...scope,ownerId:'sales',directorId:'director',saleRevision:1,evidenceId:'cost-release',revision:2,
    accessUntilMs:live.untilMs,
    currency:'JPY',tax:'excluded',lines:[{...orders[0],state:'confirmed',costJpy:700},{...orders[1],state:'confirmed',costJpy:0}]})
  assert.deepEqual(x.calls,[])
  assert.equal(await read({role:'sales',actorId:'sales'},scope),null)
  assert.equal(await read({...actor,actorId:'another'},scope),null)
  assert.equal(await read(actor,{...scope,companyId:'other'}),null)
  // Keep both current amounts and the manager's independent release intact.
  // A replaced cost must not claim the other PO's document or settlement.
  const other=x.postings[1]
  for(const change of [{settlementId:other.settlementId},{invoiceDigest:other.invoiceDigest},
    {invoiceDigest:'c'.repeat(64)},{invoiceVersion:2,invoiceDigest:'missing'},
    {journalId:other.settlementId},{settlementId:other.journalId}]){
    const versions=x.history.map((row,i)=>i?row:{...row,line:{...row.line,...change}})
    const publisher={id:release.publisherId,originals:async()=>({...x.originals,versions})}
    assert.equal(await publishedOrderCosts(x.db,{...resources,publisher})(actor,scope),null)
  }
  assert.deepEqual(x.calls,[])
  const before=publications
  for(const mismatch of [null,{...live,approvalId:'inspect-B'},{...live,actor:{...actor,actorId:'other'}},
    {...live,release:{...release,companyId:'other'}},{...live,release:{...release,period:{...period,from:'2026-11-01'}}},
    {...live,release:{...release,revision:3}},{...live,release:{...release,saleRevision:2}},
    {...live,direct:false},{...live,fromMs:decision.approvedMs+1},
    {...live,untilMs:now},{...live,withdrawnMs:now}]){
    right=mismatch
    assert.equal(await read(actor,scope),null)
  }
  assert.equal(publications,before)
  right=live
  release.revision++
  assert.equal(await read(actor,scope),null)
  release.revision--
  // A corrected bill, at the same cost, is legitimate with its own edition
  // and a matching issue and viewing approval. Preserve both earlier bills.
  Object.assign(x.postings[0],{revision:3,invoiceVersion:2,invoiceDigest:'c'.repeat(64)})
  x.history.push({issueId:'a-3',status:'issued',replaces:'a-2',line:{...x.postings[0]}})
  assert.equal(await read(actor,scope),null)
  issue[0].issueId='a-3'
  release.revision++
  approved.revision++
  assert.equal(await read(actor,scope),null)
  live.release.revision++
  const corrected=await read(actor,scope)
  assert.equal(corrected?.revision,3)
  assert.doesNotMatch(JSON.stringify(corrected),/approvalId|approvedMs|inspect-A|withdrawnMs/)
  // Replacing both copies with a different valid right during a read must
  // not carry an earlier approval forward even for the same release.
  let seen=0
  const changed=publishedCostAccess({
    decision:async()=>({...decision,approvalId:++seen===1?'inspect-A':'inspect-B'}),
    current:async()=>({...live,approvalId:seen===1?'inspect-A':'inspect-B'}),
  })
  assert.equal(await publishedOrderCosts(x.db,{...resources,access:changed})(actor,scope),null)
  assert.equal(seen,2)
  // The same inspection and publication cannot silently extend this read.
  let deadlines=0
  const extended=publishedCostAccess({
    decision:async()=>decision,
    current:async()=>({...live,untilMs:live.untilMs+deadlines++}),
  })
  assert.equal(await publishedOrderCosts(x.db,{...resources,access:extended})(actor,scope),null)
  assert.equal(deadlines,2)
  // Matching flags cannot replace the retained period and decision.
  const absentProof=async()=>({release:approved,purpose:inspection.purpose,
    atDecision:'matched',asOf:'matched',invalidated:permission.signal})
  assert.equal(await publishedOrderCosts(x.db,{...resources,
    access:absentProof as unknown as CostPublications['access']})(actor,scope),null)
  x.deal.sales_user_id='moved'
  assert.equal(await read(actor,scope),null)
  x.deal.sales_user_id='sales'
  // Both grants were valid when read. The final agreement completes at
  // the exclusive expiry before the owner's revocation event is delivered.
  let at=live.untilMs-1,agreements=0
  const from=x.db.from.bind(x.db)
  t.mock.method(Date,'now',()=>at)
  t.mock.method(x.db,'from',(table:string)=>{
    if(table==='order_agreements'&&++agreements===2)at=live.untilMs
    return from(table)
  })
  assert.equal(await read(actor,scope),null)
  assert.equal(agreements,2)
  assert.equal(permission.signal.aborted,false)
  t.mock.restoreAll()
  permission.abort()
  assert.ok(invalidated.aborted)
  assert.equal(await read(actor,scope),null)
})
