// Only the isolated two-cup journey. The assigned admin reopens #9's
// agreement, orders, supplier reports and receipts. No service client,
// account data, executed payment, posting or new permission is used here.
import {createHash} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import {checkedTarget} from '../scripts/local-supabase-target.cjs'
import {usdUnits} from '../src/lib/factory-workflow/types.ts'
import {accountingReview,mockAccounting} from '../src/lib/finance/accounting.ts'
import {readCaseAccounting,readSupplierAccounting} from '../src/lib/finance/case-accounting.ts'
import {createCostCheckedAccounting} from '../src/lib/finance/case-cost.ts'
import {readAssignedCosts} from '../src/lib/growth/order-cost.ts'
import {connectCostedAccounting} from '../src/lib/growth/outcome-records.ts'
import {CashPositionReader} from '../src/lib/finance/cash-position.ts'
import {id,instantNs,isoDay} from '../src/lib/finance/check.ts'
import {createJournalApprovals} from '../src/lib/finance/closing-records.ts'
import {readCurrentCaseFinance} from '../src/lib/finance/customer-receipts.ts'
import {readDeliveryBalance,readOrderSupplyByPurchase} from '../src/lib/finance/delivery-balance.ts'
import {beginReceiptCheck} from '../src/lib/finance/factory-receipts.ts'
import {checkedSettlementIntent,settlementBinding} from '../src/lib/finance/settlement.ts'
import {reviewTransfer} from '../src/lib/finance/treasury.ts'

function check(ok,step){
  if(!ok)throw Error('HQ journal: '+step)
}
async function read(query){
  const row=await Promise.resolve(query).catch(()=>null)
  check(row&&!row.error&&row.data,'missing signed-in original')
  return row.data
}

async function signedIn({staff,client,company}){
  const {url}=checkedTarget(process.env)
  check(url==='http://127.0.0.1:56081'&&process.env.BAO_TEST_STACK==='isolated'&&
    process.env.BAO_TEST_BUILT==='1'&&process.env.BAO_TEST_REVIEW==='fixture'&&
    /^bao-check-[a-f0-9]{12}$/.test(process.env.BAO_TEST_PROJECT||'')&&
    process.env.NEXT_PUBLIC_APP_URL==='http://127.0.0.1:3200'&&
    process.env.NODE_OPTIONS?.includes('local-mailpit-fetch.cjs')&&
    [staff,client].every(db=>db.supabaseUrl===url||db.supabaseUrl===url+'/'),'isolated pair only')
  async function participant(db,role,clientId){
    const {user}=await read(db.auth.getUser())
    check(/^cup-[a-f0-9-]{36}@example\.test$/.test(user?.email),'fixture session only')
    const p=await read(db.from('profiles').select('id,role,client_id').eq('id',user.id).single())
    check(p.id===user.id&&p.role===role&&p.client_id===clientId,'fixture membership')
    return p.id
  }
  const actorId=await participant(staff,'admin',null)
  check(actorId!==await participant(client,'client',company),'separate participants')
  return actorId
}

// Source of each date and amount is the corresponding order record. Select
// only the version timestamp in bank_snapshot, never its private data.
async function supplierRecords(staff,ids,order,actorId){
  const {orderId,termsId,reportId,receiptId}=ids
  const one=(table,fields)=>read(staff.from(table).select(fields).eq('order_id',orderId).single())
  const [terms,sent,ack]=await Promise.all([
    one('factory_final_terms','id,order_id,version,upfront_usd::text,factory:bank_snapshot->>factory_id,'+
      'source:bank_snapshot->>source,stamp:bank_snapshot->>updated_at'),
    one('factory_transfer_reports','id,order_id,terms_id,amount_usd::text,sent_on,created_at,created_by'),
    one('factory_bank_acknowledgments','id,order_id,report_id,amount_usd::text,received_on'),
  ])
  check(order.orderId===orderId&&order.termsId===termsId&&terms.id===termsId&&
    terms.factory===order.supplierId&&terms.source==='factories.bank_info'&&
    usdUnits(terms.upfront_usd)===usdUnits(order.agreedUsd)&&
    [terms,sent,ack].every(r=>r.order_id===orderId)&&sent.id===reportId&&sent.created_by===actorId&&
    sent.terms_id===termsId&&ack.id===receiptId&&ack.report_id===sent.id&&
    order.schedule?.version===terms.version&&order.schedule.upfrontUsd===order.agreedUsd&&
    order.agreedUsd==='10.0000'&&order.reports.length===1&&order.reports[0].receipts.length===1&&
    order.reports[0].sentOn===sent.sent_on&&order.reports[0].receipts[0].receivedOn===ack.received_on&&
    usdUnits(order.agreedUsd)===usdUnits(sent.amount_usd)&&usdUnits(ack.amount_usd)===usdUnits(sent.amount_usd),
    'order, terms, reported and received USD by original ID')
  return {terms,sent,ack}
}

