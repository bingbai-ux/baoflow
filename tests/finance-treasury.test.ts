import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { PDFDocument } from 'pdf-lib'
import { buyer, exerciseNow, order100, sales } from './fixtures/standard-cup'
import { officer, supplierExercise } from './fixtures/finance'
import { warehouseExample } from './fixtures/finance-warehouse-check'
import type { Money } from '../src/lib/contracts/operations'
import { authorizeTransfer, compareRoutes, mockPayout, reconcileTransfer, reviewTransfer, transferCost,
  type Approval, type CheckedPayable, type PayoutReceipt, type RouteQuote, type TransferDraft,
  type TransferFact, type TransferIntent, type TreasuryPolicy } from '../src/lib/finance/treasury'
import { accountingReview, mockAccounting, type Mapping, type Source } from '../src/lib/finance/accounting'
import { amount, isoDay } from '../src/lib/finance/check'
import { reconcileCollections } from '../src/lib/finance/collections'
import { exerciseRecords } from '../src/lib/finance/exercise'
import { reserveSettlement } from '../src/lib/finance/settlement'
import { reviewWarehouseBill } from '../src/lib/finance/warehouse'

const nowMs=Date.parse(exerciseNow)
const companyId='BAO-DEMO',supplierId='vendor-DEMO',accountId='confirmed-A'
const {dealId}=order100
const admin=(actorId:string)=>({actorId,role:'admin' as const})
const creator=admin('creator'), approver=admin('reviewer'), supervisor=admin('supervisor')
const policy:TreasuryPolicy={revision:3,companyId,supplierId,accountId,routeId:'domestic',fundingId:'BAO-bank',
  stopped:false,accountChanged:false,independentlyVerified:true,remainingDailyJpy:900000,fundsJpy:500000,
  maxOutlayJpy:400000,dualFromJpy:350000,allowedApprovers:[approver.actorId,supervisor.actorId],nowMs}

function quote(currency:Money['currency'],midpointJpy=300000):RouteQuote {
  const domestic=currency==='JPY'
  const kind=domestic?'domestic':'overseas'
  return {kind,routeId:kind,quoteId:'quote-A',destination:{currency,minor:domestic?midpointJpy:100000},
    arrivalOn:'2027-01-07',quotedMs:nowMs-900,expiresMs:nowMs+60000,midpointJpy,
    principalJpy:midpointJpy+(domestic?0:180),feeJpy:200,intermediaryJpy:domestic?0:24,
    recipientJpy:0,fixedAllocationJpy:0}
}

function prepare(q=quote('JPY'),digest='a'.repeat(64)):TransferDraft {
  const invoiceId='invoice-A'
  const {minor,currency}=q.destination
  const lines=[{payableId:'due-A',revision:1,orderId:'PO-1',dealId,minor:minor/2,units:100,unit:'個'},
    {payableId:'due-B',revision:2,orderId:'PO-2',dealId,minor:minor/2,units:100,unit:'個'}]
  const payables:CheckedPayable[]=lines.map((l,i)=>({
    companyId,termsId:'agreement-'+l.orderId,units:l.units,unit:l.unit,
    payable:{payableId:l.payableId,invoiceId,dealId,orderId:l.orderId,supplierId,revision:l.revision,
      dueOn:'2027-01-08',amount:{currency,minor:l.minor},state:'approved'},
    match:i===0 ? {kind:'goods',inspected:true,receiptId:'goods-A',qualityId:'qc-A',qualityApproved:true}:{kind:'deposit',termsApproved:true},
  }))
  return {requestId:'request-A',bill:{invoiceId,companyId,supplierId,creatorId:creator.actorId,
    originalId:'pdf-A',version:1,digest,accountId,total:q.destination,receivedOn:'2027-01-04',lines},payables,quote:q}
}

