import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import {artworkId,artworkDigest} from '../process/artwork'
import {reviewForOrder,type FactoryMarks} from '../process/factory-review'
import {validQuantity} from '../process/offer-format'
import {readSupply,supplyToday} from '../process/supply-terms'
import {orderedCupReview,selectedCupReply,type CupLineKey} from './catalog-selection'
import {namedPlace} from './factory-reply'
import {certificateStatus,evidenceStatus,qualityDay,type QualityEvidence,type ReadQualityOriginals} from './quality-originals'
import type {QualityRelease} from './quality-shipment'

type Target=Readonly<{
  key:CupLineKey;unit:'個';invitationId:string;confirmationId:string;confirmationRevision:string
  factoryReview:number;siteReview:number|null
}>
type Certificate=QualityEvidence & Readonly<{validThrough:string|null}>
type AuditRef=Pick<Certificate,'id'|'revision'|'sha256'>
export type Assessment=Readonly<{
  target:Target
  audit:Certificate & {fit:'confirmed'|'rejected'|'pending'}
  equipment:Certificate & {audit:AuditRef;equipmentId:string}
  correction:'none'|'open'|null|(QualityEvidence & {audit:AuditRef;outcome:'closed'})
}>
// Each record is an independently reviewed factory dossier, including the
// exact quantity and unit. "none" must be explicit. Never treat an empty list
// of corrective actions, or the daily capacity alone, as a technical signoff.
export type ReadCupFactoryEvidence=(subject:{actorId:string;target:Target})=>Promise<readonly Assessment[]|null>

// An initial confirmation can be committed after the last dossier read.
// The assigned reader must retire this edition on reassignment, a stop
// or a dossier change, even if the old values are subsequently restored.
export type ReadInitialCupEvidence=(subject:Parameters<ReadCupFactoryEvidence>[0])=>Promise<Readonly<{
  records:readonly Assessment[];invalidated:AbortSignal
}>|null>

// Private, read-only projection of #9's immutable order allocation joined
// to its review, plus the technical dossier retained at quote selection.
// Neither current marks nor the review history's order count can supply it.
type Allocation=Readonly<{
  orderId:string;reviewId:string;factoryId:string;revision:number;kind:'cup';unit:'個';decision:'approved'
  selected:Assessment
}>
type OrderScope=Parameters<ReadQualityOriginals>[0]
type OrderKey=Pick<OrderScope,'actorId'> & Pick<OrderScope['purchase'],'dealId'|'orderId'>
type Coverage=Pick<OrderScope,'lots'> & Readonly<{shipments:readonly QualityRelease[]}>
type Authority=Certificate & Readonly<{
  scope:'cup-order-reapproval';reviewerId:string;dealId:string;orderId:string;factoryId:string
}>
// A separate decision joins the original allocation to the current review
// and the exact lots and clearances it covers. A factory-wide release alone
// cannot change an order's historical allocation or its inspection records.
type Reapproval=Certificate & Coverage & Readonly<{
  decision:'approved'|'pending'|'rejected'; original:Allocation; current:Assessment
  reviewerId:string;authority:Authority
}>
type Retain=(valid:()=>boolean)=>void
export type CupQualitySource=Readonly<{
  allocated:(subject:OrderKey,retain?:Retain)=>Promise<readonly Allocation[]|null>
  current:ReadCupFactoryEvidence
  reapproval?:(subject:OrderKey)=>Promise<readonly Reapproval[]|null>
  // Read the present appointment independently of the decision's saved copy.
  authority?:(subject:OrderKey)=>Promise<readonly Authority[]|null>
}>

const restricted={manufacture:false,purchase:false,publish:false} as const
const stop=(reason:'selection'|'unknown'|'changed'|'expired'|'revoked'|'suspended'|'unsuitable'|'correction')=>
  ({state:'held',reason,priceComparison:false,...restricted} as const)
const uuid=(v:unknown):v is string=>typeof v==='string'&&artworkId.test(v)

// #9's private bao_supplier.allocations and reviews are not readable by
// sales. The existing issuer must authorize this exact sales assignment
// and project only their join. No role change or history-count fallback.
type SupplierAllocation=Readonly<{
  allocation:Readonly<{order_id:string;review_id:string}>
  review:Readonly<{id:string;factory_id:string;revision:number;kind:string;unit:string|null;decision:string}>
}>
type Assigned<T>=Readonly<{
  scope:OrderKey & {role:'sales'};complete:true;rows:readonly T[];invalidated:AbortSignal
}>
export interface CupAllocationRecords {
  allocation(scope:OrderKey):Promise<Assigned<SupplierAllocation>|null>
  // Independent, immutable quote-selection copy. Never today's assessment.
  retained(scope:OrderKey):Promise<Assigned<Assessment>|null>
}

