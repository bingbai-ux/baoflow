import type { SupabaseClient } from '@supabase/supabase-js'
import { requireAgreement, type OrderRef } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import { usdUnits } from '../factory-workflow/types'
import { matchedVersions } from './accounting'
import type { CashPosting } from './cash-position'
import { amount, check, id, instantNs, isoDay, matches, stableSnapshot } from './check'
import type { FundingSelection } from './customer-receipts'
import { beginReceiptCheck } from './factory-receipts'
import { checkedSettlementDecision, type SettlementRecord, type VerifiedPayout } from './settlement'
import { reconcileTransfer, type CheckedPayable, type PayoutReceipt, type PriorAttempt,
  type TransferFact, type TreasuryPolicy } from './treasury'

type Key=OrderRef & Readonly<{actorId:string;companyId:string;orderId:string;supplierId:string;termsId:string}>
type Versioned={key:Key;invalidated:AbortSignal}
type File=Versioned & Readonly<{
  // Complete set for this debt, including uncertain attempts. Do not select
  // a convenient result if several references claim the same original.
  requests:readonly string[];record:SettlementRecord;policy:TreasuryPolicy;payables:readonly CheckedPayable[]
  prior:readonly PriorAttempt[];invoiceDigest:string;accountRevision:number;reportId:string|null
}>
type Destination=Versioned & Readonly<{accountId:string;revision:number;factoryUpdatedAt:string;independentlyVerified:boolean}>
type AppointmentRef=Readonly<{approvalId:string;appointmentId:string;appointmentRevision:number}>
type Edition=Readonly<{decisionId:string;decisionRevision:number}>
// Read the retained authorizations independently of the invoice file. The
// review keys cover the invoice and quote, not the account revision or
// the daily allowance. Those must be the values captured at the decision.
type Decision=Versioned & Pick<SettlementRecord,'approvals'|'operatorId'> & Readonly<{
  requestId:string;asOf:string;status:'approved'|'pending'|'withdrawn';termsVersion:number
  accountRevision:number;factoryUpdatedAt:string;policy:TreasuryPolicy
  // Legacy payment records carry no appointment links.
  edition?:Edition & Readonly<{appointments:readonly AppointmentRef[]}>
}>
// Independently retained direct appointments and withdrawals for this
// decision, complete through checkedMs. Replace the signal on ANY correction,
// including withdrawal followed by reinstatement. No delegate resolution.
type Authority=Versioned & Edition & Readonly<{
  requestId:string;asOf:string;checkedMs:number;complete:true;operator:StaffScope
  termsVersion:number;accountRevision:number;policyRevision:number
  appointments:readonly (AppointmentRef & Readonly<{
    actor:StaffScope;kind:'supplier-settlement';direct:boolean
    fromMs:number;untilMs:number;withdrawnMs:number|null
  }>)[]
}>
type Observation=Versioned & Readonly<{
  current:TransferFact|null;notices:readonly TransferFact[];previous:VerifiedPayout|null;receipt:PayoutReceipt|null
}>
type Bank=Versioned & Readonly<{officeId:string;debit:CashPosting}>
// Trusted readers only. No send, retry, approval, account edit or journal API.
export interface PurchaseSettlementReader{
  file(key:Key):Promise<File|null>
  destination(key:Key):Promise<Destination|null>
  decision?(key:Key,requestId:string,asOf:string):Promise<Decision|null>
  authority?(key:Key,requestId:string,asOf:string):Promise<Authority|null>
  lookup(key:Key,requestId:string):Promise<Observation|null>
  bank(key:Key,requestId:string):Promise<Bank|null>
}

type Check=Awaited<ReturnType<typeof beginReceiptCheck>>
type Purchase=ReturnType<Check['binding']>['orders'][number]
const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)
const blocked={canPay:false,canRetry:false,canPost:false} as const
const reason='担当・発注・仕入請求と支払条件の版を確認してください'