const approvals=(draft:TransferDraft,p: TreasuryPolicy=policy):Approval[]=>{
  const {reviewKey}=reviewTransfer(creator,draft,p)
  return [approver,supervisor].map(actor=>({actor,mfa:true,reviewKey,approvedMs:p.nowMs,approvalId:'approval-'+actor.actorId}))
}
function transfer(intent:TransferIntent):TransferFact {
  return {companyId,accountId,verified:true,revision:3,requestId:intent.requestId,amount:intent.destination,
    state:'settled',routeId:intent.routeId,reference:'provider-A',returnedMinor:0}
}
function proof(intent:TransferIntent):PayoutReceipt {
  return {companyId,accountId,reference:'provider-A',statementId:'debit-A',recipientReceiptId:'receipt-A',
    reviewer:approver,received:intent.destination,receivedOn:'2027-01-06',fundingId:intent.fundingId,
    bankDebitJpy:intent.debitJpy}
}

const map: Mapping={companyId,officeId:'office-A',partyId:supplierId,dealId,partner:'partner-A',
  project:'project-A',department:'department-A',account:'account-A',taxCategory:'verified',
  bankCompanyId:companyId,closedThrough:'2026-12-31'}

// CASH-004 is a closed, synthetic example. The order and outlay totals check
// coverage only. A contract or scheduled date cannot substitute for cash.
type CashEvidence=Readonly<{
  source:'mock-bank'|'contract'|'plan';day:number|null;changeJpy:number|null;sequence?:number
}>
const bank=(day:number,changeJpy:number,sequence?:number):CashEvidence=>({source:'mock-bank',day,changeJpy,sequence})
const cashTerms={orderJpy:1_000_000,outlayJpy:700_000}
const spend=[bank(0,-400_000,2),bank(30,-300_000)]
const advance=bank(0,500_000,1),balance=bank(60,500_000)

function cashTiming(movements:readonly CashEvidence[]){
  const unknown={differenceJpy:null,maximumTiedJpy:null,negativeDays:null,balances:null}
  const events:{day:number;changeJpy:number;sequence?:number}[]=[]
  for(const {source,day,changeJpy,sequence} of movements){
    if(source!=='mock-bank' || !amount(day) || changeJpy===null || !Number.isSafeInteger(changeJpy) || changeJpy===0 ||
      (sequence!==undefined && !amount(sequence,1)))return unknown
    if(events.some(e=>e.day===day && (sequence===undefined || e.sequence===undefined || e.sequence===sequence)))
      return unknown
    events.push({day,changeJpy,sequence})
  }
  events.sort((a,b)=>a.day-b.day || (a.sequence??0)-(b.sequence??0))
  const balances:number[][]=[]
  let received=0,spent=0,maximumTiedJpy=0,negativeDays=0,priorDay=0
  for(const {day,changeJpy} of events){
    if(received<spent)negativeDays+=day-priorDay
    if(changeJpy>0)received+=changeJpy
    else spent-=changeJpy
    maximumTiedJpy=Math.max(maximumTiedJpy,spent-received)
    balances.push([day,received-spent])
    priorDay=day
  }
  if(received!==cashTerms.orderJpy || spent!==cashTerms.outlayJpy)return unknown
  return {differenceJpy:received-spent,maximumTiedJpy,negativeDays,balances}
}

test('CASH-004 | 同じ注文100万円・支出70万円。前受と60日目の一括着金を比べる',()=>{
  // Supply the first payment before the advance in the array. Only the
  // observed sequence establishes that the advance arrived first.
  assert.deepEqual(cashTiming([...spend,advance,balance]),{
    differenceJpy:300_000,maximumTiedJpy:200_000,negativeDays:30,
    balances:[[0,500_000],[0,100_000],[30,-200_000],[60,300_000]],
  })
  assert.deepEqual(cashTiming([...spend,bank(60,1_000_000)]),{
    differenceJpy:300_000,maximumTiedJpy:700_000,negativeDays:60,
    balances:[[0,-400_000],[30,-700_000],[60,300_000]],
  })
})

