import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { SettlementCheck } from '../src/lib/finance/settlement-check'
import { invoiceDaySql } from '../src/lib/finance/business-date'
import { bindAssignedInvoiceReview, bindCollectionBank, bindCurrentCaseCollections, currentCollectionSource, issuedCaseCollections,
  readIssuedCustomerAccounting,
  type CollectionBankRecords, type CollectionOwners, type CurrentCollectionRecords } from '../src/lib/finance/issued-collections'
import type { ProviderCollectionReader } from '../src/lib/finance/provider-collections'
import type { SupabaseClient } from '@supabase/supabase-js'
import { bindCaseCashReview, readCaseFinance, readCaseFunding, readCaseReceipts, readCurrentCaseFinance,
  type CaseFundingResolver } from '../src/lib/finance/customer-receipts'
import { buyer, cupOffer, exerciseNow, order100, sales } from './fixtures/standard-cup'
import { mapping, officer, supplierExercise } from './fixtures/finance'
import { balance, bill, plan, statement, terms } from './fixtures/finance-warehouse'
import { accountingReview, mockAccounting, type JournalApproval, type JournalReceipt, type Source } from '../src/lib/finance/accounting'
import { readStorageClosing, type StorageAccountingRecords, type StorageReportApproval } from '../src/lib/finance/storage-bill'
import type { ClosingRecords } from '../src/lib/finance/closing-records'
import type { CashClose, CashFreshness } from '../src/lib/finance/cash-position'
import { beginReceiptCheck } from '../src/lib/finance/factory-receipts'
import { cashDetailDigest, cashPostingDigest, CashPositionReader, type CashCase, type CashPosting, type CashIndex, type CashReader } from '../src/lib/finance/cash-position'
import { stableSnapshot } from '../src/lib/finance/check'
import { CollectionObservations, mockSources, reconcileCollections, type CollectionRevision } from '../src/lib/finance/collections'
import { readCaseCollections } from '../src/lib/finance/case-collections'
import { confirmed, exerciseRecords, reported } from '../src/lib/finance/exercise'
import { reserveSettlement, reviewSettlement, type SettlementReader, type SettlementRecord } from '../src/lib/finance/settlement'
import type { CheckedPayable, TransferDraft } from '../src/lib/finance/treasury'

const {clientId,dealId,agreementId,seq}=order100
const {companyId,officeId}=mapping
const identity={clientId,dealId,agreementId,seq,companyId,fundingId:'DEMO-bank'}
const assignment={...identity,actorId:officer.actorId,officeId,revision:1}
const base={companyId,dealId,action:'propose',revision:1,replaces:null,state:'reconciled'} as const
const yen=(minor:number)=>({minor,currency:'JPY' as const})

// Capture a separate synthetic inventory and a retained head at fixture setup.
// Faults below change the responding reader, not these original projections.
function source(baseline:CashCase,revision=1):CashReader{
  const {collections,warehouse:w}=baseline
  const {order,suppliers,postings}=structuredClone({
    order:baseline.order,suppliers:baseline.suppliers,postings:baseline.postings,
  })
  assert.ok(collections && suppliers && postings)
  const accountingId=(book:CashPosting['book'])=>book?.entries?.find(row=>row.revision===book.source.revision)?.externalId??null
  const head={clientId,dealId,agreementId,seq,companyId,asOf:baseline.asOf,revision,evidenceId:'case-'+revision}
  const index:CashIndex=structuredClone({head,assignment:baseline.assignment,collectionRevision:collections.revision,
    detailDigest:cashDetailDigest(baseline),
    collectionIds:collections.requests.map(r=>r.requestId),
    invoices:suppliers.map(({record:{intent,bill,quote},fact})=>({
      invoiceId:intent.invoiceId,supplierId:intent.supplierId,version:bill.version,digest:intent.originalDigest,
      requestId:intent.requestId,payableIds:bill.lines.map(line=>line.payableId),
      transferRevision:fact?.revision??null,quoteId:quote.quoteId,
    })),
    statements:postings.map(p=>({requestId:p.requestId,providerId:p.providerId,version:p.version,
      statementId:p.statementId,day:p.day,changeJpy:p.changeJpy,currency:p.currency,state:p.state,sequence:p.sequence,
      journalRevision:p.book?.source.revision??null,externalId:accountingId(p.book)})),
    warehouse:w && {invoiceId:w.invoiceId,version:w.bill.version,reportRevision:w.reportRevision,evidenceId:w.statement.evidenceId,
      contractRevision:w.terms.revision,planRevision:w.plan?.revision??null,
      stockUpdatedAt:w.balance.stock.updated_at,externalId:accountingId(w.book)}})
  const stock=structuredClone(w?.balance.stock)
  const payables=suppliers.flatMap(s=>s.payables.map(p=>p.payable))
  const witness={head,indexDigest:createHash('sha256').update(stableSnapshot(index)).digest('hex')}
  // For normal candidates keep independently captured bank/books and #9
  // originals outside the responder. Faults can rewind the entire page
  // including latest() without rewinding the originals below.
  const retained=baseline.order.source==='record'?structuredClone({
    ...witness,assignment:baseline.assignment,postingDigest:cashPostingDigest(baseline),
  }):null
  const originals:CashReader['originals']=retained?async(actor,ref)=>{
    const {postingDigest,assignment:a}=retained
    if(!postingDigest||actor.role!=='admin'||actor.actorId!==a.actorId||
      ref.clientId!==clientId||ref.dealId!==dealId||ref.agreementId!==agreementId||ref.seq!==seq)return null
    const separate=caseRecords()
    separate.profiles[0].id=a.actorId
    separate.deals[0].sales_user_id=a.actorId
    const binding=await beginReceiptCheck(caseConnection(separate,undefined,a.actorId).db,dealId,head.asOf,null,true)
    return {...structuredClone(retained),postingDigest,receiptStamp:binding.binding(separate.client_payment_receipts).receiptStamp}
  }:undefined
  return {originals,latest:async()=>structuredClone(witness),index:async()=>structuredClone(index),read:async()=>baseline,
    agreement:async()=>order,stock:async(_,id)=>stock?.id===id?stock:null,
    payable:async(_,id,version)=>payables.find(p=>p.payableId===id && p.revision===version)??null,
    transfer:async(_,id)=>suppliers.find(s=>s.record.intent.requestId===id)?.fact??null}
}
const read=(data:CashCase)=>new CashPositionReader(identity,source(data)).read(officer)

function booked(source:Source,previous:readonly JournalReceipt[]=[]){
  const map={...mapping,dealId:source.dealId,partyId:source.partyId,closedThrough:'2025-11-30'}
  const decision=accountingReview(officer,source,map,mockAccounting(officeId,previous),[])
  assert.equal(decision.state,'draft')
  const entry={...decision.candidate,externalId:source.sourceId+'-'+source.revision}
  return {source,mapping:map,entries:[...previous,entry],prior:[]}
}

// A distinct synthetic invoice covers goods AND measured freight. Its amounts
// are unrelated to real supplier prices. The original example has no freight.
async function supplierCase(kind:'JPY'|'CNY'|'USD'|'missing',suffix='CASH',goodsJpy=1800,originalId?:string){
  const original=await supplierExercise(suffix)
  const {policy,requestId}=original
  let {draft,bytes}=original
  const principalJpy=kind==='missing'?1800:goodsJpy+100
  if(kind!=='missing'){
    const currency=kind
    const originalLine=draft.payables[0]
    const lines=draft.bill.lines
    const goods=kind==='JPY'?goodsJpy:9000,freight=kind==='JPY'?100:500
    const total={currency,minor:goods+freight}
    const payables:CheckedPayable[]=[{...originalLine,payable:{...originalLine.payable,amount:{currency,minor:goods}}},
      {...originalLine,units:1,unit:'便',match:{kind:'freight',measured:true,chargeMinor:freight},
        payable:{...originalLine.payable,payableId:'freight-'+suffix,amount:{currency,minor:freight}}}]
    const invoiceLines=[{...lines[0],minor:goods},{...lines[0],payableId:'freight-'+suffix,units:1,unit:'便',minor:freight}]
    bytes=new TextEncoder().encode(JSON.stringify({requestId,total,invoiceLines}))
    draft={requestId,payables,bill:{...draft.bill,total,lines:invoiceLines,originalId:originalId??'cup-'+currency+'-'+suffix,
      digest:createHash('sha256').update(bytes).digest('hex')},quote:{...draft.quote,destination:total,
      principalJpy,midpointJpy:kind==='JPY'?principalJpy:1875,kind:kind==='JPY'?'domestic':'overseas'}} satisfies TransferDraft
  }
  const reader:SettlementReader={...original.reader,documents:async()=>({draft,bytes,ref:order100,prior:[]}),
    payable:async(_,id)=>draft.payables.find(p=>p.payable.payableId===id)?.payable??null}
  const {reviewKey}=await reviewSettlement(officer,requestId,reader)
  const records:SettlementRecord[]=[]
  await reserveSettlement(officer,requestId,{...reader,
    approvals:async()=>original.approvals.map(a=>({...a,reviewKey}))},
  {reserve:async row=>{records.push(row);return 'new'}})
  const record=records[0]
  const fact={...original.fact,amount:draft.bill.total}
  const receipt={...original.receipt,receivedOn:'2027-01-07',received:draft.bill.total,bankDebitJpy:principalJpy+50}
  const book=booked({...base,kind:'supplier-settlement',partyId:policy.supplierId,sourceId:requestId,
    originalId:draft.bill.originalId,bankReference:receipt.statementId,postedOn:receipt.receivedOn,
    amount:draft.bill.total,carryingJpy:kind==='CNY'?1870:principalJpy,settledJpy:principalJpy,feeJpy:50})
  const debit={...identity,requestId,statementId:receipt.statementId,providerId:receipt.reference,version:fact.revision,
    currency:'JPY',state:'confirmed',day:'2027-01-06',changeJpy:-receipt.bankDebitJpy,book} satisfies CashPosting
  return {supplier:{record,payables:draft.payables,policy,fact,notices:[fact],receipt},debit}
}

async function example(kind:'JPY'|'CNY'|'USD'|'missing'='JPY'){
  const {supplier,debit}=await supplierCase(kind)
  const collections={revision:1,...exerciseRecords(order100,buyer,'balance',Date.parse(exerciseNow),42)}
  const credits=collections.requests.map((r,n)=>{
    const match=collections.sources.bank.match(r)!
    const {statementId,reportId,fact:f}=match
    const day=n===0?'2027-01-05':'2027-01-09'
    const book=booked({...base,kind:'customer-receipt',sourceId:f.requestId,originalId:reportId,partyId:clientId,
      bankReference:statementId,postedOn:day,amount:yen(f.paidJpy),carryingJpy:f.paidJpy,
      settledJpy:f.paidJpy,feeJpy:f.merchantFeeJpy})
    return {...identity,requestId:r.requestId,providerId:f.providerId,version:f.version,statementId,
      currency:'JPY',state:'confirmed',day,changeJpy:f.bankNetJpy,book} satisfies CashPosting
  })
  const book=booked({...base,kind:'storage',sourceId:'warehouse',originalId:statement.evidenceId,partyId:clientId,
    bankReference:null,postedOn:bill.input.issue_date,state:'matched',amount:yen(407),carryingJpy:407,settledJpy:407,feeJpy:0})
  const warehouse={companyId,invoiceId:'warehouse',reportRevision:1,terms,statement,bill,offer:cupOffer,balance,buyer,plan,book}
  return {asOf:'2027-01-10',assignment,order:order100,collections,suppliers:[supplier],postings:[debit,...credits],warehouse} satisfies CashCase
}

test('紙カップ1件。自社明細・仕訳・運賃を照合。倉庫407円、分納、補充予測を口座に足さず原本不変',async()=>{
  const data=await example()
  const snapshot=()=>structuredClone({...data,collections:data.collections.requests.map(r=>({
    request:r,bank:data.collections.sources.bank.match(r),notice:data.collections.sources.checkout.notifications(r),
    charge:data.collections.sources.checkout.lookup(r)}))})
  const before=snapshot(),result=await read(data)
  assert.equal(result.state,'confirmed')
  assert.deepEqual(result.missing,[])
  assert.deepEqual(result.position,{differenceJpy:795,maximumTiedJpy:598,negativeDays:3})
  assert.deepEqual(result.actual.map(x=>x.changeJpy),[1352,1393,-1950])
  assert.deepEqual(result.suppliers[0]?.freight,yen(100))
  assert.equal(result.suppliers[0]?.receivedOn,'2027-01-07')
  assert.deepEqual(result.storage?.shipments.map(m=>m.units),[80,30])
  assert.deepEqual([result.storage?.invoiceJpy,result.storage?.closingUnits,result.storage?.forecast?.available,
    result.storage?.forecast?.quantity,result.storage?.versions?.length],[407,90,80,100,1])
  assert.deepEqual(await read(data),result)
  assert.deepEqual(snapshot(),before)
})

test('出金日だけ、金額だけ、運賃だけが欠けても確定しない。予定・未来・未回収・未記帳を区別',async()=>{
  const data=await example(),[out,first,last]=data.postings
  for(const change of [{day:null},{changeJpy:null},{day:'2027-01-11'},{day:'2027-01-04'},
    {version:1},{providerId:'other'},{changeJpy:-1957},{book:null},{book:{...out.book,prior:null}},
    {book:{...out.book,entries:[]}}]){
    assert.equal((await read({...data,postings:[{...out,...change},first,last]})).position,null)
  }
  const planned=await read({...data,postings:[out,first,{...last,state:'planned'}]})
  assert.equal(planned.position,null)
  assert.deepEqual(planned.plans,[{requestId:last.requestId,day:last.day,changeJpy:1393}])
  assert.equal(planned.actual.length,2)
  const partial=await read({...data,postings:[out,first],collections:{...data.collections,requests:[data.collections.requests[0]]}})
  assert.equal(partial.remainingJpy,1393)
  assert.equal(partial.position,null)
  const unmeasured=await read(await example('missing'))
  assert.equal(unmeasured.state,'incomplete')
  assert.equal(unmeasured.position,null)
  assert.deepEqual(unmeasured.missing,['追加運賃の実測'])
  assert.equal(unmeasured.suppliers[0]?.freight,null)
  assert.equal(unmeasured.actual.at(-1)?.changeJpy,-1850)
})

test('同日順が不明・重複なら保留。日数0と欠測は別',async()=>{
  const data=await example(),[out,first,last]=data.postings
  const same=(sequence?:number)=>read({...data,postings:[{...out,sequence},first,{...last,day:out.day,sequence:2}]})
  assert.equal((await same()).position,null)
  assert.equal((await same(2)).position,null)
  assert.deepEqual((await same(1)).position,{differenceJpy:795,maximumTiedJpy:598,negativeDays:0})
  assert.deepEqual((await same(3)).position,{differenceJpy:795,maximumTiedJpy:0,negativeDays:0})
})

test('担当・法人・別案件・旧合意・別口座・重複・同額の仕入版違いを拒否',async()=>{
  const data=await example(),[out,...rest]=data.postings
  await assert.rejects(new CashPositionReader(identity,source(data)).read(sales),/管理者/)
  assert.match((await read({...data,assignment:{...assignment,actorId:'other'}})).missing[0],/担当/)
  for(const change of [{companyId:'other'},{dealId:'other'},{seq:2},{fundingId:'other'},{statementId:rest[0].statementId}])
    await assert.rejects(read({...data,postings:[{...out,...change},...rest]}),/法人|注文版|重複/)
  const {record}=data.suppliers[0]
  await assert.rejects(read({...data,suppliers:[{...data.suppliers[0],record:{...record,bill:{...record.bill,version:3}}}]}),/送金条件/)
  await assert.rejects(read({...data,warehouse:{...data.warehouse,companyId:'other'}}),/倉庫/)
  await assert.rejects(read({...data,warehouse:{...data.warehouse,balance:{...balance,stock:{...balance.stock,deal_id:'other'}}}}),/保管先/)
})

test('異通貨は照合した元金・手数料・換算根拠を保持。円明細の通貨と換算根拠を取り違えない',async()=>{
  const data=await example('CNY'),[out,...rest]=data.postings
  const result=await read(data)
  assert.deepEqual(result.suppliers[0]?.original,{currency:'CNY',minor:9500})
  assert.deepEqual(result.suppliers[0]?.freight,{currency:'CNY',minor:500})
  assert.equal(result.suppliers[0]?.quoteId,'quote-CASH')
  assert.deepEqual(result.position,{differenceJpy:795,maximumTiedJpy:598,negativeDays:3})
  const cash=result.actual.at(-1)!
  assert.deepEqual([cash.carryingJpy,cash.settledJpy,cash.feeJpy],[1870,1900,50])
  await assert.rejects(read({...data,postings:[{...out,currency:'CNY' as 'JPY'},...rest]}),/通貨/)
  const wrong=booked({...out.book.source,amount:{currency:'USD',minor:9500}})
  assert.equal((await read({...data,postings:[{...out,book:wrong},...rest]})).position,null)
})

test('訂正前後の処理番号を保持し現在版だけを集計。履歴欠落・旧版と取消は保留',async()=>{
  const data=await example('CNY'),[out,...rest]=data.postings
  const before=await read(data)
  const corrected=booked({...out.book.source,revision:2,action:'correct',replaces:out.book.entries[0].externalId,
    carryingJpy:1880},out.book.entries)
  const after=await read({...data,postings:[{...out,book:corrected},...rest]})
  assert.deepEqual(after.position,before.position)
  assert.deepEqual(after.actual.at(-1)?.versions,[{revision:1,externalId:'request-CASH-1'},
    {revision:2,externalId:'request-CASH-2'}])
  assert.deepEqual([before.actual.at(-1)?.carryingJpy,after.actual.at(-1)?.carryingJpy],[1870,1880])
  const cancelled=booked({...corrected.source,action:'cancel'},out.book.entries)
  const swapped=booked({...out.book.source,dealId:'different'})
  for(const book of [cancelled,{...corrected,entries:corrected.entries.slice(1)},{...corrected,source:out.book.source},
    {...corrected,entries:[swapped.entries[0],corrected.entries[1]]}])
    assert.equal((await read({...data,postings:[{...out,book},...rest]})).position,null)
  assert.deepEqual(await read(data),before)
})