// Compare only version metadata. The supplier update timestamp is not by
// itself proof of the destination. Never read bank_snapshot.data or a bank reference.
async function version(db:SupabaseClient,key:Key){
  const [terms,factory]=await Promise.all([
    db.from('factory_final_terms').select('id,order_id,version,upfront_usd::text,factory:bank_snapshot->>factory_id,'+
      'source:bank_snapshot->>source,stamp:bank_snapshot->>updated_at').eq('id',key.termsId)
      .eq('order_id',key.orderId).single<{id:string;order_id:string;version:number;upfront_usd:string;
        factory:string;source:string;stamp:string}>(),
    db.from('factories').select('id,updated_at').eq('id',key.supplierId).single(),
  ])
  const t=terms.data,f=factory.data
  check(!terms.error&&!factory.error&&t?.id===key.termsId&&t.order_id===key.orderId&&
    t.factory===key.supplierId&&t.source==='factories.bank_info'&&f?.id===key.supplierId&&
    amount(t.version,1)&&instantNs(t.stamp)===instantNs(f.updated_at),reason)
  return {version:t.version,stamp:t.stamp,upfront:t.upfront_usd}
}

// A provider receipt must designate the #9 acknowledgment itself. Never
// identify a transfer by supplier, amount or the ordering of two same-day rows.
async function accepted(db:SupabaseClient,key:Key,file:File,proof:PayoutReceipt){
  const {intent}=file.record
  check(id(file.reportId),reason)
  const [sent,received]=await Promise.all([
    db.from('factory_transfer_reports').select('id,order_id,terms_id,amount_usd::text,sent_on')
      .eq('id',file.reportId).eq('order_id',key.orderId).single(),
    db.from('factory_bank_acknowledgments').select('id,order_id,report_id,amount_usd::text,received_on')
      .eq('id',proof.recipientReceiptId).eq('order_id',key.orderId).single(),
  ])
  const r=sent.data,p=received.data
  const expected=BigInt(intent.destination.minor)*BigInt(100)
  check(!sent.error&&!received.error&&r?.id===file.reportId&&r.order_id===key.orderId&&r.terms_id===key.termsId&&
    p?.id===proof.recipientReceiptId&&p.order_id===key.orderId&&p.report_id===r.id&&
    isoDay(r.sent_on)&&r.sent_on>=intent.approvedOn&&r.sent_on<=p.received_on&&p.received_on===proof.receivedOn&&
    usdUnits(r.amount_usd)===expected&&usdUnits(p.amount_usd)===expected,reason)
  return {sent:r,received:p}
}

function historical(file:File,account:Destination,order:Purchase,source:Awaited<ReturnType<typeof version>>,
  decision:Decision,asOf:string){
  const {record,policy,payables,prior,key}=file
  const {bill,quote,intent}=record
  const item=payables[0]
  check(file.requests.length===1&&file.requests[0]===intent.requestId&&id(record.operatorId)&&
    bill.companyId===key.companyId&&bill.supplierId===key.supplierId&&bill.digest===file.invoiceDigest&&
    policy.revision===record.policyRevision&&intent.approvedOn<=asOf&&bill.total.currency==='USD'&&
    amount(file.accountRevision,1)&&file.accountRevision===account.revision&&account.independentlyVerified===true&&
    account.accountId===bill.accountId&&payables.length===1&&item.termsId===key.termsId&&
    item.payable.dealId===key.dealId&&item.payable.orderId===key.orderId&&
    item.unit===order.unit&&item.units===order.units&&item.match.kind!=='freight',reason)
  const sorted=(items:SettlementRecord['approvals'])=>[...items].sort((a,b)=>a.approvalId.localeCompare(b.approvalId))
  check(decision.asOf===asOf&&decision.status==='approved'&&decision.requestId===intent.requestId&&
    decision.operatorId===record.operatorId&&decision.accountRevision===account.revision&&
    decision.termsVersion===source.version&&instantNs(decision.factoryUpdatedAt)===instantNs(source.stamp)&&
    same(decision.policy,policy)&&same(sorted(decision.approvals),sorted(record.approvals)),reason)
  const total=BigInt(bill.total.minor)*BigInt(100)
  check(total===usdUnits(item.match.kind==='deposit'?source.upfront:order.agreedUsd),reason)
  // Same historic verification as CashPositionReader: compare a retained
  // decision, including MFA and ceilings at approval. Never return an intent.
  const verified=checkedSettlementDecision({role:'admin',actorId:key.actorId},
    {bill,quote,payables,requestId:intent.requestId},record.order,decision.policy,decision.approvals,prior)
  check(same(intent,verified.intent),reason)
  return {invoiceVersion:bill.version,accountRevision:account.revision,policyRevision:record.policyRevision,
    approvals:new Set(record.approvals.map(a=>a.actor.actorId)).size,requiredApprovals:verified.required,
    approvedOn:intent.approvedOn,outlayJpy:intent.outlayJpy,maxOutlayJpy:policy.maxOutlayJpy}
}

