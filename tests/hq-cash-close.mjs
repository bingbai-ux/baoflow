// Private projection used only after verifyPairJournals verifies the signed
// pair. Synthetic post-inspection invoices, account and trial balance are
// disjoint from the two actual fixture advances. No database writes.
import {createHash} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {renderToStaticMarkup} from 'react-dom/server'
import {SettlementCheck} from '../src/lib/finance/settlement-check.tsx'
import {CashPositionReader,cashDetailDigest,cashPostingDigest} from '../src/lib/finance/cash-position.ts'
import {accountingReview,mockAccounting} from '../src/lib/finance/accounting.ts'
import {bindCaseCashReview,collectionInvoice,readCurrentCaseFinance} from '../src/lib/finance/customer-receipts.ts'
import {depositExample,incomeExample} from './hq-deposit.mjs'
import {CollectionObservations,mockSources} from '../src/lib/finance/collections.ts'
import {bindAssignedInvoiceReview,bindCurrentCaseCollections,readIssuedCustomerAccounting} from '../src/lib/finance/issued-collections.ts'
import {stableSnapshot} from '../src/lib/finance/check.ts'
import {readStorageAccounting} from '../src/lib/finance/storage-bill.ts'
import {syntheticMonth,syntheticClosing,withSyntheticMonth} from './hq-order-stock.mjs'

/** @returns {asserts ok} */
function check(ok,step){
  if(!ok)throw Error('HQ synthetic close: '+step)
}

function creditFor(scope,trial,order,report){
  const {ref,actorId,companyId,asOf,invoiceKey}=scope
  const openedMs=Date.parse(report.paid_on+'T00:00:00+09:00')
  /** @type {import('../src/lib/finance/collections.ts').Collection} */
  const request={order,requestId:'trial-credit-'+invoiceKey.invoiceId,method:'bank',expectedJpy:5573,
    openedMs,expiresMs:openedMs+86400000}
  const {credit,closing,ledger,match}=incomeExample(scope,trial,report)
  const invoice={...ref,companyId,actorId,...invoiceKey}
  const original={key:invoice,asOf,revision:1,invalidated:new AbortController().signal}
  const observations=new CollectionObservations(order)
  const bankOnly=async()=>{throw Error('HQ synthetic close: checkout is not a bank receipt')}
  const provider={nowMs:Date.now,approval:bankOnly,inbox:bankOnly,verify:bankOnly,
    async payments(selected,day){
      if(!same(selected,invoice)||day!==asOf)return null
      return {...original,observations,requestIds:[request.requestId],
        history:[{revision:1,entries:[{request,checkout:null}]}]}
    }}
  return {credit,closing,provider,ledger,collections:{revision:1,requests:[request],sources:mockSources([],[],[match])}}
}

// Seal a complete, immutable inventory before exposing the detail readers.
// The bank totals and company charge below are independent fixed examples.
/**
 * @param {string|null} [until]
 * @param {boolean} [anotherSale]
 */
