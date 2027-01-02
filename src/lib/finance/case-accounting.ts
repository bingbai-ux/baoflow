import type { SupabaseClient } from '@supabase/supabase-js'
import type { JournalApproval } from './accounting'
import { readCaseCollections, type CaseCollectionSource, type CollectionEvidence } from './case-collections'
import type { CashPosting } from './cash-position'
import { check, id, isoDay, matches, stableSnapshot } from './check'
import type { BankMatch } from './collections'
import { createJournalApprovals, reconcilePostings, type ClosingRecords } from './closing-records'
import { readPurchaseSettlement, readPurchaseCase, type PurchaseSettlementReader } from './purchase-settlement'

type SupplierKey=Parameters<PurchaseSettlementReader['bank']>[0]
type Key=(CollectionEvidence['key'] & {kind:'customer-receipt';revision:number}) |
  (SupplierKey & {kind:'supplier-settlement';invoiceId:string;invoiceVersion:number;invoiceDigest:string})
// The retained correction document pins both approvals as they were issued.
// Do not derive it from the two journal entries currently being imported.
export type JournalCorrection=Readonly<{
  evidenceId:string;statementId:string;bankVersion:number;status:'approved'|'pending'|'withdrawn'
  coverage:'whole'|'partial';before:JournalApproval;after:JournalApproval
}>
type ApprovalSet=Readonly<{
  key:Key;asOf:string;officeId:string;closedThrough:string;complete:true;invalidated:AbortSignal
  statements:readonly Readonly<{statementId:string;bankVersion:number;versions:readonly JournalApproval[]}>[]
  corrections?:readonly JournalCorrection[]
}>
// The independent owner returns all active and cancelled approvals through
// the current version. Changing the office, close or any record invalidates
// this read. No writer, retry facility or client-provided financial data.
export interface CaseAccountingReader {
  approvals(key:Readonly<Key>,asOf:string):Promise<ApprovalSet|null>
  collections?:CaseCollectionSource
  settlement?:PurchaseSettlementReader
}

const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)
const restricted={canPost:false,canIssue:false,canPay:false,canRetry:false} as const
const reason='案件・承認済みの証憑・会計の元伝票と締め日を照合してください'
const held={state:'held',journals:null,activeCount:null,settlement:null,next:reason,...restricted} as const
function snapshot({invalidated,...data}:ApprovalSet){
  return {...structuredClone(data),invalidated}
}

function reconcile(key:Key,asOf:string,office:string,postings:readonly CashPosting[],approval:ApprovalSet){
  const journals=reconcilePostings(key,asOf,office,postings,approval)
  return {state:'read',kind:key.kind,journals,activeCount:journals.filter(j=>j.state==='active').length,settlement:null,
    next:journals.some(j=>j.state==='cancelled')?'取消後の銀行明細と会計残高を照合してください':null,...restricted} as const
}

// Keep the exact bank matches already read by readCaseCollections. It checks
// the current invoice, reports, payment events and login again before return.
// A closed or cancelled journal cannot validate a payment or nullify a credit.
async function customer(db:SupabaseClient,dealId:string,asOf:string,reader:CaseAccountingReader){
  const source=reader.collections
  if(!source)return held
  const bank=new Map<string,BankMatch>()
  const captured:{key?:Key;approval?:ApprovalSet;account?:CollectionEvidence['account']}={}
  const result=await readCaseCollections(db,dealId,asOf,{
    async read(scope,day){
      const result=await source.read({...scope},day)
      const evidence=result&&'receipts' in result?result.receipts:result
      if(!evidence?.account||!same(scope,evidence.key)||evidence.invalidated.aborted)return null
      const key={...scope,kind:'customer-receipt' as const,revision:evidence.revision}
      const approvals=await reader.approvals({...key},day)
      if(!approvals)return null
      captured.key=key
      captured.approval=snapshot(approvals)
      captured.account=structuredClone(evidence.account)
      const batch=evidence.collections
      return {...evidence,account:captured.account,collections:{...batch,sources:{
        checkout:batch.sources.checkout,bank:{match(request){
          const match=structuredClone(batch.sources.bank.match(request))
          if(match){
            check(!bank.has(match.statementId),reason)
            bank.set(match.statementId,match)
          }
          return match
        }},
      }}}
    },
  })
  const {account,key,approval}=captured
  check(result.payment?.matched && key && approval && account && id(account.fundingId) &&
    result.payment.matchedStatements===account.credits.length && bank.size===account.credits.length,reason)
  for(const p of account.credits){
    const match=bank.get(p.statementId),s=p.book?.source
    check(match && s && p.fundingId===account.fundingId && p.requestId===match.fact.requestId &&
      p.providerId===match.fact.providerId && p.version===match.fact.version &&
      p.day && p.day>=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'}).format(match.fact.capturedMs) &&
      p.changeJpy!==null && p.changeJpy===match.fact.bankNetJpy && s.originalId===match.reportId &&
      s.partyId===key.clientId && s.amount.currency==='JPY' && s.amount.minor===match.fact.paidJpy &&
      s.feeJpy===match.fact.merchantFeeJpy,reason)
  }
  return reconcile(key,asOf,account.officeId,account.credits,approval)
}

