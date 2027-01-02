import { isDeepStrictEqual as same } from 'node:util'
import { artworkDigest, artworkId } from '../process/artwork'
import { validQuantity } from '../process/offer-format'
import type { QuantityUnit } from '../process/package-spec'
import { supplyToday } from '../process/supply-terms'

type Purchase = Readonly<{
  dealId:string; orderId:string; factoryId:string; quoteId:string; agreementRevision:string
  variantId:string; specRevision:string; unit:QuantityUnit; quantity:number
}>
type Lot = Readonly<{ id:string; quantity:number; submissionId:string; version:number }>
type Round = Readonly<{ submissionId:string; version:number; quantity:number }>
type Finding = Round & Readonly<{ scope:'all'|'new_quantity'; affected:number }>
type FoodCheck = Readonly<{ id:string; revision:number }>
type Target = Readonly<{ purchase:Purchase; lot:Lot }>
type Document = Readonly<{
  target:Target; id:string; revision:number; sha256:string
  status:'verified'|'revoked'|'pending'; issuedOn:string
}>
type Corrected = Readonly<{ finding:Finding; quantity:number }>
type Edition = Pick<Document,'id'|'revision'|'sha256'>
// The customer inspection records the incident, not its factory cause.
// Earlier replacement records may have no cause reference. They can only
// account for the correction, never a factory retest or preventive action.
type Delivery = Document & Readonly<{
  planId:string; clearanceId:string; defectId:string; recheckId:string; quantity:number
}> & (
  | { kind:'delivery_correction'; cause?:Edition }
  | { kind:'delivery_reinspection'; cause:Edition; correction:Edition }
  | { kind:'delivery_prevention'; cause:Edition; correction:Edition; reinspection:Edition }
)
type Original = Document & (
  | { kind:'equipment'; auditId:string; equipmentId:string; validThrough:string|null }
  | { kind:'food'; check:FoodCheck; laboratoryId:string; validThrough:string|null }
  | Delivery
  | ({ kind:'correction' } & Corrected)
  | ({ kind:'reinspection'; correction:Edition; approval:Round } & Corrected)
)

type Request = Readonly<{
  actorId:string; companyId:string; purchase:Purchase; lots:readonly Lot[]
  food:FoodCheck|null; findings:readonly Finding[]; approvals:readonly Round[]
}>

// The server supplies current, independently scoped records. Each association
// must come from the original, never from echoing the lookup arguments.
// A verified record means its identity was checked, not that a test passed.
export type ReadQualityOriginals = (request:Request)=>Promise<readonly Original[]|null>
type State = 'unknown'|'expired'|'revoked'|'matched'
type Check = { state:State; validThrough:string|null }
const uuid=(v:unknown)=>typeof v==='string' && artworkId.test(v)
const day=(v:unknown):v is string=>typeof v==='string' && /^\d{4}-\d\d-\d\d$/.test(v) &&
  Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v)
export {day as qualityDay}
function requireLink(ok:unknown):asserts ok {
  if(!ok)throw Error('Quality original not linked to the selected records')
}

export type QualityEvidence=Pick<Document,'status'|'issuedOn'|'id'|'revision'|'sha256'>
export function evidenceStatus(record:Pick<Document,'status'|'issuedOn'>,today:string):State {
  if(record.status==='revoked')return 'revoked'
  return record.status==='verified'&&day(record.issuedOn)&&record.issuedOn<=today?'matched':'unknown'
}
export function certificateStatus(record:Pick<Document,'status'|'issuedOn'> & {validThrough:string|null},today:string):State {
  const issued=evidenceStatus(record,today)
  if(issued!=='matched')return issued
  // Never infer an exemption, a default lifetime or a legal expiry date.
  if(!day(record.validThrough) || record.validThrough<record.issuedOn)return 'unknown'
  if(record.validThrough<today)return 'expired'
  return 'matched'
}

function status(record:Original,today:string):State {
  if(record.kind==='equipment' || record.kind==='food')return certificateStatus(record,today)
  return evidenceStatus(record,today)
}

function summary(records:readonly Original[],complete:boolean,today:string):Check {
  const states=records.map(record=>status(record,today))
  const dated=records.flatMap(record=>'validThrough' in record && day(record.validThrough)?[record.validThrough]:[])
  const state=states.includes('revoked')?'revoked':states.includes('expired')?'expired':
    !complete || !states.length || states.includes('unknown')?'unknown':'matched'
  return {state,validThrough:dated.sort()[0]??null}
}

function deliveryEvidence(group:Delivery[],today:string){
  const {target,planId,clearanceId,defectId,recheckId,quantity}=group[0]
  const correction=group.find(d=>d.kind==='delivery_correction')
  const retest=group.find(d=>d.kind==='delivery_reinspection')
  const prevention=group.find(d=>d.kind==='delivery_prevention')
  const edition=({id,revision,sha256}:Edition)=>({id,revision,sha256})
  const cause=group.find(d=>d.cause)?.cause
  for(const d of group){
    requireLink(same(d.target,target)&&d.planId===planId&&d.clearanceId===clearanceId&&
      d.recheckId===recheckId&&d.quantity===quantity)
    if(d.cause||d.kind!=='delivery_correction')requireLink(cause&&uuid(cause.id)&&validQuantity(cause.revision)&&
      typeof cause.sha256==='string'&&artworkDigest.test(cause.sha256)&&same(d.cause,cause))
    if(d.kind!=='delivery_correction'&&correction)requireLink(same(d.correction,edition(correction)))
    if(d.kind==='delivery_prevention'&&retest)requireLink(same(d.reinspection,edition(retest)))
  }
  const distinct=cause?[...group,cause]:group
  requireLink(new Set(distinct.map(d=>d.id)).size===distinct.length&&
    new Set(distinct.map(d=>d.sha256)).size===distinct.length)
  const state=correction?status(correction,today):'unknown'
  const reinspected=!!(correction?.cause&&state==='matched'&&retest&&status(retest,today)==='matched'&&
    correction.issuedOn<=retest.issuedOn)
  const prevented=!!(reinspected&&retest&&prevention&&status(prevention,today)==='matched'&&
    retest.issuedOn<=prevention.issuedOn)
  return {lotId:target.lot.id,planId,clearanceId,defectId,recheckId,quantity,
    issuedOn:correction?.issuedOn,state,reinspected,prevented}
}

