import type { ProductKey } from '../contracts/catalog'
import type { ApprovedOrder, OrderRef } from '../contracts/operations'
import { staffForLeads } from '../leads/repository'
import type { InvoiceLine } from '../process/invoice-format'
import { validQuantity } from '../process/offer-format'
import { isQuantityUnit } from '../process/package-spec'
import { stableRecord } from './archive'
import { bindIssuedPartnerRecords, type CasePartnerSource } from './case-partner'
import type { ConfirmedReorder } from './channel'
import { createPartnerDesk } from './partner'
import { assignedProjectFrom, readCrmFields, type CrmTarget } from './crm'
import { readCrmReferral } from './crm-referral'
import { validDue } from '../portal/document-review'
import { projectOutcome, readRecordedOrder, type Outcome } from './outcome'
import type { StaffScope } from '../contracts/work'
import { canonicalId } from './lead'

type Source<K extends keyof CasePartnerSource>=NonNullable<Awaited<ReturnType<NonNullable<CasePartnerSource[K]>>>>
type Line=Required<Pick<InvoiceLine,'quote_id'|'price_revision'|'quantity'|'quantity_unit'|'unit_jpy'|'net_jpy'>>
type Period=Readonly<{from:string;through:string}>
type Edition=Readonly<{invoiceRevision:string;saleRevision:number}>
type Case=Source<'history'>['cases'][number] & {edition:Edition|null}
type Document=Pick<ApprovedOrder,'offerId'|'round'|'invoice'|'agreementId'|'seq'|'clientId'|'dealId'> & {
  invoiceRevision:string;offerRevision:string;choices:string[];lines:Line[];selected:Line[][]
}

// The accounting reader owns the current sale revision, including returns,
// voids and restorations. The independent review signs that edition. A
// payment statement must refer to that review, even for an unchanged fee.
export type SalesPartnerSource=Pick<CasePartnerSource,'ownerDb'> & {
  confirmedReorder?:ConfirmedReorder
  history(...args:Parameters<CasePartnerSource['history']>):Promise<
    Omit<Source<'history'>,'cases'>&{cases:readonly Case[];period?:Period}|null>
  review(...args:Parameters<CasePartnerSource['review']>):Promise<Source<'review'>&{edition:Edition}|null>
  payments(...args:Parameters<CasePartnerSource['payments']>):Promise<
    Source<'payments'>&{reviewRevision:number}|null>
}

// Read only the adopted options and signed totals. One choice per product as
// in Phase 1 invoice_lines_at. Never select the contact, bank or access link.
const documents=`
  select d.id as "dealId",d.client_id as "clientId",a.id as "agreementId",a.seq,
    f.id as "offerId",f.round,f.choices,f.snapshot->>'revision' as "offerRevision",
    a.snapshot->>'revision' as "invoiceRevision",a.snapshot->'lines' as lines,
    jsonb_build_object('subtotal_jpy',a.snapshot->'subtotal_jpy','tax_rate',a.snapshot->'tax_rate',
      'tax_jpy',a.snapshot->'tax_jpy','total_jpy',a.snapshot->'total_jpy',
      'payment_conditions',a.snapshot->'payment_conditions') as invoice,
    (select jsonb_agg((select jsonb_agg(opt) from jsonb_array_elements(item->'options') opt
      where f.choices ? (opt->>'quote_id')) order by pos)
      from jsonb_array_elements(f.snapshot->'items') with ordinality t(item,pos)) as selected
    ${assignedProjectFrom}
    join public.sales_lead_cases c on c.lead_id=l.id and c.deal_id=d.id
    join public.order_agreements a on a.deal_id=d.id and a.status='agreed'
    join lateral (select id,round,status,choices,snapshot,decided_at from public.price_offers
      where deal_id=d.id order by round desc limit 1) f on f.status='approved'
     and f.decided_at<=a.created_at and a.created_at<=a.agreed_at
   where l.id=$3 and l.version=$4 and d.client_id=$5 and d.contact_id=$6 and o.request_id=$7
     and c.agreed and not(c.archived or c.mismatched or c.missing_evidence)
     and public.phase1_lead_growth(l.id,d.client_id,d.contact_id)='allowed'
     and (public.phase1_lead_evidence(l.id,l.client_id,null,null)->>'revision')::integer=$8
     and current_setting('transaction_isolation')='read committed' limit 2`

