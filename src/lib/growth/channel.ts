import { sameProduct, type ProductKey } from '../contracts/catalog'
import type { ApprovedOrder, OrderRef } from '../contracts/operations'
import type { CostOrder } from '../contracts/order-cost'
import type { ClientScope, LeadRef, PartnerScope, StaffScope } from '../contracts/work'
import { channels, sources, type Channel, type Source } from '../leads/lead'
import type { InvoiceLine } from '../process/invoice-format'
import { validQuantity } from '../process/offer-format'
import { isQuantityUnit } from '../process/package-spec'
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
  enquiryProduct?:ProductKey;edition?:Readonly<{invoiceRevision:string}>|null
}>
type Reader=Parameters<typeof readCrmFields>[0]
type Route={source:Source;channel:Channel;confirmed?:boolean}
const mismatch=()=>new CrmReadError('mismatch')
const matches=(a:OrderRef,b:OrderRef)=>a.clientId===b.clientId&&a.dealId===b.dealId&&
  a.agreementId===b.agreementId&&a.seq===b.seq

type IssuedPurchase=Purchase & Readonly<{
  invoiceRevision:string;invalidated:AbortSignal
  line:Readonly<Required<Pick<InvoiceLine,'quote_id'|'price_revision'|'spec_revision'|'quantity'|'quantity_unit'|'unit_jpy'|'net_jpy'>>>
}>
export type ChannelReorder=Readonly<{initial:IssuedPurchase;repeat:IssuedPurchase}>
export type ConfirmedReorder=(query:Readonly<{
  viewer:StaffScope;owner:StaffScope;lead:LeadRef;requestId:string;dealId:string;evidenceVersion:number
}>)=>Promise<ChannelReorder|null>
export type ChannelHistory<C extends ChannelCase>=Readonly<{
  acquisition:OrderRef|null;cases:readonly C[];invalidated:AbortSignal
  reorder?:ChannelReorder|null
}>
const issued=new WeakMap<Purchase,{order:Omit<IssuedPurchase,'invalidated'>;live:AbortSignal}>()

// Call the buyer's issuer only after the desk has established the assigned
// CRM target. Neither the viewer nor the issuer receives the other's ledger.
// Every reread obtains its own pair; openChannelHistory retains both signals.
export function connectConfirmedReorder(source:{confirmedReorder?:ConfirmedReorder}){
  const read=source.confirmedReorder
  const current=()=>source.confirmedReorder===read
  return {current,async attach<C extends ChannelCase>(history:ChannelHistory<C>|null,
    viewer:StaffScope,owner:StaffScope,target:CrmTarget):Promise<ChannelHistory<C>|null>{
    if(!history||!current())return null
    if(read===undefined)return history
    const {lead:{leadId,clientId,contactId,version},requestId,dealId,evidenceVersion}=target
    const {invalidated,cases}=history
    if(typeof window!=='undefined'||'reorder' in history||owner.role!=='sales'||
      !(invalidated instanceof AbortSignal)||invalidated.aborted||
      !(viewer.role==='sales'?viewer.actorId===owner.actorId:viewer.role==='admin'&&viewer.actorId!==owner.actorId)||
      cases.some(row=>row.target.lead.clientId!==clientId||row.purchase&&issued.has(row.purchase))||
      !cases.some(row=>stableRecord(row.target)===stableRecord(target)))return null
    // A withdrawn booking is still visible on the sales ledger. It can no
    // longer justify opening the buyer's records for a repeat attribution.
    const {acquisition}=history
    if(!acquisition||!cases.some(({outcome:o})=>o?.first&&o.state==='recognized'&&matches(o.ref,acquisition))||
      !cases.some(({outcome:o})=>o?.first===false&&o.state==='recognized'))return {...history,reorder:null}
    const stamp=stableRecord(history)
    const reorder=await read({
      viewer:{role:viewer.role,actorId:viewer.actorId},owner:{role:owner.role,actorId:owner.actorId},
      lead:{leadId,clientId,contactId,version},requestId,dealId,evidenceVersion,
    })
    if(!current()||invalidated.aborted||history.invalidated!==invalidated||
      'reorder' in history||stableRecord(history)!==stamp)return null
    return {...history,reorder}
  }}
}