test('保管の同額訂正。月報・請求・前仕訳を照合し未確認なら実績にしない。補充の欠測から消費を推定しない',async()=>{
  const data=await example()
  const {warehouse:w}=data
  const report={...w.statement,evidenceId:'corrected-report'}
  const invoice={...w.bill,version:2,input:{...w.bill.input,basis:report.evidenceId}}
  const book=booked({...w.book.source,revision:2,originalId:report.evidenceId,action:'correct',
    replaces:w.book.entries[0].externalId},w.book.entries)
  const warehouse={...w,reportRevision:2,statement:report,bill:invoice,book,plan:null}
  const corrected=await read({...data,warehouse})
  assert.deepEqual(corrected.storage?.versions,[{revision:1,externalId:'warehouse-1'},{revision:2,externalId:'warehouse-2'}])
  assert.deepEqual([corrected.storage?.matchedInvoiceJpy,corrected.storage?.forecast],[407,null])
  for(const stale of [null,w.book,{...book,entries:book.entries.slice(1)}]){
    const result=await read({...data,warehouse:{...warehouse,book:stale}})
    assert.equal(result.storage?.matchedInvoiceJpy,null)
    assert.deepEqual(result.position,corrected.position)
  }
  await assert.rejects(read({...data,warehouse:{...w,plan:{...plan,consentActive:false}}}),/許諾/)
})

async function recordExample(kind:'JPY'|'USD'='JPY'){
  const data=await example(kind)
  const order={...order100,source:'record' as const}
  const collections={...data.collections,requests:data.collections.requests.map(r=>({...r,order}))}
  const supplier={...data.suppliers[0],record:{...data.suppliers[0].record,order}}
  const approve=<T extends {basis:{reference:string}}>(item:T)=>({...item,basis:{kind:'approved' as const,reference:item.basis.reference}})
  const master={product:approve(balance.master.product),packing:approve(balance.master.packing)}
  const warehouse={...data.warehouse,terms:{...terms,master},balance:{...balance,master},offer:{...master,price:null}}
  return {...data,collections,suppliers:[supplier],warehouse,order}
}

test('通常読取の型でも照合可能。既存の演習専用経路は記録を受けない',async()=>{
  const data=await recordExample()
  const result=await read(data)
  assert.equal(result.position?.maximumTiedJpy,598)
  assert.equal(result.storage?.invoiceJpy,407)
  assert.throws(()=>reconcileCollections(data.order,data.collections.requests,data.collections.sources),/注文版/)
})

async function several(){
  const first=await example()
  const second=await supplierCase('JPY','OTHER',200)
  return {...first,suppliers:[...first.suppliers,second.supplier],
    postings:[...first.postings,{...second.debit,day:'2027-01-07'}]}
}

test('2請求・2出金を1注文に帰属。各運賃は元金の内数。資料の件数・順番と原本不変',async()=>{
  const data=await several()
  const authority=source(data)
  const before=structuredClone({suppliers:data.suppliers,postings:data.postings,warehouse:data.warehouse})
  const reader=new CashPositionReader(identity,{...authority,read:async()=>({...data,
    suppliers:[...data.suppliers].reverse(),postings:[...data.postings].reverse()})})
  const result=await reader.read(officer)
  assert.equal(result.state,'confirmed')
  assert.deepEqual(result.position,{differenceJpy:445,maximumTiedJpy:948,negativeDays:3})
  assert.equal(result.suppliers.length,2)
  assert.deepEqual(result.suppliers.map(r=>r.freight?.minor),[100,100])
  assert.deepEqual(result.actual.map(r=>r.changeJpy),[1352,1393,-350,-1950])
  assert.deepEqual([result.storage?.matchedInvoiceJpy,result.storage?.forecast?.available,
    result.storage?.shipments.length],[407,80,2])
  assert.deepEqual({suppliers:data.suppliers,postings:data.postings,warehouse:data.warehouse},before)
})

test('請求と出金が対で抜ける場合、倉庫・運賃・着金の欠落、一覧なし、版の裏付けなしで保留',async()=>{
  const data=await several()
  const authority=source(data)
  const verify=(change:Partial<CashReader>)=>new CashPositionReader(identity,{...authority,...change}).read(officer)
  for(const change of [
    {suppliers:data.suppliers.slice(0,1),postings:data.postings.slice(0,3)},
    {suppliers:data.suppliers.slice(0,1)}, {warehouse:null},
    {postings:data.postings.slice(0,3)}, {postings:data.postings.filter(p=>p.requestId!=='DEMO-BAL')},
    {postings:data.postings.map((p,n)=>n===3?{...p,day:null}:p)},
    {postings:data.postings.map((p,n)=>n===3?{...p,changeJpy:null}:p)},
    {warehouse:{...data.warehouse,reportRevision:2}},
  ]){
    const result=await verify({read:async()=>({...data,...change})})
    assert.deepEqual([result.state,result.position,result.remainingJpy,result.storage],['incomplete',null,null,null])
    assert.match(result.missing[0],/全件一覧/)
  }
  for(const change of [{index:async()=>null},{latest:async()=>null},{index:async()=>{throw Error('offline')}},
    {stock:async()=>null},{agreement:async()=>null},{transfer:async()=>null},{payable:async()=>null}]){
    assert.equal((await verify(change)).position,null)
  }
  await assert.rejects(verify({read:async()=>({...data,suppliers:[...data.suppliers,data.suppliers[1]]})}),/重複/)
  const second=data.suppliers[1]
  const repeated={...second,receipt:{...second.receipt,recipientReceiptId:data.suppliers[0].receipt.recipientReceiptId}}
  await assert.rejects(verify({read:async()=>({...data,suppliers:[data.suppliers[0],repeated]})}),/受取記録が重複/)
  // Even if the invoice page and the bank page drop the same pair and keep
  // the original revision number, a fresh reader must reject both partial pages.
  const partialPage=source({...data,suppliers:data.suppliers.slice(0,1),postings:data.postings.slice(0,3)})
  assert.equal((await verify({read:partialPage.read,index:partialPage.index})).position,null)
  const unmeasured=await supplierCase('missing','NO-FREIGHT')
  const partial=await read({...data,suppliers:[data.suppliers[0],unmeasured.supplier],
    postings:[...data.postings.slice(0,3),{...unmeasured.debit,day:'2027-01-07'}]})
  assert.equal(partial.position,null)
  assert.deepEqual(partial.missing,['追加運賃の実測'])
})

test('訂正済みの帳簿だけを使う。明細と全件一覧の巻き戻り、同じ版の差し替えと応答待ちの変更を保留',async()=>{
  const old=await several()
  const debit=old.postings[3]
  const book=booked({...debit.book.source,revision:2,action:'correct',replaces:debit.book.entries[0].externalId,
    postedOn:'2027-01-08'},debit.book.entries)
  const latest={...old,postings:[...old.postings.slice(0,3),{...debit,book}]}
  const v1=source(old,1),v2=source(latest,2)
  const adapters={...v1}
  const reader=new CashPositionReader(identity,adapters)
  assert.equal((await reader.read(officer)).revision,1)
  Object.assign(adapters,v2)
  const corrected=await reader.read(officer)
  assert.deepEqual(corrected.actual.at(-1)?.versions.map(v=>v.revision),[1,2])
  assert.equal(corrected.position?.maximumTiedJpy,948)
  // Whole primary read rewinds. The independent version is still 2, even on restart.
  Object.assign(adapters,v1,{latest:v2.latest})
  assert.equal((await new CashPositionReader(identity,adapters).read(officer)).position,null)
  Object.assign(adapters,v1)
  assert.equal((await reader.read(officer)).position,null)
  Object.assign(adapters,source(old,2))
  assert.equal((await reader.read(officer)).position,null)
  Object.assign(adapters,v2,{read:v1.read})
  assert.equal((await reader.read(officer)).position,null)
  Object.assign(adapters,v2,{read:async()=>{Object.assign(adapters,v1);return latest}})
  assert.match((await reader.read(officer)).missing[0],/照合中/)
  Object.assign(adapters,v2)
  assert.deepEqual(await reader.read(officer),corrected)
})

function invoiceReceipts(data:Awaited<ReturnType<typeof example>>) {
  return data.collections.requests.map(r=>data.collections.sources.bank.match(r)!)
}

test('返金を観測した後、同じ案件で以前の正常額に戻っても再確定しない',async()=>{
  const data=await example(),[first,last]=invoiceReceipts(data)
  const initial=structuredClone([first,last])
  const refund={...first.fact,version:5,refundJpy:200,bankNetJpy:1152}
  const sources=mockSources([reported(refund)],[refund],[confirmed(refund),last])
  const raw=source(data)
  let page=data
  const reader=new CashPositionReader(identity,{...raw,read:async()=>page})
  assert.equal((await reader.read(officer)).state,'confirmed')
  page={...data,collections:{...data.collections,sources}}
  assert.equal((await reader.read(officer)).position,null)
  page=data
  assert.equal((await reader.read(officer)).position,null)
  assert.deepEqual(invoiceReceipts(data),initial)
})

test('同一決済の旧通知に異議が残っているときは最新額の一致だけで解消しない',async()=>{
  const data=await example(),[first,last]=invoiceReceipts(data)
  const disputed={...first.fact,version:3,disputedJpy:500,bankNetJpy:852}
  const sources=mockSources([reported(disputed),reported(first.fact)],[first.fact],[first,last])
  const result=await read({...data,collections:{...data.collections,sources}})
  assert.deepEqual([result.state,result.position,result.remainingJpy],['incomplete',null,null])
})

test('入金履歴の欠測を保留し、全履歴が戻れば復帰。新しい読取でも過去の返金を消さない',async()=>{
  const data=await example(),[first,last]=invoiceReceipts(data)
  const current={...data.collections,revision:2}
  assert.equal((await read({...data,collections:current})).position,null)
  const complete={...current,prior:[data.collections]}
  const result=await read({...data,collections:complete})
  assert.equal(result.state,'confirmed')
  const refunded={...first.fact,version:3,refundJpy:1,bankNetJpy:1351}
  const sources=mockSources([reported(refunded)],[refunded],[confirmed(refunded),last])
  const prior=[{...data.collections,sources}]
  const withdrawn={...current,prior}
  assert.equal((await read({...data,collections:withdrawn})).position,null)
})

test('照合日翌日の入金で未回収額を0円に戻さない。日付の境界は日本時間',async()=>{
  const data=await example(),[first,last]=invoiceReceipts(data)
  const cutoff=Date.parse('2027-01-11T00:00:00+09:00')
  const check=(capturedMs:number)=>{
    const requests=data.collections.requests.map((r,n)=>n?{...r,openedMs:cutoff-100,expiresMs:cutoff+100}:r)
    const sources=mockSources([reported(first.fact)],[first.fact],[first,confirmed({...last.fact,capturedMs})])
    const postings=data.postings.map(p=>p.requestId===last.fact.requestId?{...p,day:'2027-01-10'}:p)
    return read({...data,collections:{...data.collections,requests,sources},postings})
  }
  assert.equal((await check(cutoff-1)).state,'confirmed')
  const future=await check(cutoff)
  assert.deepEqual([future.remainingJpy,future.position],[null,null])
})

test('独立した承認2人と承認時刻を履歴から復元し、同一人・権限外・有効期間外の承認を拒否',async()=>{
  const data=await example(),[supplier]=data.suppliers
  const {record}=supplier,[a,b]=record.approvals
  const initial=structuredClone(record)
  for(const next of [a,{...b,actor:a.actor},{...b,mfa:false},{...b,actor:{...b.actor,actorId:'other'}},
    {...b,approvedMs:record.quote.quotedMs-1},{...b,approvedMs:supplier.policy.nowMs+1}]){
    const updated={...record,approvals:[a,next]}
    await assert.rejects(read({...data,suppliers:[{...supplier,record:updated}]}),/承認|担当/)
  }
  assert.equal((await read(data)).state,'confirmed')
  assert.deepEqual(record,initial)
})

test('送金の再読は簡略な応答だけで確定せず、新しい返金と版の逆行を保留',async()=>{
  const data=await example(),[supplier]=data.suppliers
  const {fact}=supplier
  const {requestId,reference,amount,state}=fact
  const minimal={requestId,reference,amount,state}
  const original=source(data)
  const adapter={...original}
  const reader=new CashPositionReader(identity,adapter)
  adapter.transfer=async()=>minimal
  assert.equal((await reader.read(officer)).position,null)
  adapter.transfer=original.transfer
  assert.equal((await reader.read(officer)).state,'confirmed')
  adapter.transfer=async()=>({...fact,revision:3,returnedMinor:100})
  assert.equal((await reader.read(officer)).position,null)
  adapter.transfer=original.transfer
  assert.equal((await reader.read(officer)).position,null)
})

test('より新しい送金版では原本と一覧の再取得が必要。回復後に古い送金版を受け入れない',async()=>{
  const data=await example(),[supplier]=data.suppliers
  const fact={...supplier.fact,revision:3}
  const updated={...data,suppliers:[{...supplier,fact,notices:[fact]}],
    postings:data.postings.map((p,i)=>i===0?{...p,version:3}:p)}
  const previous=source(data)
  const adapter={...previous,transfer:async()=>fact}
  const reader=new CashPositionReader(identity,adapter)
  assert.equal((await reader.read(officer)).position,null)
  Object.assign(adapter,previous)
  assert.equal((await reader.read(officer)).position,null)
  Object.assign(adapter,source(updated,2))
  assert.equal((await reader.read(officer)).state,'confirmed')
  Object.assign(adapter,previous)
  assert.equal((await reader.read(officer)).position,null)
})

for(const field of ['帳簿価額','訂正元','出庫','月末','消費','補充条件'] as const){
  test('独立した一覧は同一版の'+field+'差し替えで保留し、元の内容で復帰する',async()=>{
    const data=await example('CNY'),[first,...credits]=data.postings
    const book=booked({...first.book.source,revision:2,action:'correct',replaces:first.book.entries[0].externalId,
      carryingJpy:1880},first.book.entries)
    const baseline={...data,postings:[{...first,book},...credits]}
    const initial=structuredClone({postings:baseline.postings,warehouse:baseline.warehouse})
    const page=structuredClone(initial)
    const {statement:s,plan:p}=page.warehouse
    if(field==='帳簿価額')page.postings[0].book=booked({...book.source,carryingJpy:1901},first.book.entries)
    if(field==='訂正元'){
      const prior=booked({...first.book.source,carryingJpy:1850})
      page.postings[0].book=booked(book.source,prior.entries)
    }
    if(field==='出庫')page.warehouse.statement={...s,movements:s.movements.map((m,n)=>
      ({...m,quantity_delta:m.quantity_delta+[0,1,-1][n]}))}
    if(field==='月末')page.warehouse.statement={...s,openingUnits:1,closingUnits:91}
    if(field==='消費')page.warehouse.plan={...p,history:[{...p.history[0],quantity:140}]}
    if(field==='補充条件')page.warehouse.plan={...p,safetyUnits:95}
    const original=source(baseline)
    const adapter={...original,read:async()=>({...baseline,...page})}
    const reader=new CashPositionReader(identity,adapter)
    const held=await reader.read(officer)
    assert.deepEqual([held.state,held.position,held.storage,held.actual.length],['incomplete',null,null,0])
    Object.assign(adapter,original)
    const restored=await reader.read(officer)
    assert.equal(restored.state,'confirmed')
    assert.equal(restored.actual.at(-1)?.carryingJpy,1880)
    assert.deepEqual([restored.storage?.closingUnits,restored.storage?.forecast?.quantity],[90,100])
    assert.deepEqual({postings:baseline.postings,warehouse:baseline.warehouse},initial)
  })
}

test('同じ仕入先の同一証憑を別請求番号と別明細で二重計上しない',async()=>{
  const data=await example()
  const second=await supplierCase('JPY','SECOND',200,data.suppliers[0].record.bill.originalId)
  const duplicate={...data,suppliers:[...data.suppliers,second.supplier],
    postings:[...data.postings,{...second.debit,day:'2027-01-07'}]}
  await assert.rejects(read(duplicate),/仕入請求|重複/)
})

test('収納証憑の重複、換算手数料の再計上、決済手数料の訂正漏れを不許可',async()=>{
  const data=await example('CNY'),[first,last]=invoiceReceipts(data)
  const sources=mockSources([reported(first.fact)],[first.fact],[first,{...last,reportId:first.reportId}])
  assert.equal((await read({...data,collections:{...data.collections,sources}})).position,null)
  for(const i of [0,1]){
    const postings=data.postings.map((p,n)=>i===n?{...p,book:booked({...p.book.source,feeJpy:p.book.source.feeJpy*2})}:p)
    assert.equal((await read({...data,postings})).position,null)
  }
  const result=await read(data)
  assert.deepEqual(result.actual.map(r=>r.feeJpy),[42,0,50])
  assert.equal(result.position?.differenceJpy,795)
})

