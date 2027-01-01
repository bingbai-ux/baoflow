import { createHash } from 'node:crypto'
import { requireAgreement, type ApprovedOrder, type OrderRef } from '../contracts/operations'
import type { OperationsPort, StaffScope } from '../contracts/work'
import { formatUsdUnits } from '../factory-workflow/types'
import type { beginReceiptCheck } from './factory-receipts'
import { matchedVersions, type JournalReceipt, type Mapping, type Source, type Synchronization } from './accounting'
import { admin, amount, check, id, instantNs, isoDay, matches, stableSnapshot } from './check'
import { createJournalApprovals, reconcilePostings, type ClosingRecords } from './closing-records'
import { cashReceipts, CollectionObservations, receiptInventory, type CashCollections } from './collections'
import { checkedSettlementIntent, type SettlementRecord } from './settlement'
import { reconcileTransfer, type CheckedPayable, type PayoutReceipt,
  type TransferFact, type TreasuryPolicy } from './treasury'
import { readStorageClosing, type StorageAccountingRecords } from './storage-bill'
import { warehouseContext, type WarehouseContext } from './warehouse'

// Trusted projections of one assigned order. Nothing here submits an entry.
type Assignment=OrderRef & Readonly<{
  actorId:string; revision:number; companyId:string; officeId:string; fundingId:string
}>
type Book=Readonly<{
  source:Source; mapping:Mapping; entries:readonly JournalReceipt[]|null; prior:readonly Synchronization[]|null
}>
type Supplier=Readonly<{
  record:SettlementRecord; policy:TreasuryPolicy; payables:readonly CheckedPayable[]
  fact:TransferFact|null; notices:readonly TransferFact[]; receipt:PayoutReceipt|null
}>
// Own-account dates and net amounts come from the bank, never the provider's
// capture, supplier receipt, journal posting date or expected arrival date.
export type CashPosting=OrderRef & Readonly<{
  companyId:string; fundingId:string; requestId:string; statementId:string; providerId:string; version:number
  state:'confirmed'|'planned'; currency:'JPY'; day:string|null; changeJpy:number|null; sequence?:number
  book:Book|null
}>
export type CashCase=Readonly<{
  asOf:string; assignment:Assignment; order:ApprovedOrder; collections:CashCollections|null
  suppliers:readonly Supplier[]|null; postings:readonly CashPosting[]|null
  warehouse:(WarehouseContext & {companyId:string; invoiceId:string; reportRevision:number; book:Book|null
    bill:WarehouseContext['bill'] & {document_number?:string;confirmed_by?:string}})|null
}>

// The order-level inventory comes from the source, not from the rows being
// summed. The independently retained latest revision must survive a rewind of
// the detail reader. A per-id OperationsPort alone cannot prove completeness.
export type CashHead=OrderRef & Readonly<{
  companyId:string; asOf:string; revision:number; evidenceId:string
}>
export type CashIndex=Readonly<{
  head:CashHead; assignment:Assignment; collectionRevision:number; collectionIds:readonly string[]
  detailDigest:string
  invoices:readonly {supplierId:string;invoiceId:string;version:number;digest:string;requestId:string;
    payableIds:readonly string[];transferRevision:number|null;quoteId:string}[]
  statements:readonly (Omit<CashPosting,keyof OrderRef|'companyId'|'fundingId'|'book'> & {
    journalRevision:number|null;externalId:string|null
  })[]
  warehouse:{invoiceId:string;version:number;reportRevision:number;evidenceId:string;contractRevision:string;
    planRevision:number|null;stockUpdatedAt:string;externalId:string|null}|null
}>

function digest(value:unknown){
  return createHash('sha256').update(stableSnapshot(value)).digest('hex')
}

// The source certifies immutable details, not just IDs and revision numbers.
// The reader compares its own page with that independently retained value.
// Sorting changes no source arrays and preserves the order of correction chains.
export function cashDetailDigest(data:CashCase,inventory:ReturnType<typeof receiptInventory>[]|null=
  data.collections && [...(data.collections.prior??[]),data.collections].map(receiptInventory)){
  const body={asOf:data.asOf,assignment:data.assignment,order:data.order,warehouse:data.warehouse,inventory,
    suppliers:data.suppliers?.map(stableSnapshot).sort(),postings:data.postings?.map(stableSnapshot).sort()}
  return digest(body)
}
// Server-only, current per agreement, independent of the index/page readers.
// Re-fetch the retained index seal, bank + accounting originals and #9's
// original confirmation stamp. None is an input from the user or a digest
// computed from the page under review. Return null for any uncertain history.
export type CashOriginals=Readonly<{
  head:CashHead; assignment:Assignment; indexDigest:string; postingDigest:string; receiptStamp:string
}>
type Sides=Readonly<{debitJpy:number;creditJpy:number}>
// The trial publisher keeps its own reference to the approved inventory
// (including the warehouse report) and corrected books. A company invoice
// is a control total, never a bank movement or an allocation to this case.
type CasePeriod=Pick<Assignment,'companyId'|'officeId'|'fundingId'> &
  Pick<CashOriginals,'indexDigest'|'postingDigest'> & Readonly<{
    scope:'case';from:string;through:string;closedThrough:string
  }>
type WarehouseClose=CasePeriod & Readonly<{companyInvoiceJpy:number}>
// Only the trial publisher can attest that the sealed future rows cover
// all outstanding case balances through the stated horizon.
type OutlookClose=CasePeriod & Readonly<{complete:true;count:number;until:string}>
// Independently published, complete case-to-date trial balance after
// corrections. Never generate it from CashReader's responses, a receipt or
// a cached page. A revision covers both the bank proofs and these totals.
export type CashClose=Readonly<{
  originals:CashOriginals;through:string;closedThrough:string;validUntil:string;invalidated:AbortSignal
  totals:Readonly<{complete:true;currency:'JPY';bank:Sides;receivables:Sides;payables:Sides;revenue:Sides;expenses:Sides
    warehouseClose?:WarehouseClose|null;outlook?:OutlookClose|null}>
}>
export interface CashFreshness {
  // Separate owners retain the approvals and the period in force at each
  // version. The trial balance cannot certify its own correction history.
  closing:ClosingRecords|null
  // Where the invoice and each purchase have separate approval owners,
  // closing is the invoice source only. A missing purchase stays unresolved.
  supplierClosings?:ReadonlyMap<string,ClosingRecords|null>|null
  // The physical receipt belongs to orderId. Other assigned purchases can
  // retain a reference to the same company journal, never an inferred share.
  storage?:Readonly<{orderId:string;records:StorageAccountingRecords
    references?:ReadonlyMap<string,StorageAccountingRecords|null>}>|null
  nowMs():number
  current(actor:StaffScope,ref:OrderRef,asOf:string):Promise<CashClose|null>
}
export interface CashReader extends Pick<OperationsPort,'agreement'|'stock'|'payable'|'transfer'> {
  // Optional only for isolated synthetic orders. A new reader must be able
  // to verify a record without inheriting another instance's observations.
  originals?(actor:StaffScope,ref:OrderRef):Promise<CashOriginals|null>
  index(actor:StaffScope,ref:OrderRef):Promise<CashIndex|null>
  // Digest of the complete index retained independently at the source.
  // Never sign off a partial page by hashing the returned page as its proof.
  latest(actor:StaffScope,ref:OrderRef):Promise<{head:CashHead;indexDigest:string}|null>
  read(actor:StaffScope,ref:OrderRef):Promise<CashCase|null>
}

