import type { SupabaseClient } from '@supabase/supabase-js'
import { todayInJapan } from '../process/stages'
import { requireAgreement } from '../contracts/operations'
import { matchedVersions } from './accounting'
import type { InvoiceCredits } from './cash-position'
import { createCostCheckedAccounting, type CaseCostRecords } from './case-cost'
import type { CostPeriod } from '../contracts/order-cost'
import { amount, check, id, isoDay, stableSnapshot } from './check'
import { cashReceipts, CollectionObservations, UnresolvedCollection, type CashCollections, type CollectionRevision } from './collections'
import { collectionInvoice, readCurrentCaseFinance, type CaseFundingResolver, type FundingSelection } from './customer-receipts'

type Invoice=Awaited<ReturnType<typeof collectionInvoice>>
type Selection=Invoice['key']
// Private receive-only port. The independent index owns the exact current
// request set and revision, the observations survive operator changes. No
// destination, checkout URL, webhook payload or client-supplied payment.
export type CollectionEvidence=Readonly<{
  key:Selection;revision:number;requestIds:readonly string[];collections:CashCollections
  observations:CollectionObservations;invalidated:AbortSignal
  // An approved provider may expire during the final invoice re-read.
  current?:()=>boolean
  recheckDay?:()=>Promise<boolean>
  account:InvoiceCredits|null
  funding?:Readonly<{resolve:CaseFundingResolver;current():boolean}>
}>
// A missing customer bank statement need not suppress an independently
// verified purchase cost. Neither publisher owns the other one's totals.
export type InvoiceCosts=Readonly<{period:CostPeriod;records:CaseCostRecords}>
type Balance=Readonly<{
  key:Readonly<Selection>
  receipts:CollectionEvidence|null
  costs:InvoiceCosts|null
  current():boolean
  recheckDay():Promise<boolean>
}>
export interface CaseCollectionSource<T extends CollectionEvidence|Balance=CollectionEvidence|Balance>{
  read(key:Readonly<Selection>,asOf:string):Promise<T|null>
}

const issue='同じ請求版の決済通知・決済元の最新状態・銀行明細を照合してください'
const restrictions={canPost:false,canPay:false,canConfirm:false,canRelease:false} as const
const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)
const clock=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'})

// Normalize exact duplicates and transport ordering only. An event ID with
// changed content must never be collapsed into a successful payment.
function normalize(row:CollectionRevision,stats?:{duplicates:number;late:number}):CollectionRevision{
  const {checkout,bank}=row.sources
  return {revision:row.revision,requests:structuredClone(row.requests),sources:{bank,checkout:{
    lookup:r=>checkout.lookup(r),
    notifications(r){
      const seen=new Map<string,string>()
      let highest=0
      return checkout.notifications(r).filter(n=>{
        const stamp=stableSnapshot(n)
        if(seen.has(n.eventId)){
          check(seen.get(n.eventId)===stamp,issue)
          if(stats)stats.duplicates++
          return false
        }
        if(stats&&highest>n.fact.version)stats.late++
        highest=Math.max(highest,n.fact.version)
        seen.set(n.eventId,stamp)
        return true
      }).sort((a,b)=>a.eventId<b.eventId?-1:a.eventId>b.eventId?1:0)
    },
  }}}
}