test('初回の異なる手数料を原本にせず、照合済みの一覧と一致する情報で復帰。各社照会は1回ずつ',async()=>{
  const data=await example(),[first,last]=invoiceReceipts(data)
  const wrong={...first.fact,merchantFeeJpy:43,bankNetJpy:1351}
  const incorrect=mockSources([reported(wrong)],[wrong],[confirmed(wrong),last])
  const {bank,checkout}=data.collections.sources
  const calls={bank:0,provider:0,notifications:0}
  const correct:typeof incorrect={
    bank:{match:r=>{calls.bank++;return bank.match(r)}},
    checkout:{lookup:r=>{calls.provider++;return checkout.lookup(r)},
      notifications:r=>{calls.notifications++;return checkout.notifications(r)}},
  }
  let sources=incorrect
  const reader=new CashPositionReader(identity,{...source(data),
    read:async()=>({...data,collections:{...data.collections,sources}})})
  assert.equal((await reader.read(officer)).position,null)
  sources=correct
  assert.equal((await reader.read(officer)).state,'confirmed')
  assert.deepEqual(calls,{bank:2,provider:1,notifications:1})
})

for(const origin of ['収納','送金']){
  test('照合中の別読取で'+origin+'の返金が分かったら先に開始した応答も保留',async()=>{
    const data=await example(),[first,last]=invoiceReceipts(data)
    const original=source(data)
    const adapter={...original}
    const reader=new CashPositionReader(identity,adapter)
    let nested:string|undefined
    adapter.stock=async (actor,id)=>{
      adapter.stock=original.stock
      if(origin==='収納'){
        const refund={...first.fact,version:5,refundJpy:200,bankNetJpy:1152}
        const sources=mockSources([reported(refund)],[refund],[confirmed(refund),last])
        adapter.read=async()=>({...data,collections:{...data.collections,sources}})
      }else adapter.transfer=async()=>({...data.suppliers[0].fact,revision:3,returnedMinor:100})
      nested=(await reader.read(officer)).state
      Object.assign(adapter,original)
      return original.stock(actor,id)
    }
    const result=await reader.read(officer)
    assert.equal(nested,'incomplete')
    assert.equal(result.position,null)
  })
}

// Independent #9 projections for the same cup. Do not derive the invoice,
// transfer reports or receipts from the bank/ledger fixture under test.
function caseRecords(){
  const terms={...order100.invoice.payment_conditions,total_jpy:'2787',rounding:'half_upfront_ceil_yen'}
  const scope={deal_id:dealId,revision:'D1',issuer:companyId,terms}
  const packet={...scope,status:'active',client_id:clientId,agreement:agreementId,
    subtotal:'2533',tax:'254',total:'2787',origin:null,replaces:null,reprices:null,carry:null,reissue:null,
    lines:[{quote_id:'q1',variant_id:'cup',quantity:'100',quantity_unit:'個',unit_jpy:'25.33',net:'2533'}]}
  const reports=['ADV','BAL'].map((id,n)=>({id:'report-DEMO-'+id,status:'confirmed',packet_id:'inv',
    amount_jpy:n?1393:1394,paid_on:n?'2027-01-09':'2027-01-05'}))
  const purchase={deal_id:dealId,quantity:100,factory_id:'DEMO-paper'}
  const order_id='PO-CASH',terms_id='terms-CASH',amount_usd='90.0000'
  return {
    price_offers:[{id:order100.offerId,deal_id:dealId,status:'approved',round:order100.round,
      revision:'D1',offeredRound:order100.round,rate:10,choices:['q1'],
      items:[{product_id:'paper',options:[{quote_id:'q1',quantity:100,quantity_unit:'個',price_revision:'price',
        spec_revision:'spec',unit_jpy:25.33,net_jpy:2533,tax_jpy:2787}]}]}],
    deal_product_variants:[{id:'cup',product_id:'paper',spec_revision:'spec',quantity_unit:'個'}],
    profiles:[{id:String(officer.actorId),role:'admin'}],
    deals:[{id:dealId,client_id:clientId,sales_user_id:String(officer.actorId),archived_at:null}],
    order_agreements:[{...scope,id:agreementId,seq,status:'agreed',settlement:'portal',
      subtotal:2533,tax:254,rate:10,total:2787,lines:[{quote_id:'q1',quantity:100,quantity_unit:'個',
        unit_jpy:25.33,net_jpy:2533,price_revision:'price'}]}],
    client_document_packets:[
      {...packet,id:'approved',document_type:'quotation',approval_packet_id:null},
      {...packet,id:'inv',document_type:'invoice',approval_packet_id:'approved'},
    ],
    client_document_responses:[{packet_id:'approved',decision:'approved'}],
    summary:[{packet_id:'approved',status:'active',document_type:'quotation',decision:'approved',current_price:true},
      {packet_id:'inv',status:'active',document_type:'invoice',current_price:true,
        payment_totals:{gross_jpy:'2787',refund_jpy:'0',net_jpy:'2787'}}],
    client_payment_reports:reports,
    client_payment_receipts:reports.map(r=>({id:'receipt-'+r.id,packet_id:'inv',report_id:r.id,
      received_on:r.paid_on,amount_jpy:r.amount_jpy})),
    deal_quotes:[{...purchase,id:'q1',status:'approved',quantity_unit:'個',spec_revision:'spec',price_revision:'price',
      variant_id:'cup',factory_unit_price_usd:'0.90',selling_price_jpy:'25.33',total_billing_jpy:'2533',
      total_billing_tax_jpy:'2787'}],
    factory_purchase_orders:[{...purchase,id:order_id,status:'ordered',source_quote_id:'q1',units:'個',revision:'D1',
      variant:'cup',spec:'spec',unit_price_usd:'0.90',frozenPrice:'0.90',frozenQuantity:100}],
    factory_final_terms:[{order_id,id:terms_id,version:1,total_usd:amount_usd}],
    factory_terms_agreements:[{id:order_id,terms_id}],
    factory_transfer_reports:[{order_id,id:'sent',terms_id,amount_usd,sent_on:'2027-01-06'}],
    factory_bank_acknowledgments:[{order_id,id:'credited',report_id:'sent',amount_usd,received_on:'2027-01-07'}],
  }
}

function caseConnection(rows=caseRecords(),before?:(table:keyof typeof rows,n:number)=>void,actorId:string=officer.actorId){
  const counts=new Map<string,number>()
  const read=(table:keyof typeof rows)=>{
    const n=(counts.get(table)??0)+1
    counts.set(table,n)
    before?.(table,n)
    const data=structuredClone(rows[table])
    return {data,count:data.length,error:null}
  }
  const db={
    auth:{getUser:async()=>({data:{user:{id:actorId}},error:null})},
    rpc:()=>read('summary'),
    from(table:keyof typeof rows){
      const query={
        select:()=>query,eq:()=>query,in:()=>query,order:()=>query,range:()=>query,
        single:()=>{const rows=read(table).data;return {data:rows.length===1?rows[0]:null,error:null}},returns:()=>read(table),
        then:(resolve:(page:unknown)=>void)=>resolve(read(table)),
      }
      return query
    },
  } as unknown as SupabaseClient
  return {db,counts}
}

test('C05/O06 | 管理者の受付額、銀行と仕訳、訂正後の返金・異議を同じ原本で再照会',async t=>{
  const data=await recordExample('USD'),{order,collections}=data
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const [advance,balance]=collections.requests
  const captured=collections.sources.bank.match(advance)!.fact
  const facts=[{...captured,version:1,bankNetJpy:null},captured,
    {...captured,version:captured.version+1,refundJpy:250,disputedJpy:75,bankNetJpy:1027}]
  const key={clientId,dealId,agreementId,seq,actorId:officer.actorId,companyId,
    invoiceId:'inv',approvalId:'approved',agreementRevision:'D1'}
  const endpoint={companyId,connectionId:'checkout',approvalRevision:1,merchantId:'demo'}
  const events=facts.map(fact=>({eventId:reported(fact).eventId,fact}))
  const history=facts.map((latest,i)=>({revision:i+1,entries:[
    {request:advance,bank:i?confirmed(latest):null,checkout:{...endpoint,latest,
      providerId:latest.providerId,events:[events[i]]}},
    ...(i?[{request:balance,bank:collections.sources.bank.match(balance),checkout:null}]:[]),
  ]}))
  const observations=new CollectionObservations(order),approval=new AbortController()
  const {signal:invalidated}=approval
  let revision=1,reads=0
  const provider:ProviderCollectionReader={
    async originals(){
      reads++
      return {key,revision,observations,invalidated,history:history.slice(0,revision),
        requestIds:history[revision-1].entries.map(e=>e.request.requestId),
        account:revision>1?{fundingId:identity.fundingId,officeId,credits:data.postings.slice(1)}:null}
    },
    nowMs:Date.now,
    approval:async()=>({invalidated,value:{...endpoint,approved:true,fromMs:Date.parse('2027-01-01'),
      untilMs:Date.parse('2027-02-01')}}),
    inbox:async()=>({invalidated,deliveries:[events[revision-1].eventId,...events.slice(0,revision).map(e=>e.eventId)]}),
    async verify(_,delivery){
      const event=events.find(e=>e.eventId===delivery)
      return event?{...endpoint,...event,invoiceId:key.invoiceId}:null
    },
  }
  const rows=caseRecords()
  let bankRevision:number|null=null,missing=false,bankReads=0
  const bankGuard=new AbortController()
  const owners:CollectionOwners={
    provider:{
      ...provider,
      async payments(scope,asOf){
        const book=await provider.originals(scope,asOf)
        return book&&{key:book.key,asOf,revision:book.revision,observations,requestIds:book.requestIds,invalidated,
          history:book.history.map(row=>({revision:row.revision,entries:row.entries.map(({request,checkout})=>({request,checkout}))}))}
      },
    },
    bank:{async statements(scope,asOf){
      bankReads++
      assert.deepEqual(scope,key)
      // Keep a distinct owner, including when both records exist.
      if(missing)return null
      return {key,asOf,revision:bankRevision??revision,invalidated:bankGuard.signal,
        account:revision>1?{fundingId:identity.fundingId,officeId,credits:data.postings.slice(1)}:null,
        history:history.slice(0,revision).map(row=>({revision:row.revision,
          entries:row.entries.map(({request,bank})=>({requestId:request.requestId,match:bank}))}))}
    }},
  }
  let published:CollectionOwners|null=owners,resolutions=0
  const read=async(hook?:Parameters<typeof caseConnection>[1])=>{
    const {db}=caseConnection(rows,hook)
    return renderToStaticMarkup(await SettlementCheck({db,dealId,async resolve(scope,day,session){
      resolutions++
      assert.deepEqual(scope,key)
      assert.equal(day,data.asOf)
      assert.equal(session,db)
      return published
    }}))
  }
  const missingProvider=async()=>renderToStaticMarkup(await SettlementCheck({db:caseConnection(rows).db,dealId,owners:null}))
  for(const role of ['sales','client']){
    rows.profiles[0].role=role
    assert.equal(await read(),'')
  }
  rows.profiles[0].role='admin'
  rows.deals[0].sales_user_id='other'
  assert.doesNotMatch(await read(),/円/)
  rows.deals[0].sales_user_id=officer.actorId
  assert.equal(resolutions,0)
  assert.equal(reads,0)
  assert.equal(bankReads,0)
  const absent=await missingProvider()
  assert.match(absent,/オンライン決済の受付は未確認/)
  assert.doesNotMatch(absent,/受付額|仕訳の照合額/)
  rows.client_payment_receipts=[]
  rows.client_payment_reports=[]
  Object.assign(rows.summary[1].payment_totals!,{gross_jpy:'0',net_jpy:'0'})
  const pending=await read()
  assert.match(pending,/オンライン決済の受付額 1,394円/)
  assert.match(pending,/銀行明細と仕訳は未確認/)
  Object.assign(rows,caseRecords())
  revision=2
  missing=true
  assert.doesNotMatch(await read(),/仕訳の照合額/)
  missing=false
  bankRevision=1
  assert.doesNotMatch(await read(),/仕訳の照合額/)
  bankRevision=null
  assert.match(await read(),/銀行明細と仕訳の照合額 2,745円/)
  published=null
  assert.equal(await read(),absent)
  published=owners
  const duplicate=await SettlementCheck({db:caseConnection(rows).db,dealId,owners,resolve:()=>owners})
  assert.doesNotMatch(renderToStaticMarkup(duplicate),/円/)
  const conflicted=renderToStaticMarkup(await SettlementCheck({db:caseConnection(rows).db,dealId,owners,provider}))
  assert.doesNotMatch(conflicted,/差引入金記録|受付額|仕訳の照合額/)
  revision=3
  Object.assign(rows.summary[1].payment_totals!,{refund_jpy:'250',net_jpy:'2537'})
  const corrected=await read()
  assert.match(corrected,/差引入金記録 2,537円/)
  assert.match(corrected,/決済元の返金 250円　異議 75円/)
  assert.match(corrected,/銀行明細と仕訳は未確認/)
  assert.doesNotMatch(corrected,/DEMO|providerId|eventId|2,745円/)
  assert.equal(await read(),corrected)
  const purchase=caseConnection(rows)
  const selected=await readCaseCollections(purchase.db,displayed,data.asOf,issuedCaseCollections(owners))
  assert.deepEqual([selected.invoice?.netJpy,selected.payment?.adjustments?.refundJpy,
    selected.payment?.adjustments?.disputedJpy,selected.payment?.bank],[2537,250,75,null])
  assert.equal(purchase.counts.has('factory_transfer_reports'),false)
  const direct=renderToStaticMarkup(await SettlementCheck({db:caseConnection(rows).db,dealId,provider}))
  assert.equal(direct,corrected)
  const revoked=await read((table,n)=>{if(table==='summary'&&n===2)approval.abort()})
  assert.match(revoked,/オンライン決済の受付は未確認/)
  assert.doesNotMatch(revoked,/異議 75円|受付額 1,394円/)
})

test('C05 | 案件の前受と残金。部分返金と異議の訂正は最新累計のみ、別入金への付替えでは解消しない',async()=>{
  const rows=caseRecords(),order={...order100,source:'record' as const}
  const sample=exerciseRecords(order100,buyer,'balance',Date.parse(exerciseNow),42)
  const requests=sample.requests.map(r=>({...r,order}))
  const key={clientId,dealId,agreementId,seq,actorId:officer.actorId,companyId,
    invoiceId:'inv',approvalId:'approved',agreementRevision:'D1'}
  const observations=new CollectionObservations(order)
  const revision=(revision:number,refund:number,dispute:number,move=false,reportId?:string)=>{
    const facts=requests.map((r,i)=>{
      const original=sample.sources.bank.match(r)!.fact
      const [refundJpy,disputedJpy]=i===Number(move)?[refund,dispute]:[0,0]
      return {...original,version:original.version+revision-1,refundJpy,disputedJpy,
        bankNetJpy:original.paidJpy-original.merchantFeeJpy-refundJpy-disputedJpy}
    })
    const bank=facts.map(confirmed)
    if(reportId)bank[0].reportId=reportId
    return {revision,requests,sources:mockSources([reported(facts[0])],[facts[0]],bank)}
  }
  const read=(current:CollectionRevision,prior:CollectionRevision[],seen=observations,hook?:Parameters<typeof caseConnection>[1])=>
    readCaseCollections(caseConnection(rows,hook).db,dealId,'2027-01-10',{read:async()=>({key,
      revision:current.revision,requestIds:requests.map(r=>r.requestId),collections:{...current,prior},
      invalidated:new AbortController().signal,observations:seen,account:null})})
  const initial=revision(1,0,0),part=revision(2,200,50),corrected=revision(3,250,75)
  const original=await read(initial,[])
  assert.deepEqual([original.payment?.matched,original.payment?.differenceJpy,original.payment?.bank],[true,0,null])
  const mismatch=await read(part,[initial])
  assert.equal(mismatch.payment?.adjustments?.refundTotalMatches,false)
  assert.match(mismatch.next!,/返金額の違い/)
  Object.assign(rows.summary[1].payment_totals!,{refund_jpy:'250',net_jpy:'2537'})
  const result=await read(corrected,[initial,part])
  assert.deepEqual(result.payment?.adjustments,{refundJpy:250,disputedJpy:75,undisputedJpy:2462,refundTotalMatches:true})
  assert.deepEqual([result.invoice?.differenceJpy,result.state,result.payment?.differenceJpy,result.payment?.bank,
    result.payment?.matched,result.canPost,result.canPay,result.canConfirm,result.canRelease],
    [250,'held',null,null,false,false,false,false,false])
  assert.doesNotMatch(JSON.stringify(result),/DEMO|statementId|reportId|providerId|actorId/)
  const moved=await read(revision(4,250,75,true),[initial,part,corrected],new CollectionObservations(order))
  assert.equal(moved.payment,null)
  assert.match(moved.next!,/訂正前/)
  assert.equal((await read(corrected,[initial],new CollectionObservations(order))).payment,null)
  const overlap=await read(corrected,[initial,part],observations,(table,n)=>{
    if(table==='summary'&&n===2)observations.begin(order,4)
  })
  assert.equal(overlap.payment,null)
  rows.client_payment_reports[0].id=rows.client_payment_receipts[0].report_id='replacement'
  assert.equal((await read(revision(4,250,75,false,'replacement'),[initial,part,corrected])).payment,null)
})

const unknown={state:'unverified',position:null}
function financeCase(){
  const rows=caseRecords()
  return {...rows,factory_final_terms:rows.factory_final_terms.map(t=>({...t,
    payment_mode:'partial_prepaid',upfront_usd:'45.0000',balance_due:'before_shipment'}))}
}