type Movement=Pick<CashPosting,'requestId'|'statementId'|'providerId'|'version'|'sequence'> & {
  day:string;changeJpy:number;originalId:string;carryingJpy:number;settledJpy:number;feeJpy:number
  versions:{revision:number;externalId:string}[]
}
type DatedChange=Pick<Movement,'day'|'sequence'|'changeJpy'>
function dated<T extends DatedChange>(movements:readonly T[]){
  return [...movements].sort((a,b)=>a.day.localeCompare(b.day)||(a.sequence??0)-(b.sequence??0))
}
function timing(movements:readonly DatedChange[],opening=0){
  const events=dated(movements)
  let balance=opening,maximumTiedJpy=0,negativeDays=0
  for(const [n,event] of events.entries()){
    const prev=events[n-1]
    if(prev?.day===event.day && (!prev.sequence || !event.sequence || event.sequence===prev.sequence))return null
    if(balance<0)negativeDays+=(Date.parse(event.day)-Date.parse(prev.day))/86400000
    balance+=event.changeJpy
    check(Number.isSafeInteger(balance),'口座の入出金合計を確認してください')
    maximumTiedJpy=Math.max(maximumTiedJpy,-balance)
  }
  // An open deficit has no observed recovery date.
  return {differenceJpy:balance,maximumTiedJpy,negativeDays:balance<0?null:negativeDays}
}

function journal(actor:StaffScope,input:CashCase,book:Book){
  const {source:row,mapping,entries,prior}=book
  check(row.companyId===input.assignment.companyId && row.dealId===input.order.dealId &&
    mapping.officeId===input.assignment.officeId,'帳簿の法人・案件・事業者が一致しません')
  const versions=matchedVersions(actor,row,mapping,entries,prior,input.asOf)
  // This reader has no independently approved reassignment of statements.
  if(versions && entries?.some(e=>e.bankReference!==row.bankReference))return null
  return versions
}

const tokyo=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'})
function supplierEvidence(actor:StaffScope,input:CashCase,supplier:Supplier){
  const {record,policy,payables,receipt,fact,notices}=supplier
  const {bill,quote,intent,order}=record
  const {assignment:a}=input
  requireAgreement(order,a,input.order.source)
  check(stableSnapshot(order)===stableSnapshot(input.order) && bill.companyId===a.companyId &&
    bill.lines.every(line=>line.dealId===a.dealId) && policy.revision===record.policyRevision,
  '仕入の法人・注文版・配賦を確認してください')
  const verified=checkedSettlementIntent(actor,{requestId:intent.requestId,bill,quote,payables},
    order,policy,record.approvals,[])
  check(id(record.operatorId) && stableSnapshot(intent)===stableSnapshot(verified) &&
    intent.approvedOn<=input.asOf && intent.fundingId===a.fundingId,
  '保管された請求・送金条件が一致しません')
  const freight=payables.filter(p=>p.match.kind==='freight')
  const state=reconcileTransfer(intent,{kind:quote.kind,current:()=>fact},notices,receipt)
  return {invoiceId:bill.invoiceId,revision:bill.version,quoteId:quote.quoteId,quotedMs:quote.quotedMs,
    original:{...bill.total},principalJpy:quote.principalJpy,feeJpy:intent.debitJpy-quote.principalJpy,
    freight:freight.length?{currency:bill.total.currency,minor:freight.reduce((n,p)=>n+p.payable.amount.minor,0)}:null,
    expectedArrivalOn:quote.arrivalOn,receipt:state==='reconciled' && receipt && receipt.receivedOn<=input.asOf?receipt:null}
}