const lineKey=({quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy}:Line)=>
  stableRecord([quote_id,price_revision,quantity,quantity_unit,unit_jpy,net_jpy])

function adopted(doc:Document){
  const {lines,selected,choices}=doc
  if(!Array.isArray(lines)||!lines.length||!Array.isArray(selected)||!Array.isArray(choices)||
    lines.length!==selected.length||lines.length!==choices.length)return false
  const remaining=new Set(choices)
  if(remaining.size!==choices.length)return false
  let net=0
  const expected=new Set<string>()
  for(const group of selected){
    if(!Array.isArray(group)||group.length!==1)return false
    expected.add(lineKey(group[0]))
  }
  for(const line of lines){
    if(!canonicalId(line.quote_id)||!line.price_revision||!canonicalId(line.price_revision)||
      !validQuantity(line.quantity)||!isQuantityUnit(line.quantity_unit)||
      !Number.isFinite(line.unit_jpy)||line.unit_jpy<=0||
      !Number.isSafeInteger(line.net_jpy)||line.net_jpy<=0||
      !remaining.delete(line.quote_id)||!expected.delete(lineKey(line)))return false
    net+=line.net_jpy
  }
  return net===doc.invoice.subtotal_jpy
}

// Both the sales and director desks must load the approved options on the
// actual salesperson's connection. Keep the stamp internal to a single read.
export async function readSalesOrder(db:Source<'ownerDb'>,owner:string,row:Pick<Case,'target'|'edition'>,
  ref:OrderRef,posted?:readonly Line[]){
  const {lead,requestId,evidenceVersion,dealId}=row.target
  if(typeof window!=='undefined'||!canonicalId(owner)||dealId!==ref.dealId||lead.clientId!==ref.clientId||
    !row.edition||!canonicalId(row.edition.invoiceRevision)||!validQuantity(row.edition.saleRevision))return null
  const {rows}=await db.query<Document>(documents,[dealId,owner,lead.leadId,lead.version,
    lead.clientId,lead.contactId,requestId,evidenceVersion])
  const doc=rows[0]
  if(rows.length!==1||doc.dealId!==ref.dealId||doc.clientId!==ref.clientId||
    doc.agreementId!==ref.agreementId||doc.seq!==ref.seq||!canonicalId(doc.offerId)||
    doc.invoiceRevision!==row.edition.invoiceRevision||doc.offerRevision!==doc.invoiceRevision||
    !adopted(doc)||(posted&&stableRecord(posted.map(lineKey))!==stableRecord(doc.lines.map(lineKey))))return null
  const order:ApprovedOrder={...ref,source:'record',currency:'JPY',status:'agreed',
    offerId:doc.offerId,round:doc.round,invoice:doc.invoice}
  return {order,stamp:stableRecord(doc)}
}

// Server-owned projection of a single current order, including corrections
// and reversals. A booking is independent of both the approved invoice and
// the director's accounting. The issuer revokes this read on every change,
// even when a corrected amount equals the original amount.
export type IssuedSalesPosting=Pick<Outcome,'ref'|'wonOn'|'first'|'state'|'bookedJpy'|'returnedNetJpy'|'freightNetJpy'>&
  Readonly<{ownerId:string;target:CrmTarget;edition:Edition;period:Period;invalidated:AbortSignal}>

// The owner of the series names the original order explicitly and revokes
// the entire read on a change of membership or an enquiry product change.
// Buyer evidence is still issued separately via confirmedReorder.
export type IssuedSalesSeries=Readonly<{
  acquisition:OrderRef;postings:readonly IssuedSalesPosting[]
  enquiries:readonly Readonly<{target:CrmTarget;enquiryProduct:ProductKey}>[]
  invalidated:AbortSignal
}>

// Contract and allocation claims are a separate current read, never a
// distribution decision or proof of payment. The issuer withdraws the
// snapshot on any change, including a correction at the same amount.
export type IssuedReferralClaim=Pick<IssuedSalesPosting,'ownerId'|'target'|'ref'|'edition'|'period'|'invalidated'> &
  Pick<Outcome,'allocations'|'first'|'wonOn'|'bookedJpy'|'returnedNetJpy'|'freightNetJpy'> &
  Readonly<{contracts:NonNullable<Case['contracts']>}>

function claimKey({ownerId,target,ref,edition,period,first,wonOn,bookedJpy,returnedNetJpy,freightNetJpy}:
  IssuedSalesPosting|IssuedReferralClaim){
  return stableRecord([ownerId,target,ref,edition,period,first,wonOn,bookedJpy,returnedNetJpy,freightNetJpy])
}