test('CASH-004 | 日付や追加費用が不明。入金予定、契約、未回収、同日順不明も確定値にしない',()=>{
  const unknown={differenceJpy:null,maximumTiedJpy:null,negativeDays:null,balances:null}
  const incomplete:CashEvidence={source:'mock-bank',day:null,changeJpy:null}
  const paid=[...spend,advance,balance]
  assert.deepEqual(cashTiming([...paid,incomplete]),unknown)
  // An expense on a different day has no same-day ordering ambiguity.
  assert.deepEqual(cashTiming([...paid,{...incomplete,day:31}]),unknown)
  // Remove only the amount of a known payment from the reconciled example.
  assert.deepEqual(cashTiming([spend[0],{...spend[1],changeJpy:null},advance,balance]),unknown)
  assert.deepEqual(cashTiming([...spend,advance,{...balance,day:null}]),unknown)
  for(const source of ['plan','contract'] as const)
    assert.deepEqual(cashTiming([...spend,advance,{...balance,source}]),unknown)
  assert.deepEqual(cashTiming([...spend,advance]),unknown)
  assert.deepEqual(cashTiming([spend[0],advance,balance]),unknown)
  for(const sequence of [undefined,2])
    assert.deepEqual(cashTiming([...spend,{...advance,sequence},balance]),unknown)
})

test('CASH-004 | 紙カップの決済・仕入先受取・自社着金は別日。未回収と追加費用不明を残す',async()=>{
  const {requests,sources}=exerciseRecords(order100,buyer,'settled',nowMs,42)
  const [request]=requests
  const supplier=await supplierExercise('CASH')
  const {draft,fact,receipt,policy}=supplier
  const {docs,ref,officer:warehouseOfficer}=warehouseExample()
  // BankMatch has no posting date. Only this test supplies a separate dated
  // credit, independently of the checkout capture and supplier receipt.
  const credit={companyId:'DEMO-company',fundingId:'DEMO-bank',dealId,agreementId:order100.agreementId,seq:1,
    requestId:'DEMO-ADV',state:'confirmed',
    providerId:'TEST-DEMO-ADV',version:4,reportId:'report-DEMO-ADV',statementId:'payout-TEST-DEMO-ADV',
    currency:'JPY',netJpy:1352,creditedOn:'2027-01-08'}
  const originals=()=>({order100,requests,credit,match:sources.bank.match(request),
    charge:sources.checkout.lookup(request),notices:sources.checkout.notifications(request),
    draft,fact,receipt,policy,approvals:supplier.approvals,bytes:supplier.bytes,docs,ref})
  const before=structuredClone(originals())
  const incoming=reconcileCollections(order100,requests,sources)
  assert.deepEqual(incoming.holds,[])
  assert.deepEqual([order100.invoice.total_jpy,incoming.creditedJpy,incoming.merchantFeeJpy,
    incoming.bankNetJpy,incoming.remainingJpy],[2787,1394,42,1352,1393])
  const match=sources.bank.match(request)
  assert.ok(match)
  const capturedOn=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',
    year:'numeric',month:'2-digit',day:'2-digit'}).format(match.fact.capturedMs)
  const asOf='2027-01-08'
  const creditedOn=(row:typeof credit|null)=>{
    if(!row || row.state!=='confirmed' || !isoDay(row.creditedOn) || !isoDay(capturedOn) ||
      row.creditedOn<capturedOn || row.creditedOn>asOf || incoming.holds.length ||
      row.companyId!==policy.companyId || row.fundingId!==policy.fundingId ||
      row.dealId!==match.fact.dealId || row.agreementId!==match.fact.agreementId || row.seq!==match.fact.seq ||
      row.statementId!==match.statementId || row.reportId!==match.reportId ||
      row.requestId!==request.requestId || row.providerId!==match.fact.providerId ||
      row.version!==match.fact.version || row.currency!==match.fact.currency ||
      row.netJpy!==incoming.bankNetJpy)return null
    return row.creditedOn
  }
  assert.equal(capturedOn,'2027-01-05')
  assert.equal(creditedOn(credit),'2027-01-08')
  assert.equal(creditedOn(null),null)
  for(const change of [{state:'plan'},{creditedOn:'2027-01-04'},{creditedOn:'2027-01-09'},
    {dealId:'other'},{agreementId:'other'},{seq:2},{version:3},{companyId:'other'},{fundingId:'other'},
    {currency:'USD'},{statementId:'other'},
    {reportId:'other'},{requestId:'other'},{providerId:'other'},{netJpy:1394},{creditedOn:''}])
    assert.equal(creditedOn({...credit,...change}),null)

  // Inspect the approved bundle in memory. No transfer, journal or store.
  let inspected=0
  await reserveSettlement(officer,supplier.requestId,supplier.reader,{reserve:async(record,bytes)=>{
    inspected++
    assert.deepEqual(record.order,order100)
    assert.deepEqual(bytes,before.bytes)
    assert.equal(reconcileTransfer(record.intent,mockPayout('domestic',fact),[fact],receipt),'reconciled')
    assert.deepEqual([record.bill.receivedOn,record.intent.arrivalOn,receipt.receivedOn,receipt.bankDebitJpy],
      ['2027-01-04','2027-01-07','2027-01-06',1850])
    return 'new'
  }})
  assert.equal(inspected,1)
  const freight=draft.payables.find(row=>row.match.kind==='freight')?.payable.amount ?? null
  assert.equal(freight,null)
  const storage=reviewWarehouseBill(warehouseOfficer,docs.offer,docs.terms,docs.report,docs.invoice)
  assert.deepEqual([ref.clientId,ref.dealId,storage.clientId],[order100.clientId,order100.dealId,order100.clientId])
  assert.deepEqual([ref.contractRevision,ref.reportRevision,ref.invoiceVersion,storage.month,storage.fees.total],
    ['storage-v3',1,1,'2025-12',407])
  assert.notEqual(ref.companyId,policy.companyId)
  // A customer storage invoice cannot fill the missing expense. The partially
  // collected order has no dated debit either. Do not run the fixed 1M example.
  assert.deepEqual(originals(),before)
})