function reviewCashPosition(actor:StaffScope,input:CashCase,incoming:ReturnType<typeof cashReceipts>|null,
  approved?:ReadonlyMap<string,Movement['versions']>,approvedStorage?:Movement['versions']){
  admin(actor)
  const {assignment:a,order,asOf,collections,suppliers,postings,warehouse}=input
  check(a.actorId===actor.actorId && amount(a.revision,1) && [a.companyId,a.fundingId,a.officeId].every(id) &&
    isoDay(asOf),'担当・帰属法人・照合日を確認してください')
  requireAgreement(order,a,order.source)
  const missing=new Set<string>()
  const actual:Movement[]=[]
  const ids=new Set<string>(),journals=new Set<string>()
  const rows=new Map<string,CashPosting>()
  const plans=[]
  for(const p of postings??[]){
    requireAgreement(order,p,order.source)
    check(p.companyId===a.companyId && p.fundingId===a.fundingId && p.currency==='JPY' &&
      id(p.requestId) && id(p.statementId) && !ids.has(p.statementId) && !rows.has(p.requestId) &&
      (p.sequence===undefined||amount(p.sequence,1)),'口座の法人・通貨・入出金番号と重複を確認してください')
    rows.set(p.requestId,p)
    ids.add(p.statementId)
    if(p.state==='planned')plans.push({requestId:p.requestId,day:p.day,changeJpy:p.changeJpy})
  }
  function confirm(expected:Pick<Source,'kind'|'partyId'|'originalId'|'amount'|'settledJpy'|'feeJpy'>,
    requestId:string,statementId:string,providerId:string,version:number,changeJpy:number,earliest:string){
    const p=rows.get(requestId)
    rows.delete(requestId)
    if(!p || p.state!=='confirmed' || !p.day || !isoDay(p.day) || p.day<earliest || p.day>asOf ||
      p.changeJpy!==changeJpy || p.statementId!==statementId || p.providerId!==providerId || p.version!==version){
      missing.add(expected.kind==='customer-receipt'?'自社着金明細':'自社出金明細')
      return
    }
    const row=p.book?.source
    const versions=approved?approved.get(p.statementId):p.book && journal(actor,input,p.book)
    if(!row || !versions || row.sourceId!==requestId || row.kind!==expected.kind || row.partyId!==expected.partyId ||
      row.originalId!==expected.originalId || row.bankReference!==statementId || !matches(row.amount,expected.amount) ||
      row.feeJpy!==expected.feeJpy || row.settledJpy!==expected.settledJpy){
      missing.add('帳簿・訂正履歴')
      return
    }
    for(const v of versions){
      check(!journals.has(v.externalId),'同じ仕訳が重複しています')
      journals.add(v.externalId)
    }
    actual.push({requestId,statementId,providerId,version,day:p.day,sequence:p.sequence,changeJpy,
      originalId:row.originalId,carryingJpy:row.carryingJpy,settledJpy:row.settledJpy,feeJpy:row.feeJpy,versions})
  }

  if(!incoming || !amount(collections?.revision,1) || incoming.holds.length || incoming.remainingJpy!==0)
    missing.add('入金原本・残金')
  for(const {statementId,reportId,fact:f} of incoming?.statements??[]){
    if(f.refundJpy || f.disputedJpy || f.bankNetJpy===null)continue
    confirm({kind:'customer-receipt',originalId:reportId,partyId:order.clientId,
      amount:{currency:f.currency,minor:f.paidJpy},settledJpy:f.paidJpy,feeJpy:f.merchantFeeJpy},
    f.requestId,statementId,f.providerId,f.version,f.bankNetJpy,tokyo.format(f.capturedMs))
  }
  const outgoing=[]
  const invoices=new Set<string>(),digests=new Set<string>(),payables=new Set<string>(),originals=new Set<string>()
  const transfers=new Set<string>(),receipts=new Set<string>()
  const requests=new Set(collections?.requests.map(r=>r.requestId))
  if(!suppliers?.length)missing.add('仕入請求原本')
  for(const supplier of suppliers??[]){
    const {intent,bill}=supplier.record
    const key=JSON.stringify([bill.supplierId,bill.invoiceId])
    const document=JSON.stringify([bill.supplierId,bill.originalId])
    check(!invoices.has(key) && !originals.has(document) && !digests.has(bill.digest) && !requests.has(intent.requestId),
      '仕入請求・送金依頼が重複しています')
    invoices.add(key)
    originals.add(document)
    digests.add(bill.digest)
    requests.add(intent.requestId)
    for(const line of bill.lines){
      check(!payables.has(line.payableId),'同じ債務・運賃の重複があります')
      payables.add(line.payableId)
    }
    const {receipt,...proof}=supplierEvidence(actor,input,supplier)
    outgoing.push({...proof,requestId:intent.requestId,supplierId:bill.supplierId,receivedOn:receipt?.receivedOn??null})
    if(!supplier.fact || !receipt)missing.add('仕入先受取・出金照合')
    else{
      const transfer=JSON.stringify([intent.routeId,receipt.reference])
      const acknowledgement=JSON.stringify([bill.supplierId,receipt.recipientReceiptId])
      check(!transfers.has(transfer) && !receipts.has(acknowledgement),'送金結果か受取記録が重複しています')
      transfers.add(transfer)
      receipts.add(acknowledgement)
      confirm({kind:'supplier-settlement',originalId:bill.originalId,partyId:intent.supplierId,
        amount:bill.total,settledJpy:proof.principalJpy,feeJpy:proof.feeJpy},
      intent.requestId,receipt.statementId,receipt.reference,supplier.fact.revision,-receipt.bankDebitJpy,intent.approvedOn)
    }
  }
  const lines=suppliers?.flatMap(s=>s.payables)??[]
  const goods=new Set(lines.filter(p=>p.match.kind==='goods').map(p=>p.payable.orderId))
  const freight=new Set(lines.filter(p=>p.match.kind==='freight').map(p=>p.payable.orderId))
  if(!goods.size)missing.add('仕入本体の検収')
  if(!freight.size || [...goods].some(po=>!freight.has(po)) || [...freight].some(po=>!goods.has(po)))
    missing.add('追加運賃の実測')
  if(rows.size)missing.add('対応未確認の口座明細')

  let storage=null
  if(warehouse){
    check(warehouse.companyId===a.companyId && id(warehouse.invoiceId) && amount(warehouse.reportRevision,1),
      '倉庫の法人・月報版・請求番号を確認してください')
    const month=warehouseContext(actor,order,asOf,warehouse)
    const row=warehouse.book?.source
    const versions=approved ? approvedStorage??null :
      warehouse.book && row?.kind==='storage' && row.sourceId===warehouse.invoiceId && row.partyId===order.clientId &&
      row.originalId===month.evidenceId && row.revision===month.invoiceRevision &&
      row.postedOn===warehouse.bill.input.issue_date && row.amount.currency==='JPY' && row.amount.minor===month.invoiceJpy
      ? journal(actor,input,warehouse.book):null
    if(versions)check(versions.every(v=>!journals.has(v.externalId)),'保管料と口座の仕訳が重複しています')
    storage={...month,reportRevision:warehouse.reportRevision,invoiceId:warehouse.invoiceId,versions,
      matchedInvoiceJpy:versions?month.invoiceJpy:null}
  }
  const position=missing.size===0?timing(actual):null
  if(!position && !missing.size)missing.add('同日内の入出金順')
  if(position?.negativeDays===null)missing.add('立替解消日')
  const {clientId,dealId,agreementId,seq,offerId,round}=order
  const state=missing.size?'incomplete':'confirmed'
  return {state,source:order.source,clientId,dealId,agreementId,seq,offerId,round,
    companyId:a.companyId,officeId:a.officeId,fundingId:a.fundingId,currency:order.currency,asOf,
    collectionRevision:collections?.revision??null,orderJpy:order.invoice.total_jpy,
    remainingJpy:incoming && !incoming.holds.length?incoming.remainingJpy:null,
    suppliers:outgoing,
    actual,plans,missing:[...missing],position,storage}
}

function sameRows(expected:readonly unknown[],rows:readonly unknown[]){
  return Array.isArray(expected) && stableSnapshot(expected.map(stableSnapshot).sort())===
    stableSnapshot(rows.map(stableSnapshot).sort())
}