export async function compareQualityOriginals(read:ReadQualityOriginals, request:Request){
  const {purchase,lots,food,findings,approvals}=request
  requireLink(uuid(purchase.agreementRevision) && (!food || (uuid(food.id) && validQuantity(food.revision))))
  const records=structuredClone(await read(structuredClone(request)))
  requireLink(records===null || Array.isArray(records))
  const today=supplyToday()
  const byLot=new Map(lots.map(lot=>[lot.id,lot]))
  const entries=new Map<string,Original>()
  const incidents=new Map<string,Delivery[]>()
  const corrected=new Map<string,number>()
  const retested=new Map<string,number>()
  const actions=new Set<string>()
  const key=(kind:Original['kind'],lotId:string,finding='')=>kind+'/'+lotId+'/'+finding
  for(const record of records??[]){
    const {target,kind}=record
    const lot=byLot.get(target.lot.id)
    requireLink(lot && same(lot,target.lot) && same(target.purchase,purchase) &&
      uuid(record.id) && validQuantity(record.revision) && typeof record.sha256==='string' && artworkDigest.test(record.sha256))
    if(kind==='equipment')requireLink(uuid(record.auditId) && uuid(record.equipmentId))
    else if(kind==='food')requireLink(food && same(food,record.check) && uuid(record.laboratoryId))
    else if(kind==='delivery_correction'||kind==='delivery_reinspection'||kind==='delivery_prevention'){
      requireLink(!actions.has(record.id)&&[record.planId,record.clearanceId,record.defectId,record.recheckId].every(uuid)&&
        record.defectId!==record.recheckId&&validQuantity(record.quantity)&&record.quantity<=lot.quantity)
      actions.add(record.id)
      const group=incidents.get(record.defectId)??[]
      requireLink(!group.some(d=>d.kind===kind))
      group.push(record)
      incidents.set(record.defectId,group)
      continue
    }
    else {
      requireLink(!actions.has(record.id) && (kind==='correction' || kind==='reinspection') && findings.some(f=>same(f,record.finding)) &&
        validQuantity(record.quantity) && record.quantity<=lot.quantity &&
        (record.finding.scope==='all' || lot.version>record.finding.version))
      actions.add(record.id)
      const totals=kind==='correction'?corrected:retested
      const issue=record.finding.submissionId
      const amount=(totals.get(issue)??0)+record.quantity
      requireLink(amount<=record.finding.affected)
      totals.set(issue,amount)
    }
    const incident=kind==='correction' || kind==='reinspection'
    const targetKey=key(kind,lot.id,incident?record.finding.submissionId:'')
    requireLink(!entries.has(targetKey))
    entries.set(targetKey,record)
  }
  for(const item of entries.values()){
    if(item.kind!=='reinspection')continue
    const correction=entries.get(key('correction',item.target.lot.id,item.finding.submissionId))
    requireLink(correction?.kind==='correction' && item.quantity===correction.quantity &&
      item.id!==correction.id && item.sha256!==correction.sha256 &&
      same(item.correction,{id:correction.id,revision:correction.revision,sha256:correction.sha256}) &&
      day(correction.issuedOn) && day(item.issuedOn) && correction.issuedOn<=item.issuedOn &&
      approvals.some(r=>same(r,item.approval)) && item.approval.version>item.finding.version &&
      item.approval.version>=item.target.lot.version && item.approval.quantity>=item.finding.quantity)
  }
  const select=(kind:Original['kind'])=>(records??[]).filter(row=>row.kind===kind)
  const certificates=(kind:'food'|'equipment')=>summary(select(kind),lots.length>0 &&
    lots.reduce((sum,lot)=>sum+lot.quantity,0)===purchase.quantity &&
    lots.every(lot=>entries.has(key(kind,lot.id))),today)
  const covered=(totals:Map<string,number>)=>findings.every(f=>totals.get(f.submissionId)===f.affected)
  const correction=summary(select('correction'),covered(corrected),today).state
  const reinspection=summary(select('reinspection'),correction==='matched' && covered(retested),today).state
  // Retain the quantity and edition for each actual link. Never apply one
  // lot's result to every lot merely because the order-level totals match.
  const corrections=(records??[]).flatMap(c=>{
    if(c.kind!=='correction')return []
    const lotId=c.target.lot.id
    const retest=entries.get(key('reinspection',lotId,c.finding.submissionId))
    const state=summary(retest?[c,retest]:[c],!!retest,today).state
    return [{lotId,rejectedVersion:c.finding.version,quantity:c.quantity,correction:status(c,today),
      reinspection:state,approvalVersion:retest?.kind==='reinspection'&&state==='matched'?retest.approval.version:null}]
  })
  const deliveries=[...incidents.values()].map(group=>deliveryEvidence(group,today))
  return {records,corrections,deliveries,result:{equipment:certificates('equipment'),food:certificates('food'),correction,reinspection}}
}