export function bindSalesPostingHistory(db:Source<'ownerDb'>,ownerId:string,
  read:(actor:StaffScope,target:CrmTarget)=>Promise<IssuedSalesPosting|IssuedSalesSeries|null>,
  referral?:(actor:StaffScope,target:CrmTarget)=>Promise<IssuedReferralClaim|null>):SalesPartnerSource['history']{
  return async(actor,key)=>{
    if(typeof window!=='undefined'||actor.role!=='sales'||actor.actorId!==ownerId||!canonicalId(ownerId))return null
    const selected=structuredClone(key),scope=stableRecord(selected)
    const initial=await readCrmFields(db,actor,selected)
    const issued=await read({role:'sales',actorId:ownerId},structuredClone(selected))
    if(!issued||!(issued.invalidated instanceof AbortSignal)||issued.invalidated.aborted)return null
    const group='postings' in issued
    const postings=group?issued.postings:[issued],enquiries=group?issued.enquiries:[]
    if(!Array.isArray(postings)||!postings.length||!Array.isArray(enquiries)||
      !group&&('enquiries' in issued||'acquisition' in issued))return null
    const first=postings.find(p=>p.first)
    if(group&&('ref' in issued||!first||stableRecord(first.ref)!==stableRecord(issued.acquisition)||
      postings.some(p=>p!==first&&(p.first!==false||p.wonOn<first.wonOn))))return null
    const deals=new Set<string>(),agreements=new Set<string>()
    for(const {target} of [...postings,...enquiries]){
      if(!target||!canonicalId(target.dealId)||deals.has(target.dealId)||
        stableRecord(target)!==stableRecord({...selected,dealId:target.dealId}))return null
      deals.add(target.dealId)
    }
    if(!deals.has(selected.dealId))return null
    const period=postings[0].period
    if(!period||!validDue(period.from)||!validDue(period.through)||period.from.startsWith('0000'))return null
    const {from,through}=period
    for(const row of postings){
      if(!row.ref||row.ownerId!==ownerId||!row.edition||!(row.invalidated instanceof AbortSignal)||
        agreements.has(row.ref.agreementId)||stableRecord(row.period)!==stableRecord(period)||
        row.wonOn<from||row.wonOn>through)return null
      agreements.add(row.ref.agreementId)
    }
    const signals=postings.map(p=>p.invalidated),root=issued.invalidated
    const invalidated=group?AbortSignal.any([root,...signals]):root
    const acquired=first?.state==='recognized'
    const claims:{record:IssuedReferralClaim;signal:AbortSignal;stamp:string}[]=[]
    const stamp=stableRecord(issued)
    const current=()=>!invalidated.aborted&&actor.role==='sales'&&actor.actorId===ownerId&&stableRecord(key)===scope&&
      (!group||issued.postings===postings&&issued.enquiries===enquiries)&&
      issued.invalidated===root&&postings.every((p,i)=>p.invalidated===signals[i])&&stableRecord(issued)===stamp&&
      claims.every(({record,signal,stamp})=>record.invalidated===signal&&!signal.aborted&&stableRecord(record)===stamp)
    const cases:Case[]=[]
    for(const row of postings){
      if(!current())return null
      const target=structuredClone(row.target),{dealId,lead}=target
      const {source,observation}=dealId===selected.dealId?initial:await readCrmFields(db,actor,target)
      if(observation.result==='missing'||!source.agreementId||!source.seq)return null
      const {wonOn}=observation.result
      const ref={dealId,clientId:lead.clientId,agreementId:source.agreementId,seq:source.seq}
      if(row.wonOn!==wonOn||stableRecord(row.ref)!==stableRecord(ref))return null
      const {first,state,bookedJpy,returnedNetJpy,freightNetJpy}=row
      const {invoiceRevision,saleRevision}=row.edition
      const edition={invoiceRevision,saleRevision}
      const order=await readRecordedOrder({
        async agreement(sales,orderRef){
          return (await readSalesOrder(db,sales.actorId,{target,edition},orderRef))?.order??null
        },
      },actor,ref,invalidated)
      const origin=await readCrmReferral(db,actor,dealId)
      if(origin.leadVersion!==lead.version||origin.evidenceVersion!==target.evidenceVersion)return null
      // A registered term is not a signed allocation. The separate review
      // and accounting owners still supply any fee and cost evidence.
      const outcome:Outcome={ref,order,lead,wonOn,first,state,bookedJpy,returnedNetJpy,freightNetJpy,
        costJpy:null,allocations:[],link:{deal_id:dealId,client_id:lead.clientId,lead_id:lead.leadId,
          lead_version:lead.version,agreement_id:ref.agreementId,seq:ref.seq,agreed:true,
          archived:false,mismatched:false,missing_evidence:false,
          term_revision:origin.selectedRevision,referral_check:origin.check}}
      projectOutcome(lead,outcome,order)
      // Only a recognized order with a current #9 candidate may open the
      // private contract source. compareRewards still verifies the split,
      // independent reviewer and payment records after route confirmation.
      let contracts:Case['contracts']=null
      let sale=outcome
      if(referral&&acquired&&state==='recognized'&&origin.check==='verify'&&origin.selectedRevision!==null){
        if(!current())return null
        const record=await referral({role:'sales',actorId:ownerId},structuredClone(target))
        if(record){
          if(claimKey(record)!==claimKey(row)||!(record.invalidated instanceof AbortSignal)||
            !Array.isArray(record.contracts)||!record.contracts.length||!Array.isArray(record.allocations)||
            record.allocations.length!==record.contracts.length||
            !record.allocations.some(a=>a.termRevision===origin.selectedRevision))return null
          claims.push({record,signal:record.invalidated,stamp:stableRecord(record)})
          contracts=structuredClone(record.contracts)
          sale={...outcome,allocations:structuredClone(record.allocations)}
        }
      }
      cases.push({target,edition,outcome:sale,purchase:null,recipient:null,contracts,expenses:null})
    }
    for(const enquiry of enquiries){
      if(!current())return null
      const target=structuredClone(enquiry.target)
      const {source,observation}=target.dealId===selected.dealId?initial:await readCrmFields(db,actor,target)
      if(observation.result!=='missing'||source.agreementId!==null||source.seq!==null)return null
      const {sku,specRevision}=enquiry.enquiryProduct
      if(typeof sku!=='string'||!sku.trim()||typeof specRevision!=='string'||!specRevision.trim())return null
      cases.push({target,enquiryProduct:{sku,specRevision},edition:null,outcome:null,
        purchase:null,recipient:null,contracts:null,expenses:null})
    }
    const acquisition=cases.find(c=>c.outcome?.first)?.outcome?.ref??null
    const live=claims.length?AbortSignal.any([invalidated,...claims.map(c=>c.signal)]):invalidated
    return current()?{period:{from,through},invalidated:live,acquisition,cases}:null
  }
}