// Compare independently checked journal batches, including the close in
// force today. The receipt projection retains the earlier, at-entry mapping.
// Row order is not evidence of a change to an approval or correction.
export function cashJournalDigest(proof:Parameters<typeof reconcilePostings>[4]){
  const versions=proof.statements.flatMap(row=>row.versions.map(v=>digest([row.statementId,row.bankVersion,v])))
  const changes=(proof.corrections??[]).map(digest)
  return digest([proof.key,proof.asOf,proof.officeId,proof.closedThrough,versions.sort(),changes.sort()])
}

export type InvoiceCredits=Readonly<{
  fundingId:string;officeId:string;credits:readonly CashPosting[]
  // Supplied by the split bank and journal reader after approval checks.
  // Existing combined receipts carry no separate closing authority.
  journalDigest?:string
}>
type CaseCheck=ReturnType<Awaited<ReturnType<typeof beginReceiptCheck>>['binding']> & {
  received?:InvoiceCredits & {revision:number}
  reports:{reportId:string;amountJpy:number}[]
  recheck(offerSnapshot:string):Promise<void>
  freshness?:CashFreshness
}

// The independent publisher owns the confirmation time, validity interval
// and revocation signal. Neither the client nor the bank adapter sets them.
async function currentClose(actor:StaffScope,c:CaseCheck,source:CashFreshness){
  const close=await source.current({...actor},{...c.ref},c.asOf)
  if(!close || !(close.invalidated instanceof AbortSignal))return null
  const {invalidated,...values}=close
  const snapshot=structuredClone(values)
  const {originals:{head,assignment,receiptStamp},through,validUntil,totals}=snapshot
  const now=source.nowMs()
  const active=()=>{
    const ms=source.nowMs()
    return !invalidated.aborted && amount(ms) && ms>=now && tokyo.format(ms)===c.asOf &&
      BigInt(ms)*BigInt(1_000_000)<instantNs(validUntil)
  }
  if(!amount(now) || !active() || !isoDay(snapshot.closedThrough) || snapshot.closedThrough>c.asOf ||
    instantNs(through)>BigInt(now)*BigInt(1_000_000) ||
    tokyo.format(Date.parse(through))!==c.asOf || head.asOf!==c.asOf || head.companyId!==c.companyId ||
    assignment.actorId!==actor.actorId || assignment.companyId!==c.companyId || receiptStamp!==c.receiptStamp ||
    totals.complete!==true || totals.currency!=='JPY' ||
    ![head,assignment].every(r=>r.dealId===c.ref.dealId && r.clientId===c.ref.clientId &&
      r.seq===c.ref.seq && r.agreementId===c.ref.agreementId))return null
  return {snapshot,now,active}
}

type Close=Omit<CashClose,'invalidated'>
function coversPeriod(data:CashCase,close:Close,period:CasePeriod){
  const {companyId,officeId,fundingId}=data.assignment
  const inPeriod=(day?:string|null)=>!!day&&isoDay(day)&&day>=period.from&&day<=period.through
  return period.scope==='case'&&period.companyId===companyId&&period.officeId===officeId&&
    period.fundingId===fundingId&&period.indexDigest===close.originals.indexDigest&&
    period.postingDigest===close.originals.postingDigest&&period.closedThrough===close.closedThrough&&
    period.through===data.asOf&&isoDay(period.from)&&
    (!data.warehouse||inPeriod(data.warehouse.book?.source.postedOn))&&
    data.postings?.every(p=>inPeriod(p.day)&&inPeriod(p.book?.source.postedOn))
}

// Split only after both originals have authenticated the entire inventory.
// A plan can never replace a required bank line, its journal or a correction.
function splitSchedule(data:CashCase,close:Close){
  const control=close.totals.outlook
  if(!control)return {posted:data,schedule:null}
  const reason='予定の期間・全件数と同じ帳簿の残高を確認してください'
  const {postings,assignment,asOf}=data
  // A sealed empty horizon after settlement is distinct from a missing
  // forecast. caseAmounts also requires both open balances to be zero.
  check(postings&&control.complete===true&&amount(control.count)&&isoDay(control.until)&&control.until>asOf&&
    (!close.totals.warehouseClose||close.totals.warehouseClose.from===control.from),reason)
  const posted={...data,postings:postings.filter(p=>p.state==='confirmed')}
  const planned=postings.filter(p=>p.state==='planned')
  check(planned.length===control.count&&posted.postings.length+planned.length===postings.length&&
    coversPeriod(posted,close,control)&&new Set(postings.map(p=>p.requestId)).size===postings.length&&
    new Set(postings.map(p=>p.statementId)).size===postings.length,reason)
  const providers=new Set(posted.postings.map(p=>p.providerId))
  const schedule=planned.map(p=>{
    requireAgreement(data.order,p,'record')
    const {day,changeJpy,sequence}=p
    check(p.companyId===assignment.companyId&&p.fundingId===assignment.fundingId&&p.currency==='JPY'&&
      [p.requestId,p.statementId,p.providerId].every(id)&&!providers.has(p.providerId)&&amount(p.version,1)&&
      p.book===null&&day&&isoDay(day)&&day>asOf&&day<=control.until&&
      changeJpy&&Number.isSafeInteger(changeJpy)&&(sequence===undefined||amount(sequence,1)),reason)
    providers.add(p.providerId)
    return {day,changeJpy,sequence}
  })
  return {posted,schedule}
}