// Capture the two independent approval batches before the reader runs.
// The first debit was in the closed period. Its correction is in January's
// next open period. A balance alone cannot prove that transition.
async function currentCase(warehouse:CashCase['warehouse']=null,revision=2,planned:readonly CashPosting[]=[]){
  const data=await recordExample('USD'),[out,...credits]=data.postings
  const {asOf}=data,closedThrough='2027-01-07'
  const revised=booked({...out.book.source,revision:2,action:'correct',postedOn:'2027-01-08',
    replaces:out.book.entries[0].externalId},out.book.entries)
  const atClose=(book:typeof out.book)=>({...book,mapping:{...book.mapping,closedThrough}})
  const page={...data,warehouse,postings:[{...out,book:atClose(revised)},
    ...credits.map(p=>({...p,book:atClose(p.book)})),...planned]}
  const bank=source(page,revision)
  const originals=await bank.originals!(officer,identity)
  assert.ok(originals)
  const trial=new AbortController(),ledger=new AbortController()
  const close:CashClose={originals,through:'2027-01-10T02:50:00Z',validUntil:'2027-01-10T04:00:00Z',
    closedThrough,invalidated:trial.signal,totals:{complete:true,currency:'JPY',
      warehouseClose:warehouse?{scope:'case',companyId,officeId,fundingId:'DEMO-bank',
        from:'2027-01-01',through:'2027-01-10',closedThrough,companyInvoiceJpy:407,
        indexDigest:originals.indexDigest,postingDigest:originals.postingDigest}:null,
      bank:{debitJpy:2745,creditJpy:1950},receivables:{debitJpy:2787,creditJpy:2787},
      payables:{debitJpy:1900,creditJpy:1900},revenue:{creditJpy:2533,debitJpy:0},expenses:{debitJpy:1992,creditJpy:0}}}
  const approval=(book:typeof out.book):JournalApproval=>structuredClone({
    approvalId:'decision-'+book.entries.at(-1)!.externalId,externalId:book.entries.at(-1)!.externalId,
    status:'approved',source:book.source,mapping:book.mapping})
  const before=approval(out.book),after=approval(atClose(revised))
  const correction={evidenceId:'change-2',status:'approved',coverage:'whole',before,after,
    statementId:out.statementId,bankVersion:out.version} as const
  const ref={clientId,dealId,agreementId,seq,actorId:officer.actorId,companyId}
  const {bill}=data.suppliers[0].record
  const batches=[
    {key:{...ref,kind:'customer-receipt',invoiceId:'inv',approvalId:'approved',agreementRevision:'D1',revision:1},
      statements:credits.map(p=>({statementId:p.statementId,bankVersion:p.version,versions:[approval(p.book)]})),
      corrections:[]},
    {key:{...ref,kind:'supplier-settlement',orderId:'PO-CASH',supplierId:'DEMO-paper',termsId:'terms-CASH',
      invoiceId:bill.invoiceId,invoiceVersion:bill.version,invoiceDigest:bill.digest},
      statements:[{statementId:out.statementId,bankVersion:out.version,versions:[before,after]}],corrections:[correction]},
  ] as const
  const lookup=(key:Parameters<ClosingRecords['approvals']>[0])=>{
    const row=batches.find(b=>stableSnapshot(b.key)===stableSnapshot(key))
    return row && {...structuredClone(row),asOf,officeId,complete:true as const,invalidated:ledger.signal}
  }
  const closing:ClosingRecords={
    approvals:async key=>lookup(key)??null,
    periods:async key=>{
      const rows=lookup(key)
      return rows?{...rows,closedThrough,atApproval:rows.statements.flatMap(row=>row.versions.map(v=>
        ({externalId:v.externalId,closedThrough:v.mapping.closedThrough})))}:null
    },
    corrections:async key=>lookup(key)??null,
  }
  const fresh:CashFreshness={closing,nowMs:()=>Date.parse('2027-01-10T03:00:00Z'),current:async()=>close}
  const reader=new CashPositionReader(identity,bank)
  const open=(changes:Partial<CashFreshness>={},db=caseConnection(financeCase()).db)=>
    readCurrentCaseFinance(db,dealId,asOf,reader,{...fresh,...changes})
  return {open,closing,close,ledger,correction,bank,approval,postedCredits:page.postings.slice(1,credits.length+1)}
}

// Two independent, synthetic case balances. Neither the customer's paid
// invoice nor the warehouse's company invoice supplies these amounts.
const scheduled:CashPosting[]=[600,-1250].map((changeJpy,n)=>({...identity,day:'2027-01-11',
  requestId:'plan-'+n,statementId:'future-'+n,providerId:'forecast-'+n,sequence:2-n,version:1,
  currency:'JPY',book:null,state:'planned',changeJpy}))
function withSchedule(close:CashClose):CashClose{
  const {originals:{indexDigest,postingDigest},closedThrough,totals}=close
  return {...close,totals:{...totals,receivables:{debitJpy:3387,creditJpy:2787},
    payables:{debitJpy:1900,creditJpy:3150},outlook:{scope:'case',complete:true,count:2,companyId,
      officeId,fundingId:identity.fundingId,from:'2027-01-01',through:'2027-01-10',closedThrough,
      indexDigest,postingDigest,until:'2027-01-15'}}}
}

test('C05 | 独立した銀行明細と会計訂正の原本を同じ請求に照合し、同額の別取引や撤回を保留',async t=>{
  const now=Date.parse('2027-01-10T03:00:00Z'),asOf='2027-01-10'
  t.mock.timers.enable({apis:['Date'],now})
  const ref={clientId,dealId,agreementId,seq}
  const key={...ref,companyId,actorId:officer.actorId,invoiceId:'inv',approvalId:'approved',agreementRevision:'D1'}
  const order={...order100,source:'record' as const},observations=new CollectionObservations(order)
  const first={order,requestId:'DEMO-ADV',method:'checkout',expectedJpy:1394,openedMs:Date.parse(exerciseNow),
    expiresMs:Date.parse('2027-01-05T01:00:00Z')} as const
  const second={order,requestId:'DEMO-BAL',method:'bank',expectedJpy:1393,openedMs:Date.parse('2027-01-09T00:00:00Z'),
    expiresMs:Date.parse('2027-01-09T01:00:00Z')} as const
  const endpoint={companyId,connectionId:'checkout',approvalRevision:1,merchantId:'demo'}
  const payment={...ref,requestId:'DEMO-ADV',method:'checkout',providerId:'txn-A',version:4,currency:'JPY',
    capturedMs:Date.parse('2027-01-05T00:00:01Z'),paidJpy:1394,refundJpy:0,disputedJpy:0,merchantFeeJpy:42,bankNetJpy:1352} as const
  const event={eventId:'notification-A',fact:payment},invalidated=new AbortController().signal
  const provider:CollectionOwners['provider']={
    async payments(){return {key,asOf,revision:1,observations,invalidated,requestIds:['DEMO-ADV','DEMO-BAL'],
      history:[{revision:1,entries:[{request:first,checkout:{...endpoint,providerId:'txn-A',latest:payment,events:[event]}},
        {request:second,checkout:null}]}]}},
    approval:async()=>({invalidated,value:{...endpoint,approved:true,fromMs:Date.parse('2027-01-01'),untilMs:Date.parse('2027-02-01')}}),
    inbox:async()=>({invalidated,deliveries:['notification-A']}),
    verify:async()=>({...endpoint,...event,invoiceId:'inv'}),nowMs:()=>now,
  }

  // These account movements are authored independently. No event, payment,
  // exercise bank.match or journal supplied their identifiers or amounts.
  const bank=new AbortController(),ledger=new AbortController(),review=new AbortController()
  const header={key,asOf,complete:true} as const
  const statement={...header,evidenceId:'bank-export',revision:7,invalidated:bank.signal,credits:[
    {...identity,statementId:'wire-B',requestId:'DEMO-BAL',providerId:'wire-B',version:1,
      state:'confirmed',currency:'JPY',day:'2027-01-09',changeJpy:1393},
    {...identity,statementId:'wire-A',requestId:'DEMO-ADV',providerId:'txn-A',version:4,
      state:'confirmed',currency:'JPY',day:'2027-01-06',changeJpy:1352},
  ]} as const

  const sourceA={...base,kind:'customer-receipt',partyId:clientId,sourceId:'DEMO-ADV',originalId:'report-DEMO-ADV',
    bankReference:'wire-A',postedOn:'2027-01-06',amount:yen(1394),carryingJpy:1394,settledJpy:1394,feeJpy:42} as const
  const correction={...sourceA,action:'correct',postedOn:'2027-01-07',revision:2,replaces:'DEMO-ADV-1'} as const
  const sourceB={...base,kind:'customer-receipt',partyId:clientId,sourceId:'DEMO-BAL',originalId:'report-DEMO-BAL',
    bankReference:'wire-B',postedOn:'2027-01-09',amount:yen(1393),carryingJpy:1393,settledJpy:1393,feeJpy:0} as const
  const account={fundingId:'DEMO-bank',officeId,credits:[
    {...identity,requestId:'DEMO-ADV',providerId:'txn-A',version:4,statementId:'wire-A',day:'2027-01-06',
      state:'confirmed',currency:'JPY',changeJpy:1352,book:booked(correction,booked(sourceA).entries)},
    {...identity,requestId:'DEMO-BAL',providerId:'wire-B',version:1,statementId:'wire-B',day:'2027-01-09',
      state:'confirmed',currency:'JPY',changeJpy:1393,book:booked(sourceB)},
  ]} as const
  const accounting={...header,evidenceId:'ledger-export',revision:11,bankEvidenceId:'bank-export',bankRevision:7,
    invalidated:ledger.signal,account,collectionRevision:1,history:[{revision:1,entries:[
      {requestId:'DEMO-ADV',match:{reviewer:officer,statementId:'wire-A',reportId:'report-DEMO-ADV',fact:{
        ...ref,requestId:'DEMO-ADV',method:'checkout',providerId:'txn-A',version:4,currency:'JPY',
        capturedMs:Date.parse('2027-01-05T00:00:01Z'),paidJpy:1394,refundJpy:0,disputedJpy:0,merchantFeeJpy:42,bankNetJpy:1352}}},
      {requestId:'DEMO-BAL',match:{reviewer:officer,statementId:'wire-B',reportId:'report-DEMO-BAL',fact:{
        ...ref,requestId:'DEMO-BAL',method:'bank',providerId:'wire-B',version:1,currency:'JPY',
        capturedMs:Date.parse('2027-01-09T00:00:01Z'),paidJpy:1393,refundJpy:0,disputedJpy:0,merchantFeeJpy:0,bankNetJpy:1393}}},
    ]}]} as const

  const closedThrough='2025-11-30'
  const approve=(source:Source,externalId:string):JournalApproval=>structuredClone({source,externalId,
    mapping:{...mapping,dealId,partyId:clientId,closedThrough},status:'approved',approvalId:'approval-'+externalId})
  const before=approve(sourceA,'DEMO-ADV-1'),after=approve(correction,'DEMO-ADV-2'),last=approve(sourceB,'DEMO-BAL-1')
  const stamp={...header,key:{...key,kind:'customer-receipt',revision:1},invalidated:review.signal,officeId} as const
  const closing:ClosingRecords={
    approvals:async()=>({...stamp,statements:[{statementId:'wire-A',bankVersion:4,versions:[before,after]},
      {statementId:'wire-B',bankVersion:1,versions:[last]}]}),
    periods:async()=>({...stamp,closedThrough,atApproval:['DEMO-ADV-1','DEMO-ADV-2','DEMO-BAL-1'].map(externalId=>({externalId,closedThrough}))}),
    corrections:async()=>({...stamp,corrections:[{evidenceId:'amended-date',statementId:'wire-A',bankVersion:4,
      coverage:'whole',status:'approved',before,after}]}),
  }
  let queries=0
  const records:CollectionBankRecords={bank:{async credits(){queries++;return statement}},
    accounting:{journals:async()=>accounting},closing}
  const rows=caseRecords()
  function read(patch:Partial<CollectionBankRecords>={},hook?:Parameters<typeof caseConnection>[1]){
    return readCaseCollections(caseConnection(rows,hook).db,dealId,asOf,
      issuedCaseCollections({provider,bank:bindCollectionBank({...records,...patch})}))
  }
  rows.profiles[0].role='sales'
  assert.equal((await read()).invoice,null)
  assert.equal(queries,0)
  rows.profiles[0].role='admin'
  const result=await read()
  assert.equal(result.state,'read')
  assert.deepEqual(result.payment?.bank,{netJpy:2745,matchedEntries:2})
  assert.equal(result.payment?.revision,1)
  assert.doesNotMatch(JSON.stringify(result),/wire-A|txn-A|DEMO-ADV|bank-export|ledger-export/)
  const hold=async(...args:Parameters<typeof read>)=>{
    const pending=await read(...args)
    assert.equal(pending.state,'held')
    assert.deepEqual(pending.invoice,result.invoice)
    assert.equal(pending.payment,null)
  }
  await hold({bank:{credits:async()=>null}})
  await hold({accounting:{journals:async()=>null}})
  await hold({bank:{credits:async()=>({...statement,revision:8})}})
  await hold({bank:{credits:async()=>({...statement,key:{...key,invoiceId:'other'}})}})
  await hold({bank:{credits:async()=>({...statement,credits:[statement.credits[0],{...statement.credits[1],providerId:'txn-other'}]})}})
  await hold({accounting:{journals:async()=>({...accounting,collectionRevision:11})}})
  await hold({closing:{...closing,corrections:async()=>({...stamp,corrections:[]})}})
  // A whole cancellation follows the corrected journal. Keep the invoice,
  // but never offer its cancelled posting to the cash or payment projection.
  const cancel={...correction,action:'cancel',revision:3,replaces:after.externalId,postedOn:'2027-01-10'} as const
  const reversed=approve(cancel,'DEMO-ADV-3')
  const original=account.credits[0]
  const posted={...original,book:booked(cancel,original.book.entries)}
  const cancelled:CollectionBankRecords={bank:records.bank,
    accounting:{journals:async()=>({...accounting,revision:12,account:{...account,credits:[posted,account.credits[1]]}})},
    closing:{
      approvals:async()=>({...stamp,statements:[{statementId:'wire-A',bankVersion:4,versions:[before,after,reversed]},
        {statementId:'wire-B',bankVersion:1,versions:[last]}]}),
      periods:async()=>({...stamp,closedThrough,atApproval:[before,after,reversed,last].map(({externalId})=>({externalId,closedThrough}))}),
      corrections:async()=>({...stamp,corrections:[{evidenceId:'amended-date',statementId:'wire-A',bankVersion:4,
        coverage:'whole',status:'approved',before,after},{evidenceId:'void',statementId:'wire-A',bankVersion:4,
        coverage:'whole',status:'approved',before:after,after:reversed}]}),
    }}
  const history=()=>readIssuedCustomerAccounting(caseConnection(rows).db,dealId,asOf,{...cancelled,provider})
  rows.profiles[0].role='sales'
  const prior=queries
  assert.equal((await history()).journals,null)
  assert.equal(queries,prior)
  rows.profiles[0].role='admin'
  await hold(cancelled)
  const trace=await history()
  assert.deepEqual([trace.activeCount,trace.journals?.map(j=>j.state),trace.journals?.[0].currentExternalId],
    [1,['cancelled','active'],null])
  assert.equal(trace.journals?.[0].versions.at(-1)?.correctionId,'void')
  await hold({},(table,n)=>{if(table==='summary'&&n===2)bank.abort()})
})