// Independent synthetic directory, issued before constructing a payment
// decision. Only the assigned order, term version and calendar date come
// from the case. No authority is inferred from a signature or a bank entry.
function syntheticAppointments(scope,purchase){
  const {ref,actorId,companyId,asOf}=scope
  const {orderId,supplierId,termsId}=purchase
  const key={...ref,actorId,companyId,orderId,supplierId,termsId}
  const fromMs=Date.parse(asOf+'T00:00:00+09:00'),untilMs=fromMs+86400000
  const appointments=['synthetic-first','synthetic-second'].map(person=>({
    actor:{role:'admin',actorId:person},kind:'supplier-settlement',direct:true,fromMs,untilMs,withdrawnMs:null,
    approvalId:'synthetic-'+person+'-'+orderId,appointmentId:'appointment-'+person+'-'+orderId,appointmentRevision:2}))
  const original={key,asOf,requestId:'synthetic-request-'+orderId,complete:true,appointments,
    decisionId:'synthetic-decision-'+orderId,decisionRevision:3,operator:{role:'admin',actorId:'synthetic-operator'},
    accountRevision:1,termsVersion:purchase.schedule.version,policyRevision:1}
  let stop=new AbortController()
  return {
    async read(selected,request,day){
      if(!same(key,selected)||request!==original.requestId||asOf!==day)return null
      return {...structuredClone(original),checkedMs:Date.now(),invalidated:stop.signal}
    },
    withdraw(){
      stop.abort()
      original.appointments[0].withdrawnMs=Date.now()
      stop=new AbortController()
    },
  }
}