// Only private #9 bindings and the independently sealed originals select
// the invoice and purchase. Never split one payment among several orders.
async function currentJournals(c:CaseCheck,data:CashCase,records:ClosingRecords,close:Omit<CashClose,'invalidated'>,
  byOrder:CashFreshness['supplierClosings']){
  const {closedThrough,totals:{warehouseClose:trial}}=close
  const owners:(()=>boolean)[]=[]
  const reason='案件の入出金・仕訳承認・締め日と訂正原票を確認してください'
  const {postings,suppliers,collections,assignment}=data
  check(postings && suppliers && collections && (!data.warehouse ||
    data.warehouse.book?.mapping.closedThrough===closedThrough),reason)
  if(c.received){
    // The receipt book records the close at entry. The current journal
    // checks the later close and every intervening correction independently.
    // Compare the full signed movements and journal editions, not just sums.
    const credit=(p:CashPosting)=>{
      const {book,statementId,requestId,providerId,version,day,currency,changeJpy}=p
      check(p.state==='confirmed'&&book?.entries?.length&&book.source.kind==='customer-receipt'&&
        isoDay(book.mapping.closedThrough)&&book.mapping.closedThrough<=closedThrough,reason)
      return {statementId,requestId,providerId,version,day,currency,changeJpy,source:book.source,
        mapping:{...book.mapping,closedThrough},entries:[...book.entries].sort((a,b)=>a.revision-b.revision)}
    }
    check(c.received.revision===collections.revision&&c.received.officeId===assignment.officeId&&
      c.received.fundingId===assignment.fundingId&&sameRows(c.received.credits.map(credit),
        postings.filter(p=>p.book?.source.kind==='customer-receipt').map(credit)),reason)
  }
  const scope={...c.ref,actorId:c.actorId,companyId:c.companyId}
  const verified=new Map<string,Movement['versions']>()
  const approvals=new Set<string>(),changes=new Set<string>(),signals:AbortSignal[]=[],stamps:string[]=[]
  async function review(key:Parameters<ReturnType<typeof createJournalApprovals>>[0],rows:readonly CashPosting[]){
    // Select only by an order already matched against #9 and the bill.
    // Never use the invoice owner to fill a gap in a split publication.
    const select=()=>key.kind==='supplier-settlement'&&byOrder!==undefined?byOrder?.get(key.orderId):records
    const owner=select()
    check(owner&&c.freshness?.supplierClosings===byOrder,reason)
    const {approvals:decisions,periods,corrections}=owner
    const active=()=>select()===owner&&owner.approvals===decisions&&owner.periods===periods&&
      owner.corrections===corrections
    owners.push(active)
    const proof=await createJournalApprovals(owner)(key,c.asOf)
    check(active() && proof && proof.closedThrough===closedThrough,reason)
    const journals=reconcilePostings(key,c.asOf,assignment.officeId,rows,proof)
    for(const [index,journal] of journals.entries()){
      const {statementId}=rows[index]
      check(journal.state==='active' && !verified.has(statementId),reason)
      verified.set(statementId,journal.versions.map(({revision,externalId})=>({revision,externalId})))
    }
    for(const row of proof.statements)for(const v of row.versions){
      check(!approvals.has(v.approvalId),reason)
      approvals.add(v.approvalId)
    }
    for(const change of proof.corrections??[]){
      check(!changes.has(change.evidenceId),reason)
      changes.add(change.evidenceId)
    }
    const stamp=cashJournalDigest(proof)
    if(key.kind==='customer-receipt'&&c.received?.journalDigest!==undefined)
      check(c.received.journalDigest===stamp,reason)
    stamps.push(stamp)
    signals.push(proof.invalidated)
  }
  await review({...scope,...c.invoiceKey,kind:'customer-receipt',revision:collections.revision},
    postings.filter(p=>p.book?.source.kind==='customer-receipt'))
  for(const {record:{bill,intent},payables} of suppliers){
    const purchase=c.orders.find(o=>o.orderId===payables[0]?.payable.orderId)
    check(purchase && purchase.supplierId===bill.supplierId &&
      payables.every(p=>p.payable.orderId===purchase.orderId && p.termsId===purchase.termsId),reason)
    const {orderId,supplierId,termsId}=purchase
    await review({...scope,orderId,supplierId,termsId,kind:'supplier-settlement',invoiceId:bill.invoiceId,
      invoiceVersion:bill.version,invoiceDigest:bill.digest},postings.filter(p=>p.requestId===intent.requestId))
  }
  check(verified.size===postings.length,reason)
  const owner=c.freshness?.storage,orderId=owner?.orderId,source=owner?.records
  let storage:Movement['versions']|undefined
  if(data.warehouse || owner || trial){
    const purchase=c.orders.find(row=>row.orderId===orderId)
    check(c.role==='admin' && data.warehouse && owner && source && purchase && trial,reason)
    // The service month can precede the invoice. Use the effective posting
    // dates of the corrections and the bank's own transaction dates here.
    check(coversPeriod(data,close,trial)&&trial.companyInvoiceJpy===data.warehouse.bill.total,reason)
    const line=c.storageLine(purchase.orderId)
    check(line.specRevision===data.warehouse.statement.specRevision && purchase.unit===data.warehouse.statement.unit,reason)
    const links=owner.references
    check(links===undefined||links instanceof Map,reason)
    const retained=links?[...links]:[]
    owners.push(()=>owner.references===links&&(!links||links.size===retained.length&&
      retained.every(([id,records])=>links.get(id)===records)))
    const references=retained.map(([id,records])=>{
      const other=c.orders.find(row=>row.orderId===id)
      check(other&&id!==orderId&&records,reason)
      const {supplierId,units,unit}=other
      return {order:{...c.storageLine(id),orderId:id,supplierId,units,unit},records}
    }).sort((a,b)=>a.order.orderId.localeCompare(b.order.orderId))
    const proof=await readStorageClosing({role:c.role,actorId:c.actorId},
      {...scope,...line,orderId:purchase.orderId,asOf:c.asOf,supplierId:purchase.supplierId,
        units:purchase.units,unit:purchase.unit,agreementRevision:c.invoiceKey.agreementRevision},
      data.warehouse,assignment.officeId,closedThrough,source,references)
    check(proof.approvals.every(id=>!approvals.has(id)) && proof.changes.every(id=>!changes.has(id)),reason)
    signals.push(...proof.guards)
    stamps.push(digest(proof.stamp))
    storage=proof.versions
  }
  return {verified,storage,stamp:digest(stamps.sort()),active:()=>signals.every(s=>!s.aborted) &&
    c.freshness?.closing===records && c.freshness.supplierClosings===byOrder && owners.every(current=>current()) &&
    c.freshness.storage===owner && owner?.orderId===orderId && owner?.records===source}
}