// Bind the independently verified buyer orders to this history read only.
// Both desks reload history and keep its signal through the last confirmation.
// An unbound purchase claim (including a checkout receipt) proves no repeat.
export function bindChannelReorder<C extends ChannelCase>(history:ChannelHistory<C>,pair:ChannelReorder|null){
  if(typeof window!=='undefined'||Object.hasOwn(history,'reorder')&&history.reorder!==pair||
    history.cases.some(row=>row.purchase&&issued.has(row.purchase)))throw mismatch()
  if(pair===null)return history
  const {initial,repeat}=pair
  if(!history.acquisition||!matches(initial.ref,history.acquisition)||initial.from!==null||
    !repeat.from||!matches(repeat.from,initial.ref)||repeat.ref.dealId===initial.ref.dealId||
    repeat.ref.clientId!==initial.ref.clientId||initial.buyer.role!=='client'||repeat.buyer.role!=='client'||
    initial.buyer.clientId!==initial.ref.clientId||repeat.buyer.clientId!==repeat.ref.clientId||
    initial.buyer.actorId!==repeat.buyer.actorId||!canonicalId(initial.buyer.actorId)||
    !sameProduct(initial.product,repeat.product)||initial.line.quote_id===repeat.line.quote_id||
    ![initial,repeat].every(order=>history.cases.some(row=>row.target.dealId===order.ref.dealId)))throw mismatch()
  const invalidated=AbortSignal.any([history.invalidated,initial.invalidated,repeat.invalidated])
  if(invalidated.aborted)throw mismatch()
  const cases=history.cases.map(row=>{
    const order=row.target.dealId===initial.ref.dealId?initial:row.target.dealId===repeat.ref.dealId?repeat:null
    if(!order)return row
    const {ref,buyer,product,from,line,invoiceRevision}=order
    const claim=row.purchase
    if(!row.outcome||!matches(row.outcome.ref,ref)||!canonicalId(invoiceRevision)||
      ('edition' in row&&row.edition?.invoiceRevision!==invoiceRevision)||
      !canonicalId(line.quote_id)||!line.price_revision||!canonicalId(line.price_revision)||
      !line.spec_revision||line.spec_revision!==product.specRevision||!isQuantityUnit(line.quantity_unit)||
      !validQuantity(line.quantity)||!Number.isFinite(line.unit_jpy)||line.unit_jpy<=0||
      !Number.isSafeInteger(line.net_jpy)||line.net_jpy!==row.outcome.order.invoice.subtotal_jpy||
      (claim&&(!matches(claim.ref,ref)||claim.buyer.role!==buyer.role||claim.buyer.actorId!==buyer.actorId||
        claim.buyer.clientId!==buyer.clientId||!sameProduct(claim.product,product)||
        (from?!claim.from||!matches(claim.from,from):claim.from!==null))))throw mismatch()
    const purchase=Object.freeze({ref:Object.freeze({...ref}),buyer:Object.freeze({...buyer}),
      product:Object.freeze({...product}),from:from&&Object.freeze({...from}),
      line:Object.freeze({...line}),invoiceRevision})
    issued.set(purchase,{order:purchase,live:invalidated})
    return {...row,purchase}
  })
  return {...history,cases,invalidated}
}

// Both authenticated desks use this once per read, including the final
// reread. Only an omitted field permits a previously bound server history.
export function openChannelHistory<C extends ChannelCase>(source:ChannelHistory<C>,target:CrmTarget){
  const {reorder,invalidated}=source
  const supplied=Object.hasOwn(source,'reorder')
  if(typeof window!=='undefined'||!(invalidated instanceof AbortSignal)||invalidated.aborted||
    supplied!==(reorder!==undefined)||source.cases.some(row=>row.target.lead.clientId!==target.lead.clientId))
    throw mismatch()
  const stamp=stableRecord(source)
  const initial=reorder?.initial.invalidated,repeat=reorder?.repeat.invalidated
  const history=reorder===undefined?source:bindChannelReorder(source,reorder)
  for(const {purchase} of history.cases){
    const proof=purchase&&issued.get(purchase)
    if(proof&&proof.live!==history.invalidated)throw mismatch()
  }
  // Binding copies the order details. Keep checking the original reader's
  // history and both original signals even if the source replaces its copy.
  function confirm(){
    if(history.invalidated.aborted||source.invalidated!==invalidated||source.reorder!==reorder||
      reorder?.initial.invalidated!==initial||reorder?.repeat.invalidated!==repeat||
      stableRecord(source)!==stamp)throw mismatch()
  }
  return {history,confirm}
}