// Synthetic accounting/settlement documents ONLY. A #9 report does not supply
// a vendor invoice, approval history, exchange rate, bank debit or MF record.
// Nothing is submitted, accepted, signed, granted or persisted by this fixture.
/** @param {{officeId:string,fundingId:string,closedThrough:string}} [trial] */
function syntheticRecords(scope,offer,purchase,{terms,sent,ack},trial){
  const {actorId,companyId,ref,asOf}=scope
  const {orderId,supplierId,termsId,unit,units}=purchase
  const key={...ref,actorId,companyId,orderId,supplierId,termsId}
  const directory=trial?null:syntheticAppointments(scope,purchase)
  const order={...ref,source:'record',status:'agreed',currency:'JPY',offerId:offer.offerId,round:offer.round,
    invoice:{subtotal_jpy:scope.subtotalJpy,tax_rate:scope.taxRate,tax_jpy:scope.taxJpy,total_jpy:scope.totalJpy,
      payment_conditions:scope.terms}}
  const actor={role:'admin',actorId}
  // The separate trial has its own invoice IDs and funding. Never turn
  // the signed advance or its acknowledgment into a goods inspection.
  const accountId='synthetic-destination',fundingId=trial?trial.fundingId:'synthetic-funding'
  const officeId=trial?trial.officeId:'synthetic-books'
  const refId=name=>(trial?'trial-':'synthetic-')+name+'-'+orderId
  const requestId=refId('request'),invoiceId=refId('invoice'),statementId=refId('debit')
  const receivedOn=ack.received_on,sentOn=sent.sent_on,nowMs=Date.parse(sent.created_at)
  check(instantNs(terms.stamp)<=BigInt(nowMs)*1_000_000n&&
    new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(nowMs)===sentOn,
    'cannot reconcile the report date and the Tokyo approval date')
  // This pair is exactly USD 10 per order. Do not round a sub-cent amount.
  const minor=Number(usdUnits(purchase.agreedUsd)/100n)
  check(minor===1000&&BigInt(minor)*100n===usdUnits(purchase.agreedUsd)&&
    BigInt(trial?1100:minor)*100n===usdUnits(ack.amount_usd),'exact goods and supplier amounts')
  const line={orderId,dealId:ref.dealId,payableId:refId('payable'),revision:1,minor,units,unit}
  const lines=[line]
  if(trial)lines.push({...line,payableId:refId('freight'),units:1,unit:'便',minor:100})
  const total={currency:'USD',minor:trial?1100:minor}
  const digest=createHash('sha256').update(JSON.stringify([invoiceId,termsId,...lines])).digest('hex')
  const bill={companyId,supplierId,accountId,invoiceId,creatorId:'synthetic-author',originalId:refId('original'),
    version:1,total,lines,digest,receivedOn:sentOn}
  const payables=lines.map((part,i)=>({companyId,termsId,unit:part.unit,units:part.units,
    match:!trial?{kind:'deposit',termsApproved:true}:i?{kind:'freight',measured:true,chargeMinor:100}:
      {kind:'goods',inspected:true,receiptId:refId('inspection'),qualityApproved:true,qualityId:refId('qc')},
    payable:{...part,invoiceId,supplierId,amount:{currency:'USD',minor:part.minor},dueOn:receivedOn,state:'approved'}}))
  const principalJpy=trial?1650:1500,bankDebitJpy=principalJpy+50
  const quote={kind:'overseas',routeId:'synthetic-route',quoteId:refId('fx'),destination:total,arrivalOn:receivedOn,
    quotedMs:nowMs-1000,expiresMs:nowMs+1000,principalJpy,feeJpy:40,intermediaryJpy:10,recipientJpy:0,
    fixedAllocationJpy:5,midpointJpy:principalJpy-10}
  const policy={companyId,supplierId,accountId,fundingId,routeId:quote.routeId,revision:1,independentlyVerified:true,
    accountChanged:true,stopped:false,remainingDailyJpy:5000,fundsJpy:10000,maxOutlayJpy:2000,dualFromJpy:1500,
    allowedApprovers:['synthetic-first','synthetic-second'],nowMs}
  const draft={requestId,bill,quote,payables}
  const reviewKey=settlementBinding(reviewTransfer(actor,draft,policy).reviewKey,order)
  const approvals=policy.allowedApprovers.map(person=>({actor:{role:'admin',actorId:person},approvedMs:nowMs,
    reviewKey,approvalId:refId(person),mfa:true}))
  const intent=checkedSettlementIntent(actor,draft,order,policy,approvals,[])
  const record={bill,quote,order,intent,policyRevision:policy.revision,approvals,operatorId:'synthetic-operator'}
  const edition={decisionId:refId('decision'),decisionRevision:3,appointments:approvals.map(a=>({
    approvalId:a.approvalId,appointmentId:'appointment-'+a.actor.actorId+'-'+orderId,appointmentRevision:2}))}
  const decision=structuredClone({requestId,asOf,status:'approved',policy,approvals,operatorId:record.operatorId,
    ...(directory?{edition}:{}),
    termsVersion:terms.version,accountRevision:1,factoryUpdatedAt:terms.stamp})
  const fact={requestId,companyId,accountId,routeId:quote.routeId,amount:total,revision:1,verified:true,
    returnedMinor:0,state:'settled',reference:refId('provider')}
  const receipt={companyId,accountId,fundingId,reviewer:actor,recipientReceiptId:ack.id,statementId,
    reference:fact.reference,receivedOn,received:total,bankDebitJpy}
  const closedThrough=trial?trial.closedThrough:new Date(Date.parse(sentOn)-86400000).toISOString().slice(0,10)
  const entries=[],versions=[]
  for(const revision of [1,2]){
    const mapping={companyId,officeId,partyId:supplierId,dealId:ref.dealId,bankCompanyId:companyId,closedThrough,
      partner:'synthetic-factory',department:revision===1?'test-original':'test-corrected',project:ref.dealId,
      account:'test-bank',taxCategory:'test-tax'}
    const source={companyId,kind:'supplier-settlement',partyId:supplierId,sourceId:requestId,dealId:ref.dealId,
      originalId:bill.originalId,bankReference:statementId,amount:total,settledJpy:principalJpy,carryingJpy:principalJpy-10,feeJpy:50,
      state:'reconciled',revision,action:revision===1?'propose':'correct',replaces:entries.at(-1)?.externalId??null,
      postedOn:receivedOn}
    const candidate=accountingReview(actor,source,mapping,mockAccounting(officeId,entries),[])
    check(candidate.state==='draft','synthetic journal projection')
    const externalId=refId('entry'+revision)
    entries.push({...candidate.candidate,externalId})
    versions.push({approvalId:refId('approval'+revision),externalId,status:'approved',source,mapping})
  }
  const {source,mapping}=versions[1]
  const correction=structuredClone({evidenceId:refId('correction'),statementId,bankVersion:fact.revision,
    status:'approved',coverage:'whole',before:versions[0],after:versions[1]})
  const debit={...ref,companyId,fundingId,requestId,statementId,providerId:fact.reference,version:fact.revision,
    currency:'JPY',state:'confirmed',day:sentOn,changeJpy:-bankDebitJpy,
    book:{source,mapping,entries,prior:entries.map(attempt=>({attempt,result:'unknown'}))}}
  const invalidated=new AbortController().signal
  const claim={key,invalidated}
  const settlement={
    file:async()=>({...claim,requests:[requestId],record,policy,payables,prior:[],invoiceDigest:digest,
      accountRevision:1,reportId:sent.id}),
    decision:async()=>({...claim,...decision}),
    ...(directory?{authority:directory.read}:{}),
    destination:async()=>({...claim,accountId,revision:1,factoryUpdatedAt:terms.stamp,independentlyVerified:true}),
    lookup:async()=>({...claim,current:fact,notices:[fact],previous:null,receipt}),
    bank:async()=>({...claim,officeId,debit}),
  }
  const header={officeId,asOf,invalidated,complete:true,key:{...key,kind:'supplier-settlement',invoiceId,
    invoiceVersion:bill.version,invoiceDigest:digest}}
  const closing={
    approvals:async()=>({...header,statements:[{statementId,bankVersion:fact.revision,versions}]}),
    periods:async()=>({...header,closedThrough,atApproval:entries.map(({externalId})=>({externalId,closedThrough}))}),
    corrections:async()=>({...header,corrections:[correction]}),
  }
  // Preserve references from the fixture inputs before #19 reads anything.
  const link={orderId,invoiceId,invoiceVersion:1,invoiceDigest:digest,settlementId:refId('entry2')}
  return {settlement,closing,correction,receivedOn,sentOn,link,directory}
}