// Keep invoice balances, accounting profit and cash movements distinct.
// The external ledger supplies the account classification and any taxes.
function caseAmounts({totals,through,closedThrough}:Close,actual:readonly Movement[],
  schedule:readonly DatedChange[]|null,orders:number){
  const net=({debitJpy,creditJpy}:Sides,credit=false)=>{
    check(amount(debitJpy) && amount(creditJpy),'帳簿の借方と貸方を確認してください')
    return credit?creditJpy-debitJpy:debitJpy-creditJpy
  }
  const receivableJpy=net(totals.receivables),payableJpy=net(totals.payables,true)
  const revenueJpy=net(totals.revenue,true),expenseJpy=net(totals.expenses)
  const profitJpy=revenueJpy-expenseJpy
  const movements=dated(actual).map(({day,changeJpy})=>({day,changeJpy}))
  const incoming=movements.reduce((sum,m)=>sum+Math.max(0,m.changeJpy),0)
  const outgoing=movements.reduce((sum,m)=>sum+Math.max(0,-m.changeJpy),0)
  check(amount(incoming) && amount(outgoing) && incoming===totals.bank.debitJpy && outgoing===totals.bank.creditJpy &&
    amount(receivableJpy) && amount(payableJpy) && Number.isSafeInteger(profitJpy),
    '同じ案件の残高と自社口座の入出金を確認してください')
  let outlook
  if(schedule){
    const receipts=schedule.reduce((sum,m)=>sum+Math.max(0,m.changeJpy),0)
    const payments=schedule.reduce((sum,m)=>sum+Math.max(0,-m.changeJpy),0)
    const openingDifferenceJpy=incoming-outgoing
    const projected=timing(schedule,openingDifferenceJpy)
    check(totals.outlook&&projected&&receipts===receivableJpy&&payments===payableJpy,
      '売掛・買掛残高と予定の内訳、同日内の順序を照合してください')
    outlook={through:totals.outlook.until,openingDifferenceJpy,receiptsJpy:receipts,paymentsJpy:payments,
      differenceJpy:projected.differenceJpy,maximumTiedJpy:projected.maximumTiedJpy,
      movements:dated(schedule).map(({day,changeJpy})=>({day,changeJpy}))}
  }
  // Neither a company-wide invoice nor a multi-order case identifies a
  // per-purchase allocation. A projection is never revenue or an expense.
  return {scope:'case' as const,through,closedThrough,movements,receivableJpy,payableJpy,revenueJpy,expenseJpy,
    profitJpy:totals.warehouseClose||orders!==1?null:profitJpy,...(outlook?{outlook}:{})}
}

// Restrict the joined view to direct common identifiers. No guessed report,
// supplier or FX mapping. Only one goods line per order is supported here.
function matchesCase(c:CaseCheck,data:CashCase,incoming:ReturnType<typeof cashReceipts>|null){
  const i=data.order.invoice,t=i.payment_conditions
  if(data.order.source!=='record' || data.asOf!==c.asOf || !incoming ||
    i.total_jpy!==c.totalJpy || i.tax_rate!==c.taxRate || i.tax_jpy!==c.taxJpy ||
    i.subtotal_jpy!==c.subtotalJpy || t.mode!==c.terms.mode || t.balance_due!==c.terms.balance_due ||
    t.upfront_jpy!==c.terms.upfront_jpy || t.shipment_required_jpy!==c.terms.shipment_required_jpy ||
    !sameRows(c.reports,incoming.statements.map(s=>({reportId:s.reportId,amountJpy:s.fact.paidJpy}))))return false
  const lines=data.suppliers?.flatMap(s=>s.payables)??[]
  if(lines.some(p=>p.match.kind==='deposit'))return false
  const goods=lines.filter(p=>p.match.kind==='goods')
  return goods.every(p=>p.payable.amount.currency==='USD') &&
    sameRows(c.orders,goods.map(({payable,termsId,units,unit})=>{
      // Compare cents to #9's four decimal places exactly. Freight is separate.
      const agreedUsd=formatUsdUnits(BigInt(payable.amount.minor)*BigInt(100))
      return {orderId:payable.orderId,supplierId:payable.supplierId,termsId,units,unit,agreedUsd}
    }))
}

function covered(index:CashIndex,data:CashCase){
  const {warehouse:w,suppliers,postings,collections}=data
  if(!suppliers || !postings || !collections || index.head.asOf!==data.asOf ||
    stableSnapshot(index.assignment)!==stableSnapshot(data.assignment) ||
    index.collectionRevision!==collections.revision ||
    !sameRows(index.collectionIds,collections.requests.map(r=>r.requestId)))return false
  const external=(book:Book|null)=>book?.entries?.find(e=>e.revision===book.source.revision)?.externalId??null
  const storage=w && {invoiceId:w.invoiceId,version:w.bill.version,reportRevision:w.reportRevision,
    evidenceId:w.statement.evidenceId,contractRevision:w.statement.contractRevision,
    planRevision:w.plan?.revision??null,stockUpdatedAt:w.balance.stock.updated_at,externalId:external(w.book)}
  return stableSnapshot(index.warehouse)===stableSnapshot(storage) &&
    sameRows(index.invoices,suppliers.map(({record:{bill,intent,quote},fact})=>({
      supplierId:bill.supplierId,invoiceId:bill.invoiceId,version:bill.version,digest:bill.digest,
      requestId:intent.requestId,payableIds:intent.payableIds,transferRevision:fact?.revision??null,quoteId:quote.quoteId,
    }))) && sameRows(index.statements,postings.map(p=>({
      requestId:p.requestId,providerId:p.providerId,version:p.version,statementId:p.statementId,
      state:p.state,currency:p.currency,day:p.day,sequence:p.sequence,changeJpy:p.changeJpy,
      journalRevision:p.book?.source.revision??null,externalId:external(p.book),
    })))
}

async function original<T>(read:()=>Promise<T|null>){
  try{return await read()}catch{return null}
}
type TransferObservation={revision:number;returned:boolean;stamp:string|null}
async function currentRecords(actor:StaffScope,reader:CashReader,data:CashCase,observed:Map<string,TransferObservation>){
  for(const {payables,record,fact} of data.suppliers??[]){
    for(const {payable} of payables){
      const p=await original(()=>reader.payable(actor,payable.payableId,payable.revision))
      if(!p || (p.state!=='settled' && p.state!=='approved') ||
        stableSnapshot({...p,state:payable.state})!==stableSnapshot(payable))return false
    }
    // OperationsPort's basic evidence alone cannot establish a current
    // revision or exclude returns. Require the richer retained TransferFact.
    const {intent}=record
    const transfer:Partial<TransferFact>|null=await original(()=>reader.transfer(actor,intent.requestId))
    if(!fact || !transfer || transfer.verified!==true || transfer.requestId!==intent.requestId ||
      transfer.companyId!==intent.companyId || transfer.accountId!==intent.accountId ||
      transfer.routeId!==intent.routeId || !id(transfer.reference) || transfer.reference!==fact.reference ||
      !transfer.amount || !matches(transfer.amount,intent.destination) ||
      !amount(transfer.revision,1) || !amount(transfer.returnedMinor))return false
    const previous=observed.get(intent.requestId)
    if(previous && (previous.returned || transfer.revision<previous.revision))return false
    const returned=transfer.returnedMinor>0
    // A pending observation cannot turn into settlement under the same
    // provider version. Retain the conflict until a newer version is read.
    const stamp=digest(transfer)
    const conflict=previous?.revision===transfer.revision && previous.stamp!==stamp
    observed.set(intent.requestId,{revision:transfer.revision,returned,stamp:conflict?null:stamp})
    if(returned || conflict || stableSnapshot(transfer)!==stableSnapshot(fact))return false
  }
  const stock=data.warehouse?.balance.stock
  return !stock || stableSnapshot(await original(()=>reader.stock(actor,stock.id)))===stableSnapshot(stock)
}