export function bindCupAllocation(records:CupAllocationRecords|null):CupQualitySource['allocated']{
  const allocation=records?.allocation,retained=records?.retained
  return async(subject,retain)=>{
    if(typeof window!=='undefined'||!records||!allocation||!retained)return null
    const {actorId,dealId,orderId}=subject
    const key=Object.freeze({actorId,dealId,orderId})
    if(!same(subject,key)||![actorId,dealId,orderId].every(uuid))return null
    const scope={...key,role:'sales'}
    const checks:(()=>boolean)[]=[]
    function one<T>(page:Assigned<T>|null){
      if(!page||!same(page.scope,scope)||page.complete!==true||!Array.isArray(page.rows)||page.rows.length!==1)return null
      const {invalidated}=page
      if(!(invalidated instanceof AbortSignal)||invalidated.aborted)return null
      const row:T=structuredClone(page.rows[0])
      checks.push(()=>page.invalidated===invalidated&&!invalidated.aborted&&same(page.scope,scope)&&
        page.complete===true&&page.rows.length===1&&same(page.rows[0],row))
      return row
    }
    const active=()=>records.allocation===allocation&&records.retained===retained&&checks.every(valid=>valid())
    const link=one(await allocation.call(records,key))
    if(!link?.allocation||!link.review||link.allocation.order_id!==orderId||!active())return null
    const {id:reviewId,factory_id:factoryId,revision,kind,unit,decision}=link.review
    if(!uuid(reviewId)||link.allocation.review_id!==reviewId||!uuid(factoryId)||!validQuantity(revision)||
      kind!=='cup'||unit!=='個'||decision!=='approved')return null
    // #9 enforces unique(factory_id,revision). The issuer's selection
    // must name that very review before orderReview checks the signed line.
    const selected=one(await retained.call(records,key))
    if(!selected?.target?.key||selected.target.key.dealId!==dealId||selected.target.key.factoryId!==factoryId||
      selected.target.factoryReview!==revision||selected.target.unit!==unit||!active())return null
    retain?.(active)
    return [{orderId,reviewId,factoryId,revision,kind,unit,decision,selected}]
  }
}

async function current(db:SupabaseClient,selection:Parameters<typeof selectedCupReply>[1]){
  const row=await selectedCupReply(db,selection)
  const terms=readSupply(row?.supply)
  if(!row||!terms||!namedPlace(terms.named_place))return null
  const marks=await factoryMarks(db,row.key)
  return {row,terms,marks}
}

async function factoryMarks(db:SupabaseClient,key:CupLineKey){
  // Factory + revision identifies the immutable equipment and inspection
  // decision. The internal notes, reviewer and other factory details stay out.
  const choices=await db.rpc('phase1_factory_choices',{}, {count:'exact'}).select('id,marks').eq('id',key.factoryId)
  if(choices.error||choices.count!==1||!Array.isArray(choices.data)||choices.data.length!==1||
    choices.data[0].id!==key.factoryId)throw Error('Factory assessment not available')
  const {all,cup}=choices.data[0].marks as FactoryMarks
  return structuredClone({all,cup})
}

function assess(target:Target,records:readonly Assessment[]|null,today:string){
  if(!Array.isArray(records)||records.length!==1)return stop('unknown')
  const {target:original,audit,equipment,correction}:Assessment=records[0]
  if(!same(original,target))return stop('changed')
  if(!audit||!equipment||!uuid(equipment.equipmentId))return stop('unknown')
  const ref={id:audit.id,revision:audit.revision,sha256:audit.sha256}
  if(!same(equipment.audit,ref))return stop('changed')
  const ids=new Set<string>()
  function valid(document:QualityEvidence){
    if(!uuid(document.id)||ids.has(document.id)||!validQuantity(document.revision)||
      typeof document.sha256!=='string'||!artworkDigest.test(document.sha256))return false
    ids.add(document.id)
    return true
  }
  for(const record of [audit,equipment]){
    if(!valid(record))return stop('unknown')
    const state=certificateStatus(record,today)
    if(state!=='matched')return stop(state)
  }
  if(correction==='open')return stop('correction')
  if(correction!=='none'){
    if(!correction||correction.outcome!=='closed'||!valid(correction))return stop('unknown')
    if(!same(correction.audit,ref))return stop('changed')
    const state=evidenceStatus(correction,today)
    if(state!=='matched')return stop(state)
    if(correction.issuedOn<audit.issuedOn)return stop('changed')
  }
  if(audit.fit!=='confirmed')return stop(audit.fit==='rejected'?'unsuitable':'unknown')
  return null
}