// Do this before constructing any synthetic bank or accounting documents.
// The signed-in case has payment reports and acknowledgments, not a JPY
// debit, a company trial balance, or an independent closing statement.
/**
 * @typedef {Awaited<ReturnType<typeof beginReceiptCheck>>} ReceiptCheck
 * @param {Parameters<typeof readCurrentCaseFinance>[0]} staff
 * @param {Parameters<typeof readCurrentCaseFinance>[0]} client
 * @param {ReturnType<ReceiptCheck['binding']>} scope
 * @param {Awaited<ReturnType<ReceiptCheck['finish']>>} purchases
 */
async function verifyCurrentFinance(staff,client,scope,purchases){
  const {ref,asOf,actorId}=scope
  /** @type {unknown[]} */
  const lookups=[]
  const missing=async()=>{lookups.push('unexpected detail read');return null}
  const reader=new CashPositionReader(ref,{originals:missing,latest:missing,index:missing,read:missing,
    agreement:missing,stock:missing,payable:missing,transfer:missing})
  /** @type {NonNullable<Parameters<typeof readCurrentCaseFinance>[4]>} */
  const unavailable={closing:{approvals:missing,periods:missing,corrections:missing},nowMs:Date.now,
    async current(actor,order,day){lookups.push({actor,order,day});return null}}
  /** @param {Awaited<ReturnType<typeof readCurrentCaseFinance>>} result */
  const held=(result)=>same(result.funding,{state:'unverified',position:null})&&
    result.statement===null&&result.canPay===false&&result.canPost===false
  const denied=await readCurrentCaseFinance(client,ref.dealId,asOf,reader,unavailable)
  check(held(denied)&&denied.receipts.state==='held'&&denied.review===null&&
    !('customer' in denied.receipts)&&!('supplier' in denied.receipts)&&!lookups.length,
    'customer cannot access current financial records')
  const first=await readCurrentCaseFinance(staff,ref.dealId,asOf,null,null)
  const {receipts,review}=first
  if(receipts.state!=='read'||!review)throw Error('HQ journal: signed case unavailable')
  check(held(first)&&receipts.bankDebitJpy===null&&receipts.peakAdvanceJpy===null&&
    receipts.canPay===false&&review.bank===null&&id(review.next)&&
    same(receipts.customer,{currency:'JPY',invoiceJpy:5573,receivedJpy:5573,refundedJpy:0,netJpy:5573,
      differenceJpy:0,pendingReports:0})&&same(review.customer,{upfrontJpy:5573,balanceJpy:0,balanceDue:null}),
    'recorded customer receipts are not a bank credit or a funding decision')
  check(receipts.supplier.orders===2&&receipts.supplier.currency==='USD'&&
    receipts.supplier.reportedUsd==='20.0000'&&receipts.supplier.receivedUsd==='20.0000'&&
    review.schedule.length===2&&purchases.every(po=>review.schedule.some(row=>row.orderId===po.orderId&&
      row.version===po.schedule?.version&&row.upfrontUsd==='10.0000'&&row.reportedUsd==='10.0000'&&
      row.receivedUsd==='10.0000'&&row.receivedUsd===po.receivedUsd)),
    'both supplier receipts stay attached to their signed purchases')
  const noClosing=await readCurrentCaseFinance(staff,ref.dealId,asOf,reader,{...unavailable,closing:null})
  check(same(first,noClosing)&&!lookups.length,
    'missing closing records cannot fall back to historical cash')
  const noStatement=await readCurrentCaseFinance(staff,ref.dealId,asOf,reader,unavailable)
  check(same(first,noStatement)&&
    same(lookups,[{actor:{actorId,role:'admin'},order:ref,day:asOf}]),
    'missing current company statement preserves only the case observations')
}

// Isolated accounting comparison only. No delivery, revenue recognition,
// CRM assignment or #16 login follows from the synthetic entries below.
/**
 * @typedef {import('../src/lib/finance/case-cost.ts').CaseCostRecords} CostRecords
 * @typedef {import('../src/lib/finance/case-cost.ts').PostedCosts} PostedCosts
 * @typedef {import('../src/lib/finance/case-cost.ts').CostOriginals} CostOriginals
 * @typedef {NonNullable<Awaited<ReturnType<CostRecords['sales']['statement']>>>} Sale
 * @param {Parameters<typeof createCostCheckedAccounting>[0]} staff
 * @param {Parameters<typeof createCostCheckedAccounting>[0]} client
 * @param {ReturnType<ReceiptCheck['binding']>} scope
 * @param {Map<string,ReturnType<typeof syntheticRecords>>} owners
 * @param {CostRecords['supplier']} supplier
 */