// The server selects exactly one route. A posting reader has no connection
// selector of its own: the assigned sales or campaign service supplies it.
type PostingReaders=Parameters<typeof bindSalesPostingHistory>
export type AssignedPartnerEvidence=Pick<SalesPartnerSource,'review'|'payments'|'confirmedReorder'>&(
  | {history:SalesPartnerSource['history'];postings?:never;referral?:never}
  | {postings:PostingReaders[2];referral?:PostingReaders[3];history?:never}
)

export function bindAssignedPartnerHistory(db:Source<'ownerDb'>,ownerId:string,source:AssignedPartnerEvidence){
  if(typeof window!=='undefined'||!canonicalId(ownerId)||typeof db?.query!=='function')return null
  const {history,postings,referral,review,payments,confirmedReorder}=source
  const issued='postings' in source,claims='referral' in source,query=db.query
  if(issued===('history' in source)||typeof review!=='function'||typeof payments!=='function'||
    confirmedReorder!==undefined&&typeof confirmedReorder!=='function'||
    (issued?'ownerDb' in source||typeof postings!=='function'||claims&&typeof referral!=='function':
      claims||typeof history!=='function'))return null
  const current=()=>db.query===query&&issued===('postings' in source)&&issued!==('history' in source)&&
    (!issued||!('ownerDb' in source))&&claims===('referral' in source)&&source.postings===postings&&
    source.referral===referral&&source.history===history&&source.review===review&&source.payments===payments&&
    source.confirmedReorder===confirmedReorder
  const read=postings?bindSalesPostingHistory(db,ownerId,
    async(actor,key)=>current()?postings.call(source,actor,key):null,
    referral&&(async(actor,key)=>current()?referral.call(source,actor,key):null)):history
  if(!read)return null
  // Bind the entire sales read to one login and issuer set. A campaign
  // uses its own director grant, never the sales desk's buyer lookup.
  const owns=(actor:StaffScope)=>actor.role==='sales'&&actor.actorId===ownerId
  async function assigned<T>(actor:StaffScope,load:()=>Promise<T>){
    if(!current()||!owns(actor))return null
    const result=await load()
    return current()&&owns(actor)?result:null
  }
  const bound:SalesPartnerSource & {current:()=>boolean}={
    current,
    async ownerDb(id){return current()&&id===ownerId?db:null},
    history:(actor,key)=>assigned(actor,()=>read.call(source,actor,key)),
    review:(actor,key)=>assigned(actor,()=>review.call(source,actor,key)),
    payments:(actor,key)=>assigned(actor,()=>payments.call(source,actor,key)),
    confirmedReorder:confirmedReorder&&(async key=>owns(key.viewer)?
      assigned(key.owner,()=>confirmedReorder.call(source,key)):null),
  }
  return {current,history:bound.history,source:Object.freeze(bound)}
}