function held(reason:string){
  return {state:'incomplete' as const,position:null,remainingJpy:null,actual:[],plans:[],suppliers:[],
    storage:null,missing:[reason],revision:null}
}

// A higher case index does not authorize changing a confirmed bank line or
// rewriting earlier journal receipts. Keep only one digest and revision per
// request. A genuine accounting correction appends to the verified prefix.
type ConfirmedPosting={version:number;revision:number;stamp:string}
function continuedPostings(previous:ReadonlyMap<string,ConfirmedPosting>,data:CashCase){
  const paid=new Map(data.suppliers?.map(s=>[s.record.intent.requestId,s.receipt]))
  const next=new Map<string,ConfirmedPosting>()
  for(const {book,version,...posting} of data.postings??[]){
    if(!book?.entries?.length || posting.state!=='confirmed')return null
    const id=posting.requestId,old=previous.get(id)
    const entries=[...book.entries].sort((a,b)=>a.revision-b.revision)
    const stamp=(revision:number)=>digest({posting,receipt:paid.get(id),entries:entries.slice(0,revision)})
    if(old && (version<old.version || entries.length<old.revision || old.stamp!==stamp(old.revision)))return null
    next.set(id,{version,revision:entries.length,stamp:old?.revision===entries.length?old.stamp:stamp(entries.length)})
  }
  for(const id of previous.keys())if(!next.has(id))return null
  return next
}

// Reproducible from bank statements, supplier receipts and the complete
// accounting correction chains, in source revision order. No local ledger.
export function cashPostingDigest(data:Pick<CashCase,'postings'|'suppliers'|'warehouse'>){
  const {postings,suppliers,warehouse}=data
  if(!postings?.length || !suppliers?.length)return null
  const book=(b:Book|null)=>b?.entries?.length?{...b,entries:[...b.entries].sort((a,b)=>a.revision-b.revision)}:null
  return digest({
    postings:postings.map(p=>stableSnapshot({...p,book:book(p.book)})).sort(),
    suppliers:suppliers.map(s=>stableSnapshot([s.record.intent.requestId,s.receipt,s.fact])).sort(),
    storage:book(warehouse?.book??null),
  })
}

// One instance per order at the reader, independent of the signed-in officer.
// Keep version checks and unresolved observations, never a second ledger.
export class CashPositionReader {
  #revision=0
  #digest=''
  #closed=''
  #collections?:CollectionObservations
  #transfers=new Map<string,TransferObservation>()
  #confirmed=new Map<string,ConfirmedPosting>()
  #receiptStamp?:string
  constructor(private readonly ref:OrderRef,private readonly reader:CashReader){}

