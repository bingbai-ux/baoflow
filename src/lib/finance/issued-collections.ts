import { bindProviderCollections, type ProviderCollectionReader } from './provider-collections'
import { amount, check, id, isoDay, stableSnapshot } from './check'
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayInJapan } from '../process/stages'
import { bindInvoiceClock, openBusinessDay, type BusinessClock, type InvoiceClockSession } from './business-date'
import { readTodaysCaseCollections, type CaseCollectionSource, type CollectionEvidence } from './case-collections'
import { createCostCheckedAccounting, type CaseCostRecords } from './case-cost'
import type { CostPeriod } from '../contracts/order-cost'
import { readCaseAccounting } from './case-accounting'
import { bindCaseCashReview, type CaseFundingResolver, type FundingSelection } from './customer-receipts'
import type { BankMatch } from './collections'
import { cashJournalDigest, type CashPosting, type InvoiceCredits } from './cash-position'
import { createJournalApprovals, reconcilePostings, type ClosingRecords } from './closing-records'

type Book=NonNullable<Awaited<ReturnType<ProviderCollectionReader['originals']>>>
type Request=Book['history'][number]['entries'][number]
type Key=Readonly<Book['key']>
type Bound=Readonly<{key:Key;asOf:string;revision:number;invalidated:AbortSignal}>
type Payments=Bound & Pick<Book,'observations'|'requestIds'> & Readonly<{
  history:readonly {revision:number;entries:readonly Omit<Request,'bank'>[]}[]
}>
type Statements=Bound & Readonly<{
  account:CollectionEvidence['account']
  current?:()=>boolean
  history:readonly {revision:number;entries:readonly {requestId:string;match:BankMatch|null}[]}[]
}>

// Called only after the server has resolved the assigned administrator,
// approved terms, invoice and payment reports. Neither reader is a client
// parameter. Null means unavailable. A bank row with an explicit null match
// can represent a checkout awaiting payout. Never synthesize such a row.
export type CollectionOwners=Readonly<{
  provider:Omit<ProviderCollectionReader,'originals'> & {
    payments(key:Key,day:string):Promise<Payments|null>
  }
  bank:{statements(key:Key,day:string):Promise<Statements|null>}
  funding?:CaseFundingResolver|null
}>
const issue='同じ請求の決済元と銀行・会計の原本を確認してください'
const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)

// Invoice-scoped projections from independent owners. revision belongs to
// that issuer. Only collectionRevision selects the payment history and the
// journal approval set. Changes, including withdrawals, revoke each snapshot.
type Edition=Bound & Readonly<{evidenceId:string;complete:true}>
export interface CollectionBankRecords {
  bank:{credits(key:Key,day:string):Promise<(Edition & Readonly<{
    credits:readonly Omit<CashPosting,'book'>[]
  }>)|null>}
  accounting:{journals(key:Key,day:string):Promise<(Edition & Readonly<{
    bankEvidenceId:string;bankRevision:number;collectionRevision:number
    account:Omit<InvoiceCredits,'journalDigest'>;history:Statements['history']
  }>)|null>}
  closing:ClosingRecords
}

// Neither reader receives a provider event, a proposed amount or the other
// reader's response. A review of a payout alone cannot supply a bank credit.
export function bindCollectionBank(records:CollectionBankRecords|null):CollectionOwners['bank']{
  return bankReader(records,'credit')
}