const limits={canContact:false,canOrder:false,canPay:false} as const
const hold={...limits,status:'hold',next:'担当と受注訂正・契約・配分の現行版を確認'} as const

// Internal sales history. Resolve each agreement from the current edition
// over the sales owner's connection, including when no reward was issued.
// A missing buyer link leaves the channel unknown, not the sale itself.
export function createSalesPartnerHistory(source:SalesPartnerSource & {current?:()=>boolean},identify=staffForLeads){
  const {confirmedReorder,current:bound}=source
  return async function read(dealId:string){
    const {ownerDb,history}=source
    const current=()=>source.ownerDb===ownerDb&&source.history===history&&source.confirmedReorder===confirmedReorder&&
      source.current===bound&&(!bound||bound())
    if(!current())return hold
    const cases=new Map<string,Case>()
    const stamps=new Map<string,string>()
    const records=bindIssuedPartnerRecords(source,target=>{
      const row=cases.get(target.dealId)
      return row?.outcome&&row.edition?{ref:row.outcome.ref,edition:row.edition}:null
    })
    let db:Source<'ownerDb'>|null=null,owner=''
    const result=await createPartnerDesk({
      get confirmedReorder(){return source.confirmedReorder},
      async ownerDb(id){
        owner=id
        db=await ownerDb.call(source,id)
        return current()?db:null
      },
      async history(actor,target){
        if(!current()||!db||actor.role!=='sales'||actor.actorId!==owner||target.dealId!==dealId)return null
        const rows=await history.call(source,actor,target)
        if(!rows||!current())return null
        cases.clear()
        for(const row of rows.cases){
          if(cases.has(row.target.dealId)||row.outcome&&(!row.edition||!canonicalId(row.edition.invoiceRevision)||
            !validQuantity(row.edition.saleRevision)))return null
          cases.set(row.target.dealId,row)
        }
        return rows
      },
      async agreement(actor,ref){
        const row=cases.get(ref.dealId)
        if(!current()||!db||actor.role!=='sales'||actor.actorId!==owner||!row?.edition||
          stableRecord(row.outcome?.ref)!==stableRecord(ref))return null
        const document=await readSalesOrder(db,owner,row,ref)
        if(!document||!current())return null
        const {stamp}=document
        if(stamps.has(ref.dealId)&&stamps.get(ref.dealId)!==stamp)return null
        stamps.set(ref.dealId,stamp)
        return document.order
      },
      compensation:records.compensation,
    },identify)(dealId)
    return records.current()&&current()?result:hold
  }
}

// The existing referral action exposes only the selected order's review.
// A verified sale without its own reward evidence cannot pass that action.
export function createSalesPartner(source:SalesPartnerSource,identify=staffForLeads){
  const history=createSalesPartnerHistory(source,identify)
  return async function read(dealId:string){
    const result=await history(dealId)
    const item=result.status==='observed'&&result.orders.find(order=>order.selected)
    if(!item||!['observed','cancelled'].includes(item.reward))return hold
    if(item.reward==='cancelled')
      return {...limits,status:'cancelled',next:'取消前の支払記録と調整の要否を確認'} as const
    return {...limits,status:'observed',channel:item.channel,partialReturn:item.partialReturn,
      shares:item.shares,next:'紹介・営業支援の照合結果を確認'} as const
  }
}
