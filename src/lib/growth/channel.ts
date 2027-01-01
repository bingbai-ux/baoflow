import { sameProduct, type ProductKey } from '../contracts/catalog'
import type { ApprovedOrder, OrderRef } from '../contracts/operations'
import type { ClientScope, PartnerScope, StaffScope } from '../contracts/work'
import { channels, sources, type Channel, type Source } from '../leads/lead'
import { stableRecord } from './archive'
import { assignedProjectFrom, CrmReadError, readCrmFields, type CrmTarget } from './crm'
import { readCrmAllocation } from './crm-referral'
import { canonicalId } from './lead'
import { projectOutcome, requireRecordedSale, type Outcome } from './outcome'

// Internal, current snapshots only. A C04 draft, cart or checkout intent is
// not an agreed line. A server adapter must supply the buyer and both orders.
type Purchase = Readonly<{ref:OrderRef; buyer:ClientScope; product:ProductKey; from:OrderRef|null}>
export type ChannelCase = Readonly<{
  target:CrmTarget; outcome:Outcome|null; purchase:Purchase|null; recipient:PartnerScope|null
  enquiryProduct?:ProductKey
}>
type Reader=Parameters<typeof readCrmFields>[0]
type Route={source:Source;channel:Channel}
const mismatch=()=>new CrmReadError('mismatch')
const matches=(a:OrderRef,b:OrderRef)=>a.clientId===b.clientId&&a.dealId===b.dealId&&
  a.agreementId===b.agreementId&&a.seq===b.seq

async function inspect(db:Reader,actor:StaffScope,target:CrmTarget){
  const {lead,dealId}=target
  const {source,observation}=await readCrmFields(db,actor,target)
  const {rows}=await db.query<Route>(`select l.source,ld.channel ${assignedProjectFrom}
    where l.id=$3 and l.version=$4 and d.client_id=$5 and d.contact_id=$6 limit 2`,
    [dealId,actor.actorId,lead.leadId,lead.version,lead.clientId,lead.contactId])
  if(rows.length!==1||!Object.hasOwn(sources,rows[0].source)||!Object.hasOwn(channels,rows[0].channel))
    throw mismatch()
  return {...rows[0],fields:source,result:observation.result}
}

function confirmedLine({purchase,outcome}:ChannelCase){
  if(!purchase||!outcome||!matches(purchase.ref,outcome.ref)||purchase.buyer.role!=='client'||
    !canonicalId(purchase.buyer.actorId)||purchase.buyer.clientId!==outcome.ref.clientId)return null
  return purchase
}

// One assigned company, one *current* row per project. Recompute after a
// return, never add the corrected amount to a previous sale. Acquisition is
// an explicit historical link, not the first visible row in a selected set.
export async function readChannelSeries(db:Reader,actor:StaffScope,asOf:string,acquisition:OrderRef|null,
  cases:readonly ChannelCase[],originals?:ReadonlyMap<string,ApprovedOrder>){
  if(typeof window!=='undefined'||actor.role!=='sales'||!cases.length)throw mismatch()
  const client=cases[0].target.lead.clientId
  const stamp=stableRecord([actor,acquisition,cases])
  const original=acquisition&&cases.find(c=>c.outcome&&matches(acquisition,c.outcome.ref))
  const first=original?.outcome
  if((acquisition&&(!first?.first||acquisition.clientId!==client))||
    cases.some(c=>c.target.lead.clientId!==client)||
    new Set(cases.map(c=>c.target.dealId)).size!==cases.length)throw mismatch()
  const agreements=new Set<string>()
  const evidence=new Set<string>()
  const previous=original&&confirmedLine(original)
  const records=[]
  const orders=[]
  const authorities=cases.map(row=>row.outcome?.referralAuthority)
  let acquired:Source='unknown',booked=0,self=0,recognized=0,unclassified=false
  for(const row of cases){
    const {target,outcome,recipient}=row
    const record=await inspect(db,actor,target)
    records.push(record)
    const {fields,result,source}=record
    if(!outcome){
      if(result!=='missing'||fields.agreementId!==null||row.purchase)throw mismatch()
      const item=row.enquiryProduct
      // A revision change on the same SKU is not evidence of a new SKU.
      const product=previous&&item?.sku?.trim()&&previous.product.sku?.trim()
        ? item.sku!==previous.product.sku?'different':sameProduct(previous.product,item)?'same':'unknown'
        : 'unknown'
      orders.push({state:'enquiry',product,channel:'unknown',bookedJpy:null,reward:'unknown'} as const)
      continue
    }
    requireRecordedSale(outcome,asOf)
    const {ref,state,referralReview:review}=outcome
    if(result==='missing'||result.wonOn!==outcome.wonOn||ref.dealId!==target.dealId||
       ref.agreementId!==fields.agreementId||ref.seq!==fields.seq||agreements.has(ref.agreementId)||
       (first&&row!==original&&(outcome.first||outcome.wonOn<first.wonOn)))throw mismatch()
    agreements.add(ref.agreementId)
    // Validate the signed order and booked net sale independently of a
    // disputed fee. Never infer a zero fee from this sales-only projection.
    const approved=originals?.get(target.dealId)
    if(originals&&!approved)throw mismatch()
    const {bookedJpy}=projectOutcome(target.lead,{...outcome,allocations:[],
      referralReview:undefined,referralAuthority:undefined},approved)
    if(row===original&&state==='recognized'&&source!=='repeat'&&source!=='other')acquired=source
    let channel=record.channel
    if(channel==='self'){
      const current=confirmedLine(row)
      if(!current?.from||!previous||!first||row===original||first.state!=='recognized'||
         !matches(current.from,previous.ref)||current.buyer.actorId!==previous.buyer.actorId||
         !sameProduct(current.product,previous.product))channel='unknown'
    }
    let reward:'unknown'|'candidate'|'cancelled'=state==='cancelled'?'cancelled':'unknown'
    if(bookedJpy!==null){
      booked+=bookedJpy
      recognized++
      if(channel==='self')self+=bookedJpy
      if(channel==='unknown')unclassified=true
      if(!Number.isSafeInteger(booked))throw mismatch()
      if(recipient&&review?.kind==='allocated'&&review.returnedNetJpy===outcome.returnedNetJpy&&
        await readCrmAllocation(db,actor,target.dealId,()=>({recipient,facts:outcome,original:approved}))){
        for(const key of [review.evidenceId,review.entries[0].confirmationId]){
          if(evidence.has(key))throw mismatch()
          evidence.add(key)
        }
        reward='candidate'
      }
    }
    orders.push({state,channel,bookedJpy,reward})
  }
  // Detect transfer, permission withdrawal, agreement or route edits while
  // processing the rest of the series. No identifiers or partner data leave.
  for(const [i,row] of cases.entries()){
    if(stableRecord(records[i])!==stableRecord(await inspect(db,actor,row.target)))throw mismatch()
  }
  if(stamp!==stableRecord([actor,acquisition,cases]))throw mismatch()
  for(const [i,row] of cases.entries()){
    const authority=authorities[i]
    if(orders[i].reward==='candidate'&&(!authority||authority!==row.outcome?.referralAuthority||
        !authority.confirms(row.outcome.referralReview)))throw mismatch()
  }
  return {acquired,orders,recognized,bookedJpy:recognized?booked:null,
    selfJpy:recognized&&!unclassified?self:null,canPay:false} as const
}