test('O09/C05 | 同一請求の入金仕訳と残高のみ管理者照会に接続。別の売掛や訂正版で請求を上書きしない',async t=>{
  const now=Date.parse('2027-01-10T03:00:00Z')
  t.mock.timers.enable({apis:['Date'],now})
  const data=await recordExample('USD'),{order,collections,asOf}=data
  const key={clientId,dealId,agreementId,seq,actorId:officer.actorId,companyId,
    invoiceId:'inv',approvalId:'approved',agreementRevision:'D1'}
  const [advance,balance]=collections.requests
  const fact=collections.sources.bank.match(advance)!.fact
  const endpoint={companyId,connectionId:'checkout',approvalRevision:1,merchantId:'demo'}
  const event={eventId:reported(fact).eventId,fact}
  const issued={key,asOf,revision:1,invalidated:new AbortController().signal}
  const observations=new CollectionObservations(order)
  const credits=structuredClone(data.postings.slice(1))
  const receipts:CollectionOwners={
    provider:{
      async payments(){return {...issued,requestIds:[advance.requestId,balance.requestId],observations,
        history:[{revision:1,entries:[{request:advance,checkout:{...endpoint,providerId:fact.providerId,
          latest:fact,events:[event]}},{request:balance,checkout:null}]}]}},
      nowMs:()=>now,
      approval:async()=>({invalidated:issued.invalidated,value:{...endpoint,approved:true,fromMs:Date.parse('2027-01-01'),
        untilMs:Date.parse('2027-02-01')}}),
      inbox:async()=>({invalidated:issued.invalidated,deliveries:[event.eventId]}),
      verify:async()=>({...endpoint,...event,invoiceId:key.invoiceId}),
    },
    bank:{async statements(){return {...issued,account:{fundingId:identity.fundingId,officeId,credits},
      history:[{revision:1,entries:collections.requests.map(r=>({requestId:r.requestId,match:collections.sources.bank.match(r)}))}]}}},
  }
  const base=await currentCase(null,3,[scheduled[1]])
  const trial=withSchedule(base.close)
  const full={...trial,totals:{...trial.totals,receivables:base.close.totals.receivables,
    outlook:{...trial.totals.outlook!,count:1}}}
  const stop=new AbortController()
  let calls=0,closes=0
  function resolve(fixture:typeof base,close:CashClose,supplierClosings?:CashFreshness['supplierClosings']):CaseFundingResolver{
    const reader=new CashPositionReader(identity,fixture.bank)
    return async selection=>{
      calls++
      assert.deepEqual(selection,{...key,asOf})
      return {key:{...key,asOf},reader,invalidated:stop.signal,freshness:{
        closing:fixture.closing,supplierClosings,nowMs:()=>now,current:async()=>{closes++;return close}}}
    }
  }
  const owners={...receipts,funding:resolve(base,full)}
  const rows=financeCase()
  const render=async(source:CollectionOwners|CurrentCollectionRecords)=>renderToStaticMarkup(await SettlementCheck({
    db:caseConnection(rows).db,dealId,...('accounting' in source?{resolve:()=>source}:{owners:source})}))
  for(const role of ['sales','client']){
    rows.profiles[0].role=role
    assert.equal(await render(owners),'')
  }
  assert.equal(calls,0)
  rows.profiles[0].role='admin'
  const before=await render(receipts)
  assert.equal(await render(owners),before)
  assert.deepEqual([calls,closes],[1,2])
  const read=(source=owners,hook?:Parameters<typeof caseConnection>[1])=>
    readCaseCollections(caseConnection(rows,hook).db,dealId,asOf,issuedCaseCollections(source))
  const joined=await read()
  assert.ok('finance' in joined&&joined.finance)
  assert.deepEqual([joined.invoice?.totalJpy,joined.invoice?.differenceJpy,joined.payment?.bank?.netJpy,
    joined.finance.bank.creditedJpy,joined.finance.position.differenceJpy,joined.finance.statement.outlook?.differenceJpy],
    [2787,0,2745,2745,795,-455])
  assert.doesNotMatch(JSON.stringify(joined.finance),/statementId|requestId|fundingId|officeId|externalId|providerId/)
  function separate(result:Awaited<ReturnType<typeof read>>){
    assert.ok('finance' in result&&result.finance===null)
    assert.deepEqual(result.invoice,joined.invoice)
    assert.deepEqual(result.payment,joined.payment)
  }
  // The invoice, bank export and journals retain distinct issuers. Midnight
  // in Japan is still the previous UTC date. Only the scheduled debit is new.
  let providerTime=Date.parse('2027-01-09T14:59:59.999Z'),bankReads=0
  const record={...issued,complete:true as const}
  const entries=collections.requests.map(r=>({requestId:r.requestId,match:collections.sources.bank.match(r)}))
  // The invoice can receive a separately issued copy in a different
  // statement order. A replaced decision with unchanged amounts is not it.
  let replaced=false
  const closing:ClosingRecords={...base.closing,async approvals(key,day){
    const original=await base.closing.approvals(key,day)
    if(!original)return null
    const statements=[...original.statements].reverse()
    if(replaced)statements[0]={...statements[0],versions:statements[0].versions.map(v=>({...v,approvalId:'reissued'}))}
    return {...original,statements}
  }}
  const calendar={sample:async()=>({key,databaseDay:asOf,observedAt:new Date().toISOString(),invalidated:issued.invalidated})}
  const records={
    calendar,provider:{...receipts.provider,nowMs:()=>providerTime},funding:owners.funding,closing,
    bank:{async credits(){
      bankReads++
      return {...record,evidenceId:'bank-export',credits:credits.map(row=>{
        const {book,...credit}=row
        assert.ok(book)
        return credit
      })}
    }},
    accounting:{journals:async()=>({...record,evidenceId:'ledger-export',bankEvidenceId:'bank-export',
      bankRevision:1,collectionRevision:1,history:[{revision:1,entries}],
      account:{fundingId:identity.fundingId,officeId,credits:base.postedCredits}})},
  }
  const db=caseConnection(rows).db
  const today=bindCurrentCaseCollections(db,records)
  assert.equal((await today(dealId)).payment,null)
  const priorDay=await render(records)
  assert.match(priorDay,/オンライン決済の受付は未確認/)
  assert.doesNotMatch(priorDay,/受付額|仕訳の照合額/)
  providerTime++
  const duplicate=await SettlementCheck({db,dealId,owners:records,source:currentCollectionSource(records)})
  assert.doesNotMatch(renderToStaticMarkup(duplicate),/円/)
  assert.doesNotMatch(await render({...records,bank:{...records.bank,...owners.bank}}),/円/)
  rows.profiles[0].role='sales'
  assert.equal((await today(dealId)).invoice,null)
  assert.equal((await today(displayed)).invoice,null)
  assert.equal(await render(records),'')
  rows.profiles[0].role='admin'
  assert.equal((await today({...displayed,order:'another'})).invoice,null)
  rows.factory_purchase_orders.push({...rows.factory_purchase_orders[0],id:'another'})
  assert.equal((await today(displayed)).invoice,null)
  rows.factory_purchase_orders.pop()
  assert.equal(bankReads,0)
  const matched=await today(dealId)
  assert.deepEqual(matched,joined)
  assert.equal(bankReads,1)
  // The missing cost publication cannot suppress verified payment and closing records.
  assert.deepEqual(await bindCurrentCaseCollections(db,{...records,costs:null})(dealId),
    {...matched,orderCosts:null,next:'発注ごとの原価と訂正履歴を確認してください'})
  await t.test('同一担当・同一請求・同一資金原本だけを再読し、接続中の失効なら既読の金額も返さない',async()=>{
    const {provider,bank,accounting,closing,funding}=records
    const sources={provider,bank,accounting,closing,funding}
    const login=new AbortController()
    let samples=0,stopOn=0
    const session={invalidated:login.signal,async query(sql:string,params:readonly [string]){
      assert.equal(sql,invoiceDaySql)
      assert.deepEqual(params,[dealId])
      if(++samples===stopOn)login.abort()
      return {rows:[{...key,databaseDay:asOf,observedAt:new Date().toISOString()}]}
    }}
    const bound=bindAssignedInvoiceReview(db,dealId,session,sources)
    assert.equal((await bindAssignedInvoiceReview(db,dealId,null,sources).collections()).invoice,null)
    assert.equal((await bindAssignedInvoiceReview(db,dealId,session,null).cash()).actual,null)
    assert.equal((await Reflect.apply(bound.collections,null,['another'])).invoice,null)
    rows.profiles[0].role='sales'
    assert.equal((await bound.collections()).invoice,null)
    assert.equal((await bound.cash()).actual,null)
    rows.profiles[0].role='admin'
    assert.equal(samples,0)
    assert.deepEqual(await bound.collections(),joined)
    const closed=await bound.cash()
    assert.deepEqual([closed.state,closed.actual?.differenceJpy,closed.outlook?.differenceJpy,
      closed.canPay,closed.canPost,samples],['read',795,-455,false,false,4])
    const changed={...sources}
    const other=bindAssignedInvoiceReview(db,dealId,session,changed)
    changed.funding=resolve(base,full)
    assert.equal((await other.cash()).actual,null)
    assert.equal((await other.collections()).invoice,null)
    assert.equal(samples,4)
    stopOn=samples+2
    const stopped=await bound.collections()
    assert.ok(login.signal.aborted)
    assert.deepEqual([stopped.invoice,stopped.payment,'finance' in stopped,(await bound.cash()).actual],
      [null,null,false,null])
  })
  // The second sample comes from the invoice owner after the final read.
  // A held bank match is not an allocation and does not erase the invoice.
  let clockReads=0
  const different=await bindCurrentCaseCollections(db,{...records,calendar:{
    async sample(){
      const sample=await calendar.sample()
      return ++clockReads===1?sample:{...sample,databaseDay:'2027-01-09'}
    },
  }})(dealId)
  assert.equal(clockReads,2)
  assert.deepEqual([different.state,different.invoice,different.payment,'finance' in different&&different.finance],
    ['held',joined.invoice,null,null])
  // A separate supplier registry owns all three parts of the correction.
  // Even though base.closing could also answer, it is no longer a fallback.
  let corrections=0
  const factory:ClosingRecords={...base.closing,async corrections(selected,day){
    assert.ok(selected.kind==='supplier-settlement'&&selected.orderId==='PO-CASH'&&day===asOf)
    corrections++
    return base.closing.corrections!(selected,day)
  }}
  const byOrder=new Map([['PO-CASH',factory]])
  const split={...records,funding:resolve(base,full,byOrder)}
  const reopened=bindCurrentCaseCollections(db,split)
  assert.deepEqual(await reopened(displayed),joined)
  assert.equal(corrections,1)
  byOrder.clear()
  separate(await reopened(displayed))
  byOrder.set('PO-CASH',{...factory,corrections:async()=>null})
  separate(await reopened(dealId))
  byOrder.set('PO-CASH',factory)
  const changed=financeCase()
  const cancelled=caseConnection(changed,(table,n)=>{
    if(table==='factory_purchase_orders'&&n===2)changed.factory_purchase_orders[0].status='cancelled'
  })
  const blocked=await bindCurrentCaseCollections(cancelled.db,{...records,funding:null})(displayed)
  assert.deepEqual([blocked.invoice,blocked.payment],[null,null])
  const atRead=closes
  const moved=caseConnection(rows,table=>{
    if(table==='summary'&&closes===atRead+2)byOrder.set('PO-CASH',{...factory})
  })
  separate(await bindCurrentCaseCollections(moved.db,split)(dealId))
  replaced=true
  separate(await today(dealId))
  replaced=false
  assert.equal(await render(records),before)
  const shared=renderToStaticMarkup(await SettlementCheck({db,dealId,
    source:currentCollectionSource(records),supplierRecords:()=>null}))
  assert.match(shared,/オンライン決済の受付額 1,394円/)
  assert.match(shared,/銀行明細と仕訳の照合額 2,745円/)
  assert.match(shared,/工場への支払い・仕訳　未確認/)
  assert.doesNotMatch(shared,/bank-export|ledger-export|DEMO|journal|仕入原価/)
  const mixed=await bindCurrentCaseCollections(db,{...records,accounting:{journals:async()=>({
    ...await records.accounting.journals(),key:{...key,invoiceId:'other'},
  })}})(dealId)
  assert.deepEqual([mixed.state,mixed.invoice,mixed.payment],['held',joined.invoice,null])
  const other=await currentCase(null,4,scheduled)
  separate(await read({...receipts,funding:resolve(other,withSchedule(other.close))}))
  const old=credits[0].book.entries[0]
  credits[0].book.entries[0]={...old,externalId:'other-credit'}
  separate(await read())
  credits[0].book.entries[0]=old
  const prior=closes
  separate(await read(owners,table=>{if(table==='summary'&&closes===prior+2)stop.abort()}))
  assert.ok(stop.signal.aborted)
  const rollover=caseConnection(rows,(table,n)=>{
    if(table==='summary'&&n===2)t.mock.timers.setTime(Date.parse('2027-01-10T15:00:00Z'))
  })
  const expired=await bindCurrentCaseCollections(rollover.db,{...records,funding:null})(dealId)
  assert.deepEqual([expired.state,expired.invoice,expired.payment],['held',null,null])
})

test('O09 | 担当管理者だけが訂正仕訳・試算表の残高と同じ原本で資金予定を確認する。実績、利益には加算しない',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const {bank,close,closing}=await currentCase(null,3,scheduled)
  const issued=withSchedule(close),reader=new CashPositionReader(identity,bank)
  const stop=new AbortController(),day=close.originals.head.asOf
  let calls=0,reads=0
  const resolve:CaseFundingResolver=async key=>{
    calls++
    return {key,reader,invalidated:stop.signal,freshness:{closing,nowMs:()=>Date.parse(close.through),
      async current(){reads++;return issued}}}
  }
  const inspect=(rows=financeCase())=>readCurrentCaseFinance(caseConnection(rows).db,dealId,day,resolve)
  const other=financeCase()
  other.profiles[0].role='sales'
  const denied=await inspect(other)
  assert.deepEqual([denied.statement,denied.review,calls,reads],[null,null,0,0])
  const view=await inspect()
  assert.deepEqual([calls,reads],[1,2])
  assert.deepEqual(view.statement?.outlook,{through:'2027-01-15',openingDifferenceJpy:795,receiptsJpy:600,
    paymentsJpy:1250,differenceJpy:145,maximumTiedJpy:455,movements:[
      {day:'2027-01-11',changeJpy:-1250},{day:'2027-01-11',changeJpy:600}]})
  assert.deepEqual(view.review?.bank,{creditedJpy:2745,debitedJpy:1950,matchedJournals:3,corrections:1})
  assert.deepEqual([view.funding.position?.differenceJpy,view.statement?.profitJpy,view.statement?.movements.length,
    view.canPost,view.canPay],[795,541,3,false,false])
  assert.doesNotMatch(JSON.stringify(view),/providerId|statementId|requestId|officeId|plan-0|forecast-1|postingDigest/)
  stop.abort()
  const revoked=await inspect()
  assert.deepEqual([revoked.statement,revoked.review?.bank,revoked.funding,reads],[null,null,unknown,2])
})

function invoiceDay(){
  return {key:{clientId,dealId,agreementId,seq,actorId:officer.actorId,companyId,
    invoiceId:'inv',approvalId:'approved',agreementRevision:'D1'},databaseDay:'2027-01-10',
    observedAt:'2027-01-10T03:00:00Z',invalidated:new AbortController().signal}
}

test('O09/K07 | 案件だけを選び、当日の管理者に締め・実績・見込みを別々に返す。別帳簿・失効は保留',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const {bank,close,closing}=await currentCase(null,3,scheduled)
  const issued=withSchedule(close),reader=new CashPositionReader(identity,bank),stop=new AbortController()
  let trial=issued,reads=0
  const resolve:CaseFundingResolver=async key=>{
    reads++
    return {key,reader,invalidated:stop.signal,freshness:{closing,nowMs:Date.now,current:async()=>trial}}
  }
  const rows=financeCase(),{db}=caseConnection(rows)
  let samples=0
  const calendar={async sample(){samples++;return invoiceDay()}}
  const review=bindCaseCashReview(db,resolve,calendar)
  const held={state:'held',close:null,actual:null,outlook:null,canPay:false,canPost:false}
  for(const role of ['sales','client']){
    rows.profiles[0].role=role
    assert.deepEqual(await review(dealId),held)
  }
  rows.profiles[0].role='admin'
  rows.deals[0].sales_user_id='other'
  assert.deepEqual(await review(dealId),held)
  rows.deals[0].sales_user_id=officer.actorId
  assert.deepEqual(await bindCaseCashReview(db,resolve)(dealId),held)
  assert.deepEqual([reads,samples],[0,0])
  const expected={state:'read',close:{asOf:'2027-01-10',closedThrough:issued.closedThrough,through:issued.through},
    actual:{creditedJpy:2745,debitedJpy:1950,differenceJpy:795,maximumTiedJpy:598,negativeDays:3,matchedJournals:3,corrections:1},
    outlook:{through:'2027-01-15',openingDifferenceJpy:795,receiptsJpy:600,paymentsJpy:1250,
      differenceJpy:145,maximumTiedJpy:455},canPay:false,canPost:false}
  assert.deepEqual(await review(dealId),expected)
  assert.equal(samples,2)
  assert.deepEqual(await bindCaseCashReview(db,null,calendar)(dealId),held)
  for(const change of ['day','revocation']){
    const prior=new AbortController()
    let observations=0
    const changed=bindCaseCashReview(db,resolve,{async sample(){
      if(++observations===1)return {...invoiceDay(),invalidated:prior.signal}
      if(change==='day')return {...invoiceDay(),databaseDay:'2027-01-09'}
      prior.abort()
      return invoiceDay()
    }})
    assert.deepEqual(await changed(dealId),held)
    assert.equal(observations,2)
  }
  assert.deepEqual(await review(dealId),expected)
  const control=issued.totals.outlook!
  for(const change of [{companyId:'other'},{officeId:'other'},{fundingId:'other'},{from:'2027-01-08'}]){
    trial={...issued,totals:{...issued.totals,outlook:{...control,...change}}}
    assert.deepEqual(await review(dealId),held)
  }
  trial=issued
  const settled=await currentCase()
  const history=new CashPositionReader(identity,settled.bank)
  const actual=bindCaseCashReview(db,async key=>({key,reader:history,invalidated:stop.signal,
    freshness:{closing:settled.closing,nowMs:Date.now,current:async()=>settled.close}}),calendar)
  assert.deepEqual(await actual(dealId),{...expected,outlook:null})
  // Only an independent, complete zero-row schedule and cleared trial
  // balances allow the posted amount to carry through the forecast horizon.
  const cleared=await currentCase(null,4)
  const zero={...withSchedule(cleared.close).totals.outlook!,count:0}
  const totals={...cleared.close.totals,outlook:zero}
  Object.assign(bank,cleared.bank)
  trial={...cleared.close,totals:{...totals,payables:issued.totals.payables}}
  assert.deepEqual(await review(dealId),held)
  trial={...cleared.close,totals}
  assert.deepEqual(await review(dealId),{...expected,outlook:{through:zero.until,openingDifferenceJpy:795,
    receiptsJpy:0,paymentsJpy:0,differenceJpy:795,maximumTiedJpy:0}})
  stop.abort()
  assert.deepEqual(await actual(dealId),held)
  t.mock.timers.setTime(Date.parse(issued.validUntil))
  const expired=bindCaseCashReview(db,async key=>({key,reader,invalidated:new AbortController().signal,
    freshness:{closing,nowMs:Date.now,current:async()=>issued}}),calendar)
  assert.deepEqual(await expired(dealId),held)
})

