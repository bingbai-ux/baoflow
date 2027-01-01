import {handoffId} from '../handoffs/load'
import {dateInJapan} from '../leads/lead'
import {documentPointer} from '../portal/document-list'
import {documentReview} from '../portal/document-review'
import {validQuantity} from '../process/offer-format'
import {stableStamp} from './checkout'
import {viewedInvoiceLine} from './delivered-source'
import {readCustomerInstalments,type InvoiceInstalmentRecords,type ViewedInvoice} from './instalments'

type Reader=InvoiceInstalmentRecords
type Publication='contract'|'buyerTerms'
type Row<K extends Publication|'link'>=NonNullable<Awaited<ReturnType<Reader[K]>>>['record']
type Current<T>=Readonly<{complete:true;rows:readonly T[];invalidated:AbortSignal}>
type Assignment=Row<'link'> & Readonly<{
  // Retained with this invoice assignment, independently of today's lender
  // response. The invoice issuer and lender need not be the same company.
  issuers:Readonly<Pick<Row<'contract'>,'source'|'lenderId'> & {
    assignedId:string;contract:string;buyerTerms:string
  }>
}>
type Published<K extends Publication>=Row<K> & Readonly<{publisherId:string}>

// Server-only owners. Each returns its complete current set for this buyer,
// including withdrawals. Retire the signal on any change, including undo.
// No provider receives the expected issuer, prior tag or requested edition.
export interface PortalInstalmentSources extends Pick<Reader,'balance'|'current'|'nowMs'> {
  assignment(...args:Parameters<Reader['link']>):Promise<Current<Assignment>|null>
  contract(...args:Parameters<Reader['contract']>):Promise<Current<Published<'contract'>>|null>
  buyerTerms(...args:Parameters<Reader['buyerTerms']>):Promise<Current<Published<'buyerTerms'>>|null>
}

type BalanceRecord=Extract<Awaited<ReturnType<Reader['balance']>>,{state:'read'}>
export interface IssuedInstalmentSources extends Omit<PortalInstalmentSources,'balance'> {
  balance(...args:Parameters<Reader['balance']>):Promise<Readonly<{
    record:BalanceRecord;balanceRevision:number;invalidated:AbortSignal
  }>|null>
}
type Database=Parameters<typeof readCustomerInstalments>[0]

const held={state:'held',canPay:false} as const
const changed={state:'changed',canPay:false} as const
const named=(s:string)=>typeof s==='string'&&!!s&&s===s.trim()

// Only the case and an optional previous comparison tag come from the page.
// The unversioned balance can support an isolated comparison only. Official
// publications need the invoice owner's dated, revocable balance below.
export function readPortalInstalments(db:Database,dealId:string,source:PortalInstalmentSources|null,displayed?:string){
  return readAssigned(db,dealId,{issued:false,source},displayed)
}

export function readIssuedInstalments(db:Database,dealId:string,records:IssuedInstalmentSources|null,displayed?:string){
  return readAssigned(db,dealId,{issued:true,source:records},displayed)
}

const row=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)
const id=(v:unknown):v is string=>typeof v==='string'&&handoffId.test(v)

function viewedInvoice(packetId:string,context:unknown):ViewedInvoice|null{
  if(!id(packetId)||!row(context)||!row(context.snapshot)||context.paid_in_full!==false)return null
  const view=documentReview(packetId,context)
  if(view?.kind!=='current'||view.decision!==null||view.confirmed!=='0'||view.reports.length||
    view.paymentTotals?.gross_jpy!=='0'||view.paymentTotals.refund_jpy!=='0')return null
  const {type,number,due_date}=view.snapshot
  const {deal_id,client_id,document_id}=context.snapshot
  if(type!=='invoice'||!due_date||!id(document_id))return null
  const invoice={invoiceId:packetId.toLowerCase(),documentId:document_id,
    number,dueOn:due_date,line:viewedInvoiceLine(context.snapshot)}
  // #9 agreement snapshots omit these two header columns. Other
  // templates may supply a pair as additional constraints only.
  if(!('deal_id' in context.snapshot||'client_id' in context.snapshot))return invoice
  return id(deal_id)&&id(client_id)?{...invoice,clientId:client_id,dealId:deal_id}:null
}

// Both portal routes re-read the payment record on this buyer's session.
// A document opened before a report or refund cannot certify today's balance.
// Never forward bank details or payment references to a publisher.
function paymentReader(db:Database,invoiceId:string){
  return async()=>{
    const {data,error}=await db.rpc('client_finance_context',{p_packet_id:invoiceId,p_token:null})
    return error?null:viewedInvoice(invoiceId,data)
  }
}

export async function readInvoiceInstalments(db:Database,packetId:string,context:unknown,
  records:IssuedInstalmentSources|null,displayed?:string){
  if(typeof window!=='undefined'||!records)return held
  try{
    const viewed=viewedInvoice(packetId,context)
    if(!viewed)return held
    const {invoiceId}=viewed
    const result=await readAssigned(db,{invoiceId},{issued:true,source:records,
      viewed:{...viewed,read:paymentReader(db,invoiceId)}},displayed)
    if(result.state==='read'&&stableStamp([viewedInvoice(packetId,context)])!==stableStamp([viewed]))return held
    return result
  }catch{return held}
}