function bankReader(records:CollectionBankRecords|null,mode:'credit'|'history'):CollectionOwners['bank']{
  return {async statements(selection,day){
    if(typeof window!=='undefined'||!records||!isoDay(day))return null
    try{
      const key=Object.freeze({...selection})
      const {bank,accounting,closing}=records
      const {credits}=bank,{journals}=accounting
      const {approvals,periods,corrections}=closing
      check(!Object.is(bank,accounting)&&!Object.is(credits,journals),issue)
      const active=()=>records.bank===bank&&records.accounting===accounting&&records.closing===closing&&
        bank.credits===credits&&accounting.journals===journals&&closing.approvals===approvals&&
        closing.periods===periods&&closing.corrections===corrections
      const valid=(row:Edition)=>row.complete===true&&same(row.key,key)&&row.asOf===day&&
        id(row.evidenceId)&&amount(row.revision,1)&&row.invalidated instanceof AbortSignal&&!row.invalidated.aborted
      const [statement,ledger]=await Promise.all([credits.call(bank,key,day),journals.call(accounting,key,day)])
      check(statement&&ledger&&active()&&valid(statement)&&valid(ledger)&&
        statement.evidenceId!==ledger.evidenceId&&ledger.bankEvidenceId===statement.evidenceId&&
        ledger.bankRevision===statement.revision&&amount(ledger.collectionRevision,1),issue)
      const revision=ledger.collectionRevision
      const {account,history}=structuredClone({account:ledger.account,history:ledger.history})
      const head=history.at(-1)
      check(head?.revision===revision&&history.length===revision&&head.entries.length===account.credits.length&&
        statement.credits.length===account.credits.length&&id(account.officeId)&&id(account.fundingId),issue)
      const rows=new Map(statement.credits.map(row=>[row.statementId,row]))
      for(const {book,...credit} of account.credits){
        const match=head.entries.find(e=>e.requestId===credit.requestId)?.match
        check(book&&match&&credit.fundingId===account.fundingId&&same(rows.get(credit.statementId),credit)&&
          rows.delete(credit.statementId)&&match.statementId===credit.statementId&&
          match.fact.requestId===credit.requestId&&match.fact.providerId===credit.providerId&&
          match.fact.version===credit.version&&match.fact.bankNetJpy===credit.changeJpy&&
          book.source.originalId===match.reportId&&book.source.partyId===key.clientId,issue)
      }
      const bankStamp=stableSnapshot(statement),ledgerStamp=stableSnapshot(ledger)
      const current=()=>active()&&!statement.invalidated.aborted&&!ledger.invalidated.aborted&&
        stableSnapshot(statement)===bankStamp&&stableSnapshot(ledger)===ledgerStamp
      // Only readCaseAccounting consumes this branch. It checks the complete
      // approval chain itself, against the book's current closing boundary.
      // A cancellation is a historical entry, never a confirmed credit.
      if(mode==='history')return current()?{key,asOf:day,revision,account,history,current,
        invalidated:AbortSignal.any([statement.invalidated,ledger.invalidated])}:null
      const review={...key,kind:'customer-receipt' as const,revision}
      const approval=await createJournalApprovals(closing)(review,day)
      check(approval&&reconcilePostings(review,day,account.officeId,account.credits,approval)
        .every(j=>j.state==='active'),issue)
      // The receipt reader checks the book as approved. Preserve its exact
      // historical mapping only after validating today's close and every
      // correction above. The current ledger remains the funding source.
      const receipts=account.credits.map(credit=>{
        const {book}=credit
        const proof=approval.statements.find(row=>row.statementId===credit.statementId)
        const head=proof?.versions.find(row=>row.source.revision===book?.source.revision)
        check(book&&head,issue)
        return {...credit,book:{...book,mapping:head.mapping}}
      })
      const invalidated=AbortSignal.any([statement.invalidated,ledger.invalidated,approval.invalidated])
      const live=()=>current()&&!invalidated.aborted
      const journalDigest=cashJournalDigest(approval)
      return live()?{key,asOf:day,revision,account:{...account,credits:receipts,journalDigest},history,invalidated,current:live}:null
    }catch{return null}
  }}
}

export type CurrentCollectionRecords=CollectionBankRecords & Pick<CollectionOwners,'provider'|'funding'> & Readonly<{
  calendar:BusinessClock<Key>
  costs?:Readonly<{period:CostPeriod;records:CaseCostRecords}>|null
}>
const japan=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'})

type InvoiceHistoryRecords=CollectionBankRecords & Pick<CollectionOwners,'provider'>
function separate({provider,bank,accounting}:InvoiceHistoryRecords){
  return !!provider&&!!bank&&!!accounting&&!('statements' in bank)&&
    !Object.is(provider,bank)&&!Object.is(provider,accounting)&&
    !Object.is(provider.payments,bank.credits)&&!Object.is(provider.payments,accounting.journals)
}

// Historical inspection uses the same independent records as live collection,
// but never requires today's invoice clock or consults the funding projection.
// Keep the unposted view private to the assigned administrator's journal read.
export function readIssuedCustomerAccounting(staff:SupabaseClient,dealId:string,asOf:string,records:InvoiceHistoryRecords|null){
  const selection={id:dealId}
  if(typeof window!=='undefined'||!records||!records.closing||!separate(records))
    return readCaseAccounting(staff,selection,asOf,null)
  const {provider,bank,accounting,closing}=records
  const live=()=>records.provider===provider&&records.bank===bank&&records.accounting===accounting&&
    records.closing===closing&&separate(records)
  return readCaseAccounting(staff,selection,asOf,{
    collections:issued({provider,bank:bankReader(records,'history')},live),
    approvals:createJournalApprovals(closing),
  })
}