function supplierCheck(asOf:string,reader:CaseAccountingReader){
  const source=reader.settlement
  check(source,reason)
  type File=NonNullable<Awaited<ReturnType<PurchaseSettlementReader['file']>>>
  const captured:{file?:File;key?:Key;approval?:ApprovalSet;debit?:CashPosting;office?:string}={}
  let received=false
  const settlement:PurchaseSettlementReader={
    async file(key){
      const file=await source.file(key)
      if(file)captured.file={...file,record:structuredClone(file.record)}
      return file
    },
    destination:key=>source.destination(key),
    decision:(key,request,day)=>source.decision?.(key,request,day)??Promise.resolve(null),
    async authority(key,request,day){
      const read=source.authority
      if(!read)return null
      const row=await read.call(source,key,request,day)
      return source.authority===read?row:null
    },
    async lookup(key,request){
      const observation=await source.lookup(key,request)
      received=!!observation?.receipt
      return observation
    },
    async bank(scope,request){
      const bank=await source.bank(scope,request)
      const file=captured.file
      if(!file||!bank||!same(bank.key,scope)||bank.invalidated.aborted)return null
      // A confirmed debit is observable before the factory acknowledges it.
      // Missing journal approvals must not erase independent bank evidence.
      const p=structuredClone(bank.debit),s=p.book?.source
      captured.debit=p
      const entry={...bank,debit:p}
      if(!received||!s)return entry
      const {bill,quote}=file.record
      const key={...scope,kind:'supplier-settlement' as const,invoiceId:bill.invoiceId,
        invoiceVersion:bill.version,invoiceDigest:file.invoiceDigest}
      if(p.requestId!==request||p.changeJpy===null||s.partyId!==scope.supplierId||
        s.originalId!==bill.originalId||!matches(s.amount,bill.total)||s.settledJpy!==quote.principalJpy||
        s.feeJpy!==-p.changeJpy-quote.principalJpy)return entry
      const approval=await reader.approvals({...key},asOf).catch(()=>null)
      if(approval)Object.assign(captured,{key,approval:snapshot(approval),office:bank.officeId})
      return entry
    },
  }
  return {settlement,captured}
}

type SupplierCheck=ReturnType<typeof supplierCheck>
function reviewedSupplier(result:Awaited<ReturnType<typeof readPurchaseSettlement>>,asOf:string,
  {debit,office,approval,key}:SupplierCheck['captured']){
  const {review,authority}=result
  if(!review)return {...held,authority,next:result.next??reason}
  // Only the independently approved ledger below may disclose corrections.
  const settlement={...review,bank:review.bank&&{debitedOn:review.bank.debitedOn,debitedJpy:review.bank.debitedJpy}}
  const pending={...held,next:result.next??reason,settlement,authority}
  if(review.state!=='reconciled'||!review.bank||!key||!approval||!office||!debit||
    debit.changeJpy===null||review.bank.debitedJpy!==-debit.changeJpy)return pending
  try{return {...reconcile(key,asOf,office,[debit],approval),settlement,authority}}
  catch{return pending}
}

async function supplier(db:SupabaseClient,target:{id:string;order:string},asOf:string,reader:CaseAccountingReader){
  const {settlement,captured}=supplierCheck(asOf,reader)
  return reviewedSupplier(await readPurchaseSettlement(db,target,asOf,settlement),asOf,captured)
}