test('合成の国内請求PDF → 2発注の検収と前金 → 模擬振込 → 消込 → MFの再照合',async()=>{
  const doc=await PDFDocument.create()
  doc.addPage().drawText('DEMO invoice-A / PO-1 JPY 150000 / PO-2 JPY 150000 / total JPY 300000')
  doc.setTitle('DEMO invoice-A')
  const bytes=await doc.save()
  const original=await PDFDocument.load(bytes)
  assert.equal(original.getTitle(),'DEMO invoice-A')
  assert.equal(original.getPageCount(),1)
  // The fixture supplies the human-reviewed fields. The PDF is never uploaded or OCRed.
  const draft=prepare(quote('JPY'),createHash('sha256').update(bytes).digest('hex'))
  const source:Source={companyId,kind:'payable',sourceId:draft.bill.invoiceId,revision:draft.bill.version,
    partyId:supplierId,dealId,originalId:draft.bill.originalId,bankReference:null,postedOn:draft.bill.receivedOn,
    amount:draft.bill.total,carryingJpy:300000,settledJpy:300000,feeJpy:0,state:'matched',action:'propose',replaces:null}
  const blank=mockAccounting(map.officeId,[])
  const review=reviewTransfer(creator,draft,policy)
  assert.equal(review.outlayJpy,300200)
  assert.equal(review.required,1)
  const payable=accountingReview(approver,source,map,blank,[])
  assert.equal(payable.state,'draft')
  const intent=authorizeTransfer(creator,draft,policy,approvals(draft).slice(0,1),[])
  assert.deepEqual(intent.payableIds,['due-A','due-B'])
  const provider=transfer(intent)
  const receipt=proof(intent)
  assert.equal(reconcileTransfer(intent,mockPayout('domestic',provider),[provider],null),'awaiting-receipt')
  assert.equal(reconcileTransfer(intent,mockPayout('domestic',provider),[provider],receipt),'reconciled')
  const paid={...source,kind:'supplier-settlement' as const,sourceId:intent.requestId,postedOn:receipt.receivedOn,
    bankReference:receipt.statementId,state:'reconciled' as const,feeJpy:draft.quote.feeJpy}
  const proposal=accountingReview(approver,paid,map,blank,[])
  assert.equal(proposal.state,'draft')
  assert.notEqual(proposal.candidate.key,payable.candidate.key)
  const existing={...proposal.candidate,externalId:'mf-payment-A'}
  const interrupted=[{attempt:proposal.candidate,result:'failed' as const}]
  assert.equal(accountingReview(approver,paid,map,blank,interrupted).state,'review')
  const realigned=mockAccounting(map.officeId,[existing])
  assert.deepEqual(accountingReview(approver,paid,map,realigned,interrupted),
    {state:'matched',externalId:existing.externalId})
  const automatic=mockAccounting(map.officeId,[{...existing,origin:'bank-automation'}])
  assert.equal(accountingReview(approver,paid,map,automatic,[]).state,'review')
})