// Shared by the case and settlement readers after the same assigned
// administrator and invoice check. Never accept a second, combined bank
// projection in place of either of the independent publications.
export function currentCollectionSource(records:CurrentCollectionRecords|null,db?:SupabaseClient):CaseCollectionSource{
  return {async read(key,day){
    if(typeof window!=='undefined'||!records||!isoDay(day)||!separate(records))return null
    const {provider,bank,accounting,closing,funding,calendar,costs}=records
    if(!calendar)return null
    const owner=costs?.records,period=costs&&Object.freeze({...costs.period})
    const pinned=await openBusinessDay(calendar,key,day).catch(()=>null)
    if(!pinned)return null
    const current=()=>{
      if(records.calendar!==calendar||!pinned.current()||records.provider!==provider||records.bank!==bank||records.accounting!==accounting||
        records.closing!==closing||records.funding!==funding||todayInJapan()!==day)return false
      const now=provider.nowMs()
      return amount(now)&&japan.format(now)===day
    }
    const result=await issued({provider,bank:bindCollectionBank(records),funding},current).read(key,day)
    const receipts=result&&current()?{...result,recheckDay:pinned.recheck}:null
    if(costs===undefined)return receipts
    // The same invoice and calendar cover all POs. Do not allocate the
    // single customer invoice or the company's storage closing across them.
    const active=()=>!!costs&&!!owner&&!!period&&records.costs===costs&&
      costs.records===owner&&same(costs.period,period)&&records.calendar===calendar&&pinned.current()
    // Bind to the authenticated reader here. A cost owner never receives
    // the user's database connection or a different invoice's permissions.
    const read=db&&owner?createCostCheckedAccounting(db,owner).forInvoice:null
    return {key,receipts,current:active,recheckDay:pinned.recheck,costs:period&&read?{read,period}:null}
  }}
}

// Select the deal or its single verified purchase. The calendar belongs
// to the invoice owner. This lookup never issues a payment command.
export function bindCurrentCaseCollections(db:SupabaseClient,records:CurrentCollectionRecords|null){
  const source=currentCollectionSource(records,db)
  return (target:string|FundingSelection)=>readTodaysCaseCollections(db,target,source)
}

export type AssignedInvoiceRecords=Omit<CurrentCollectionRecords,'calendar'|'funding'> & Readonly<{
  funding:CaseFundingResolver
  calendar?:never
}>

// Server-only, one signed-in assignment per binding. Both projections re-read
// the live invoice and the books. Pin the identity, never a previous amount.
// A missing bank entry can leave a verified invoice visible. Loss of the
// assignment or its authenticated connection must withhold the invoice too.
export function bindAssignedInvoiceReview(staff:SupabaseClient,dealId:string,session:InvoiceClockSession|null,
  records:AssignedInvoiceRecords|null){
  const denied={state:'held',invoice:null,payment:null,next:'担当管理者・発行請求・合意版を再確認してください',
    canPost:false,canPay:false,canConfirm:false,canRelease:false} as const
  const held={state:'held',close:null,actual:null,outlook:null,canPay:false,canPost:false} as const
  if(typeof window!=='undefined'||!id(dealId)||!staff?.auth||!session||!records||'calendar' in records||
    !records.provider||!records.bank||'statements' in records.bank||!records.accounting||!records.closing||
    typeof records.funding!=='function'||typeof session.query!=='function'||!(session.invalidated instanceof AbortSignal))
    return {collections:async()=>denied,cash:async()=>held}
  const {provider,bank,accounting,closing,funding,costs}=records
  const {auth,from,rpc}=staff,{getUser}=auth
  const {query,invalidated}=session
  const clock=bindInvoiceClock(session),day=todayInJapan()
  let invoice:Key|undefined,book:NonNullable<Awaited<ReturnType<CaseFundingResolver>>>['reader']|undefined
  let retired=false
  const current=()=>!retired&&!invalidated.aborted&&session.invalidated===invalidated&&session.query===query&&
    staff.auth===auth&&auth.getUser===getUser&&staff.from===from&&staff.rpc===rpc&&day===todayInJapan()&&
    records.provider===provider&&records.bank===bank&&records.accounting===accounting&&records.closing===closing&&
    records.funding===funding&&records.costs===costs&&!('calendar' in records)
  const calendar:BusinessClock<Key>={async sample(key){
    if(!current()||key.dealId!==dealId)return null
    const row=await clock.sample(key)
    if(!row||!current()||(invoice&&!same(invoice,row.key))){
      retired=true
      return null
    }
    invoice??=row.key
    return row
  }}
  const resolve:CaseFundingResolver=async key=>{
    if(!invoice||!current()||!same({...invoice,asOf:day},key))return null
    const selected=await funding(key)
    if(!selected||!current()||!same(selected.key,key)||selected.invalidated.aborted)return null
    if(book&&book!==selected.reader){
      retired=true
      return null
    }
    book??=selected.reader
    return selected
  }
  const collections=bindCurrentCaseCollections(staff,{provider,bank,accounting,closing,funding:resolve,calendar,costs})
  const cash=bindCaseCashReview(staff,resolve,calendar)
  return {
    async collections(...args:never[]){
      if(args.length||!current())return denied
      const result=await collections(dealId)
      return current()&&invoice?result:denied
    },
    async cash(...args:never[]){
      if(args.length||!current())return held
      const result=await cash(dealId)
      return current()?result:held
    },
  }
}