// Compare rights separately from the historical bank and recipient facts.
// Even a match describes only these original signers at the source's cutoff.
// It says nothing about authorization to initiate another payment.
const unknownAuthority=Object.freeze({atDecision:'held',asOf:'held'} as const)
async function inspectAuthority(reader:PurchaseSettlementReader,decision:Decision){
  const {key,requestId,asOf,edition,policy,approvals}=decision
  try{
    const read=reader.authority
    if(!edition||!read)return null
    const row=await read.call(reader,{...key},requestId,asOf)
    check(row&&same(row.key,key)&&row.requestId===requestId&&row.asOf===asOf&&row.complete===true&&
      id(edition.decisionId)&&amount(edition.decisionRevision,1)&&row.decisionId===edition.decisionId&&
      row.decisionRevision===edition.decisionRevision&&row.policyRevision===policy.revision&&
      row.accountRevision===decision.accountRevision&&row.termsVersion===decision.termsVersion&&
      row.operator.role==='admin'&&row.operator.actorId===decision.operatorId&&
      amount(row.checkedMs,policy.nowMs)&&new Date(row.checkedMs).toLocaleDateString('sv-SE',{timeZone:'Asia/Tokyo'})===asOf,
      reason)
    const {invalidated,checkedMs,appointments}=row
    const stamp=stableSnapshot(row)
    const expected=new Map(edition.appointments.map(a=>[a.approvalId,a]))
    check(invalidated instanceof AbortSignal&&!invalidated.aborted&&Array.isArray(appointments)&&
      expected.size===approvals.length&&edition.appointments.length===approvals.length&&
      appointments.length===approvals.length,reason)
    const ids=new Set<string>()
    let withdrawn=false,expired=false
    for(const a of appointments){
      const link=expected.get(a.approvalId)
      const signer=approvals.find(s=>s.approvalId===a.approvalId)
      check(link&&signer&&expected.delete(a.approvalId)&&id(a.appointmentId)&&!ids.has(a.appointmentId)&&
        a.appointmentId===link.appointmentId&&amount(a.appointmentRevision,1)&&a.appointmentRevision===link.appointmentRevision&&
        a.kind==='supplier-settlement'&&a.direct===true&&same(a.actor,signer.actor)&&
        amount(a.fromMs)&&a.fromMs<=signer.approvedMs&&amount(a.untilMs,policy.nowMs+1)&&
        (a.withdrawnMs===null||amount(a.withdrawnMs,policy.nowMs+1)&&a.withdrawnMs<=checkedMs),reason)
      ids.add(a.appointmentId)
      withdrawn ||= a.withdrawnMs!==null
      expired ||= a.untilMs<=checkedMs
    }
    const matched={atDecision:'matched',asOf:withdrawn?'withdrawn':expired?'expired':'matched'} as const
    return ()=>{
      try{
        return reader.authority===read&&row.invalidated===invalidated&&!invalidated.aborted&&stableSnapshot(row)===stamp?
          matched:unknownAuthority
      }catch{return unknownAuthority}
    }
  }catch{return null}
}

