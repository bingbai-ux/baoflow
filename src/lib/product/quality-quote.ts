import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import {artworkId,artworkDigest} from '../process/artwork'
import {reviewForOrder,type FactoryMarks} from '../process/factory-review'
import {validQuantity} from '../process/offer-format'
import {readSupply,supplyToday} from '../process/supply-terms'
import {selectedCupReply,type CupLineKey} from './catalog-selection'
import {namedPlace} from './factory-reply'
import {certificateStatus,evidenceStatus,qualityDay,type QualityEvidence} from './quality-originals'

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

// Private quote-stage comparison only. A positive result does not resolve
// a supplier, grant procurement, qualify a lot or publish a selling price.
export async function readCupFactoryFit(db:SupabaseClient,selection:Parameters<typeof selectedCupReply>[1],
  read?:ReadCupFactoryEvidence|null){
  try{
    const selected={...selection},today=supplyToday()
    const first=await current(db,selected)
    if(!first)return stop('selection')
    const {row,marks}=first,{cup,all}=marks
    if(all?.decision==='hold'||cup?.decision==='hold')return stop('suspended')
    if(cup?.decision==='expired'||(qualityDay(cup?.through)&&cup.through<today))return stop('expired')
    if((all&&(!validQuantity(all.revision)||all.decision!=='cleared'))||
      !cup||!validQuantity(cup.revision)||!qualityDay(cup.through)||!validQuantity(cup.capacity)||
      reviewForOrder(marks,'cup','個')?.blocked!==false||!read)return stop('unknown')
    const target:Target={key:row.key,unit:'個',invitationId:row.invitationId,confirmationId:row.confirmationId,
      confirmationRevision:row.revision,factoryReview:cup.revision,siteReview:all?.revision??null}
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