test('O09/K07 | 担当の最終確認中に同額の訂正版を再照会したら、先の帳簿を返さない',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const first=await currentCase(null,3,scheduled)
  const next=await currentCase(null,4,scheduled.map(row=>({...row,day:'2027-01-12'})))
  const reader=new CashPositionReader(identity,first.bank),guard=new AbortController()
  let reads=0,active=first
  const {db}=caseConnection(financeCase())
  const review=bindCaseCashReview(db,async key=>({key,reader,invalidated:guard.signal,
    freshness:{closing:active.closing,nowMs:Date.now,async current(){reads++;return withSchedule(active.close)}}}),
    {sample:async()=>invoiceDay()})
  const login=db.auth.getUser.bind(db.auth)
  let latest:Awaited<ReturnType<typeof review>>|undefined
  db.auth.getUser=async()=>{
    if(reads===2&&active===first){
      active=next
      Object.assign(first.bank,next.bank)
      latest=await review(dealId)
    }
    return login()
  }
  assert.deepEqual(await review(dealId),{state:'held',close:null,actual:null,outlook:null,canPay:false,canPost:false})
  assert.equal(latest?.outlook?.differenceJpy,145)
  assert.deepEqual(await review(dealId),latest)
})

test('O09 | 欠測、旧締め、別の帳簿・期間、予定の二重計上、照会中の訂正は金額不明。相手先の受取を保持',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const {open,close}=await currentCase(null,3,scheduled)
  const current=withSchedule(close),{totals}=current,plan=totals.outlook!
  const rejected=(result:Awaited<ReturnType<typeof open>>)=>{
    assert.deepEqual([result.statement,result.review?.bank,result.funding,result.receipts.state],[null,null,unknown,'read'])
  }
  for(const outlook of [null,{...plan,officeId:'another'},{...plan,companyId:'another'},
    {...plan,from:'2027-01-06'},{...plan,through:'2027-01-11'},{...plan,closedThrough:'2027-01-06'},
    {...plan,count:1},{...plan,until:'2027-01-10'},{...plan,indexDigest:'other'},{...plan,postingDigest:'other'}]){
    rejected(await open({current:async()=>({...current,totals:{...totals,outlook}})}))
  }
  const stale={...current,totals:{...totals,receivables:{debitJpy:3386,creditJpy:2787}}}
  rejected(await open({current:async()=>stale}))
  let reads=0
  rejected(await open({current:async()=>++reads===1?current:stale}))
  assert.equal(reads,2)
  for(const change of [{day:null},{day:'2027-01-10'},{changeJpy:null},{sequence:1},
    {providerId:scheduled[1].providerId},{requestId:scheduled[1].requestId},{fundingId:'foreign'}]){
    const sample=await currentCase(null,3,[{...scheduled[0],...change},scheduled[1]])
    rejected(await sample.open({current:async()=>withSchedule(sample.close)}))
  }
  assert.equal((await open({current:async()=>current})).statement?.outlook?.differenceJpy,145)
})

test('O08/K08 | 同じ帳簿・期間の月報訂正と仕訳再訂正を再照会。配賦・利益確定や口座への加算なし',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const {warehouse:w}=await recordExample('USD')
  const {offer}=w,orderId='PO-CASH',closedThrough='2027-01-07',month='2026-12'
  const terms={...w.terms,month}
  const statement={...w.statement,month,movements:w.statement.movements.map(row=>({...row,
    occurred_on:month+row.occurred_on.slice(7),created_at:month+row.created_at.slice(7)}))}
  const invoice={...w.bill,document_number:'STI-202701-001',confirmed_by:'issuer',created_at:'2027-01-05T00:00:00Z',
    input:{...w.bill.input,month,issue_date:'2027-01-05',due_date:'2027-01-31'},
    issuer:{...w.bill.issuer,registration_number:'DEMO-registration'}}
  const old=booked({...w.book.source,postedOn:invoice.input.issue_date})
  const correct=(previous:typeof old,postedOn:string)=>booked({...old.source,action:'correct',
    revision:previous.source.revision+1,replaces:previous.entries.at(-1)!.externalId,postedOn},previous.entries)
  const atClose=(book:typeof old)=>({...book,mapping:{...book.mapping,closedThrough}})
  const mid=atClose(correct(old,'2027-01-08')),latest=atClose(correct(mid,'2027-01-09'))
  const first=await currentCase({...w,terms,statement,book:atClose(old),bill:invoice})
  const second=await currentCase({...w,terms,statement,reportRevision:2,book:latest,bill:invoice},3)
  const key={clientId,dealId,agreementId,seq,companyId,orderId,asOf:'2027-01-10',month:statement.month,
    actorId:officer.actorId,agreementRevision:'D1',variantId:'cup',specRevision:statement.specRevision,
    supplierId:'DEMO-paper',quoteId:'q1',priceRevision:'price',units:100,unit:'個',billingId:'billing',
    invoiceId:'warehouse',invoiceVersion:1,number:invoice.document_number,issuedAt:invoice.created_at,requestId:'issue',
    confirmedBy:invoice.confirmed_by,issuer:invoice.issuer.name,registration:invoice.issuer.registration_number,
    reportId:statement.evidenceId,issueDate:invoice.input.issue_date,dueDate:invoice.input.due_date,totalJpy:407}
  const original:StorageReportApproval={approvalId:'signed-1',approvedOn:'2027-01-04',action:'approve',replaces:null,
    status:'approved',coverage:'whole',monthly:{scope:'company',complete:true,reportRevision:1,statement,
      receipts:[{shipmentId:'in',lineId:'goods',movementId:'arrival'}]}}
  const amended:StorageReportApproval={...original,approvalId:'signed-2',action:'correct',
    approvedOn:'2027-01-08',replaces:original.approvalId,monthly:{...original.monthly,reportRevision:2}}
  const current=(revised:boolean,binding=key,correction=amended)=>{
    const controller=new AbortController()
    const part=<T,>(record:T)=>async()=>({key:binding,record:structuredClone(record),invalidated:controller.signal})
    const reports=revised?[correction,original]:[original],{approvalId,monthly}=reports[0]
    const versions=(revised?[old,mid,latest]:[old]).map(first.approval)
    const corrections=versions.slice(1).map((after,i)=>({evidenceId:'amend-'+i,status:'approved' as const,
      coverage:'whole' as const,before:versions[i],after}))
    const records:StorageAccountingRecords={contract:part({terms,offer}),warehouse:part(monthly),
      reports:part({complete:true as const,versions:reports}),book:part(revised?latest:atClose(old)),
      approvals:part({officeId,closedThrough,complete:true as const,reportApprovalId:approvalId,
        monthly,terms,versions,corrections})}
    return {storage:{orderId,records},controller}
  }
  const rows=financeCase()
  rows.factory_purchase_orders[0].spec=rows.deal_quotes[0].spec_revision=rows.deal_product_variants[0].spec_revision=
    rows.price_offers[0].items[0].options[0].spec_revision=statement.specRevision
  const read=(fresh:Partial<CashFreshness>)=>first.open(fresh,caseConnection(rows).db)
  const before=current(false),after=current(true)
  const trial=first.close.totals.warehouseClose!
  const published=(close:CashClose,warehouseClose:typeof trial|null)=>async()=>
    ({...close,totals:{...close.totals,warehouseClose}})
  for(const mismatch of [null,{...trial,officeId:'other'},{...trial,from:'2027-01-06'},{...trial,companyInvoiceJpy:408}]){
    const held=await read({storage:before.storage,current:published(first.close,mismatch)})
    assert.equal(held.statement,null)
    assert.equal(held.receipts.state,'read')
    assert.deepEqual(held.funding,unknown)
  }
  const initial=await read({storage:before.storage})
  assert.deepEqual(initial.statement?.storage,{scope:'company',month:statement.month,invoiceVersion:1,reportRevision:1,
    journalRevision:1,matchedInvoiceJpy:407,orderShareJpy:null})
  const other={...key,orderId:'PO-REFERENCE',quoteId:'q2',variantId:'large',specRevision:'large-1'}
  const linked=current(true,other)
  const references=new Map([[other.orderId,linked.storage.records]])
  const foreign=await read({storage:{...before.storage,references}})
  assert.equal(foreign.statement,null)
  assert.equal(foreign.receipts.state,'read')
  // This case has only one assigned PO. Check the two separately retained
  // reference sets directly without inventing an extra authorised purchase.
  const proof=async(records:StorageAccountingRecords)=>readStorageClosing(officer,key,
    {...w,terms,statement,reportRevision:2,book:latest,bill:invoice},officeId,closedThrough,after.storage.records,
    [{order:other,records}])
  const shared=await proof(linked.storage.records)
  assert.equal(shared.versions.length,3)
  assert.equal(shared.changes.length,2)
  await assert.rejects(proof(current(false,other).storage.records))
  linked.controller.abort()
  assert.ok(shared.guards.some(signal=>signal.aborted))
  Object.assign(first.bank,second.bank)
  const changes={current:async()=>second.close,storage:after.storage}
  assert.equal((await read({...changes,storage:before.storage})).statement,null)
  assert.equal((await read({...changes,current:published(second.close,trial)})).statement,null)
  // The register, approval and amended report agree with each other, but
  // their receipt must still identify the inbound in the published close.
  const [arrival]=amended.monthly.receipts
  for(const receipts of [[],[{...arrival,movementId:'shipment-1'}],[arrival,arrival]]){
    const correction={...amended,monthly:{...amended.monthly,receipts}}
    const mismatch=await read({...changes,storage:current(true,key,correction).storage})
    assert.equal(mismatch.statement,null)
    assert.deepEqual(mismatch.funding,unknown)
    assert.equal(mismatch.receipts.state,'read')
  }
  const updated=await read(changes)
  assert.deepEqual(updated.statement?.storage,{...initial.statement.storage,reportRevision:2,journalRevision:3})
  assert.deepEqual([initial.statement.profitJpy,updated.statement.profitJpy],[null,null])
  assert.deepEqual(updated.review?.bank,{creditedJpy:2745,debitedJpy:1950,matchedJournals:3,corrections:1})
  assert.deepEqual(updated.review?.bank,initial.review?.bank)
  assert.equal(updated.funding.position?.differenceJpy,795)
  assert.doesNotMatch(JSON.stringify(updated),/DEMO-registration|externalId|approvalId|evidenceId|companyId/)
  let reads=0
  const revoked=await read({...changes,current:async()=>{if(++reads===2)after.controller.abort();return second.close}})
  assert.equal(revoked.statement,null)
  assert.equal((await read(changes)).statement,null)
  assert.deepEqual(await read({...changes,storage:current(true).storage}),updated)
  const forecast=await currentCase({...w,terms,statement,reportRevision:2,book:latest,bill:invoice},4,scheduled)
  const issued=withSchedule(forecast.close),approved=current(true).storage
  const joined=await forecast.open({storage:approved,current:async()=>issued},caseConnection(rows).db)
  assert.deepEqual(joined.statement?.storage,updated.statement?.storage)
  assert.deepEqual([joined.statement?.profitJpy,joined.statement?.outlook?.differenceJpy,
    joined.funding.position?.differenceJpy],[null,145,795])
  const differentPeriod={...issued,totals:{...issued.totals,outlook:{...issued.totals.outlook!,from:'2027-01-02'}}}
  const held=await forecast.open({storage:approved,current:async()=>differentPeriod},caseConnection(rows).db)
  assert.equal(held.statement,null)

  // The case crosses midnight in Japan during the final close. Its owner
  // still serves the previous day's snapshot and clock, including the stored
  // company charge. Retain the separately verified receipt, never the trial.
  const midnight=Date.parse('2027-01-11T00:00:00+09:00')
  t.mock.timers.setTime(midnight-1)
  const closing={...issued,validUntil:'2027-01-11T00:30:00+09:00'}
  let closes=0
  const inspect=()=>forecast.open({storage:approved,supplierClosings:new Map([[orderId,forecast.closing]]),
    nowMs:()=>midnight-1,async current(){
      if(++closes===2)t.mock.timers.setTime(midnight)
      return closing
    }},caseConnection(rows).db)
  const crossed=await inspect()
  assert.deepEqual(crossed.receipts,joined.receipts)
  assert.deepEqual([crossed.statement,crossed.review?.bank,crossed.funding],[null,null,unknown])
  assert.deepEqual(await inspect(),crossed)
  assert.equal(closes,2)
})

test('O09 | 担当者の合意版・自社入出金と独立した締め後の訂正を照合。資金差額と案件利益を区別',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const {open,close,closing,correction}=await currentCase()
  const rows=financeCase(),saved=structuredClone(rows)
  const view=await open({},caseConnection(rows).db)
  assert.deepEqual(view.review?.bank,{creditedJpy:2745,debitedJpy:1950,matchedJournals:3,corrections:1})
  assert.deepEqual(view.funding.position,{differenceJpy:795,maximumTiedJpy:598,negativeDays:3})
  assert.deepEqual(view.statement,{scope:'case',through:close.through,closedThrough:'2027-01-07',
    movements:[{day:'2027-01-05',changeJpy:1352},{day:'2027-01-06',changeJpy:-1950},
      {day:'2027-01-09',changeJpy:1393}],receivableJpy:0,payableJpy:0,revenueJpy:2533,expenseJpy:1992,profitJpy:541})
  assert.deepEqual([view.canPost,view.canPay],[false,false])
  assert.doesNotMatch(JSON.stringify(view),/statementId|officeId|externalId|approvalId|evidenceId|companyId/)
  assert.deepEqual(rows,saved)
  const replaced=await open({closing:{...closing,corrections:async(...args)=>{
    const part=await closing.corrections!(...args)
    return part?.corrections.length?{...part,corrections:[{...correction,evidenceId:'other'}]}:part
  }}})
  assert.equal(replaced.statement,null)
  assert.deepEqual(await open(),view)
})

test('O09 | 同じ担当の会社・合意・請求に限って資金原本を選択し、訂正と一括失効を照合',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const {bank,open,close,closing}=await currentCase()
  const reader=new CashPositionReader(identity,bank)
  const key={clientId,dealId,agreementId,seq,companyId,actorId:officer.actorId,asOf:'2027-01-10',
    invoiceId:'inv',approvalId:'approved',agreementRevision:'D1'}
  const grant=new AbortController()
  let reads=0,revoke=false
  const freshness={closing,nowMs:()=>Date.parse(close.through),current:async()=>{
    reads++
    if(revoke && reads===2)grant.abort()
    return close
  }}
  const source={key,reader,freshness,invalidated:grant.signal}
  const selected:unknown[]=[]
  const inspect=(value:Awaited<ReturnType<CaseFundingResolver>>,db=caseConnection(financeCase()).db)=>
    readCurrentCaseFinance(db,dealId,key.asOf,async query=>{selected.push(query);return value})
  const moved=financeCase()
  const denied=await inspect(source,caseConnection(moved,(table,n)=>{
    if(table==='profiles' && n===2)moved.deals[0].sales_user_id='other'
  }).db)
  assert.equal(denied.receipts.state,'held')
  assert.equal(selected.length,0)
  for(const missing of [null,{...source,key:{...key,companyId:'other'}},{...source,key:{...key,invoiceId:'old'}}]){
    const result=await inspect(missing)
    assert.equal(result.receipts.state,'read')
    assert.deepEqual([result.statement,result.review?.bank,result.funding],[null,null,unknown])
  }
  assert.equal(reads,0)
  assert.deepEqual(await inspect(source),await open())
  assert.equal(reads,2)
  assert.deepEqual(selected.at(-1),key)
  const reassigned=financeCase()
  let updates=0
  const changed=await inspect({...source,freshness:{...freshness,current:async()=>{
    if(++updates===2)reassigned.profiles[0].role='sales'
    return close
  }}},caseConnection(reassigned).db)
  assert.equal(changed.receipts.state,'held')
  assert.deepEqual([changed.statement,changed.review,changed.funding],[null,null,unknown])
  reads=0
  revoke=true
  const revoked=await inspect(source)
  assert.ok(grant.signal.aborted)
  assert.deepEqual([revoked.statement,revoked.review?.bank,revoked.funding],[null,null,unknown])
  assert.equal(revoked.receipts.state,'read')
})

test('O09 | 会社・合意・締め・訂正原票の矛盾や失効時は資金不明。確認済の請求と相手先受取を維持',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const {open,close,closing,ledger,correction}=await currentCase()
  const {originals,totals}=close
  let count=0,reads=0
  const faults:Record<string,Partial<CashFreshness>>={
    '会社違い':{current:async()=>({...close,originals:{...originals,head:{...originals.head,companyId:'foreign'}}})},
    '締めなし':{closing:null},'帳簿なし':{current:async()=>null},
    '口座不一致':{current:async()=>({...close,totals:{...totals,bank:{...totals.bank,creditJpy:1949}}})},
    '期限切れ':{nowMs:()=>Date.parse(close.validUntil)},
    '締めのずれ':{current:async()=>({...close,closedThrough:'2027-01-06'})},
    '最終読取で原価変更':{current:async()=>++reads===1?close:{...close,totals:{...totals,
      expenses:{...totals.expenses,debitJpy:1993}}}},
    '別の帳簿':{closing:{...closing,periods:async(...args)=>{
      const p=await closing.periods(...args)
      return p && {...p,officeId:'another-office'}
    }}},
    '当時の締めなし':{closing:{...closing,periods:async(...args)=>{
      const p=await closing.periods(...args)
      return p && {...p,atApproval:p.atApproval.slice(1)}
    }}},
    '合意版不一致':{closing:{...closing,approvals:async(...args)=>{
      const p=await closing.approvals(...args)
      return p?.key.kind==='customer-receipt'?{...p,key:{...p.key,agreementRevision:'old'}}:p
    }}},
    '訂正原票なし':{closing:{...closing,corrections:undefined}},
    '承認前':{closing:{...closing,corrections:async(...args)=>{
      const p=await closing.corrections!(...args)
      return p?.corrections.length?{...p,corrections:[{...correction,status:'pending'}]}:p
    }}},
    '訂正前の差替':{closing:{...closing,corrections:async(...args)=>{
      const p=await closing.corrections!(...args)
      return p?.corrections.length?{...p,corrections:[{...correction,before:correction.after}]}:p
    }}},
    '最終照合中に撤回':{current:async()=>{if(++count===2)ledger.abort();return close}},
  }
  for(const [name,change] of Object.entries(faults)){
    const view=await open(change)
    assert.deepEqual(view.funding,unknown,name)
    assert.equal(view.statement,null,name)
    assert.equal(view.review?.bank,null,name)
    assert.equal(view.receipts.state,'read',name)
    assert.equal(view.receipts.customer.netJpy,2787,name)
    assert.equal(view.review?.schedule[0].receivedUsd,'90.0000',name)
  }
  assert.deepEqual([reads,count],[2,2])
})

