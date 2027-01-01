import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import {artworkId,artworkDigest} from '../process/artwork'
import {reviewForOrder,type FactoryMarks} from '../process/factory-review'
import {validQuantity} from '../process/offer-format'
import {readSupply,supplyToday} from '../process/supply-terms'
import {orderedCupReview,selectedCupReply,type CupLineKey} from './catalog-selection'
import {namedPlace} from './factory-reply'
import {certificateStatus,evidenceStatus,qualityDay,type QualityEvidence,type ReadQualityOriginals} from './quality-originals'

type Target=Readonly<{
  key:CupLineKey;unit:'個';invitationId:string;confirmationId:string;confirmationRevision:string
  factoryReview:number;siteReview:number|null
}>
type Certificate=QualityEvidence & Readonly<{validThrough:string|null}>
type AuditRef=Pick<Certificate,'id'|'revision'|'sha256'>
type Assessment=Readonly<{
  target:Target
  audit:Certificate & {fit:'confirmed'|'rejected'|'pending'}
  equipment:Certificate & {audit:AuditRef;equipmentId:string}
  correction:'none'|'open'|null|(QualityEvidence & {audit:AuditRef;outcome:'closed'})
}>
// Each record is an independently reviewed factory dossier, including the
// exact quantity and unit. "none" must be explicit. Never treat an empty list
// of corrective actions, or the daily capacity alone, as a technical signoff.
export type ReadCupFactoryEvidence=(subject:{actorId:string;target:Target})=>Promise<readonly Assessment[]|null>

// Private, read-only projection of #9's immutable order allocation joined
// to its review, plus the technical dossier retained at quote selection.
// Neither current marks nor the review history's order count can supply it.
type Allocation=Readonly<{
  orderId:string;reviewId:string;factoryId:string;revision:number;kind:'cup';unit:'個';decision:'approved'
  selected:Assessment
}>
type OrderScope=Parameters<ReadQualityOriginals>[0]
type OrderKey=Pick<OrderScope,'actorId'> & Pick<OrderScope['purchase'],'dealId'|'orderId'>
// A separate decision joins the original allocation to the current review
// and the exact production lots it covers. A factory-wide release alone
// cannot change an order's historical allocation or its inspection records.
type Reapproval=Certificate & Readonly<{
  decision:'approved'|'pending'|'rejected'; original:Allocation; current:Assessment; lots:OrderScope['lots']
}>
export type CupQualitySource=Readonly<{
  allocated:(subject:OrderKey)=>Promise<readonly Allocation[]|null>
  current:ReadCupFactoryEvidence
  reapproval?:(subject:OrderKey)=>Promise<readonly Reapproval[]|null>
}>

const restricted={manufacture:false,purchase:false,publish:false} as const
const stop=(reason:'selection'|'unknown'|'changed'|'expired'|'revoked'|'suspended'|'unsuitable'|'correction')=>
  ({state:'held',reason,priceComparison:false,...restricted} as const)
const uuid=(v:unknown):v is string=>typeof v==='string'&&artworkId.test(v)

async function current(db:SupabaseClient,selection:Parameters<typeof selectedCupReply>[1]){
  const row=await selectedCupReply(db,selection)
  const terms=readSupply(row?.supply)
  if(!row||!terms||!namedPlace(terms.named_place))return null
  const {key}=row
  // Factory + revision identifies the immutable equipment and inspection
  // decision. The internal notes, reviewer and other factory details stay out.
  const choices=await db.rpc('phase1_factory_choices',{}, {count:'exact'}).select('id,marks').eq('id',key.factoryId)
  if(choices.error||choices.count!==1||!Array.isArray(choices.data)||choices.data.length!==1||
    choices.data[0].id!==key.factoryId)throw Error('Factory assessment not available')
  const {all,cup}=choices.data[0].marks as FactoryMarks
  return structuredClone({row,terms,marks:{all,cup}})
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
    const target:Target={key:row.key,unit:'個',invitationId:row.invitationId,confirmationId:row.confirmationId,
      confirmationRevision:row.revision,...revisions}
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

function coversOrder(record:Reapproval,saved:Allocation,current:Assessment,lots:OrderScope['lots'],today:string){
  if(!record||record.decision!=='approved'||!same(record.original,saved)||!same(record.current,current)||
    !uuid(record.id)||record.id===saved.reviewId||!validQuantity(record.revision)||
    typeof record.sha256!=='string'||!artworkDigest.test(record.sha256)||certificateStatus(record,today)!=='matched'||
    !lots.length||!Array.isArray(record.lots)||record.lots.length!==lots.length)return false
  for(const review of [saved.selected,current]){
    const {audit,equipment,correction}=review
    for(const evidence of [audit,equipment,...(typeof correction==='object'&&correction?[correction]:[])]){
      if(record.id===evidence.id||record.sha256===evidence.sha256||record.issuedOn<evidence.issuedOn)return false
    }
  }
  const remaining=new Map(lots.map(lot=>[lot.id,lot]))
  for(const lot of record.lots){
    if(!lot||!same(remaining.get(lot.id),lot))return false
    remaining.delete(lot.id)
  }
  return !remaining.size&&lots.reduce((n,lot)=>n+lot.quantity,0)===saved.selected.target.key.quantity
}

// Called within readPurchaseQuality's two independently authenticated reads.
// A link proves identity of the records only; it cannot approve any goods.
export async function orderReview(db:SupabaseClient,source:CupQualitySource,marks:FactoryMarks,
  scope:Pick<OrderScope,'actorId'|'companyId'|'purchase'> & Partial<Pick<OrderScope,'lots'>>){
  const {actorId,companyId,purchase:p}=scope
  const {dealId,orderId}=p
  const unknown={state:'unknown'} as const,changed={state:'reapproval_required'} as const
  const row=await orderedCupReview(db,{id:dealId,order:orderId})
  if(!row||row.actor!==actorId||row.key.companyId!==companyId)return unknown
  const {key}=row
  if(key.quoteId!==p.quoteId||key.factoryId!==p.factoryId||key.variantId!==p.variantId||
    key.specRevision!==p.specRevision||key.quantity!==p.quantity||p.unit!=='個'||
    row.revision!==p.agreementRevision)return changed
  const original=structuredClone(await source.allocated({actorId,dealId,orderId}))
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
  const renewal=revised&&source.reapproval&&scope.lots?.length
    ?{read:source.reapproval.bind(source),lots:scope.lots}:null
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
    if(!Array.isArray(records)||records.length!==1||!coversOrder(records[0],saved,current[0],renewal.lots,today)||
      today!==supplyToday())return changed
    const reapproval:Reapproval=records[0]
    return {state:'linked',saved,reapproval} as const
  }
  if(!same(saved.selected,current[0]))return changed
  return {state:'linked',saved} as const
}