  #sameOrder(head:CashHead|undefined){
    return head && amount(head.revision,1) && id(head.evidenceId) && id(head.companyId) && isoDay(head.asOf) &&
      head.dealId===this.ref.dealId && head.clientId===this.ref.clientId &&
      head.agreementId===this.ref.agreementId && head.seq===this.ref.seq
  }
  async #proof(actor:StaffScope,expected?:CashOriginals){
    const witness=await original(async()=>structuredClone(await this.reader.latest(actor,this.ref)))
    const index=await original(async()=>structuredClone(await this.reader.index(actor,this.ref)))
    // Do not query independent bank or journal sources for a different
    // assignee or a page which does not match its retained index.
    const required=this.reader.originals!==undefined
    const authorized=index && witness && index.assignment?.actorId===actor.actorId &&
      this.#sameOrder(index.head) && index.assignment.companyId===index.head.companyId &&
      stableSnapshot(index.head)===stableSnapshot(witness.head) && digest(index)===witness.indexDigest
    const originals=required && authorized?
      await original(async()=>structuredClone(await this.reader.originals!(actor,this.ref))):null
    for(const head of [witness?.head,index?.head,originals?.head,expected?.head]){
      if(head && this.#sameOrder(head) && head.revision>this.#revision){
        this.#revision=head.revision
        this.#digest=''
        this.#closed=''
      }
    }
    if(!witness || !this.#sameOrder(witness.head) || witness.head.revision!==this.#revision ||
      !/^[a-f0-9]{64}$/.test(witness.indexDigest) || (this.#digest && witness.indexDigest!==this.#digest))return null
    if(!authorized || (expected && stableSnapshot(originals)!==stableSnapshot(expected)))return null
    if(required && (!originals || stableSnapshot(originals.head)!==stableSnapshot(index.head) ||
      stableSnapshot(originals.assignment)!==stableSnapshot(index.assignment) ||
      originals.indexDigest!==witness.indexDigest ||
      ![originals.postingDigest,originals.receiptStamp].every(s=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s))))return null
    // Remember a newer revision even when a source is missing. Only pin the
    // contents once the assigned sources agree, never from a partial reply.
    if(originals)this.#digest=witness.indexDigest
    return {index,originals,indexDigest:witness.indexDigest}
  }
  async read(actor:StaffScope,c?:CaseCheck){
    admin(actor)
    if(c && (c.role!=='admin' || c.actorId!==actor.actorId ||
      c.ref.agreementId!==this.ref.agreementId || c.ref.seq!==this.ref.seq ||
      c.ref.clientId!==this.ref.clientId || c.ref.dealId!==this.ref.dealId))
      return held('担当と合意版を確認してください')
    const fresh=c?.freshness
    const closing=fresh?.closing,byOrder=fresh?.supplierClosings
    const close=c && fresh && closing?await original(()=>currentClose(actor,c,fresh)):null
    if(fresh && !close)return held('独立した照合日時と担当・最新の帳簿を確認してください')
    const first=await this.#proof(actor,close?.snapshot.originals)
    if(!first)return held('担当・全件一覧・独立した最新版を確認してください')
    const {index:start,originals}=first
    if(c && (!originals || originals.receiptStamp!==c.receiptStamp))
      return held('顧客着金・工場受取の原本を確認してください')
    if(c && (start.head.companyId!==c.companyId || start.head.asOf!==c.asOf))
      return held('発行元と照合日を確認してください')
    const offer=c && await c.offer()
    const raw=await original(()=>this.reader.read(actor,this.ref))
    if(!raw)return held('案件原本を取得できません')
    if(raw.order.source!=='synthetic' && !originals)return held('独立した資金原本を確認してください')
    const data={...structuredClone({...raw,collections:null}),collections:raw.collections && {
      ...raw.collections,requests:structuredClone(raw.collections.requests),
      prior:raw.collections.prior?.map(row=>({...row,requests:structuredClone(row.requests)}))}}
    requireAgreement(data.order,this.ref,data.order.source)
    if(offer && (offer.offerId!==data.order.offerId || offer.round!==data.order.round))
      return held('承認済み見積の番号と提示回を確認してください')
    if(stableSnapshot(start.assignment)!==stableSnapshot(data.assignment))return held('担当を確認してください')
    const order=await original(()=>this.reader.agreement(actor,data.assignment))
    if(!order || stableSnapshot(order)!==stableSnapshot(data.order))return held('受注の最新版を確認してください')
    if(start.head.revision!==this.#revision || (this.#digest && this.#digest!==first.indexDigest))
      return held('照合中に担当・原本の版が変わりました')
    // Only a verified synthetic order can use the index without originals.
    if(!originals)this.#digest=first.indexDigest
    let incoming=null
    let pending
    if(data.collections){
      try{
        this.#collections??=new CollectionObservations(data.order)
        pending=this.#collections.pendingCashRead(data.order)
        incoming=cashReceipts(actor,data.order,data.collections,data.asOf,pending)
      }catch{return held('入金の履歴・照合日・異議と返金を確認してください')}
    }
    // Keep the historical reader's duplicate checks. A current read can
    // accept a closed posting only after the separate approval check below.
    const historical=close?null:reviewCashPosition(actor,data,incoming)
    if(!covered(start,data) || start.detailDigest!==cashDetailDigest(data,incoming?.inventory??null))
      return held('全件一覧と入出金・請求・倉庫の対応を確認してください')
    if(originals && originals.postingDigest!==cashPostingDigest(data))
      return held('銀行明細・仕訳の訂正履歴と受取原本を確認してください')
    this.#collections=pending
    if(!await currentRecords(actor,this.reader,data,this.#transfers))
      return held('受注・債務・支払・在庫の最新版を確認してください')
    if(c){
      requireAgreement(data.order,c.ref,'record')
      if(!matchesCase(c,data,incoming))return held('合意条件・着金・仕入の対応を確認してください')
    }
    const split=close?await original(async()=>splitSchedule(data,close.snapshot)):{posted:data,schedule:null}
    if(!split)return held('締め時点の資金予定と口座原本を確認してください')
    const {posted,schedule}=split
    const proof=close && c && closing?
      await original(()=>currentJournals(c,posted,closing,close.snapshot,byOrder)):null
    if(close && !proof?.active())return held('入出金ごとの承認原本・締め日と訂正履歴を確認してください')
    const result=historical??reviewCashPosition(actor,posted,incoming,proof?.verified,proof?.storage)
    if(c){
      if(!offer)return held('承認済み見積を確認してください')
      // Bracket the last assigned case read with both independent index reads.
      await c.recheck(offer.snapshot)
    }
    const last=await this.#proof(actor,close?.snapshot.originals)
    if(!last || stableSnapshot(first)!==stableSnapshot(last))return held('照合中に担当・原本の版が変わりました')
    const end=last.index
    let current=null
    if(close && fresh && c){
      const final=await original(()=>currentClose(actor,c,fresh))
      const stamp=digest([close.snapshot.originals,close.snapshot.totals,close.snapshot.closedThrough,proof?.stamp])
      if(!proof?.active() || fresh.closing!==closing || !final || final.now<close.now || !close.active() || !final.active() ||
        stableSnapshot(final.snapshot)!==stableSnapshot(close.snapshot) ||
        this.#revision!==end.head.revision || this.#digest!==last.indexDigest ||
        (this.#closed && this.#closed!==stamp) || result.state!=='confirmed' ||
        (result.storage && result.storage.matchedInvoiceJpy===null))
        return held('照合中に資金原本・帳簿または確認期限が変わりました')
      const month=result.storage
      const storage=month && {scope:'company' as const,month:month.month,invoiceVersion:month.invoiceRevision,
        reportRevision:month.reportRevision,journalRevision:month.versions!.at(-1)!.revision,
        matchedInvoiceJpy:month.matchedInvoiceJpy,orderShareJpy:null}
      // A later read can observe a correction while the caller rechecks the
      // assigned administrator. The old close cannot survive that handoff.
      current={stamp,statement:{...caseAmounts(final.snapshot,result.actual,schedule,c.orders.length),...(storage?{storage}:{})},
        active:()=>proof.active() && close.active() && final.active() && fresh.closing===closing &&
          this.#revision===end.head.revision && this.#digest===last.indexDigest && this.#closed===stamp}
    }
    // Another read may have observed a return while the current one awaited
    // individual records, before the source could publish the next index.
    try{
      this.#collections?.requireResolution(end.collectionRevision,incoming?.holds??[])
    }catch{return held('照合中に入金の版・返金・異議が変わりました')}
    for(const {record,fact} of data.suppliers??[]){
      const seen=this.#transfers.get(record.intent.requestId)
      if(!seen?.stamp || seen.returned || seen.revision!==fact?.revision)return held('照合中に支払の版・返金が変わりました')
    }
    if(result.state==='confirmed'){
      const continued=continuedPostings(this.#confirmed,posted)
      if(!continued || (c && this.#receiptStamp && this.#receiptStamp!==c.receiptStamp))
        return held('確認済みの着金・受取・銀行明細と仕訳の訂正元を確認してください')
      this.#confirmed=continued
      if(c)this.#receiptStamp=c.receiptStamp
    }
    if(current)this.#closed=current.stamp
    return {...result,revision:end.head.revision,...(current?{current}:{})}
  }
}