export function issuedCaseCollections(owners:CollectionOwners|null):CaseCollectionSource<CollectionEvidence>{
  return issued(owners)
}

function issued(owners:CollectionOwners|null,live?:()=>boolean):CaseCollectionSource<CollectionEvidence>{
  return {async read(selection,day){
    if(typeof window!=='undefined'||!owners||!isoDay(day))return null
    try{
      const key=Object.freeze({...selection})
      const {provider,bank,funding}=owners
      check(provider&&bank&&!Object.is(provider,bank),issue)
      const {payments,approval,inbox,verify,nowMs}=provider
      const {statements}=bank
      const current=()=>owners.provider===provider&&owners.bank===bank&&provider.payments===payments&&
        provider.approval===approval&&provider.inbox===inbox&&provider.verify===verify&&
        provider.nowMs===nowMs&&bank.statements===statements&&(!live||live())
      check(current(),issue)
      const original=await payments.call(provider,key,day)
      check(original&&current()&&same(original.key,key)&&original.asOf===day&&amount(original.revision,1),issue)
      const {invalidated,observations,revision,requestIds}=original
      check(invalidated instanceof AbortSignal&&!invalidated.aborted,issue)
      const requests=structuredClone(requestIds)
      const rows=structuredClone(original.history)
      check(rows.length===revision,issue)
      const booked=await statements.call(bank,key,day)
      check(booked&&current()&&!invalidated.aborted&&same(booked.key,key)&&booked.asOf===day&&
        booked.revision===revision&&booked.invalidated instanceof AbortSignal&&!booked.invalidated.aborted&&
        booked.history.length===revision,issue)
      const both=AbortSignal.any([invalidated,booked.invalidated])
      const history=rows.map((row,i)=>{
        const statement=booked.history[i]
        check(row.revision===i+1&&statement.revision===row.revision&&row.entries.length===statement.entries.length,issue)
        const matches=new Map(statement.entries.map(e=>[e.requestId,e.match]))
        check(matches.size===statement.entries.length,issue)
        const entries=row.entries.map(({request,checkout})=>{
          const match=matches.get(request.requestId)
          check(match!==undefined&&matches.delete(request.requestId),issue)
          // Select only checkout fields from the provider and only booked
          // matches from the bank. The existing invoice reader checks actual
          // report IDs, net amounts, office, journal and cancellation history.
          return {request,checkout,bank:structuredClone(match)}
        })
        return {revision:row.revision,entries}
      })
      const account=structuredClone(booked.account)
      const active=()=>current()&&!both.aborted
      const source=bindProviderCollections({
        async originals(){return {key,revision,observations,requestIds:requests,history,account,invalidated:both}},
        approval:id=>active()?approval.call(provider,id):Promise.resolve(null),
        inbox:(scope,id)=>active()?inbox.call(provider,scope,id):Promise.resolve(null),
        verify:(scope,delivery)=>active()?verify.call(provider,scope,delivery):Promise.resolve(null),
        nowMs:()=>active()?nowMs.call(provider):Number.NaN,
      })
      const result=await source.read(key,day)
      if(!result||!active())return null
      const fresh=()=>active()&&(!booked.current||booked.current())
      if(!fresh())return null
      const evidence={...result,current:()=>fresh()&&(!result.current||result.current())}
      if(!funding)return evidence
      return {...evidence,funding:{resolve:funding,current:()=>fresh()&&owners.funding===funding}}
    }catch{return null}
  }}
}