function publish(page,scope,trial,until=null,anotherSale=false){
  const {asOf,assignment,collections,suppliers,postings,warehouse:w}=page
  const {ref,companyId,receiptStamp}=scope
  const revision=anotherSale?4:until?3:2
  const head={...ref,companyId,asOf,revision,evidenceId:'trial-index-'+revision}
  const index=structuredClone({head,assignment,collectionRevision:collections.revision,
    detailDigest:cashDetailDigest(page),collectionIds:collections.requests.map(r=>r.requestId),
    invoices:suppliers.map(({record:{bill,intent,quote},fact})=>({
      invoiceId:bill.invoiceId,supplierId:bill.supplierId,version:bill.version,digest:bill.digest,
      requestId:intent.requestId,payableIds:intent.payableIds,transferRevision:fact.revision,quoteId:quote.quoteId})),
    statements:postings.map(({book,requestId,providerId,statementId,version,day,changeJpy,sequence,currency,state})=>({
      requestId,providerId,statementId,version,day,changeJpy,sequence,currency,state,
      journalRevision:book?.source.revision??null,externalId:book?.entries.at(-1)?.externalId??null})),
    warehouse:{invoiceId:w.invoiceId,version:w.bill.version,reportRevision:w.reportRevision,
      evidenceId:w.statement.evidenceId,contractRevision:w.terms.revision,planRevision:null,
      stockUpdatedAt:w.balance.stock.updated_at,externalId:w.book.entries.at(-1).externalId}})
  const indexDigest=createHash('sha256').update(stableSnapshot(index)).digest('hex')
  const postingDigest=cashPostingDigest(page)
  check(postingDigest,'sealed bank and ledger')
  const originals=structuredClone({head,assignment,indexDigest,postingDigest,receiptStamp})
  const now=Date.now()
  const period={...trial,scope:/** @type {const} */('case'),companyId,from:asOf.slice(0,7)+'-01',through:asOf,
    indexDigest,postingDigest}
  const warehouseClose={...period,companyInvoiceJpy:407}
  // Independent synthetic controls. The open payable is unrelated to the
  // paid invoice or warehouse. Only the third inventory adds a separate sale.
  const balances={
    receivables:{debitJpy:anotherSale?6173:5573,creditJpy:5573},
    payables:{debitJpy:3280,creditJpy:until?4530:3280},
    ...(until?{outlook:{...period,complete:/** @type {const} */(true),count:anotherSale?2:1,until}}:{}),
  }
  /** @type {import('../src/lib/finance/cash-position.ts').CashClose} */
  const close={originals,closedThrough:trial.closedThrough,through:new Date(now).toISOString(),
    validUntil:new Date(now+300000).toISOString(),invalidated:new AbortController().signal,
    totals:{complete:true,currency:'JPY',warehouseClose,bank:{debitJpy:5573,creditJpy:3400},
      ...balances,
      revenue:{debitJpy:0,creditJpy:5066},expenses:{debitJpy:3400,creditJpy:0}}}
  return {page,index,latest:{head,indexDigest},originals,close}
}