test('検収・前金の条件、割当数量、明細の重複、物流費の実績差を照合',()=>{
  const d=prepare()
  const [a,b]=d.payables
  const [line1]=d.bill.lines
  const review=(payables:CheckedPayable[])=>reviewTransfer(creator,{...d,payables},policy)
  assert.throws(()=>review([a,a]))
  assert.throws(()=>review([a]))
  assert.throws(()=>review([a,{...b,match:{kind:'deposit',termsApproved:false}}]))
  assert.throws(()=>review([{...a,match:{kind:'goods',inspected:false,receiptId:'delivery',qualityId:'qc',qualityApproved:true}},b]))
  for(const change of [{state:'cancelled' as const},{state:'settled' as const},{revision:2},
    {supplierId:'other'},{dueOn:'2027-01-06'},{dealId:'other'}])
    assert.throws(()=>review([{...a,payable:{...a.payable,...change}},b]))
  assert.throws(()=>review([{...a,unit:'箱'},b]))
  assert.throws(()=>review([{...a,units:50},b]))
  assert.throws(()=>reviewTransfer(creator,{...d,bill:{...d.bill,lines:[line1,line1]}},policy))
  const freight=(measured:boolean,chargeMinor:number):CheckedPayable=>({...a,
    match:{kind:'freight',measured,chargeMinor}})
  assert.throws(()=>review([freight(false,line1.minor),b]))
  assert.throws(()=>review([freight(true,line1.minor+100),b]))
  assert.equal(review([freight(true,line1.minor),b]).required,1)
})

test('申請者と承認者を分離。口座変更、上限、停止、見積期限と再承認を強制',()=>{
  const d=prepare()
  const [one,two]=approvals(d)
  assert.throws(()=>reviewTransfer(sales,d,policy))
  assert.throws(()=>authorizeTransfer(creator,d,policy,[],[]))
  for(const change of [{mfa:false},{actor:creator},{actor:sales},{actor:admin('other')}])
    assert.throws(()=>authorizeTransfer(creator,d,{...policy,allowedApprovers:[creator.actorId,approver.actorId]},
      [{...one,...change}],[]))
  for(const change of [{independentlyVerified:false},{fundsJpy:0},{stopped:true},{remainingDailyJpy:300199},
    {maxOutlayJpy:300199},{nowMs:d.quote.expiresMs},{accountId:'other'},{companyId:'other'}])
    assert.throws(()=>authorizeTransfer(creator,d,{...policy,...change},[one,two],[]))
  for(const changed of [{...policy,dualFromJpy:300200},{...policy,accountChanged:true}]) {
    const [a,b]=approvals(d,changed)
    assert.throws(()=>authorizeTransfer(creator,d,changed,[a,a],[]))
    assert.throws(()=>authorizeTransfer(creator,d,changed,[one,two],[]))
    assert.equal(authorizeTransfer(creator,d,changed,[a,b],[]).accountId,accountId)
  }
  const changedAccount={...d,bill:{...d.bill,accountId:'new-account'}}
  assert.throws(()=>authorizeTransfer(creator,changedAccount,{...policy,accountId:'new-account'},[one,two],[]))
  for(const changed of [{...d,bill:{...d.bill,digest:'b'.repeat(64)}},{...d,bill:{...d.bill,version:2}},
    {...d,quote:{...d.quote,feeJpy:1}},{...d,quote:{...d.quote,quoteId:'different'}}])
    assert.throws(()=>authorizeTransfer(creator,changed,policy,[one,two],[]),/再承認/)
})