type Statements=ReturnType<typeof cashReceipts>['statements']
// Only independent, already booked bank credits count. A provider's payout
// estimate or a customer's report alone supplies neither date nor posting.
function ledger(invoice:Invoice,rows:Statements,account:CollectionEvidence['account'],day:string){
  if(!account||!rows.length||rows.length!==account.credits.length)return null
  const {order,key}=invoice
  const used=new Set<string>()
  let netJpy=0
  for(const {statementId,reportId,fact:f} of rows){
    const p=account.credits.find(x=>x.statementId===statementId)
    if(!p||p.state!=='confirmed'||!p.book||!p.day||!isoDay(p.day)||p.day>day||
      p.day<clock.format(f.capturedMs)||p.companyId!==key.companyId||!id(account.fundingId)||
      p.fundingId!==account.fundingId||p.requestId!==f.requestId||p.providerId!==f.providerId||
      p.version!==f.version||p.currency!=='JPY'||p.changeJpy!==f.bankNetJpy||p.changeJpy===null)return null
    requireAgreement(order,p,'record')
    const {source:s,mapping,entries,prior}=p.book
    if(s.companyId!==key.companyId||s.dealId!==order.dealId||s.kind!=='customer-receipt'||
      s.sourceId!==f.requestId||s.partyId!==order.clientId||s.originalId!==reportId||
      s.bankReference!==statementId||s.amount.currency!=='JPY'||s.amount.minor!==f.paidJpy||
      s.feeJpy!==f.merchantFeeJpy||mapping.officeId!==account.officeId)return null
    const versions=matchedVersions({role:'admin',actorId:key.actorId},s,mapping,entries,prior,day)
    if(!versions||entries?.some(entry=>entry.bankReference!==statementId))return null
    for(const v of versions){
      if(used.has(v.externalId))return null
      used.add(v.externalId)
    }
    netJpy+=p.changeJpy
    check(amount(netJpy),issue)
  }
  return {netJpy,matchedEntries:rows.length}
}

function inspect(invoice:Invoice,e:CollectionEvidence,asOf:string){
  const {key,order,data,observed}=invoice
  const batch=e.collections
  check(same(key,e.key)&&e.observations instanceof CollectionObservations&&
    e.invalidated instanceof AbortSignal&&!e.invalidated.aborted&&batch.revision===e.revision&&
    new Set(e.requestIds).size===e.requestIds.length&&
    same([...e.requestIds].sort(),batch.requests.map(r=>r.requestId).sort()),issue)
  const stats={duplicates:0,late:0}
  const cash=cashReceipts({role:'admin',actorId:key.actorId},order,{
    ...normalize(batch,stats),prior:batch.prior?.map(r=>normalize(r)),
  },asOf,e.observations)
  const {statements,holds}=cash
  const upfront=Number(order.invoice.payment_conditions.upfront_jpy)
  // Use the agreed instalment, never a replacement amount supplied by a
  // notification. Only an earlier matched receipt can lower the next sum.
  const scheduled=batch.requests.every(r=>{
    const previous=statements.filter(({fact})=>fact.requestId!==r.requestId&&fact.capturedMs<r.openedMs)
      .reduce((n,{fact})=>n+fact.paidJpy,0)
    return amount(previous)&&r.expectedJpy===(previous<upfront?upfront:order.invoice.total_jpy)-previous
  })
  const confirmed=data.reports.filter(r=>r.status==='confirmed')
  const reported=confirmed.length===statements.length&&statements.every(({reportId,fact})=>
    confirmed.some(r=>r.id===reportId&&r.amount_jpy===fact.paidJpy))
  const requests=new Map(batch.requests.map(r=>[r.requestId,r.expectedJpy]))
  const short=statements.some(({fact})=>fact.paidJpy<requests.get(fact.requestId)!)
  const complete=scheduled&&reported&&!data.reports.some(r=>r.status==='pending')&&
    statements.length===requests.size&&!holds.includes('unverified')&&!holds.includes('payout')
  const adjusted=observed.recordedRefundJpy>0||holds.includes('dispute')||holds.includes('reversed')
  // Compare only the current, individually matched payments. #9 exposes an
  // invoice-level refund total, not a second deduction or a dispute decision.
  const adjustments=adjusted&&complete?{
    refundJpy:statements.reduce((n,s)=>n+s.fact.refundJpy,0),
    disputedJpy:statements.reduce((n,s)=>n+s.fact.disputedJpy,0),
    undisputedJpy:observed.invoiceJpy-cash.remainingJpy,
  }:null
  const matched=complete&&!short&&!holds.length&&!adjusted&&cash.remainingJpy===observed.invoiceDifferenceJpy
  const bank=matched?ledger(invoice,statements,e.account,asOf):null
  const checkout=batch.requests.filter(r=>r.method==='checkout').length
  // A verified capture can precede a payout. Use each latest provider
  // original once, never the notices, earlier revisions or a bank estimate.
  let checkoutReceipt=null
  if(checkout && scheduled && !holds.includes('unverified')){
    const head=cash.inventory.at(-1)
    check(head?.revision===e.revision,issue)
    const entries=head.entries.filter(row=>row.request.method==='checkout')
    check(entries.length===checkout,issue)
    const totals={paidJpy:0,refundJpy:0,disputedJpy:0}
    for(const {payment} of entries){
      check(payment,issue)
      totals.paidJpy+=payment.paidJpy
      totals.refundJpy+=payment.refundJpy
      totals.disputedJpy+=payment.disputedJpy
    }
    check(Object.values(totals).every(n=>amount(n)),issue)
    checkoutReceipt=totals
  }
  return {revision:e.revision,...stats,holds,short,scheduled,matched,bank,
    ...(checkout?{checkoutReceipt}:{}),
    checkout,noticesMatched:checkout?!holds.includes('unverified'):null,
    matchedStatements:statements.length,confirmedReports:confirmed.length,reportsMatched:reported,
    ...(adjusted?{adjustments:adjustments&&{...adjustments,
      refundTotalMatches:adjustments.refundJpy===observed.recordedRefundJpy}}:{}),
    differenceJpy:adjusted||!complete?null:cash.remainingJpy}
}