// The case stage can still be 'invoice' after a partial payment, refund
// or rejected report. Never use that label as proof of a clean balance.
// No document token, browser totals or lender terms come from the pointer.
export async function readPaymentInstalments(db:Database,dealId:string,document:unknown,
  records:IssuedInstalmentSources|null,displayed?:string){
  if(typeof window!=='undefined'||!records||!id(dealId))return held
  try{
    const packet=documentPointer(document,dealId)
    if(packet?.stage!=='invoice')return held
    const invoiceId=packet.id
    return await readAssigned(db,dealId,{issued:true,source:records,viewed:{
      invoiceId,dealId,read:paymentReader(db,invoiceId),
    }},displayed)
  }catch{return held}
}

async function readAssigned(db:Database,target:Parameters<typeof readCustomerInstalments>[1],
  binding:{issued:false;source:PortalInstalmentSources|null}|{issued:true;source:IssuedInstalmentSources|null;viewed?:Parameters<typeof readCustomerInstalments>[4]},displayed?:string){
  const {issued,source}=binding
  const viewed=issued?binding.viewed:undefined
  if(typeof window!=='undefined'||!source||'offer' in source)return held
  const checks:(()=>boolean)[]=[]
  let issuers:Assignment['issuers']|undefined
  let expectedRevision:number|undefined
  function one<T>(page:Current<T>|null){
    if(!page||page.complete!==true||!Array.isArray(page.rows)||page.rows.length!==1)return null
    const {invalidated}=page
    if(!(invalidated instanceof AbortSignal)||invalidated.aborted)return null
    const record:T=structuredClone(page.rows[0])
    const stamp=stableStamp([record])
    checks.push(()=>page.invalidated===invalidated&&!invalidated.aborted&&page.complete===true&&
      page.rows.length===1&&stableStamp([page.rows[0]])===stamp)
    return {record,invalidated}
  }
  function published<K extends Publication>(kind:K,page:Current<Published<K>>|null){
    const entry=one(page)
    if(!entry||!issuers)return null
    const {source,lenderId,publisherId}=entry.record
    return source===issuers.source&&lenderId===issuers.lenderId&&publisherId===issuers[kind]?entry:null
  }
  try{
    const day=dateInJapan()
    const reader:Reader={
      async link(owner,id){
        const entry=one(await source.assignment(owner,id))
        if(!entry)return null
        const pins=entry.record.issuers
        if(!pins||(viewed&&pins.source!=='record')||(!issued&&pins.source==='record')||
           !['record','synthetic'].includes(pins.source)||
           ![pins.assignedId,pins.lenderId,pins.contract,pins.buyerTerms].every(named)||
           (issuers&&stableStamp([issuers])!==stableStamp([pins])))return null
        if(issued){
          const revision=entry.record.balanceRevision
          if(!validQuantity(revision)||(expectedRevision!==undefined&&revision!==expectedRevision))return null
          expectedRevision=revision
        }
        issuers=pins
        return entry
      },
      async balance(owner,id){
        if(!issuers)return held
        if(!issued){
          const balance=await source.balance(owner,id)
          return balance.state==='read'&&balance.assignedId===issuers.assignedId?balance:held
        }
        // Finance independently selects the current edition. Keep both reads
        // live through the final buyer check, even if the amount never changes.
        const issue=await source.balance(owner,id)
        if(!issue||expectedRevision===undefined||issue.balanceRevision!==expectedRevision||
           issue.record.state!=='read'||issue.record.assignedId!==issuers.assignedId)return held
        const {invalidated,balanceRevision}=issue
        if(!(invalidated instanceof AbortSignal)||invalidated.aborted)return held
        const record=structuredClone(issue.record)
        const stamp=stableStamp([record])
        checks.push(()=>issue.invalidated===invalidated&&!invalidated.aborted&&
          issue.balanceRevision===balanceRevision&&stableStamp([issue.record])===stamp)
        return record
      },
      current:ref=>source.current(ref),
      contract:async lookup=>published('contract',await source.contract(lookup)),
      buyerTerms:async lookup=>published('buyerTerms',await source.buyerTerms(lookup)),
      nowMs(){
        const now=source.nowMs()
        // Finance checks its database day within each balance read. Keep
        // both reads and the lender clock on that same Japanese day through
        // the final buyer check. An invalid clock withholds the comparison.
        if(issuers?.source==='record'&&(dateInJapan()!==day||dateInJapan(new Date(now))!==day))return NaN
        return now
      },
    }
    const result=await readCustomerInstalments(db,target,reader,displayed,viewed)
    if(result.state==='read'&&!checks.every(valid=>valid()))return displayed===undefined?held:changed
    return result
  }catch{return held}
}