async function verifyAssignedCosts(staff,client,scope,owners,supplier){
  const {ref,actorId,companyId,asOf}=scope
  const agreement=await read(staff.from('order_agreements')
    .select('id,seq,revision:snapshot->>revision,lines:snapshot->lines')
    .eq('deal_id',ref.dealId).eq('status','agreed').single())
  /** @type {{id:string,source_quote_id:string}[]} */
  const purchases=await read(staff.from('factory_purchase_orders').select('id,source_quote_id')
    .eq('deal_id',ref.dealId).eq('status','ordered'))
  check(purchases.length===2&&owners.size===2,'issued pair')
  const [a,b]=[...owners.values()].map(({link})=>{
    const purchase=purchases.find(p=>p.id===link.orderId)
    if(!purchase||!id(purchase.source_quote_id))throw Error('HQ journal: missing adopted quote')
    return {...link,quoteId:purchase.source_quote_id}
  })
  check(agreement.id===ref.agreementId&&agreement.seq===ref.seq&&agreement.revision===scope.invoiceKey.agreementRevision&&
    agreement.lines.length===2&&a.quoteId!==b.quoteId,'two agreed quote lines for the cost comparison')
  const period={from:asOf,through:asOf}
  /** @type {Parameters<CostRecords['costs']>} */
  const args=[{role:'admin',actorId},ref.dealId,period]
  // Independent amounts on the sale side. Keep the signed invoice order,
  // even if the two same-price purchases were issued in a different order.
  /** @type {Sale} */
  const sale={ref,period,directorId:actorId,ownerId:'synthetic-sales-reference-only',
    invoiceRevision:agreement.revision,saleRevision:3,revision:8,operationRevision:1,
    invalidated:new AbortController().signal,lines:agreement.lines.map(
      /** @param {Sale['lines'][number]} line */
      ({quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy})=>{
        check((quote_id===a.quoteId||quote_id===b.quoteId)&&id(price_revision)&&
          quantity===100&&quantity_unit==='個'&&unit_jpy===25.33&&net_jpy===2533,'signed price and quantity')
        return {quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy,
          returnedNetJpy:0,bookedJpy:2533,costJpy:quote_id===a.quoteId?1620:1680}
      })}
  /** @type {PostedCosts} */
  const costs={ref,period,directorId:actorId,companyId,officeId:'synthetic-books',
    invoiceRevision:scope.invoiceKey.agreementRevision,saleRevision:3,statementRevision:8,
    kind:'cost-of-sales',currency:'JPY',tax:'excluded',complete:true,invalidated:new AbortController().signal,
    lines:[{...b,journalId:'synthetic-cost-b',status:'posted',revision:2,postedOn:asOf,netJpy:1680},
      {...a,journalId:'synthetic-cost-a',status:'posted',revision:1,postedOn:asOf,netJpy:1620}]}
  // Independent, retained synthetic issues. The ledger owner first reports
  // a missing amount for B and later corrects B alone. No #9 cash amount
  // or caller-supplied target is used to reconstruct the publication.
  const oldIssue=new AbortController(),oldExtract=new AbortController()
  /** @type {CostOriginals} */
  let originals={ref,period,directorId:actorId,companyId,officeId:'synthetic-books',publisherId:'synthetic-cost-office',
    invoiceRevision:agreement.revision,saleRevision:3,statementRevision:8,kind:'cost-of-sales',currency:'JPY',
    tax:'excluded',complete:true,invalidated:oldIssue.signal,versions:[
      {issueId:'a1',replaces:null,status:'issued',line:{...a,journalId:'synthetic-cost-a',status:'posted',
        revision:1,postedOn:asOf,netJpy:1620}},
      {issueId:'b1',replaces:null,status:'issued',line:{...b,journalId:'synthetic-cost-b1',status:'posted',
        revision:1,postedOn:asOf,netJpy:null}},
    ]}
  /** @type {PostedCosts} */
  let extract={...costs,invalidated:oldExtract.signal,lines:[costs.lines[1],
    {...b,journalId:'synthetic-cost-b1',status:'posted',revision:1,postedOn:asOf,netJpy:null}]}
  /** @type {CostRecords} */
  const records={supplier,sales:{revision:async()=>8,statement:async()=>sale},costs:async()=>extract,
    publisher:{id:'synthetic-cost-office',originals:async()=>originals}}
  const checked=createCostCheckedAccounting(staff,records)
  const target={ref,invoiceRevision:sale.invoiceRevision,statementRevision:sale.revision,period}
  const source={db:staff,orderCosts:checked.orderCosts}
  const pending=await readAssignedCosts(source,args[0],target)
  const missingB=pending?.lines.find(l=>l.orderId===b.orderId)
  check(pending?.lines.length===2&&!pending.invalidated.aborted&&missingB?.state==='missing'&&missingB.costJpy===null&&
    pending.lines.find(l=>l.orderId===a.orderId)?.costJpy===1620&&
    await connectCostedAccounting(records.sales,source).statement(...args)===null,'one missing publication holds the statement')
  oldIssue.abort()
  check(pending?.invalidated.aborted&&!oldExtract.signal.aborted,'withdrawal reaches the existing order projection')
  oldExtract.abort()
  originals={...originals,invalidated:new AbortController().signal,versions:[...originals.versions,
    {issueId:'b2',replaces:'b1',status:'issued',line:{...b,journalId:'synthetic-cost-b',status:'posted',
      revision:2,postedOn:asOf,netJpy:1680}}]}
  extract=costs
  const result=await checked.statement(...args)
  check(result&&!result.invalidated.aborted&&same(result.lines,sale.lines)&&
    !('journals' in result)&&!('supplier' in result),'net costs matched privately by order, not bank outlay')
  // This is the admin's own PO-level projection. No impersonation, CRM
  // login or inference that the salesperson has the same access.
  const aggregate=await readAssignedCosts(source,args[0],target)
  const front=[a,b].map(row=>aggregate?.lines.find(l=>l.orderId===row.orderId&&l.quoteId===row.quoteId))
  check(aggregate?.lines.length===2&&!aggregate.invalidated.aborted&&pending?.invalidated.aborted&&
    same(front[0],pending.lines.find(l=>l.orderId===a.orderId))&&same(front.map(l=>[l?.state,l?.costJpy]),
    [['confirmed',1620],['confirmed',1680]])&&
    aggregate.lines.every(l=>same(Object.keys(l).sort(),['costJpy','orderId','priceRevision','quoteId','state'])),
    'only the administrator can reconcile both costs through the separate accounting projection')
  // The accounting reader is usable without a CRM session. This is a
  // reconciliation of the administrator's own records, never a sale claim.
  const current=await connectCostedAccounting(records.sales,source).statement(...args)
  check(current&&!current.invalidated.aborted&&current.revision===result.revision&&
    current.saleRevision===sale.saleRevision&&same(current.lines,result.lines)&&
    !('journals' in current)&&!('supplier' in current),'current statement with separately verified PO totals')
  const incomplete=createCostCheckedAccounting(staff,{...records,sales:{...records.sales,
    statement:async()=>({...sale,lines:sale.lines.map(l=>l.quote_id===a.quoteId?{...l,costJpy:null}:l)})}})
  const partial=await readAssignedCosts({db:staff,orderCosts:incomplete.orderCosts},args[0],target)
  check(partial?.lines.find(l=>l.orderId===a.orderId)?.state==='missing'&&
    partial.lines.find(l=>l.orderId===a.orderId)?.costJpy===null&&
    partial.lines.find(l=>l.orderId===b.orderId)?.costJpy===1680,'unknown cost is not a zero or a missing case')
  check(await connectCostedAccounting(records.sales,{db:staff,orderCosts:incomplete.orderCosts})
    .statement(...args)===null,'a missing PO amount cannot confirm the complete statement')
  let exposed=false
  const hidden={db:client,orderCosts:async()=>{exposed=true;return null}}
  check(await readAssignedCosts(hidden,args[0],target)===null&&!exposed,'no cost query on behalf of a buyer')
  console.log('PASS HQ cost projection / administrator statement checked against two assigned POs, 1620 and 1680 synthetic JPY. One missing cost holds the statement. No CRM access or ledger disclosure.')
  console.log('PASS HQ cost correction / old issue revoked, same administrator reopened B at 1680 synthetic JPY. A remained at 1620.')
  /** @param {Partial<CostRecords>} changes @param {string} need */
  const held=async(changes,need)=>{
    const view=await createCostCheckedAccounting(staff,{...records,...changes}).inspect(...args)
    check(same(view,{state:'held',need}),'cost comparison held for '+need)
  }
  await held({sales:{...records.sales,statement:async()=>null}},'sales')
  await held({costs:async()=>null},'costs')
  await held({publisher:null},'costs')
  await held({supplier:id=>id===b.orderId?null:supplier(id)},'journals')
  await held({costs:async()=>({...costs,lines:costs.lines.map(row=>({...row,
    settlementId:row.orderId===a.orderId?b.settlementId:a.settlementId}))})},'mismatch')
  let consulted=false
  const denied=createCostCheckedAccounting(client,{...records,sales:{...records.sales,
    revision:async()=>{consulted=true;return 8}}})
  check((await denied.inspect(...args)).need==='assignment'&&!consulted,'buyer cannot load the cost records')
}