export async function verifyCashClose({staff,client,scope,offer,start,syntheticRecords,withInvoiceClock,costs}){
  const {ref,actorId,companyId,asOf,invoiceKey,orders}=scope
  const {order,data,key}=await collectionInvoice(staff,ref.dealId,asOf)
  const [report]=data.reports
  check(same(key,{...ref,actorId,companyId,...invoiceKey})&&data.reports.length===1&&report.status==='confirmed'&&
    report.amount_jpy===5573&&data.receipts.length===1&&data.receipts[0].report_id===report.id,'assigned invoice')
  const bound=start.binding(data.receipts)
  const pair=await staff.from('factory_purchase_orders').select(
    'id,spec:snapshot->>spec_revision,unit:snapshot->>quantity_unit,specification:snapshot->specification')
    .eq('deal_id',ref.dealId).eq('status','ordered')
  check(!pair.error&&pair.data?.length===2,'scope of retained pair')
  const primary=pair.data.find(p=>p.specification?.fields?.capacity===350)
  const selected=orders.find(p=>p.orderId===primary?.id)
  const other=orders.find(p=>p.orderId!==primary?.id)
  check(selected&&other&&primary.spec===bound.storageLine(selected.orderId).specRevision&&
    primary.spec!==bound.storageLine(other.orderId).specRevision,'certified warehouse specification')
  const closedThrough=new Date(Date.parse(asOf.slice(0,7)+'-01')-86400000).toISOString().slice(0,10)
  const month=closedThrough.slice(0,7)
  const sample=syntheticMonth({ref,scope:{actorId,issuerId:companyId,revision:invoiceKey.agreementRevision},month,asOf},primary)
  const {binding,monthly,contract,tables}=sample
  const approved=syntheticClosing(sample,false)
  const trial={officeId:'exercise-office',closedThrough,fundingId:'trial-funding'}
  const deposit=depositExample(scope)
  const {credit,collections,provider,ledger,closing:income}=creditFor(scope,trial,order,report)
  const postings=[credit],suppliers=[],closings=new Map()
  const issuedAt=asOf+'T00:00:00+09:00'
  for(const purchase of orders){
    // Independent hypothetical inspection plus USD 1 freight per invoice.
    // No real report or advance acknowledgment is reused for this amount.
    const target=syntheticRecords(scope,offer,purchase,{
      terms:{stamp:issuedAt,version:1},sent:{id:'trial-report-'+purchase.orderId,created_at:issuedAt,sent_on:asOf},
      ack:{id:'trial-ack-'+purchase.orderId,amount_usd:'11.0000',received_on:asOf},
    },trial)
    const {record,policy,payables}=await target.settlement.file()
    const {current:fact,receipt,notices}=await target.settlement.lookup()
    const {debit}=await target.settlement.bank()
    suppliers.push({record,policy,payables,fact,receipt,notices})
    postings.push({...debit,sequence:postings.length+1})
    closings.set(purchase.orderId,target.closing)
  }
  const {holding,master}=contract.terms
  const stock={id:holding.itemId,client_id:ref.clientId,deal_id:ref.dealId,unit:holding.unit,updated_at:issuedAt,
    quantity_on_hand:40,reserved_quantity:0,cartons_on_hand:2,cartons_verified:true}
  const warehouse={...contract,statement:monthly.statement,bill:tables.storage_billing[0].snapshot,
    companyId,invoiceId:binding.invoiceId,reportRevision:monthly.reportRevision,book:approved.book,plan:null,
    buyer:{role:'client',clientId:ref.clientId,actorId:'trial-client'},
    balance:{stock,holding,master,counted:40,dispatches:[],reservations:[]}}
  const assignment={...ref,actorId,companyId,revision:1,officeId:trial.officeId,fundingId:trial.fundingId}
  const page={order,asOf,assignment,collections,suppliers,postings,warehouse}
  const paid=publish(page,bound,trial)
  let issued=paid
  const payables=suppliers.flatMap(s=>s.payables.map(p=>p.payable))
  const reader=new CashPositionReader(ref,{
    originals:async()=>issued.originals,index:async()=>issued.index,latest:async()=>issued.latest,read:async()=>issued.page,
    agreement:async()=>order,stock:async(_,id)=>stock.id===id?stock:null,
    payable:async(_,id,rev)=>payables.find(p=>p.payableId===id&&p.revision===rev)??null,
    transfer:async(_,id)=>suppliers.find(s=>s.fact.requestId===id)?.fact??null,
  })
  const {orderId}=selected
  const guard=new AbortController()
  let lookups=0
  // The second purchase references the company journal only. The actual
  // synthetic warehouse item and its receipt still belong to the 350 ml PO.
  function retain({orderId,supplierId,units,unit},closing){
    const key={...binding,...bound.storageLine(orderId),orderId,supplierId,units,unit}
    const originals=structuredClone({contract,warehouse:monthly,...closing})
    const reads=new Set()
    const part=record=>async lookup=>{
      if(!same(lookup,{dealId:ref.dealId,orderId,month,asOf}))return null
      return {key,record,invalidated:guard.signal}
    }
    const read=name=>async lookup=>{
      const result=await part(originals[name])(lookup)
      if(result)reads.add(name)
      return result
    }
    return {part,reads,records:{contract:read('contract'),warehouse:read('warehouse'),reports:read('reports'),
      approvals:read('approvals'),book:read('book')}}
  }
  const first=retain(selected,approved),second=retain(other,approved)
  const {records,part}=first
  const owners=(main,reference)=>({orderId,records:main.records,references:new Map([[other.orderId,reference.records]])})
  const storage=owners(first,second)
  const linked=(main,reference)=>readStorageAccounting(withSyntheticMonth(staff,tables),
    ref.dealId,orderId,month,asOf,owners(main,reference))
  const current={...key,asOf}
  let selectedBooks=0
  const resolve=(changes={})=>async request=>{
    selectedBooks++
    check(same(request,current),'same assigned administrator, agreement, company and accounting period')
    return {key:current,reader,invalidated:guard.signal,freshness:{
      closing:income,supplierClosings:closings,storage,current:async()=>{lookups++;return issued.close},nowMs:Date.now,...changes}}
  }
  const inspect=(db,changes={})=>readCurrentCaseFinance(db,ref.dealId,asOf,resolve(changes))
  // The signed-in case chooses only a deal. The server pins the JST day;
  // each independent publication still carries its own date and invoice.
  let paymentReads=0,bankReads=0,journalReads=0
  // The same synthetic clock is bound to the exact assigned invoice in
  // both reads. Neither the QC viewer nor a timezone preference can issue it.
  let dayReads=0
  const calendar={async sample(selected){
    if(!same(selected,key))return null
    dayReads++
    return {key,databaseDay:asOf,observedAt:new Date().toISOString(),invalidated:guard.signal}
  }}
  const ledgers=(exported,entry=ledger,closing=income)=>({
    provider:{...provider,async payments(selected,day){
      paymentReads++
      return provider.payments(selected,day)
    }},
    bank:{async credits(selected,day){
      bankReads++
      return same(selected,key)&&day===asOf?exported:null
    }},
    accounting:{async journals(selected,day){
      journalReads++
      return same(selected,key)&&day===asOf?entry:null
    }},
    closing,funding:resolve(),
  })
  const join=(db,exported=deposit)=>bindCurrentCaseCollections(db,{calendar,...ledgers(exported)})
  const joined=join(staff)
  const held=result=>result.statement===null&&result.review?.bank===null&&result.funding.position===null&&
    result.receipts.state==='read'&&result.receipts.customer.netJpy===5573
  const denied=await inspect(client)
  check(!lookups&&!selectedBooks&&denied.receipts.state==='held'&&denied.statement===null,'buyer excluded before trial access')
  const buyer=await join(client)(ref.dealId)
  check((await readIssuedCustomerAccounting(client,ref.dealId,asOf,ledgers(deposit))).journals===null,
    'no customer access to journal history')
  check(!paymentReads&&!bankReads&&!journalReads&&!lookups&&!selectedBooks&&buyer.invoice===null&&buyer.payment===null&&!('finance' in buyer),
    'buyer excluded before payment, bank, accounting and funding reads')
  const old={complete:true,versions:approved.reports.versions.slice(0,1)}
  for(const order of [orderId,other.orderId]){
    const selected=await joined({id:ref.dealId,order})
    check(selected.state==='held'&&selected.invoice===null&&selected.payment===null&&
      !('finance' in selected)&&!paymentReads&&!bankReads&&!journalReads&&!lookups&&!selectedBooks,
      'one purchase cannot inherit the entire two-order payment')
  }
  check(held(await inspect(staff,{storage:{orderId,records:{...records,reports:part(old)}}})),
    'old report cannot confirm the corrected invoice')
  check(held(await inspect(staff,{storage:{orderId:other.orderId,records}})),'no other purchase allocation')
  const incomplete=new Map(closings)
  check(incomplete.delete(other.orderId),'a second purchase has an independent close')
  check(held(await inspect(staff,{supplierClosings:incomplete})),
    'missing purchase close preserves the verified deposit but withholds the cash position')
  second.reads.clear()
  const result=await inspect(staff)
  check(second.reads.size===5&&result.funding.position?.differenceJpy===2173&&!result.canPay&&!result.canPost&&
    same(result.review?.bank,{creditedJpy:5573,debitedJpy:3400,matchedJournals:3,corrections:2})&&
    result.statement?.profitJpy===null&&same(result.statement.storage,{scope:'company',month,invoiceVersion:1,
      reportRevision:2,journalRevision:2,matchedInvoiceJpy:407,orderShareJpy:null}),
    'one corrected company charge, unchanged bank totals and no unallocated profit')
  check(same(result,await inspect(staff)),'a second look cannot duplicate storage or bank records')
  const company=await linked(first,second)
  check(company.state==='read'&&company.reportAction==='correct'&&company.activeCount===1&&
    company.matchedInvoiceJpy===result.statement?.storage?.matchedInvoiceJpy&&company.orderShareJpy===null&&
    company.bankReceivedJpy===null&&company.journal.currentExternalId===approved.book.entries.at(-1).externalId&&
    same(company.journal.versions.map(v=>v.action),['propose','correct'])&&second.reads.size===5&&
    same(company,await linked(first,second)),'two signed PO references retain one corrected company journal')
  check(result.statement.receivableJpy===0&&result.statement.payableJpy===0&&!('outlook' in result.statement),
    'fully settled case has no inferred schedule')

  const manager=bindCaseCashReview(staff,resolve(),calendar)
  const samples=dayReads
  const closed=await manager(ref.dealId)
  check(dayReads===samples+2&&closed.state==='read'&&closed.actual.differenceJpy===2173&&closed.outlook===null,
    'an absent plan remains unknown after close')
  const excluded={state:'held',close:null,actual:null,outlook:null,canPay:false,canPost:false}
  const previous=[lookups,selectedBooks,dayReads]
  check(same(await bindCaseCashReview(client,resolve(),calendar)(ref.dealId),excluded)&&
    same(await bindCaseCashReview(staff,resolve(),null)(ref.dealId),excluded)&&
    same(previous,[lookups,selectedBooks,dayReads]),'no cash position without both administrator and invoice clock')
  const settled=await joined(ref.dealId)
  check(dayReads===samples+4&&paymentReads===1&&bankReads===1&&journalReads===1&&settled.payment?.revision===1&&settled.state==='read'&&settled.invoice?.differenceJpy===0&&settled.invoice.netJpy===5573&&
    same(settled.payment?.bank,{netJpy:5573,matchedEntries:1})&&'finance' in settled&&
    same(settled.finance,{position:result.funding.position,bank:result.review?.bank,statement:result.statement}),
    'the paid invoice matches the same single bank credit, corrections and month')
  // The real test DB day is sampled on the assigned administrator's own
  // invoice. The bank and funding owners are still separate test records.
  await withInvoiceClock(staff,key,async (clock,session)=>{
    const row=await clock.sample(key)
    check(row&&same(row.key,key)&&!row.invalidated.aborted,'current two-order invoice for administrator')
    const dayInJapan=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(Date.parse(row.observedAt))
    check(dayInJapan===asOf,'current Japan date')
    const before=[paymentReads,bankReads,journalReads,selectedBooks,lookups,dayReads]
    const publications={...ledgers(deposit),costs}
    const finance=bindAssignedInvoiceReview(staff,ref.dealId,session,publications)
    const payment=await finance.collections(),position=await finance.cash()
    if(row.databaseDay===asOf){
      check(payment.state==='read'&&payment.invoice?.netJpy===5573&&same(payment.finance,settled.finance)&&
        same(position,closed)&&dayReads===before[5],'one clock for collections and case cash')
      const lines=payment.orderCosts?.lines,storage=payment.finance?.statement?.storage
      check(lines?.length===2&&orders.every(p=>lines.filter(l=>l.orderId===p.orderId&&l.state==='confirmed').length===1)&&
        payment.orderCosts.tax==='excluded'&&payment.orderCosts.currency==='JPY'&&
        same(lines.map(l=>l.costJpy).sort(),[1620,1680])&&storage?.scope==='company'&&
        storage.matchedInvoiceJpy===407&&storage.orderShareJpy===null&&payment.finance.statement.profitJpy===null,
        'same administrator and invoice for both posted costs, one company bill and no inferred shares')
      const missing=bindCurrentCaseCollections(staff,{calendar:clock,...publications,costs:null})
      const reread=await missing(ref.dealId)
      check(!reread.orderCosts&&same(reread.invoice,payment.invoice)&&same(reread.payment?.bank,payment.payment?.bank)&&
        reread.next==='発注ごとの原価と訂正履歴を確認してください','missing cost issuer keeps the independently reconciled invoice')
      // Render the existing panel here, after both PO corrections exist.
      // No private cost publication crosses into the browser fixture.
      const panel=async issuedCosts=>renderToStaticMarkup(await SettlementCheck({
        db:staff,dealId:ref.dealId,resolveSupplier:null,
        resolve:(selected,day,db)=>db===staff&&day===asOf&&same(selected,key)?
          {calendar:clock,...publications,costs:issuedCosts}:null,
      }))
      const beforeCosts=await panel(null),afterCosts=await panel(costs)
      const prompt='<p class="hub-note">経理担当　'+reread.next+'</p>'
      check(payment.next===null&&beforeCosts.includes(prompt)&&afterCosts===beforeCosts.replace(prompt,'')&&
        afterCosts.includes('銀行明細と仕訳の照合額 5,573円')&&!/経理担当|1,?620|1,?680|407円|synthetic-/.test(afterCosts),
        'only the cost prompt clears on the assigned panel, without disclosing purchase or storage costs')
      console.log('PASS HQ assigned settlement panel / same bank receipt and close. Two corrected private costs remove only the existing prompt.')
      console.log('PASS HQ invoice costs / one invoice 5573, separate assigned costs 1620 and 1680, one corrected company record 407, no allocation or inferred profit.')
    }else{
      check(payment.state==='held'&&!payment.payment&&!('finance' in payment)&&!payment.orderCosts&&same(position,excluded)&&
        same(before,[paymentReads,bankReads,journalReads,selectedBooks,lookups,dayReads]),
        'different DB date stops before contacting account and cash owners')
    }
    console.log('PASS HQ assigned invoice / two orders, one invoice. DB '+row.databaseDay+' Japan '+dayInJapan+
      (row.databaseDay===asOf?' matched, both account views reconciled.':' differed, both held before bank and funding.'))
  })
  const after=days=>new Date(Date.parse(asOf)+days*86400000).toISOString().slice(0,10)
  const [movement]=deposit.credits
  const originalLookups=[lookups,selectedBooks]
  for(const [cause,raw] of [
    ['missing bank export',null],
    ['previous business day',{...deposit,asOf:after(-1)}],
    ['other invoice',{...deposit,key:{...key,invoiceId:'trial-other-invoice'}}],
    ['other company',{...deposit,key:{...key,companyId:'trial-other-company'}}],
    ['different net',{...deposit,credits:[{...movement,changeJpy:5572}]}],
    ['different transaction',{...deposit,credits:[{...movement,providerId:'trial-other',statementId:'trial-other'}]}],
    ['unreviewed bank revision',{...deposit,revision:8}],
  ]){
    const pending=await join(staff,raw)(ref.dealId)
    check(pending.state==='held'&&same(pending.invoice,settled.invoice)&&pending.payment===null&&
      !('finance' in pending)&&same(originalLookups,[lookups,selectedBooks]),'hold before trial access: '+cause)
  }
  const unchanged=state=>state.state==='read'&&same(state.invoice,settled.invoice)&&same(state.payment,settled.payment)&&
    !state.canPost&&!state.canPay&&'finance' in state

  // Same three actual bank entries, two corrected purchases and company
  // invoice. Use the separate #19 synthetic schedule, in reverse input order.
  const day=after(1),until=after(5)
  const plans=[600,-1250].map((changeJpy,i)=>({...ref,companyId,fundingId:trial.fundingId,
    requestId:'trial-plan-'+i,statementId:'trial-future-'+i,providerId:'trial-forecast-'+i,
    day,changeJpy,sequence:2-i,version:1,currency:'JPY',state:'planned',book:null}))
  issued=publish({...page,postings:[...postings,plans[1]]},bound,trial,until)
  const due=await joined(ref.dealId)
  const funds='finance' in due?due.finance:null
  check(unchanged(due)&&funds&&same(funds.bank,result.review?.bank)&&same(funds.position,result.funding.position)&&
    same(funds.statement.storage,result.statement.storage)&&same(funds.statement.movements,result.statement.movements)&&
    funds.statement.receivableJpy===0&&funds.statement.payableJpy===1250&&funds.statement.profitJpy===null&&
    same(funds.statement.outlook,{through:until,openingDifferenceJpy:2173,receiptsJpy:0,paymentsJpy:1250,
      differenceJpy:923,maximumTiedJpy:0,movements:[{day,changeJpy:-1250}]}),
    'only the outstanding payment changes the projection for the settled invoice')
  issued=publish({...page,postings:[...postings,...plans]},bound,trial,until,true)
  const before=[lookups,selectedBooks]
  const withheld=await inspect(client)
  check(withheld.statement===null&&withheld.receipts.state==='held'&&same(before,[lookups,selectedBooks]),
    'the buyer cannot select a forecast or ledger')
  const {close}=issued
  const control=close.totals.outlook
  check(control&&control.indexDigest!==paid.originals.indexDigest&&control.postingDigest!==paid.originals.postingDigest,
    'both originals cover the new inventory')
  const stale={...close,totals:{...close.totals,outlook:{...control,postingDigest:paid.originals.postingDigest}}}
  check(held(await inspect(staff,{current:async()=>stale})),'prior bank seal cannot support the revised schedule')
  const projected=await inspect(staff)
  const statement=projected.statement
  check(statement?.scope==='case'&&statement.receivableJpy===600&&statement.payableJpy===1250&&
    same(statement.outlook,{through:until,openingDifferenceJpy:2173,receiptsJpy:600,paymentsJpy:1250,
      differenceJpy:1523,maximumTiedJpy:0,movements:[{day,changeJpy:-1250},{day,changeJpy:600}]}),
    'complete dated plan matches independently supplied open balances')
  check(same(projected.review?.bank,result.review?.bank)&&same(projected.receipts,result.receipts)&&
    same(statement.movements,result.statement.movements)&&same(statement.storage,result.statement.storage)&&
    projected.funding.position?.differenceJpy===2173&&statement.profitJpy===null&&
    statement.revenueJpy===5066&&statement.expenseJpy===3400&&!projected.canPost&&!projected.canPay,
    'future movements are neither bank entries, profit nor purchase allocations')
  const reviewed=await manager(ref.dealId)
  check(same(reviewed,{state:'read',close:{asOf,closedThrough,through:statement.through},
    actual:{...projected.review.bank,...projected.funding.position},
    outlook:{through:until,openingDifferenceJpy:2173,receiptsJpy:600,paymentsJpy:1250,
      differenceJpy:1523,maximumTiedJpy:0},canPay:false,canPost:false}),
    'management reads only the dated closing amounts with the same actuals and one independent plan')
  const separate=await joined(ref.dealId)
  check(unchanged(separate)&&'finance' in separate&&separate.finance===null,
    'a separate 600 JPY receivable cannot change or extend the paid invoice')
  const cancelled=syntheticClosing(sample,true)
  const left=retain(selected,cancelled),right=retain(other,cancelled)
  const mismatch=owners(first,right)
  check(held(await inspect(staff,{storage:mismatch})),
    'a cancellation on one purchase keeps the verified deposit but holds the forecast')
  const mixed=await linked(first,right)
  check(mixed.state==='held'&&mixed.activeCount===null&&mixed.matchedInvoiceJpy===null,
    'a cancellation not yet reflected in both references holds the company charge')
  const removed=await linked(left,right)
  check(removed.state==='read'&&removed.reportAction==='cancel'&&removed.activeCount===0&&
    removed.journal.state==='cancelled'&&removed.matchedInvoiceJpy===null&&removed.invoiceJpy===407&&
    removed.orderShareJpy===null&&removed.bankReceivedJpy===null&&left.reads.size===5&&right.reads.size===5,
    'one whole cancellation for both references without a PO share or bank movement')

  // Branch the synthetic customer ledger only. Keep the posted bank export,
  // signed receipt and earlier cash close intact. No new cash plan is issued.
  const account=structuredClone(ledger.account),book=account.credits[0].book
  const approvals=await income.approvals(),periods=await income.periods()
  const [{statementId,bankVersion,versions}]=approvals.statements
  const corrections=[]
  const noFunding=[lookups,selectedBooks]
  for(const action of /** @type {const} */ (['correct','cancel'])){
    const before=versions.at(-1)
    check(before,'previous customer approval')
    const source={...book.source,action,revision:before.source.revision+1,replaces:before.externalId}
    const mapping={...book.mapping,department:'trial-corrected'}
    const draft=accountingReview({role:'admin',actorId},source,mapping,mockAccounting(trial.officeId,book.entries),[])
    check(draft.state==='draft','synthetic customer journal revision')
    const externalId='trial-'+action+'-'+report.id
    const after={source,mapping,externalId,status:'approved',approvalId:'trial-approval-'+action}
    versions.push(after)
    periods.atApproval.push({externalId,closedThrough})
    corrections.push({statementId,bankVersion,before,after,evidenceId:'trial-'+action,coverage:'whole',status:'approved'})
    Object.assign(book,{source,mapping})
    book.entries.push({...draft.candidate,externalId})
    const revision=new AbortController()
    const snapshot=row=>{
      const copy=structuredClone({...row,invalidated:undefined})
      return async()=>({...copy,invalidated:revision.signal})
    }
    const publication=ledgers(deposit,{...ledger,account:structuredClone(account),revision:ledger.revision+source.revision-1,invalidated:revision.signal},{
      approvals:snapshot(approvals),periods:snapshot(periods),corrections:snapshot({...await income.corrections(),corrections}),
    })
    const priorDayReads=dayReads
    const history=await readIssuedCustomerAccounting(staff,ref.dealId,asOf,publication)
    const live=action==='correct'
    check(dayReads===priorDayReads&&history.state==='read'&&history.activeCount===Number(live)&&
      history.journals?.length===1&&history.journals[0].state===(live?'active':'cancelled')&&
      history.journals[0].currentExternalId===(live?externalId:null)&&
      same(history.journals[0].versions.map(v=>v.action),live?['propose','correct']:['propose','correct','cancel']),
      'historical customer approvals use one deposit without a clock or forecast')
    const receipt=await bindCurrentCaseCollections(staff,{...publication,calendar,funding:null})(ref.dealId)
    check(same(receipt.invoice,settled.invoice)&&same(noFunding,[lookups,selectedBooks])&&
      (live?receipt.state==='read'&&same(receipt.payment?.bank,{netJpy:5573,matchedEntries:1}):
        receipt.state==='held'&&receipt.payment===null),'one corrected credit or a held cancellation, never a second deposit')
    revision.abort()
  }
  guard.abort()
  check(same(await manager(ref.dealId),excluded),'withdrawal holds the case amounts')
  check(held(await inspect(staff)),'withdrawn approval holds the trial, signed receipts preserved')
  console.log('PASS HQ synthetic close / separate inspection and freight example. Bank +5573 -3400 JPY. '+
    'Two PO references matched 407 JPY once, then cancellation. No PO share or confirmed profit. Paid invoice forecast 923 JPY. '+
    'Separate case forecast 1523 JPY withheld on the paid invoice.')
}