// #9 signed lines retain the chosen quote and price revision. The product
// specification comes from that adopted option in the buyer's order reader.
const signedLine=`,exists(select 1 from public.order_agreements a
    where a.deal_id=d.id and a.status='agreed' and a.id=$7 and a.seq=$8
      and a.snapshot->>'revision'=$9 and jsonb_array_length(a.snapshot->'lines')=1
      and (a.snapshot->'lines'->0) @> $10::jsonb) as confirmed`

// A buyer-confirmed repeat has a single signed line. Only the server's
// accounting reconciliation requests the matching PO, never the sales view.
// Do not filter out a cancelled or second order before checking cardinality.
type PurchaseLink={orderId:string;quoteId:string;revision:string;status:string;quantity:number
  units:string;spec:string;frozen:number}
const purchaseFields=`,po.id as "orderId",po.source_quote_id as "quoteId",po.status,po.quantity,
  po.snapshot->>'agreement_revision' as revision,po.snapshot->>'spec_revision' as spec,
  po.snapshot->>'quantity_unit' as units,po.snapshot->'quantity' as frozen`

async function inspect(db:Reader,actor:StaffScope,{target,purchase}:ChannelCase,checkOrder=false){
  const {lead,dealId}=target
  const {source,observation}=await readCrmFields(db,actor,target)
  const proof=purchase&&issued.get(purchase)
  const args=[dealId,actor.actorId,lead.leadId,lead.version,lead.clientId,lead.contactId]
  if(proof){
    if(proof.live.aborted)throw mismatch()
    const {ref,invoiceRevision,line}=proof.order
    const {quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy}=line
    args.push(ref.agreementId,ref.seq,invoiceRevision,
      JSON.stringify({quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy}))
  }
  if(checkOrder&&!proof)throw mismatch()
  const {rows}=await db.query<Route & Partial<PurchaseLink>>(`select l.source,ld.channel${proof?signedLine:''}
    ${checkOrder?purchaseFields:''} ${assignedProjectFrom}
    ${checkOrder?'join public.factory_purchase_orders po on po.deal_id=d.id':''}
    where l.id=$3 and l.version=$4 and d.client_id=$5 and d.contact_id=$6 limit 2`,args)
  if(proof&&(proof.live.aborted||rows[0]?.confirmed!==true))throw mismatch()
  if(rows.length!==1||!Object.hasOwn(sources,rows[0].source)||!Object.hasOwn(channels,rows[0].channel))
    throw mismatch()
  return {...rows[0],fields:source,result:observation.result}
}

// Query as the assigned salesperson only. No accounting IDs or amounts
// are passed to that connection. Return a private identity for comparison.
export async function readRepeatPurchase(db:Reader,actor:StaffScope,row:ChannelCase):Promise<CostOrder>{
  const proof=row.purchase&&issued.get(row.purchase)
  if(typeof window!=='undefined'||actor.role!=='sales'||!proof||!proof.order.from||proof.live.aborted)throw mismatch()
  const {line,ref,invoiceRevision}=proof.order
  const po=await inspect(db,actor,row,true)
  if(!line.price_revision||proof.live.aborted||po.channel!=='self'||po.fields.agreementId!==ref.agreementId||po.fields.seq!==ref.seq||
    !po.orderId||!canonicalId(po.orderId)||po.status!=='ordered'||po.quoteId!==line.quote_id||
    po.revision!==invoiceRevision||po.quantity!==line.quantity||po.frozen!==line.quantity||
    po.spec!==line.spec_revision||po.units!==line.quantity_unit)throw mismatch()
  return {orderId:po.orderId,quoteId:po.quoteId,priceRevision:line.price_revision}
}

function confirmedLine({purchase,outcome}:ChannelCase,recorded:boolean){
  if(!purchase||!outcome||recorded!==issued.has(purchase)||
    !matches(purchase.ref,outcome.ref)||purchase.buyer.role!=='client'||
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
  const previous=original&&confirmedLine(original,!!originals)
  const records=[]
  const orders=[]
  const authorities=cases.map(row=>row.outcome?.referralAuthority)
  let acquired:Source='unknown',booked=0,self=0,recognized=0,unclassified=false
  for(const row of cases){
    const {target,outcome,recipient}=row
    const record=await inspect(db,actor,row)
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
      const current=confirmedLine(row,!!originals)
      if(!current?.from||!previous||previous.from!==null||!first||row===original||
         state!=='recognized'||first.state!=='recognized'||issued.get(previous)?.live!==issued.get(current)?.live||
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
    if(stableRecord(records[i])!==stableRecord(await inspect(db,actor,row)))throw mismatch()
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