async function exercise({staff,client,supplier,company,dealId,agreementId,journalIds,asOf,withInvoiceClock},actorId){
  check(isoDay(asOf)&&journalIds.length===2&&['orderId','termsId','reportId','receiptId'].every(field=>
    journalIds.every(r=>id(r[field]))&&journalIds[0][field]!==journalIds[1][field]),'two independent sets of original IDs')
  const start=await beginReceiptCheck(staff,dealId,asOf,null,true,null,true)
  const scope=start.binding([])
  check(scope.role==='admin'&&scope.actorId===actorId&&scope.ref.clientId===company&&
    scope.ref.agreementId===agreementId&&scope.fullyReceived&&scope.orders.length===2&&
    scope.totalJpy===5573&&scope.subtotalJpy===5066&&scope.taxJpy===507,'one two-line customer invoice')
  const offer=await scope.offer()
  const purchases=await start.finish(offer.snapshot)
  await verifyCurrentFinance(staff,client,scope,purchases)
  // Bind the independent owners by purchase ID, never by the position of
  // equal amounts in the invoice. Only #19 may enumerate the case's orders.
  const owners=new Map()
  const [first,second]=journalIds.map(r=>r.orderId)
  for(const ids of [...journalIds].reverse()){
    const po=purchases.find(o=>o.orderId===ids.orderId)
    check(po?.supplierId===supplier&&po.units===100&&po.unit==='個','selected order and supplier')
    const originals=await supplierRecords(staff,ids,po,actorId)
    owners.set(ids.orderId,syntheticRecords(scope,offer,po,originals))
  }
  const owner=id=>owners.get(id)??null
  const paired=(db,lookup)=>readSupplierAccounting(db,dealId,asOf,lookup)
  let consulted=false
  const denied=await paired(client,id=>{consulted=true;return owner(id)})
  check(!consulted&&denied.state==='held'&&denied.orders===null&&denied.activeCount===null,
    'customer cannot open the accounting sources')
  const absent=await paired(staff,null)
  check(absent.state==='held'&&absent.activeCount===null&&absent.orders?.length===2&&
    absent.orders.every(row=>owners.has(row.orderId)&&row.purchase.receivedUsd==='10.0000'&&
      row.invoice===null&&row.settlement===null&&row.journals===null&&row.activeCount===null),
    'factory receipts cannot stand in for supplier bills, bank debits or journals')
  const pair=await paired(staff,owner)
  check(pair.state==='read'&&pair.activeCount===2&&pair.orders?.length===2&&
    !pair.canPay&&!pair.canPost&&!pair.canIssue&&!pair.canRetry,'assigned case and both supplier histories')
  const verified={atDecision:'matched',asOf:'matched'}
  const journals=new Set()
  for(const [orderId,{settlement,closing,correction,receivedOn,sentOn}] of owners){
    const selected={id:dealId,order:orderId}
    const readFor=(db,records)=>readCaseAccounting(db,selected,asOf,records)
    const open=(sources=closing)=>readFor(staff,{settlement,approvals:createJournalApprovals(sources)})
    const empty=await readFor(staff,null)
    check(empty.state==='held'&&empty.settlement===null&&empty.journals===null,'no simulated evidence by default')
    let consulted=false
    const denyRead=async()=>{consulted=true;return null}
    const denied=await readFor(client,{settlement:{...settlement,file:denyRead,authority:denyRead},
      approvals:createJournalApprovals(closing)})
    check(!consulted&&denied.state==='held'&&denied.journals===null&&denied.settlement===null&&
      (!('authority' in denied)||same(denied.authority,{atDecision:'held',asOf:'held'})),
      'customer excluded before reading mandates or payments')
    const result=await open()
    const row=pair.orders.find(row=>row.orderId===selected.order)
    check(row?.state==='read'&&row.invoice?.version===1&&row.invoice.amount.currency==='USD'&&
      row.invoice.amount.minor===1000&&row.purchase.agreedUsd==='10.0000'&&
      row.purchase.reportedUsd==='10.0000'&&row.purchase.receivedUsd==='10.0000'&&
      row.activeCount===1&&same(row.journals,result.journals)&&same(row.settlement,result.settlement)&&
      same(row.authority,verified)&&same(result.authority,verified),
      'case row matches only its selected purchase and correction')
    const trace=result.journals?.[0],review=result.settlement
    check(result.state==='read'&&result.activeCount===1&&result.journals.length===1&&
      trace.state==='active'&&trace.originalExternalId===correction.before.externalId&&
      trace.currentExternalId===correction.after.externalId&&trace.versions.length===2&&
      trace.versions[1].replaces===trace.originalExternalId&&trace.versions[1].correctionId===correction.evidenceId&&
      review?.state==='reconciled'&&review.bank?.debitedOn===sentOn&&review.bank.debitedJpy===1550&&
      review.receivedOn===receivedOn&&review.outlayJpy===1555&&review.approvals===2&&
      !result.canPay&&!result.canIssue&&!result.canPost&&!result.canRetry,'one corrected posting per order')
    check(same(result,await open()),'fresh read does not add a second posting')
    for(const item of trace.versions)journals.add(item.externalId)
    for(const corrections of [undefined,owner(orderId===first?second:first).closing.corrections]){
      const missing=await open({...closing,corrections})
      check(missing.state==='held'&&missing.activeCount===null&&missing.journals===null&&
        same(missing.settlement,review),'missing or cross-order correction preserves only the verified settlement')
    }
  }
  check(journals.size===4,'two disjoint correction histories')
  for(const [wrong,other] of [[first,second],[second,first]]){
    const sample=owner(wrong)
    const corrections=wrong===first?undefined:owner(other).closing.corrections
    const partial=await paired(staff,id=>id===wrong?{...sample,closing:{...sample.closing,corrections}}:owner(id))
    const held=partial.orders?.find(r=>r.orderId===wrong)
    check(partial.state==='held'&&partial.activeCount===null&&held?.state==='held'&&held.journals===null&&
      held.activeCount===null&&same(held.settlement,pair.orders.find(r=>r.orderId===wrong).settlement)&&
      same(partial.orders.find(r=>r.orderId===other),pair.orders.find(r=>r.orderId===other)),
      'missing or crossed correction does not erase the debit or close a partial case')
  }
  const crossed=await paired(staff,id=>owner(id===first?second:first))
  check(crossed.state==='held'&&crossed.activeCount===null&&crossed.orders?.length===2&&
    crossed.orders.every(r=>r.invoice===null&&r.settlement===null&&r.journals===null),
    'same supplier and amount cannot swap purchase files')
  check(same(await paired(staff,owner),pair),'fresh case read retains exactly two current postings')
  // Changing only appointment evidence cannot change either signed receipt,
  // bank debit, journal correction or a person's ability to execute a payment.
  const authorityOnly=(view,expected)=>{
    check(same(view,{...pair,orders:pair.orders.map(row=>row.orderId===first?{...row,authority:expected}:row)}),
      'only the selected purchase authority can change')
  }
  const original=owner(first)
  const mixed=await paired(staff,id=>id!==first?owner(id):{...original,settlement:{...original.settlement,
    authority:owner(second).settlement.authority}})
  authorityOnly(mixed,{atDecision:'held',asOf:'held'})
  original.directory.withdraw()
  const withdrawn=await paired(staff,owner)
  authorityOnly(withdrawn,{atDecision:'matched',asOf:'withdrawn'})
  check(!/appointment-|synthetic-decision-|synthetic-first|synthetic-second/.test(JSON.stringify(withdrawn)),
    'no signer or appointment identifiers in the returned accounting view')
  await verifyAssignedCosts(staff,client,scope,owners,owner)

  // These are the same signed order lines before shipment. A supplier
  // acknowledgment is not a customer inspection, a stock count or POS usage.
  const delivery=await readDeliveryBalance(staff,scope.ref,asOf)
  check(delivery.state==='read'&&delivery.delivery==='pending'&&delivery.warehouseOnHand===null&&
    delivery.lines.length===2&&delivery.lines.every(l=>l.ordered===100&&l.unit==='個'&&
      l.planCount===0&&l.receivedCount===0),'signed pair has no customer delivery or warehouse count')
  const from=new Date(Date.parse(asOf)-86400000).toISOString().slice(0,10)
  for(const {orderId} of pair.orders){
    let readUsage=false
    const supply=await readOrderSupplyByPurchase(staff,dealId,orderId,asOf,from,
      {source:'record',from,current:async()=>{readUsage=true;return null}})
    check(!readUsage&&same(supply,{state:'held'}),'admin cannot borrow sales consent, count or usage corrections')
  }
  const {verifyCatalog}=await import('./hq-catalog.mjs')
  await verifyCatalog({staff,client,actorId})
  console.log('PASS HQ catalog / pending sample retained. Later synthetic drawing and rights on a separate version. Admin adopted, buyer read only, revoked source held.')
  const {verifyCashClose}=await import('./hq-cash-close.mjs')
  await verifyCashClose({staff,client,scope,offer,start,syntheticRecords,withInvoiceClock})

  // Keep the two retained owners, including each independent correction.
  // The isolated browser exercise opts in only after the ordinary page read.
  /** @param {(complete:boolean)=>Promise<void>} inspect */
  async function show(inspect){
    const {withSupplierScreen}=await import('./hq-supplier-screen.mjs')
    const ref={...scope.ref,actorId,companyId:scope.companyId}
    await withSupplierScreen({ref,asOf,owners:[owner(first),owner(second)]},inspect)
  }
  return show
}

export async function verifyPairJournals(input){
  const actorId=await signedIn(input)
  const show=await exercise(input,actorId)
  console.log('PASS HQ synthetic net costs / 1620 and 1680 JPY cross-checked with the two corrected journals. Missing sale, cost, journal, crossed settlement and customer held. No CRM login or recognized profit.')
  console.log('PASS HQ current case / JPY 5573 recorded, USD 10 acknowledged per order. Missing bank, close or company statement leaves funding and profit unknown.')
  console.log('PASS HQ assigned admin / #9 JPY 5573 invoice, two USD 10 supplier receipts. Synthetic bills, approvals, bank and MF only. Two current postings after re-read. Customer, cross-order and incomplete evidence held. Stock and usage unknown.')
  return show
}