test('中国工場向けCNY・USDの見積と実支払、円換算差額と手数料を分離',()=>{
  for(const currency of ['CNY','USD'] as const){
    const d=prepare(quote(currency))
    const p={...policy,routeId:d.quote.routeId}
    const intent=authorizeTransfer(creator,d,p,approvals(d,p),[])
    const fact=transfer(intent)
    assert.equal(reconcileTransfer(intent,mockPayout('overseas',fact),[fact],proof(intent)),'reconciled')
    assert.equal(intent.outlayJpy,300404)
    const source:Source={companyId,partyId:supplierId,dealId,sourceId:intent.requestId,
      originalId:d.bill.originalId,revision:1,action:'propose',replaces:null,amount:d.bill.total,
      kind:'supplier-settlement',state:'reconciled',carryingJpy:299990,settledJpy:d.quote.principalJpy,
      feeJpy:224,bankReference:proof(intent).statementId,postedOn:proof(intent).receivedOn}
    const candidate=accountingReview(approver,source,map,mockAccounting(map.officeId,[]),[])
    assert.equal(candidate.state,'draft')
    assert.equal(candidate.candidate.differenceJpy,190)
    assert.equal(source.settledJpy+source.feeJpy,intent.outlayJpy)
  }
})

test('同一受取額と着金日の4金額帯で総コストを比較。不明費用や異なる比較条件は拒否',()=>{
  for(const jpy of [300000,1000000,3000000,10000000]){
    const sample=quote('CNY',jpy)
    const a={...sample,destination:{...sample.destination,minor:jpy*2}}
    const b={...a,routeId:'alternate',principalJpy:jpy+315,feeJpy:0,fixedAllocationJpy:250}
    assert.deepEqual(compareRoutes([b,a],nowMs).map(i=>i.costJpy),[404,589])
    assert.equal(transferCost(b).debitJpy,jpy+339)
    for (const change of [{quotedMs:b.quotedMs-1},{arrivalOn:'2027-01-08'},{expiresMs:nowMs},
      {destination:quote('USD').destination},{midpointJpy:jpy+1},{feeJpy:Number.NaN}]){
      assert.throws(()=>compareRoutes([a,{...b,...change}],nowMs))
    }
    assert.throws(()=>transferCost({...a,feeJpy:-1}))
  }
})

test('再起動後も不明・失敗・処理済みの二重依頼、別経路への切替、同一原本の再請求を拒否',()=>{
  const d=prepare()
  const intent=authorizeTransfer(creator,d,policy,approvals(d),[])
  const prior=JSON.parse(JSON.stringify(intent)) as TransferIntent
  const retry={...d,requestId:'different',quote:{...d.quote,routeId:'alternate'}}
  const alternative={...policy,routeId:'alternate'}
  const changedInvoice={...retry,bill:{...retry.bill,invoiceId:'B',lines:retry.bill.lines.map(line=>({
    ...line,payableId:'other-'+line.payableId}))},payables:retry.payables.map(row=>({...row,payable:{
      ...row.payable,payableId:'other-'+row.payable.payableId,invoiceId:'B'}}))}
  for(const state of ['unknown','failed','pending','accepted','settled'] as const){
    const history=[{instruction:prior,evidence:{...transfer(intent),state}}]
    assert.throws(()=>authorizeTransfer(creator,d,policy,approvals(d),history),/処理履歴/)
    for(const attempt of [retry,changedInvoice])
      assert.throws(()=>authorizeTransfer(creator,attempt,alternative,approvals(attempt,alternative),history),/処理履歴/)
  }
})