test('O09 | 他担当・営業は会計原本を照会せず、照会中の権限喪失は記録も伏せる',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2027-01-10T03:00:00Z')})
  const {open,close}=await currentCase()
  let calls=0
  for(const fault of ['営業','他担当','移管']){
    const rows=financeCase()
    if(fault==='営業')rows.profiles[0].role='sales'
    if(fault==='他担当')rows.deals[0].sales_user_id='other'
    const {db}=caseConnection(rows,(name,n)=>{
      if(fault==='移管' && name==='profiles' && n===2)rows.profiles[0].role='sales'
    })
    const view=await open({current:async()=>{calls++;return close}},db)
    assert.equal(view.receipts.state,'held',fault)
    assert.deepEqual([view.review,view.statement,view.funding],[null,null,unknown],fault)
    assert.equal(calls,fault==='移管'?1:0,fault)
  }
})

test('案件経理 | 支払予定・工場受取・口座を分け、訂正後の仕訳を一度だけ数える',async()=>{
  const data=await recordExample('USD'),[out,...credits]=data.postings
  const book=booked({...out.book.source,revision:2,action:'correct',postedOn:'2027-01-08',
    replaces:out.book.entries[0].externalId},out.book.entries)
  const rows=financeCase(),before=structuredClone(rows),{db,counts}=caseConnection(rows)
  const reader=new CashPositionReader(identity,source({...data,postings:[{...out,book},...credits]},2))
  const result=await readCaseFinance(db,dealId,data.asOf,reader)
  assert.deepEqual(result.review,{customer:{upfrontJpy:1394,balanceJpy:1393,balanceDue:'after_delivery'},
    schedule:[{orderId:'PO-CASH',version:1,upfrontUsd:'45.0000',balanceUsd:'45.0000',balanceDue:'before_shipment',
      reportedUsd:'90.0000',receivedUsd:'90.0000'}],
    bank:{creditedJpy:2745,debitedJpy:1950,matchedJournals:3,corrections:1},next:null})
  assert.equal(result.funding.position?.differenceJpy,795)
  assert.deepEqual([result.canPay,result.canPost],[false,false])
  assert.doesNotMatch(JSON.stringify(result),/statementId|officeId|fundingId|approvalId|externalId|recipientReceiptId/)
  assert.deepEqual(rows,before)
  for(const key of Object.keys(rows))assert.equal(counts.get(key),2,key)
  rows.factory_bank_acknowledgments.length=0
  const waiting=await readCaseFinance(db,dealId,data.asOf,null)
  assert.deepEqual(waiting.funding,unknown)
  assert.equal(waiting.review?.schedule[0].receivedUsd,null)
  assert.equal(waiting.review?.bank,null)
  assert.equal(waiting.review?.next,'同じ送金報告で工場の受取を確認する')
})

test('案件経理 | 失権・前払額不整合と重複仕訳を保留。口座未接続は未確認',async()=>{
  const data=await recordExample('USD'),[out,...credits]=data.postings
  const rows=financeCase(),{db}=caseConnection(rows)
  const missing=await readCaseFinance(db,dealId,data.asOf,null)
  assert.equal(missing.review?.bank,null)
  assert.ok(missing.review?.next)
  const duplicate={...out.book,entries:[...out.book.entries,...out.book.entries]}
  const reader=new CashPositionReader(identity,source({...data,postings:[{...out,book:duplicate},...credits]}))
  const mismatch=await readCaseFinance(db,dealId,data.asOf,reader)
  assert.deepEqual(mismatch.funding,unknown)
  assert.equal(mismatch.review?.bank,null)
  assert.ok(mismatch.review?.next)
  rows.factory_final_terms[0].upfront_usd='90.0001'
  assert.equal((await readCaseFinance(db,dealId,data.asOf,reader)).review,null)
  const changedRows=financeCase()
  const changed=caseConnection(changedRows,(key,n)=>{
    if(key==='profiles'&&n===2)changedRows.profiles[0].role='sales'
  })
  assert.equal((await readCaseFinance(changed.db,dealId,data.asOf,reader)).receipts.state,'held')
})

test('案件資金。担当管理者の合意と独立索引を一度の往復で確認。仕入90ドル、運賃5ドルを重ねない',async()=>{
  const data=await recordExample('USD')
  const records=caseRecords(),before=structuredClone(records)
  const {db,counts}=caseConnection(records)
  const result=await readCaseFunding(db,dealId,data.asOf,new CashPositionReader(identity,source(data)))
  assert.deepEqual(result.receipts,await readCaseReceipts(caseConnection().db,dealId,data.asOf))
  assert.equal(result.receipts.state,'read')
  assert.equal(result.receipts.canPay,false)
  assert.equal(result.receipts.supplier.receivedUsd,'90.0000')
  assert.equal(result.receipts.bankDebitJpy,null)
  assert.deepEqual(result.funding,{state:'matched',asOf:data.asOf,revision:1,
    position:{maximumTiedJpy:598,negativeDays:3,differenceJpy:795}})
  for(const key of Object.keys(records))assert.equal(counts.get(key),2,key)
  assert.deepEqual(records,before)
  assert.doesNotMatch(JSON.stringify(result),/DEMO|statement|fundingId|officeId|supplierId|payable|actorId/)
})

test('案件資金。権限・担当・合意版の違いでは口座を照会せず、承認欠落は案件ごと保留',async()=>{
  const data=await recordExample('USD')
  let accessed=0
  const adapter={...source(data),latest:async()=>{accessed++;return null}}
  const reader=new CashPositionReader(identity,adapter)
  const open=(rows:ReturnType<typeof caseRecords>)=>readCaseFunding(caseConnection(rows).db,dealId,data.asOf,reader)
  const sales=caseRecords()
  sales.profiles[0].role='sales'
  const normal=await open(sales)
  assert.equal(normal.receipts.state,'read')
  assert.deepEqual(normal.funding,unknown)
  for(const patch of [(x:typeof sales)=>{x.deals[0].sales_user_id='another'},
    (x:typeof sales)=>{x.client_document_responses[0].decision='pending'}]){
    const rows=caseRecords()
    patch(rows)
    const result=await open(rows)
    assert.equal(result.receipts.state,'held')
    assert.deepEqual(result.funding,unknown)
  }
  for(const change of [{agreementId:'other'},{seq:seq+1},{clientId:'other'},{dealId:'other'}]){
    const other=new CashPositionReader({...identity,...change},adapter)
    assert.deepEqual((await readCaseFunding(caseConnection().db,dealId,data.asOf,other)).funding,unknown)
  }
  assert.equal(accessed,0)
})

test('案件資金。口座・独立した最新版・全件・帳簿の欠測、異なる担当、照合日、演習額は未確認',async()=>{
  const data=await recordExample('USD'),trusted=source(data)
  const inspect=(r:CashReader|null,day=data.asOf)=>readCaseFunding(caseConnection().db,dealId,day,
    r && new CashPositionReader(identity,r))
  // A manually supplied result has no source observations. Even an object
  // that calls the receipt recheck cannot stand in for the server's reader.
  let used=false
  const manual={read:async(_:unknown,c:{recheck():Promise<void>})=>{
    used=true
    await c.recheck()
    return {state:'confirmed',revision:1,position:{maximumTiedJpy:0,negativeDays:0,differenceJpy:0}}
  }} as unknown as CashPositionReader
  const forged=await readCaseFunding(caseConnection().db,dealId,data.asOf,manual)
  assert.deepEqual(forged.funding,unknown)
  assert.equal(used,false)
  const missing={...data,postings:data.postings.slice(1)}
  const noBook={...data,postings:data.postings.map(p=>({...p,book:null}))}
  for(const r of [null,{...trusted,latest:async()=>null},{...trusted,index:async()=>null},
    {...trusted,read:async()=>{throw Error('private bank detail')}},
    source(missing),source(noBook),source({...data,assignment:{...assignment,actorId:'other'}}),
    source(await example('USD')),source(await recordExample('JPY'))]){
    const view=await inspect(r)
    assert.equal(view.receipts.state,'read')
    assert.deepEqual(view.funding,unknown)
  }
  assert.deepEqual((await inspect(trusted,'2027-01-11')).funding,unknown)
})

test('案件資金。合計が同じでも別報告・別支払条件・別法人・別発注条件と結び付けない',async()=>{
  const data=await recordExample('USD'),reader=new CashPositionReader(identity,source(data))
  type Rows=ReturnType<typeof caseRecords>
  const changes:((rows:Rows)=>void)[]=[
    r=>{r.client_payment_reports[0].id=r.client_payment_receipts[0].report_id='replacement'},
    r=>{r.order_agreements[0].terms.balance_due='before_shipment'
      r.order_agreements[0].terms.shipment_required_jpy='2787'},
    r=>{r.order_agreements[0].issuer='other';for(const p of r.client_document_packets)p.issuer='other'},
    r=>{r.factory_final_terms[0].id=r.factory_terms_agreements[0].terms_id=r.factory_transfer_reports[0].terms_id='new'},
    r=>{r.factory_bank_acknowledgments[0].amount_usd='89.9999'},
    r=>{r.factory_purchase_orders[0].frozenPrice=r.factory_purchase_orders[0].unit_price_usd=
        r.deal_quotes[0].factory_unit_price_usd='0.9001'
      r.factory_final_terms[0].total_usd=r.factory_transfer_reports[0].amount_usd=
        r.factory_bank_acknowledgments[0].amount_usd='90.0100'},
  ]
  for(const change of changes){
    const rows=caseRecords()
    change(rows)
    const view=await readCaseFunding(caseConnection(rows).db,dealId,data.asOf,reader)
    assert.equal(view.receipts.state,'read',String(change))
    assert.deepEqual(view.funding,unknown,String(change))
  }
})

test('案件資金。原本読取中の移管・同額訂正は案件ごと保留。再読中の帳簿更新と巻戻しを検知',async()=>{
  const data=await recordExample('USD'),original=source(data)
  type Rows=ReturnType<typeof caseRecords>
  const changes:((rows:Rows)=>void)[]=[
    r=>{r.deals[0].sales_user_id='new'},
    r=>{r.order_agreements[0].seq++},
    r=>{r.client_payment_receipts[0].id='new'},
    r=>{r.factory_bank_acknowledgments[0].id='new'},
  ]
  for(const change of changes){
    const rows=caseRecords()
    const reader=new CashPositionReader(identity,{...original,read:async()=>{change(rows);return data}})
    const result=await readCaseFunding(caseConnection(rows).db,dealId,data.asOf,reader)
    assert.equal(result.receipts.state,'held')
    assert.deepEqual(result.funding,unknown)
  }
  const [out,...rest]=data.postings
  const book=booked({...out.book.source,revision:2,action:'correct',replaces:out.book.entries[0].externalId,
    postedOn:'2027-01-08'},out.book.entries)
  const revised=source({...data,postings:[{...out,book},...rest]},2)
  const partial=source({...data,postings:[{...out,book:{...book,entries:book.entries.slice(1)}},...rest]},2)
  const adapter={...original},reader=new CashPositionReader(identity,adapter)
  const open=(db=caseConnection().db)=>readCaseFunding(db,dealId,data.asOf,reader)
  const changed=await open(caseConnection(caseRecords(),(table,n)=>{
    if(table==='order_agreements' && n===2)Object.assign(adapter,revised)
  }).db)
  assert.equal(changed.receipts.state,'read')
  assert.deepEqual(changed.funding,unknown)
  Object.assign(adapter,original)
  assert.deepEqual((await open()).funding,unknown)
  Object.assign(adapter,revised)
  const confirmed=await open()
  assert.equal(confirmed.funding.state,'matched')
  assert.equal(confirmed.funding.revision,2)
  assert.equal(confirmed.funding.position.maximumTiedJpy,598)
  const broken=await readCaseFunding(caseConnection().db,dealId,data.asOf,new CashPositionReader(identity,partial))
  assert.deepEqual(broken.funding,unknown)
})

test('案件資金の元見積。同額でも承認済み見積の番号・提示回・版・採用行が異なる場合は保留',async()=>{
  const data=await recordExample('USD')
  const reader=new CashPositionReader(identity,source(data))
  type Rows=ReturnType<typeof caseRecords>
  const changes:Record<string,(r:Rows)=>void>={
    '見積番号':r=>{r.price_offers[0].id='other'},
    '提示回':r=>{r.price_offers[0].round=r.price_offers[0].offeredRound=2},
    '回の不一致':r=>{r.price_offers[0].offeredRound=2},
    '仕様の版':r=>{r.price_offers[0].revision='D2'},
    '商品':r=>{r.price_offers[0].items[0].product_id='another'},
    '規格の版':r=>{r.price_offers[0].items[0].options[0].spec_revision='spec2'},
    '合意明細の規格':r=>{Object.assign(r.order_agreements[0].lines[0],{spec_revision:'other'})},
    '現在の規格':r=>{r.deal_product_variants[0].spec_revision='spec2'},
    '規格なし':r=>{r.deal_product_variants=[]},
    '採用選択':r=>{r.price_offers[0].choices=['q2']},
    '採用候補重複':r=>{const opts=r.price_offers[0].items[0].options;opts.push({...opts[0]})},
    '価格の版':r=>{r.price_offers[0].items[0].options[0].price_revision='other'},
    '税込額':r=>{r.price_offers[0].items[0].options[0].tax_jpy=2788},
    '別案件':r=>{r.price_offers[0].deal_id='other'},
    '不承認':r=>{r.price_offers[0].status='returned'},
    '番号なし':r=>{r.price_offers=[]},
    '同じ採用行で二つの承認':r=>{r.price_offers.push({...r.price_offers[0],id:'other',round:2,offeredRound:2})},
  }
  const missed=[]
  for(const [name,change] of Object.entries(changes)){
    const records=caseRecords()
    change(records)
    const view=await readCaseFunding(caseConnection(records).db,dealId,data.asOf,reader)
    if(view.funding.position!==null)missed.push(name)
  }
  assert.deepEqual(missed,[])
})

test('案件資金の元見積。資金読取中の差替えを検知。入出金のみ・未接続・営業では見積の追加照会なし',async()=>{
  const data=await recordExample('USD'),original=source(data)
  const rows=caseRecords()
  const reader=new CashPositionReader(identity,{...original,read:async()=>{
    rows.price_offers[0].id='changed'
    return data
  }})
  const {db,counts}=caseConnection(rows)
  const changed=await readCaseFunding(db,dealId,data.asOf,reader)
  assert.deepEqual(changed.funding,unknown)
  assert.equal(changed.receipts.state,'held')
  assert.equal(counts.get('price_offers'),2)
  const plain=caseConnection(rows)
  assert.equal((await readCaseReceipts(plain.db,dealId,data.asOf)).state,'read')
  assert.deepEqual((await readCaseFunding(plain.db,dealId,data.asOf,null)).funding,unknown)
  const unlinked=new CashPositionReader(identity,{...original,latest:async()=>null})
  assert.deepEqual((await readCaseFunding(plain.db,dealId,data.asOf,unlinked)).funding,unknown)
  rows.profiles[0].role='sales'
  assert.deepEqual((await readCaseFunding(plain.db,dealId,data.asOf,reader)).funding,unknown)
  assert.equal(plain.counts.has('price_offers'),false)
  assert.equal(plain.counts.has('deal_product_variants'),false)
})

test('案件資金。独立索引だけを更新しても自社着金日・出金日・工場受取・同版仕訳を上書きできない',async()=>{
  const data=await recordExample('USD')
  const [out,advance,balance]=data.postings
  const [supplier]=data.suppliers
  const changes:Record<string,CashCase>={
    '自社着金日':{...data,postings:[out,{...advance,day:'2027-01-07'},balance]},
    '自社出金日':{...data,postings:[{...out,day:'2027-01-07'},advance,balance]},
    '工場受取番号':{...data,suppliers:[{...supplier,receipt:{...supplier.receipt,recipientReceiptId:'other'}}]},
    '同額の仕訳置換':{...data,postings:[out,{...advance,book:booked({...advance.book.source,postedOn:'2027-01-06'})},balance]},
  }
  const missed=[]
  for(const [name,page] of Object.entries(changes)){
    const adapter=source(data),reader=new CashPositionReader(identity,adapter)
    const open=()=>readCaseFunding(caseConnection().db,dealId,data.asOf,reader)
    assert.equal((await open()).funding.state,'matched')
    Object.assign(adapter,source(page,2))
    if((await open()).funding.position!==null)missed.push(name)
    Object.assign(adapter,source(data,3))
    assert.equal((await open()).funding.state,'matched')
  }
  assert.deepEqual(missed,[])
})