function review(marks:FactoryMarks,today:string){
  const {cup,all}=marks
  if(all?.decision==='hold'||cup?.decision==='hold')return stop('suspended')
  if(cup?.decision==='expired'||(qualityDay(cup?.through)&&cup.through<today))return stop('expired')
  if((all&&(!validQuantity(all.revision)||all.decision!=='cleared'))||
    !cup||!validQuantity(cup.revision)||!qualityDay(cup.through)||!validQuantity(cup.capacity)||
    reviewForOrder(marks,'cup','個')?.blocked!==false)return stop('unknown')
  return {factoryReview:cup.revision,siteReview:all?.revision??null}
}

type Reply=NonNullable<Awaited<ReturnType<typeof selectedCupReply>>>
function quoteTarget(row:Reply,revisions:Pick<Target,'factoryReview'|'siteReview'>):Target{
  return {key:row.key,unit:'個',invitationId:row.invitationId,confirmationId:row.confirmationId,
    confirmationRevision:row.revision,...revisions}
}

// Private initial-purchase check. The selected answer was read by the
// assigned salesperson. Neither a price comparison nor a later assessment
// can replace the dossier retained when this edition was reviewed.
export async function initialCupFit(db:SupabaseClient,row:Reply,selected:Assessment,read:ReadInitialCupEvidence,
  selectedOn:string){
  const today=supplyToday()
  if(typeof window!=='undefined'||!selected||typeof read!=='function'||!qualityDay(selectedOn)||selectedOn>today)return null
  const marks=await factoryMarks(db,row.key)
  const revisions=review(marks,today)
  if('state' in revisions)return null
  const target=quoteTarget(row,revisions)
  // A dossier issued after this selection cannot validate it retroactively.
  // Today's copy must still be identical and its earliest deadline unexpired.
  if(assess(target,[selected],selectedOn))return null
  const issue=()=>read({actorId:row.actor,target:structuredClone(target)})
  const dates=[marks.cup?.through,selected.audit.validThrough,selected.equipment.validThrough]
  if(!dates.every(qualityDay))return null
  const through=dates.sort()[0]
  if(through<today)return null
  const first=await issue()
  if(!first||!(first.invalidated instanceof AbortSignal))return null
  const {invalidated}=first
  const matches=(page:typeof first|null)=>page?.invalidated===invalidated&&!invalidated.aborted&&
    same(page.records,[selected])&&today===supplyToday()
  if(!matches(first))return null
  return {through,checkedOn:today,invalidated,async recheck(){
    if(!matches(first))return false
    const latest=await issue()
    return matches(latest)&&same(marks,await factoryMarks(db,row.key))&&matches(first)&&matches(latest)
  }}
}

// Private quote-stage comparison only. A positive result does not resolve
// a supplier, grant procurement, qualify a lot or publish a selling price.
export async function readCupFactoryFit(db:SupabaseClient,selection:Parameters<typeof selectedCupReply>[1],
  read?:ReadCupFactoryEvidence|null){
  try{
    const selected={...selection},today=supplyToday()
    const first=await current(db,selected)
    if(!first)return stop('selection')
    const {row,marks}=first
    const revisions=review(marks,today)
    if('state' in revisions)return revisions
    if(!read)return stop('unknown')
    const target=quoteTarget(row,revisions)
    const source=()=>read({actorId:row.actor,target:structuredClone(target)})
    const records=structuredClone(await source())
    const issue=assess(target,records,today)
    if(!same(selection,selected)||(!issue&&!same(records,await source()))||
      !same(first,await current(db,selected))||!same(selection,selected)||today!==supplyToday())return stop('changed')
    if(issue)return issue
    const {quoteId,priceRevision,quantity}=row.key
    return {state:'matched',quoteId,priceRevision,quantity,unit:'個',priceComparison:true,...restricted} as const
  }catch{return stop('unknown')}
}

function coversOrder(record:Reapproval,saved:Allocation,current:Assessment,{lots,shipments}:Coverage,today:string){
  if(!record?.authority||record.decision!=='approved'||!same(record.original,saved)||!same(record.current,current)||
    !uuid(record.id)||record.id===saved.reviewId||!validQuantity(record.revision)||
    typeof record.sha256!=='string'||!artworkDigest.test(record.sha256)||certificateStatus(record,today)!=='matched'||
    !lots.length||!Array.isArray(record.lots)||record.lots.length!==lots.length||
    !shipments.length||!Array.isArray(record.shipments)||record.shipments.length!==shipments.length)return false
  for(const review of [saved.selected,current]){
    const {audit,equipment,correction}=review
    for(const evidence of [audit,equipment,...(typeof correction==='object'&&correction?[correction]:[])]){
      if(record.id===evidence.id||record.sha256===evidence.sha256||record.issuedOn<evidence.issuedOn||
        record.authority.id===evidence.id||record.authority.sha256===evidence.sha256)return false
    }
  }
  const remaining=new Map(lots.map(lot=>[lot.id,lot]))
  for(const lot of record.lots){
    if(!lot||!same(remaining.get(lot.id),lot))return false
    remaining.delete(lot.id)
  }
  if(remaining.size||lots.reduce((n,lot)=>n+lot.quantity,0)!==saved.selected.target.key.quantity)return false
  const plans=new Map(shipments.map(line=>[line.planId,line]))
  const balance=new Map(lots.map(lot=>[lot.id,lot.quantity]))
  for(const line of record.shipments){
    if(!line||!same(plans.get(line.planId),line))return false
    const units=balance.get(line.lotId)
    if(!units||line.quantity>units)return false
    balance.set(line.lotId,units-line.quantity)
    plans.delete(line.planId)
  }
  return !plans.size&&[...balance.values()].every(n=>n===0)
}