// A second source may corroborate a settled invoice. An unavailable case
// close must never erase the independently matched invoice or bank credit.
async function financeForInvoice(db:SupabaseClient,target:string|FundingSelection,current:Invoice,day:string,
  evidence:CollectionEvidence,payment:ReturnType<typeof inspect>){
  try{
    const {funding,account,revision}=evidence
    const {key,observed}=current
    if(!funding||!account||!payment.bank||!payment.matched||evidence.invalidated.aborted||
      !funding.current()||payment.differenceJpy!==observed.invoiceDifferenceJpy)return null
    const received=structuredClone({...account,revision})
    let active=()=>false
    const result=await readCurrentCaseFinance(db,target,day,funding.resolve,undefined,{
      key:{...key,asOf:day},received,watch(guard){active=guard},
    })
    const {receipts,statement,review}=result
    const {position}=result.funding
    if(!statement||!position||receipts.state!=='read'||!review?.bank||
      review.bank.creditedJpy!==payment.bank.netJpy||receipts.customer.invoiceJpy!==observed.invoiceJpy||
      receipts.customer.netJpy!==observed.netReceivedJpy||receipts.customer.differenceJpy!==payment.differenceJpy||
      statement.receivableJpy!==payment.differenceJpy)return null
    const bank=review.bank
    return ()=>{
      try{
        return active()&&funding.current()&&evidence.funding===funding&&!evidence.invalidated.aborted&&
          same(received,{...evidence.account,revision:evidence.revision})?{position,bank,statement}:null
      }catch{return null}
    }
  }catch{return null}
}

const blocked=Object.freeze({state:'held',invoice:null,payment:null,next:'担当管理者・発行請求・合意版を再確認してください',...restrictions} as const)

async function costsForInvoice(db:SupabaseClient,key:Selection,day:string,balance:Balance){
  try{
    const {costs}=balance
    if(!costs||!balance.current()||!same(balance.key,key)||costs.period.through!==day)return null
    const read=await createCostCheckedAccounting(db,costs.records).forInvoice(key,costs.period)
    return ()=>{
      try{return read&&balance.current()&&balance.costs===costs&&same(balance.key,key)?read():null}
      catch{return null}
    }
  }catch{return null}
}

// Pin a single local day before the first permission check. A midnight
// rollover also invalidates the invoice, even if its amounts did not change.
export async function readTodaysCaseCollections(db:SupabaseClient,target:string|FundingSelection,source:CaseCollectionSource|null){
  if(typeof window!=='undefined'||!id(typeof target==='string'?target:target?.id))return blocked
  const day=todayInJapan()
  const result=await readCaseCollections(db,target,day,source)
  return day===todayInJapan()?result:blocked
}