test('受付、処理中、受取証跡待ち、重複・逆順からの復旧。一部返金や受取額の差異は保留',()=>{
  const d=prepare()
  const intent=authorizeTransfer(creator,d,policy,approvals(d),[])
  const fact=transfer(intent)
  const accepted={...fact,revision:1,state:'accepted' as const}
  const pending={...fact,revision:2,state:'pending' as const}
  const receipt=proof(intent)
  const read=(current:TransferFact|null,notices:TransferFact[],evidence:PayoutReceipt|null=null)=>
    reconcileTransfer(intent,mockPayout('domestic',current),notices,evidence)
  assert.equal(read(null,[accepted]),'review')
  assert.equal(read(accepted,[accepted]),'accepted')
  assert.equal(read(pending,[pending,accepted]),'pending')
  assert.equal(read(fact,[fact,accepted,fact,pending]),'awaiting-receipt')
  assert.equal(read(fact,[fact,pending,accepted,fact],receipt),'reconciled')
  assert.equal(read(pending,[fact,pending]),'review')
  const backwards={...accepted,revision:pending.revision+1}
  assert.equal(read(backwards,[pending,backwards]),'review')
  assert.equal(reconcileTransfer(intent,mockPayout('domestic',backwards),[backwards],null,pending),'review')
  assert.equal(reconcileTransfer(intent,mockPayout('domestic',pending),[],null,pending),'review')
  assert.equal(read(fact,[fact,{...fact,state:'pending'}],receipt),'review')
  assert.equal(read(fact,[fact,{...pending,verified:false}],receipt),'review')
  assert.equal(read(fact,[],receipt),'review')
  assert.equal(reconcileTransfer(intent,mockPayout('overseas',fact),[fact],receipt),'review')
  for(const change of [{returnedMinor:1},{verified:false},{accountId:'other'},
    {amount:{...fact.amount,minor:1}},{state:'unknown' as const},{state:'failed' as const}]) {
    const invalid={...fact,...change}
    assert.equal(read(invalid,[invalid],receipt),'review')
  }
  for(const change of [{reviewer:sales},{statementId:''},{recipientReceiptId:''},{receivedOn:'2027-01-10'},
    {receivedOn:'2027-01-01'},{accountId:'other'},{bankDebitJpy:1},{received:{...receipt.received,minor:1}}])
    assert.equal(read(fact,[fact],{...receipt,...change}),'review')
})

test('検収だけなら保留。品質承認番号・規則の版・重複する決裁・見積前の承認を拒否',()=>{
  const draft=prepare()
  const dual={...policy,accountChanged:true}
  const [a,b]=approvals(draft,dual)
  const [goods,deposit]=draft.payables
  assert.equal(goods.match.kind,'goods')
  for (const change of [{qualityId:''},{qualityApproved:false},{qualityId:'replaced'}]) {
    const payables=[{...goods,match:{...goods.match,...change}},deposit]
    assert.throws(()=>authorizeTransfer(creator,{...draft,payables},dual,[a,b],[]))
  }
  assert.throws(()=>authorizeTransfer(creator,draft,{...dual,revision:4},[a,b],[]),/再承認/)
  for (const change of [{approvalId:''},{approvalId:a.approvalId},{approvedMs:draft.quote.quotedMs-1},
                        {approvedMs:nowMs+1},{approvedMs:NaN}]) {
    assert.throws(()=>authorizeTransfer(creator,draft,dual,[a,{...b,...change}],[]),/再承認/)
  }
})