function authorized(record:Reapproval,active:readonly Authority[]|null,actorId:string,today:string){
  if(!Array.isArray(active)||active.length!==1)return false
  const grant:Authority=active[0]
  return !!grant&&same(grant,record.authority)&&grant.scope==='cup-order-reapproval'&&
    uuid(grant.reviewerId)&&grant.reviewerId!==actorId&&grant.reviewerId===record.reviewerId&&
    grant.orderId===record.original.orderId&&grant.factoryId===record.original.factoryId&&
    grant.dealId===record.current.target.key.dealId&&uuid(grant.id)&&grant.id!==record.id&&
    grant.id!==record.original.reviewId&&validQuantity(grant.revision)&&typeof grant.sha256==='string'&&
    artworkDigest.test(grant.sha256)&&grant.sha256!==record.sha256&&grant.issuedOn<=record.issuedOn&&
    certificateStatus(grant,today)==='matched'
}

// Called within readPurchaseQuality's two independently authenticated reads.
// A link proves identity of the records only; it cannot approve any goods.
export async function orderReview(db:SupabaseClient,source:CupQualitySource,marks:FactoryMarks,
  scope:Pick<OrderScope,'actorId'|'companyId'|'purchase'> & Partial<Coverage>,retain?:Retain){
  const {actorId,companyId,purchase:p}=scope
  const {dealId,orderId}=p
  const unknown={state:'unknown'} as const,changed={state:'reapproval_required'} as const
  const row=await orderedCupReview(db,{id:dealId,order:orderId})
  if(!row||row.actor!==actorId||row.key.companyId!==companyId)return unknown
  const {key}=row
  if(key.quoteId!==p.quoteId||key.factoryId!==p.factoryId||key.variantId!==p.variantId||
    key.specRevision!==p.specRevision||key.quantity!==p.quantity||p.unit!=='個'||
    row.revision!==p.agreementRevision)return changed
  const original=structuredClone(await source.allocated({actorId,dealId,orderId},retain))
  if(!Array.isArray(original)||original.length!==1)return unknown
  const saved:Allocation=original[0]
  if(!saved?.selected?.target||!uuid(saved.reviewId)||!validQuantity(saved.revision))return unknown
  const previous=saved.selected.target
  if(saved.orderId!==orderId||saved.factoryId!==key.factoryId||saved.revision!==previous.factoryReview||
    saved.kind!=='cup'||saved.unit!==p.unit||saved.decision!=='approved'||!same(previous.key,key))return changed
  const today=supplyToday(),revisions=review(marks,today)
  if('state' in revisions)return revisions.reason==='unknown'?unknown:changed
  const target:Target={key,unit:'個',invitationId:row.invitationId,confirmationId:row.confirmationId,
    confirmationRevision:row.revision,...revisions}
  const revised=!same(previous,target)
  const renewal=revised&&source.reapproval&&source.authority&&scope.lots?.length&&scope.shipments?.length
    ?{read:source.reapproval.bind(source),authority:source.authority.bind(source),lots:scope.lots,shipments:scope.shipments}:null
  if(revised&&(!renewal||!same({...previous,...revisions},target)||
    previous.factoryReview>target.factoryReview||
    (previous.siteReview!==null&&(!validQuantity(previous.siteReview)||previous.siteReview>(target.siteReview??0)))||
    assess(previous,[saved.selected],today)))return changed
  const current=structuredClone(await source.current({actorId,target:structuredClone(target)}))
  if(!Array.isArray(current)||current.length!==1)return unknown
  const issue=assess(target,current,today)
  if(issue?.reason==='unknown')return unknown
  if(issue)return changed
  if(renewal){
    const records=structuredClone(await renewal.read({actorId,dealId,orderId}))
    if(!Array.isArray(records)||records.length!==1||!coversOrder(records[0],saved,current[0],renewal,today))return changed
    const reapproval:Reapproval=records[0]
    const active=structuredClone(await renewal.authority({actorId,dealId,orderId}))
    if(!authorized(reapproval,active,actorId,today)||today!==supplyToday())return changed
    return {state:'linked',saved,reapproval} as const
  }
  if(!same(saved.selected,current[0]))return changed
  return {state:'linked',saved} as const
}