// Trusted server owners only. The assigned case, never an incoming list of
// orders or approval IDs, decides which original to request from each owner.
export type SupplierRecords=Readonly<{settlement:PurchaseSettlementReader;closing:ClosingRecords|null}>
type Suppliers=((orderId:string)=>SupplierRecords|null)|null
type InvoiceCheck=Readonly<{invoice:CollectionEvidence['key'];watch(signal:AbortSignal):void}>
async function supplierCase(db:SupabaseClient,dealId:string,asOf:string,records:Suppliers,
  checkInvoice?:InvoiceCheck|Pick<InvoiceCheck,'invoice'>){
  const unavailable={state:'held',orders:null,activeCount:null,next:reason,...restricted} as const
  try{
    const sources=new Map<string,SupplierCheck>()
    const {results:purchases,basis}=await readPurchaseCase(db,dealId,asOf,orderId=>{
      const owner=records?.(orderId)
      if(!owner)return null
      const source=supplierCheck(asOf,{settlement:owner.settlement,
        approvals:owner.closing?createJournalApprovals(owner.closing):async()=>null})
      sources.set(orderId,source)
      return source.settlement
    },checkInvoice?.invoice)
    // Individually plausible, equal-amount payments can claim the same
    // invoice, bank statement or correction. Never choose the first winner.
    const used=new Set<string>()
    const claim=(kind:string,...ids:string[])=>{
      const key=JSON.stringify([kind,...ids])
      check(ids.every(id)&&!used.has(key),reason)
      used.add(key)
    }
    let closing:string|undefined
    const orders=purchases.map(({orderId,result})=>{
      const captured=sources.get(orderId)?.captured
      const view=reviewedSupplier(result,asOf,captured??{})
      const {file,debit,approval}=captured??{}
      let invoice=null
      if(view.settlement){
        check(file,reason)
        const {bill,intent,approvals}=file.record
        claim('invoice',bill.supplierId,bill.invoiceId)
        claim('original',bill.originalId)
        claim('document',file.invoiceDigest)
        claim('request',intent.requestId)
        for(const payable of intent.payableIds)claim('payable',payable)
        for(const a of approvals)claim('decision',a.approvalId)
        invoice={version:bill.version,amount:{...bill.total}}
        if(view.settlement.bank){
          check(debit,reason)
          claim('statement',debit.statementId)
          claim('transfer',intent.routeId,debit.providerId)
        }
      }
      if(view.journals){
        check(approval,reason)
        const scope=JSON.stringify([approval.officeId,approval.closedThrough])
        check(!closing||closing===scope,reason)
        closing=scope
        for(const s of approval.statements)for(const v of s.versions){
          claim('journal',v.externalId)
          claim('approval',v.approvalId)
        }
        for(const c of approval.corrections??[])claim('correction',c.evidenceId)
      }
      return {orderId,purchase:result.purchase,invoice,...view}
    })
    if(checkInvoice&&'watch' in checkInvoice){
      // Retain the settlement and journal guards until the customer's
      // invoice and the assigned login have finished their final recheck.
      const guards=[basis().invalidated]
      for(const {orderId,journals} of orders){
        const approval=sources.get(orderId)?.captured.approval
        if(journals&&approval)guards.push(approval.invalidated)
      }
      checkInvoice.watch(AbortSignal.any(guards))
    }
    const complete=orders.every(row=>row.state==='read')
    const activeCount=complete?orders.flatMap(row=>row.journals).filter(j=>j?.state==='active').length:null
    const view={state:complete?'read':'held',orders,activeCount,
      next:complete?orders.find(row=>row.next)?.next??null:reason,...restricted} as const
    // A settlement never establishes a cost of sales. Only supply a private
    // link to its current journal, including any correction, for verification.
    const links=()=>{
      check(complete&&activeCount===orders.length,reason)
      const {invalidated,purchases,...scope}=basis()
      const guards=[invalidated]
      const byOrder=new Map(orders.map(row=>[row.orderId,row]))
      const lines=purchases.map(({line,orderId})=>{
        const row=byOrder.get(orderId),approval=sources.get(orderId)?.captured.approval
        const journal=row?.journals?.[0]
        check(approval&&approval.key.kind==='supplier-settlement'&&journal?.state==='active'&&
          journal.currentExternalId&&row?.journals?.length===1,reason)
        guards.push(approval.invalidated)
        const {invoiceId,invoiceVersion,invoiceDigest}=approval.key
        return {line,orderId,invoiceId,invoiceVersion,invoiceDigest,officeId:approval.officeId,
          settlementId:journal.currentExternalId,versions:journal.versions.map(v=>v.externalId)}
      })
      const live=AbortSignal.any(guards)
      check(!live.aborted,reason)
      return {...scope,lines,invalidated:live}
    }
    return {view,links}
  }catch{return {view:unavailable,links:null}}
}

export async function readSupplierAccounting(db:SupabaseClient,dealId:string,asOf:string,records:Suppliers,
  checkInvoice?:InvoiceCheck){
  return (await supplierCase(db,dealId,asOf,records,checkInvoice)).view
}

export async function readCostLinks(db:SupabaseClient,dealId:string,asOf:string,records:Suppliers,invoice?:InvoiceCheck['invoice']){
  const {links}=await supplierCase(db,dealId,asOf,records,invoice&&{invoice})
  try{return links?.()??null}catch{return null}
}

export async function readCaseAccounting(db:SupabaseClient,selection:Readonly<{id:string;order?:string}>,
  asOf:string,reader:CaseAccountingReader|null){
  try{
    if(typeof window!=='undefined'||!reader||!id(selection.id)||!isoDay(asOf))return held
    const key=selection.order===undefined?{id:selection.id}:{id:selection.id,order:selection.order}
    if(!same(key,selection)||Object.keys(key).length!==Object.keys(selection).length||
      key.order!==undefined&&!id(key.order))return held
    const result=key.order?await supplier(db,{id:key.id,order:key.order},asOf,reader):
      await customer(db,key.id,asOf,reader)
    return same(key,selection)?result:held
  }catch{return held}
}