test('案件資金。訂正元が別の銀行明細なら保留。履歴順は版で確認し、確定済みの旧版への巻戻しと改変を拒否',async()=>{
  const data=await recordExample('USD'),[out,...rest]=data.postings
  const corrected=(previous:typeof out.book)=>booked({...out.book.source,revision:2,action:'correct',
    replaces:previous.entries[0].externalId,postedOn:'2027-01-08'},previous.entries)
  const page=(book:typeof out.book)=>({...data,postings:[{...out,book},...rest]})
  const foreign=booked({...out.book.source,bankReference:'other-statement'})
  const wrong=new CashPositionReader(identity,source(page(corrected(foreign)),2))
  const initial=await readCaseFunding(caseConnection().db,dealId,data.asOf,wrong)
  const book=corrected(out.book)
  const adapter=source(data),reader=new CashPositionReader(identity,adapter)
  const open=()=>readCaseFunding(caseConnection().db,dealId,data.asOf,reader)
  const prior=await open()
  assert.equal(prior.funding.state,'matched')
  Object.assign(adapter,source(page({...book,entries:[...book.entries].reverse()}),2))
  const after=await open()
  assert.equal(after.funding.state,'matched')
  assert.deepEqual(after.funding.position,prior.funding.position)
  Object.assign(adapter,source(data,3))
  const rewind=await open()
  const replaced=booked({...out.book.source,postedOn:'2027-01-06'})
  Object.assign(adapter,source(page(corrected(replaced)),4))
  const rewritten=await open()
  assert.deepEqual([initial,rewind,rewritten].map(r=>r.funding.state),['unverified','unverified','unverified'])
})

test('案件資金。送金の確定前と同版の確定への変更を保留。次版の再照合と読取中断後の復帰',async()=>{
  const data=await recordExample('USD'),[supplier]=data.suppliers
  const adapter=source(data),reader=new CashPositionReader(identity,adapter)
  const open=()=>readCaseFunding(caseConnection().db,dealId,data.asOf,reader)
  const pending={...supplier.fact,state:'pending' as const}
  adapter.transfer=async()=>pending
  assert.deepEqual((await open()).funding,unknown)
  Object.assign(adapter,source(data))
  const same=await open()
  const fact={...supplier.fact,revision:supplier.fact.revision+1}
  const next=source({...data,suppliers:[{...supplier,fact,notices:[pending,fact]}],
    postings:data.postings.map((p,n)=>n?p:{...p,version:fact.revision})},2)
  let reads=0
  Object.assign(adapter,next)
  adapter.latest=async(...args)=>{
    if(++reads===2)throw Error('private source detail')
    return next.latest(...args)
  }
  const interrupted=await open()
  assert.deepEqual(interrupted.funding,unknown)
  assert.equal(interrupted.receipts.state,'read')
  assert.doesNotMatch(JSON.stringify(interrupted),/private source/)
  assert.equal(reads,2)
  const fresh=await open()
  assert.equal(fresh.funding.state,'matched')
  assert.equal(fresh.funding.position.maximumTiedJpy,598)
  assert.deepEqual(same.funding,unknown)
})

test('案件資金。同額の顧客着金・工場受取の番号差替えは以前照合した自社明細の根拠にしない',async()=>{
  const data=await recordExample('USD')
  const reader=new CashPositionReader(identity,source(data))
  const rows=caseRecords()
  const open=()=>readCaseFunding(caseConnection(rows).db,dealId,data.asOf,reader)
  assert.equal((await open()).funding.state,'matched')
  const baseline=rows.client_payment_receipts[0].id
  rows.client_payment_receipts[0].id='different-credit'
  const customer=await open()
  rows.client_payment_receipts[0].id=baseline
  rows.factory_bank_acknowledgments[0].id='different-ack'
  const supplier=await open()
  assert.deepEqual([customer,supplier].map(v=>v.receipts.state),['read','read'])
  assert.deepEqual([customer,supplier].map(v=>v.funding.state),['unverified','unverified'])
})

test('新規読取では独立した資金原本なしの通常候補を確定しない。演習用は従来どおり',async()=>{
  const data=await recordExample('USD')
  const candidate={...source(data),originals:undefined}
  const direct=await new CashPositionReader(identity,candidate).read(officer)
  const joined=await readCaseFunding(caseConnection().db,dealId,data.asOf,new CashPositionReader(identity,candidate))
  assert.equal(joined.receipts.state,'read')
  assert.deepEqual([direct.position,joined.funding],[null,unknown])
  assert.equal((await read(await example())).state,'confirmed')
})

test('新しい照合ごとに訂正版を取得。旧索引・仕訳の巻戻し・同額の番号差替えを保留',async()=>{
  const data=await recordExample('USD'),[out,...rest]=data.postings
  const correction=booked({...out.book.source,revision:2,action:'correct',replaces:out.book.entries[0].externalId,
    postedOn:'2027-01-08'},out.book.entries)
  const amended={...data,postings:[{...out,book:correction},...rest]}
  const current=source(amended,2)
  const open=async(candidate:CashReader,rows=caseRecords())=>{
    const reader=new CashPositionReader(identity,{...candidate,originals:current.originals})
    const result=await readCaseFunding(caseConnection(rows).db,dealId,data.asOf,reader)
    assert.equal(result.receipts.state,'read')
    return result.funding.state
  }
  const credit=caseRecords(),ack=caseRecords()
  credit.client_payment_receipts[0].id='different-credit'
  ack.factory_bank_acknowledgments[0].id='different-ack'
  assert.deepEqual([await open(current),await open(current),await open(source(data)),
    await open(source(data,2)),await open(current,credit),await open(current,ack)],
    ['matched','matched','unverified','unverified','unverified','unverified'])
})

test('新しい索引を採用しても銀行原本・会計訂正元は独立照合。欠測や途中変更から金額を返さない',async()=>{
  const data=await recordExample('USD'),[out,...rest]=data.postings
  const corrected=(previous:typeof out.book)=>booked({...out.book.source,revision:2,action:'correct',
    replaces:previous.entries[0].externalId,postedOn:'2027-01-08'},previous.entries)
  const actual=corrected(out.book)
  const canonical={...data,postings:[{...out,book:actual},...rest]}
  const retained=structuredClone({postings:canonical.postings,warehouse:canonical.warehouse,suppliers:canonical.suppliers})
  const postingDigest=cashPostingDigest(retained)
  assert.ok(postingDigest)
  const inspect=async(candidate:CashReader)=>{
    const result=await readCaseFunding(caseConnection().db,dealId,data.asOf,new CashPositionReader(identity,candidate))
    assert.equal(result.receipts.state,'read')
    return result.funding
  }
  const changed=corrected(booked({...out.book.source,postedOn:'2027-01-06'}))
  const moved={...data.suppliers[0].receipt,recipientReceiptId:'different-receipt'}
  for(const candidate of [data,{...canonical,postings:[{...out,book:changed},...rest]},
    {...canonical,postings:[{...out,book:actual,day:'2027-01-07'},...rest]},
    {...canonical,suppliers:[{...data.suppliers[0],receipt:moved}]}]){
    assert.notEqual(cashPostingDigest(candidate),postingDigest)
    const indexed=source(candidate,3)
    const seal=await indexed.originals!(officer,identity)
    assert.ok(seal)
    assert.deepEqual(await inspect({...indexed,originals:async()=>({...seal,postingDigest})}),unknown)
  }
  const now=source(canonical,3),originals=await now.originals!(officer,identity)
  assert.ok(originals)
  const initial=await inspect(now)
  assert.equal(initial.state,'matched')
  for(const missing of [null,{...originals,postingDigest:''},{...originals,receiptStamp:''},
    {...originals,assignment:{...assignment,revision:8}},{...originals,head:{...originals.head,seq:seq+1}}])
    assert.deepEqual(await inspect({...now,originals:async()=>missing}),unknown)
  assert.deepEqual(await inspect({...now,originals:async()=>{throw Error('unavailable')}}),unknown)
  let n=0
  assert.deepEqual(await inspect({...now,originals:async()=>++n===1?originals:{...originals,receiptStamp:'0'.repeat(64)}}),unknown)
  assert.equal(n,2)
  assert.deepEqual(await inspect(now),initial)
})

test('担当交代。新規照合は新しい担当版と原本が揃うときだけ照合。営業や担当外には原本を照会しない',async()=>{
  const data=await recordExample('USD'),next='new-officer'
  const moved={...data,assignment:{...data.assignment,actorId:next,revision:2}}
  const old=source(data),current=source(moved,2)
  let opened=0
  const assigned={...current,originals:async(...args:Parameters<NonNullable<CashReader['originals']>>)=>{
    opened++
    return current.originals!(...args)
  }}
  const open=async(actorId:string,role:string,adapter:CashReader)=>{
    const rows=caseRecords()
    rows.profiles[0]={id:actorId,role}
    rows.deals[0].sales_user_id=actorId
    const {db}=caseConnection(rows,undefined,actorId)
    return (await readCaseFunding(db,dealId,data.asOf,new CashPositionReader(identity,adapter))).funding
  }
  assert.deepEqual(await open(officer.actorId,'admin',assigned),unknown)
  assert.deepEqual(await open(next,'sales',assigned),unknown)
  assert.equal(opened,0)
  assert.deepEqual(await open(next,'admin',{...current,originals:old.originals}),unknown)
  assert.equal((await open(next,'admin',assigned)).state,'matched')
  assert.equal(opened,2)
})

test('再起動後の初回読取。独立原本に反する同額の一覧を固定せず、正式な訂正版の復旧後も旧版は保留',async()=>{
  const data=await recordExample('USD'),[out,...rest]=data.postings
  const correction=booked({...out.book.source,revision:2,action:'correct',replaces:out.book.entries[0].externalId,
    postedOn:'2027-01-08'},out.book.entries)
  const corrected=source({...data,postings:[{...out,book:correction},...rest]},2)
  const stale=source(data,2)
  const adapter={...stale,originals:corrected.originals}
  const reader=new CashPositionReader(identity,adapter)
  async function inspect(){
    const view=await readCaseFunding(caseConnection().db,displayed,data.asOf,reader)
    assert.equal(view.receipts.state,'read')
    return view.funding
  }
  assert.deepEqual(await inspect(),unknown)
  Object.assign(adapter,source(data,1))
  assert.deepEqual(await inspect(),unknown)
  Object.assign(adapter,corrected)
  const result=await inspect()
  assert.equal(result.state,'matched')
  assert.equal(result.revision,2)
  assert.equal(result.position.maximumTiedJpy,598)
  // Once the same reader has matched a revision it must keep its comparison.
  Object.assign(adapter,stale)
  assert.deepEqual(await inspect(),unknown)
  Object.assign(adapter,corrected)
  assert.deepEqual(await inspect(),result)
})

test('担当交代時の片側欠落。旧担当版を先に読んでも原本と一致する新担当で再照合できる',async()=>{
  const data=await recordExample('USD'),next='replacement'
  const current=source({...data,assignment:{...data.assignment,actorId:next,revision:2}},2)
  const inspect=async(reader:CashPositionReader,actorId:string)=>{
    const rows=caseRecords()
    rows.profiles[0].id=rows.deals[0].sales_user_id=actorId
    return (await readCaseFunding(caseConnection(rows,undefined,actorId).db,displayed,data.asOf,reader)).funding
  }
  for(const originals of [undefined,async()=>null]){
    const adapter:CashReader={...source(data,2),originals}
    const reader=new CashPositionReader(identity,adapter)
    assert.deepEqual(await inspect(reader,officer.actorId),unknown)
    assert.equal((await reader.read(officer)).position,null)
    Object.assign(adapter,current)
    assert.deepEqual(await inspect(reader,officer.actorId),unknown)
    assert.equal((await inspect(reader,next)).state,'matched')
  }
})

const displayed={id:dealId,order:'PO-CASH'}
function heldSelection(view:Awaited<ReturnType<typeof readCaseFunding>>){
  assert.equal(view.receipts.state,'held')
  assert.deepEqual(Object.keys(view.receipts).sort(),['canPay','reason','state'])
  assert.equal(view.receipts.canPay,false)
  assert.deepEqual(view.funding,unknown)
}

test('発注選択 | 担当管理者は同じ2回の照会で原本と照合。営業・原本欠測は入出金の記録だけ',async()=>{
  const data=await recordExample('USD'),adapter=source(data)
  let calls=0
  const reader=new CashPositionReader(identity,{...adapter,latest:async(...args)=>{
    calls++
    return adapter.latest(...args)
  }})
  const rows=caseRecords(),{db,counts}=caseConnection(rows)
  const expected=await readCaseReceipts(caseConnection().db,dealId,data.asOf)
  const admin=await readCaseFunding(db,displayed,data.asOf,reader)
  assert.deepEqual(admin.receipts,expected)
  assert.equal(admin.receipts.canPay,false)
  assert.equal(admin.funding.state,'matched')
  assert.equal(admin.funding.position.maximumTiedJpy,598)
  for(const key of Object.keys(rows))assert.equal(counts.get(key),2,key)
  assert.equal(calls,2)
  assert.doesNotMatch(JSON.stringify(admin),/PO-CASH|DEMO|statement|fundingId|officeId|supplierId|actorId/)
  for(const missing of [null,new CashPositionReader(identity,{...adapter,originals:undefined})]){
    assert.deepEqual(await readCaseFunding(caseConnection().db,displayed,data.asOf,missing),{receipts:expected,funding:unknown})
  }
  rows.profiles[0].role='sales'
  const sales=caseConnection(rows)
  assert.deepEqual(await readCaseFunding(sales.db,displayed,data.asOf,reader),{receipts:expected,funding:unknown})
  assert.equal(calls,2)
  assert.equal(sales.counts.has('price_offers'),false)
})

test('発注選択 | 担当外、別案件、別発注、取消と不正な選択では入出金を読まない',async()=>{
  const data=await recordExample('USD')
  let calls=0
  const reader=new CashPositionReader(identity,{...source(data),latest:async()=>{calls++;return null}})
  const attempt=async(rows:ReturnType<typeof caseRecords>,selection:unknown)=>{
    const {db,counts}=caseConnection(rows)
    heldSelection(await readCaseFunding(db,selection as typeof displayed,data.asOf,reader))
    for(const table of ['summary','client_payment_receipts','factory_transfer_reports'])assert.equal(counts.has(table),false)
  }
  for(const bad of [{...displayed,id:'another'},{...displayed,order:'another'},{id:dealId},
    {...displayed,order:null},{...displayed,order:[displayed.order]},{...displayed,actorId:officer.actorId}])
    await attempt(caseRecords(),bad)
  for(const change of [
    (r:ReturnType<typeof caseRecords>)=>{r.deals[0].sales_user_id='other'},
    (r:ReturnType<typeof caseRecords>)=>{r.profiles[0].role='factory'},
    (r:ReturnType<typeof caseRecords>)=>{r.factory_purchase_orders[0].status='cancelled'},
    (r:ReturnType<typeof caseRecords>)=>{r.factory_purchase_orders[0].id='replacement'}
  ]){
    const rows=caseRecords()
    change(rows)
    await attempt(rows,displayed)
  }
  assert.equal(calls,0)
})

test('発注選択 | 顧客の未入金・返金、工場の未受取では口座と照合せず、未確認を維持',async()=>{
  const data=await recordExample('USD')
  let calls=0
  const reader=new CashPositionReader(identity,{...source(data),latest:async()=>{calls++;return null}})
  for(const situation of ['empty','pending','refund','unconfirmed'] as const){
    const rows=caseRecords()
    const totals=rows.summary[1].payment_totals!
    if(situation==='empty'){
      rows.client_payment_reports=[]
      rows.client_payment_receipts=[]
      totals.gross_jpy=totals.net_jpy='0'
    }else if(situation==='pending'){
      rows.client_payment_reports[1].status='pending'
      rows.client_payment_receipts.pop()
      totals.gross_jpy=totals.net_jpy='1394'
    }else if(situation==='refund'){
      totals.refund_jpy='50'
      totals.net_jpy='2737'
    }else rows.factory_bank_acknowledgments=[]
    const response=await readCaseFunding(caseConnection(rows).db,displayed,data.asOf,reader)
    assert.equal(response.receipts.state,'read')
    assert.equal(response.receipts.canPay,false)
    assert.deepEqual(response.funding,unknown)
    const {customer,supplier}=response.receipts
    if(situation==='empty')assert.deepEqual([customer.receivedJpy,customer.differenceJpy],[0,2787])
    else if(situation==='pending')assert.deepEqual([customer.differenceJpy,customer.pendingReports],[1393,1])
    else if(situation==='refund')assert.deepEqual([customer.refundedJpy,customer.differenceJpy],[50,50])
    else assert.deepEqual([supplier.receivedUsd,supplier.unconfirmedReports],[null,1])
  }
  assert.equal(calls,0)
})

test('発注選択 | 照会中の発注・担当・同額訂正・最終原本の照会中に変わった選択を保留',async()=>{
  const data=await recordExample('USD'),adapter=source(data)
  for(const table of ['factory_purchase_orders','deals','factory_bank_acknowledgments','client_payment_receipts'] as const){
    const rows=caseRecords()
    const {db,counts}=caseConnection(rows,(name,n)=>{
      if(n!==2||name!==table)return
      if(table==='deals')rows.deals[0].sales_user_id='another'
      else rows[table][0].id='changed'
    })
    heldSelection(await readCaseFunding(db,displayed,data.asOf,new CashPositionReader(identity,adapter)))
    assert.equal(counts.get(table),2)
  }
  const selection={...displayed}
  let lookups=0
  const reader=new CashPositionReader(identity,{...adapter,originals:async(...args)=>{
    if(++lookups===2)selection.order='another'
    return adapter.originals!(...args)
  }})
  heldSelection(await readCaseFunding(caseConnection().db,selection,data.asOf,reader))
  assert.equal(lookups,2)
})