function books(file:File,bank:Bank,proof:PayoutReceipt|null,fact:TransferFact,asOf:string){
  const {key,record:{intent,quote,bill}}=file
  const p=bank.debit
  requireAgreement(file.record.order,p,'record')
  check(p.companyId===key.companyId&&p.fundingId===intent.fundingId&&p.currency==='JPY'&&
    p.state==='confirmed'&&id(p.statementId)&&p.requestId===intent.requestId&&
    p.providerId===fact.reference&&p.version===fact.revision&&p.day&&isoDay(p.day)&&p.day>=intent.approvedOn&&
    p.day<=asOf&&p.changeJpy===-intent.debitJpy&&(!proof||p.statementId===proof.statementId),reason)
  const result={debitedOn:p.day,debitedJpy:-p.changeJpy}
  if(!proof||!p.book)return {...result,corrections:null}
  // An unavailable or closed journal cannot erase an independently checked bank debit.
  try{
    const {source:s,mapping,entries,prior}=p.book
    check(s.companyId===key.companyId&&s.dealId===key.dealId&&s.kind==='supplier-settlement'&&
      s.partyId===key.supplierId&&s.originalId===bill.originalId&&s.bankReference===p.statementId&&
      s.sourceId===intent.requestId&&matches(s.amount,bill.total)&&s.settledJpy===quote.principalJpy&&
      s.feeJpy===proof.bankDebitJpy-quote.principalJpy&&mapping.officeId===bank.officeId,reason)
    const versions=matchedVersions({role:'admin',actorId:key.actorId},s,mapping,entries,prior,asOf)
    return {...result,corrections:versions&&entries?.every(e=>e.bankReference===p.statementId)?versions.length-1:null}
  }catch{return {...result,corrections:null}}
}

type ByOrder=(orderId:string)=>PurchaseSettlementReader|null
type Invoice=OrderRef & Pick<Key,'actorId'|'companyId'> & ReturnType<Check['binding']>['invoiceKey']