// Session-bound #9 database. Never issue, retry, post or acknowledge here.
export async function readCaseCollections(db:SupabaseClient,target:string|FundingSelection,asOf:string,source:CaseCollectionSource|null){
  try{
    const selection=typeof target==='string'?target:Object.freeze({...target})
    if(typeof selection!=='string')check(Object.keys(selection).length===2 && id(selection.id) && id(selection.order),issue)
    // The selected PO binds both invoice reads and the independent close.
    // It never supplies the payment owner with a new allocation rule.
    const readInvoice=()=>typeof selection==='string'?collectionInvoice(db,selection,asOf):
      collectionInvoice(db,selection.id,asOf,selection.order)
    const current=await readInvoice()
    const {order,observed}=current
    const upfrontJpy=Number(order.invoice.payment_conditions.upfront_jpy)
    const invoice={seq:order.seq,totalJpy:observed.invoiceJpy,upfrontJpy,
      balanceJpy:observed.invoiceJpy-upfrontJpy,receivedJpy:observed.receivedJpy,
      refundedJpy:observed.recordedRefundJpy,netJpy:observed.netReceivedJpy,
      pendingReports:observed.reports.filter(r=>r.status==='pending').length,
      upfrontShortJpy:Math.max(0,upfrontJpy-observed.netReceivedJpy),differenceJpy:observed.invoiceDifferenceJpy}
    let evidence:CollectionEvidence|null=null,payment:ReturnType<typeof inspect>|null=null
    let unresolved:UnresolvedCollection|null=null,balance:Balance|null=null
    try{
      const result=source&&await source.read({...current.key},asOf)
      if(result&&'receipts' in result){
        balance=result
        evidence=result.receipts
      }else evidence=result
      if(evidence)payment=inspect(current,evidence,asOf)
    }catch(error){if(evidence&&error instanceof UnresolvedCollection)unresolved=error}
    const costs=balance?await costsForInvoice(db,current.key,asOf,balance):null
    const finance=evidence?.funding&&payment?.bank?await financeForInvoice(db,selection,current,asOf,evidence,payment):null
    if(!same(current,await readInvoice())||!same(target,selection))return blocked
    // A late clock mismatch withholds the reconciliation. Keep the
    // independently verified invoice, with no payment or funding claim.
    const clock=evidence??balance
    const changedDay=clock?.recheckDay&&!(await clock.recheckDay().catch(()=>false))
    if(changedDay||evidence?.invalidated?.aborted||(evidence?.current&&evidence.current()!==true)){
      payment=null
      unresolved=null
    }else if(payment&&evidence){
      // The final invoice read may have overlapped a newer payment read.
      try{evidence.observations.requireResolution(payment.revision,payment.holds)}
      catch(error){payment=null;if(error instanceof UnresolvedCollection)unresolved=error}
    }
    const next=invoice.pendingReports?'顧客の申告と着金記録を照合してください':
      unresolved?'訂正前の異議・返金・過入金に対する確認記録を照合してください':
      payment?.adjustments?.refundTotalMatches===false?'請求と決済元の返金額の違いを確認してください':
      payment?.holds.includes('dispute')?'異議の対象と最新の決済記録を確認してください':
      invoice.refundedJpy||payment?.holds.includes('reversed')?'返金と請求への反映を確認してください':
      payment?.holds.includes('overpaid')?'依頼額を超えた入金を確認してください':
      payment?.short?'不足した入金と同じ依頼の未収額を確認してください':
      !payment?.matched?issue:!payment.bank?'同じ入金の銀行記録と会計の訂正履歴を確認してください':
      invoice.upfrontShortJpy?'前受金の残額を確認してください':
      invoice.differenceJpy?'残金の支払条件を確認してください':null
    const orderCosts=!changedDay&&costs&&clock?.recheckDay===balance?.recheckDay?costs():null
    const funds=payment?.bank&&finance?finance():null
    // The existing accountant's hint stays singular. Keep confirmed invoice
    // amounts when a PO cost or the independent closing cannot be verified.
    const follow=balance&&!next?
      !orderCosts?.lines.length||orderCosts.lines.some(line=>line.state!=='confirmed')?
        '発注ごとの原価と訂正履歴を確認してください':
      !funds?'入出金と締めの記録を確認してください':null
      :next
    return {state:payment?.bank?'read':'held',invoice,payment,next:follow,...restrictions,
      ...(balance?{orderCosts}:{}),
      ...(balance||evidence?.funding?{finance:funds}:{})} as const
  }catch{return blocked}
}