// The same assigned agreement and offer cover all orders. Keep the external
// invalidation signals live until the final #9 read, including later orders.
async function purchases(db:SupabaseClient,dealId:string,asOf:string,byOrder:ByOrder,only?:string,invoice?:Invoice){
  check(typeof window==='undefined'&&id(dealId)&&isoDay(asOf),reason)
  const start=await beginReceiptCheck(db,dealId,asOf,null,true,null,true)
  const binding=start.binding([])
  // A collection-side read must still belong to this administrator and
  // issued invoice before even resolving a supplier's private records.
  if(invoice)check(same(invoice,{...binding.ref,...binding.invoiceKey,
    actorId:binding.actorId,companyId:binding.companyId}),reason)
  const rows=binding.orders.filter(o=>only===undefined||o.orderId===only)
  check(binding.role==='admin'&&rows.length&&new Set(rows.map(o=>o.orderId)).size===rows.length,reason)
  let offer:Awaited<ReturnType<typeof binding.offer>>|undefined
  const checks=[]
  for(const purchase of rows){
    const {supplierId,termsId,orderId}=purchase
    const reader=byOrder(orderId)
    const key:Key=Object.freeze({...binding.ref,actorId:binding.actorId,companyId:binding.companyId,
      supplierId,termsId,orderId})
    const guards:AbortSignal[]=[]
    function active<T extends Versioned>(item:T|null):T{
      check(item&&same(item.key,key)&&item.invalidated instanceof AbortSignal&&!item.invalidated.aborted,reason)
      const {invalidated,...data}=item
      guards.push(invalidated)
      return {...structuredClone(data),invalidated} as T
    }
    let next='仕入請求の原本と同じ債務の受付履歴を確認してください'
    let review=null
    const inspect=async()=>{
      if(!reader)return null
      const file=active(await reader.file(key))
      const {record}=file
      const {intent,order}=record
      requireAgreement(order,binding.ref,'record')
      offer??=await binding.offer()
      const price=offer
      const i=order.invoice,t=i.payment_conditions
      check(order.offerId===price.offerId&&order.round===price.round&&i.total_jpy===binding.totalJpy&&
        i.subtotal_jpy===binding.subtotalJpy&&i.tax_rate===binding.taxRate&&i.tax_jpy===binding.taxJpy&&
        t.mode===binding.terms.mode&&t.balance_due===binding.terms.balance_due&&
        t.upfront_jpy===binding.terms.upfront_jpy&&t.shipment_required_jpy===binding.terms.shipment_required_jpy,reason)
      next='登録先の変更と独立した確認記録を照合してください'
      const account=active(await reader.destination(key))
      const source=await version(db,key)
      check(instantNs(source.stamp)===instantNs(account.factoryUpdatedAt)&&
        instantNs(source.stamp)<=BigInt(file.policy.nowMs)*BigInt(1_000_000),reason)
      next='債務明細、保存済みの承認と当時の上限を確認してください'
      check(reader.decision,reason)
      const decision=active(await reader.decision(key,intent.requestId,asOf))
      const audit=historical(file,account,purchase,source,decision,asOf)
      const authority=await inspectAuthority(reader,decision)
      next='再送せず、同じ受付番号で送金結果を照会してください'
      const outcome=active(await reader.lookup(key,intent.requestId))
      const {current,notices,previous,receipt}=outcome
      check(previous===null||previous?.fact&&previous.receipt!==undefined,reason)
      const state=reconcileTransfer(intent,{kind:intent.kind,current:()=>current},notices,receipt,previous?.fact)
      check(!previous?.receipt||same(previous.receipt,receipt),reason)
      let bank=null,receivedOn=null
      if((state==='reconciled'||state==='awaiting-receipt')&&current){
        let confirmation=null
        if(receipt){
          next='同じ発注の送金報告と工場の受取記録を照合してください'
          check(receipt.receivedOn<=asOf,reason)
          confirmation=await accepted(db,key,file,receipt)
          receivedOn=receipt.receivedOn
        }
        next='自社の出金明細、会計の締めと訂正履歴を照合してください'
        try{
          const entry=await reader.bank(key,intent.requestId)
          if(entry)bank=books(file,active(entry),receipt,current,asOf)
        }catch{bank=null}
        if(receipt)check(same(confirmation,await accepted(db,key,file,receipt)),reason)
        if(!receipt)next='工場の受取記録を確認してください'
        else if(bank)next='会計の締めと訂正履歴を照合してください'
      }
      return {source,authority,review:{...audit,termsVersion:source.version,state,bank,receivedOn}}
    }
    try{review=await inspect()}catch{review=null}
    checks.push({key,guards,review,next})
  }
  // A later order may have been read while the first supplier's registered
  // account changed. Compare the version metadata only after the entire pass.
  for(const row of checks){
    if(!row.review)continue
    try{check(same(row.review.source,await version(db,row.key)),reason)}
    catch{row.review=null;row.next=reason}
  }
  const orders=new Map((await start.finish(offer?.snapshot)).map(o=>[o.orderId,o]))
  const results=checks.map(({key,guards,review:checked,next})=>{
    const order=orders.get(key.orderId)
    let review=checked?.review??null
    check(order?.schedule&&(!review||review.termsVersion===order.schedule.version),reason)
    if(guards.some(s=>s.aborted)){review=null;next=reason}
    const purchase={termsVersion:order.schedule.version,agreedUsd:order.agreedUsd,
      reportedUsd:order.reportedUsd,receivedUsd:order.receivedUsd}
    const authority=review&&checked?.authority?checked.authority():unknownAuthority
    const matched=review?.bank?.corrections!=null
    return {orderId:key.orderId,result:{state:matched?'read':'held',purchase,review,authority,next:matched?null:next,...blocked}} as const
  })
  // Keep the links and live sources private, outside the payment view.
  const observed=checks.flatMap(row=>row.guards)
  return {results,basis:()=>({ref:binding.ref,actorId:binding.actorId,companyId:binding.companyId,
    invoiceRevision:binding.invoiceKey.agreementRevision,purchases:start.purchaseLines(),
    invalidated:AbortSignal.any(observed)})}
}

// Server-side input to the whole-case accounting check. No caller-selected
// subset, customer amount allocation or assertion about combined journals.
export async function readPurchaseSettlements(db:SupabaseClient,dealId:string,asOf:string,byOrder:ByOrder){
  return (await purchases(db,dealId,asOf,byOrder)).results
}

export async function readPurchaseCase(db:SupabaseClient,dealId:string,asOf:string,byOrder:ByOrder,invoice?:Invoice){
  return purchases(db,dealId,asOf,byOrder,undefined,invoice)
}

export async function readPurchaseSettlement(db:SupabaseClient,target:FundingSelection,asOf:string,
  reader:PurchaseSettlementReader|null){
  const unavailable={state:'held',purchase:null,review:null,authority:unknownAuthority,next:reason,...blocked} as const
  try{
    const selected={...target}
    check(id(selected.order)&&Object.keys(selected).length===2,reason)
    const [row]=(await purchases(db,selected.id,asOf,()=>reader,selected.order)).results
    check(same(selected,target),reason)
    return row.result
  }catch{return unavailable}
}
