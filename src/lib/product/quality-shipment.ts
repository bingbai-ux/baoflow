import type { SupabaseClient } from '@supabase/supabase-js'
import { isDeepStrictEqual as same } from 'node:util'
import { inspectionTotals, type DeliveryPlan, type StaffOrder } from '../fulfillment/model'
import { artworkId } from '../process/artwork'
import { validQuantity } from '../process/offer-format'
import type { compareQualityOriginals } from './quality-originals'

type Plan = {
  id:string; deal_id:string; order_id:string; client_id:string; factory_id:string; quantity:number; unit:string
  load:{lot_id:string}
  releases:{id:string; revision:number; submission_id:string}[]
  checks:{id:string; resolves:string|null; received_on:string; accepted:number; defective:number}[]
  receipts:{id:string; received_on:string; quantity:number}[]
}
// Retain the actual clearance and its approved QC submission on the server.
// A clearance revision and a QC version are independent sequences.
export type QualityRelease=Readonly<{
  planId:string;lotId:string;quantity:number;clearanceId:string;releaseRevision:number
  submissionId:string;releaseVersion:number
}>
type Correction=Awaited<ReturnType<typeof compareQualityOriginals>>['corrections'][number]
type DeliveryCorrection=Awaited<ReturnType<typeof compareQualityOriginals>>['deliveries'][number]
const uuid=(id:unknown):id is string=>typeof id==='string' && artworkId.test(id)
const compare=(a:{id:string},b:{id:string})=>a.id.localeCompare(b.id)
function requireLink(ok:unknown):asserts ok{
  if(!ok)throw Error('Shipment and inspection originals do not match')
}

// #9 does not expose resolves in the plan summary. Match each positive
// quantity to the receipt written by that exact inspection. A carrier scan
// or a recheck for another consignment of the same lot cannot resolve it.
function acceptance(plan:DeliveryPlan,row:Plan,documents:Map<string,DeliveryCorrection>){
  const totals=inspectionTotals(plan)
  requireLink(totals&&totals.remaining>=0&&Array.isArray(plan.open)&&Array.isArray(plan.inspections))
  const pending=new Map(row.checks.filter(c=>c.defective>0).map(c=>[c.id,c]))
  const receipts=new Map(row.receipts.map(r=>[r.id,r]))
  requireLink(receipts.size===row.receipts.length&&new Set(row.checks.map(c=>c.id)).size===row.checks.length)
  let accepted=0,rechecked=0,linked=0,reinspected=0,prevented=0
  const projected=row.checks.map(c=>{
    const {id,accepted:n,defective,received_on,resolves}=c
    requireLink(uuid(id)&&Number.isSafeInteger(n)&&n>=0&&Number.isSafeInteger(defective)&&defective>=0&&
      n+defective>0&&typeof received_on==='string')
    if(n){
      const receipt=receipts.get(id)
      requireLink(receipt?.quantity===n&&receipt.received_on===received_on)
      receipts.delete(id)
      accepted+=n
    }
    if(resolves!==null){
      const prior=pending.get(resolves)
      requireLink(prior&&prior.defective===n&&defective===0&&prior.received_on<=received_on)
      const record=documents.get(resolves)
      if(record){
        requireLink(record.planId===plan.id&&record.clearanceId===plan.clearance_id&&
          record.lotId===plan.lot_id&&record.recheckId===id&&record.quantity===n)
        documents.delete(resolves)
        if(record.state==='matched'&&record.issuedOn&&record.issuedOn>=prior.received_on){
          linked+=n
          if(record.reinspected)reinspected+=n
          if(record.prevented)prevented+=n
        }
      }
      pending.delete(resolves)
      rechecked+=n
    }
    return JSON.stringify([n,defective,received_on,resolves!==null])
  })
  const visible=plan.inspections.map(c=>JSON.stringify([c.accepted,c.defective,c.received_on,c.recheck]))
  const held=[...pending.values()].map(({id,defective,received_on})=>({id,defective,received_on}))
  requireLink(!receipts.size&&accepted===plan.accepted&&same(projected.sort(),visible.sort())&&
    same(held.sort(compare),plan.open.map(({id,defective,received_on})=>({id,defective,received_on})).sort(compare)))
  const hadDefects=rechecked>0||totals.held>0
  const coverage=(n:number)=>!hadDefects?'no_recorded_issue':!totals.held&&n===rechecked?'linked':'unverified'
  return {accepted,open:totals.held,rechecked,hadDefects,correction:coverage(linked),
    factoryReinspection:coverage(reinspected),prevention:coverage(prevented)}
}

// Only staff assigned to this PO reach this reader. Compare the release
// actually attached to each plan with the inspection that created its lot.
export async function qualityShipments(db:SupabaseClient,order:StaffOrder,company:string,factory:string,
  versions:Map<string,number>,lots:readonly {id:string;quantity:number;version:number}[],
  rounds:readonly {decision:string}[],corrections:readonly Correction[],deliveries:readonly DeliveryCorrection[]){
  const documents=new Map(deliveries.map(d=>[d.defectId,d]))
  requireLink(documents.size===deliveries.length)
  const manifest=new Map<string,Plan>()
  if(order.plans.length){
    const {data,count,error}=await db.from('shipment_plans').select(`
      id,deal_id,order_id,client_id,factory_id,quantity,unit:snapshot->>quantity_unit,
      load:fulfillment_loads(lot_id),releases:fulfillment_clearances(id,revision,submission_id),
      checks:fulfillment_inspections(id,resolves,received_on,accepted,defective),
      receipts:shipment_customer_receipts(id,received_on,quantity)`,{count:'exact'})
      .eq('order_id',order.id).eq('deal_id',order.deal_id).order('id').returns<Plan[]>()
    requireLink(!error&&data&&data.length===count&&count===order.plans.length)
    for(const row of data){
      requireLink(uuid(row.id)&&!manifest.has(row.id))
      manifest.set(row.id,{...row,releases:[...row.releases].sort((a,b)=>a.revision-b.revision),
        checks:[...row.checks].sort(compare),receipts:[...row.receipts].sort(compare)})
    }
  }
  const trace=[...manifest.values()]
  const planned=new Map<string,number>()
  const releases:QualityRelease[]=[]
  let open=0,hadDefects=false
  const shipments=order.plans.map(plan=>{
    const row=manifest.get(plan.id)
    const lot=lots.find(l=>l.id===plan.lot_id)
    requireLink(row&&lot&&row.order_id===order.id&&row.deal_id===order.deal_id&&row.client_id===company&&
      row.factory_id===factory&&row.unit===order.unit&&validQuantity(plan.quantity)&&row.quantity===plan.quantity&&
      row.load.lot_id===lot.id)
    manifest.delete(plan.id)
    planned.set(lot.id,(planned.get(lot.id)??0)+plan.quantity)
    const release=row.releases.at(-1)
    const version=release&&versions.get(release.submission_id)
    requireLink(release&&version&&version>=lot.version&&uuid(release.id)&&release.id===plan.clearance_id&&
      release.revision===plan.revision&&row.releases.every((r,i)=>r.revision===i+1)&&
      rounds[version-1]?.decision==='approved')
    const inspected=acceptance(plan,row,documents)
    open+=inspected.open
    hadDefects||=inspected.hadDefects
    // An original naming just part of a lot cannot identify which split
    // consignment contained those pieces. A newer QC version is not proof.
    const linked=corrections.filter(c=>c.lotId===lot.id&&c.quantity===lot.quantity&&
      c.reinspection==='matched'&&c.approvalVersion===version).map(c=>c.rejectedVersion)
    const line={planId:plan.id,lotId:lot.id,quantity:plan.quantity,releaseVersion:version,releaseRevision:release.revision}
    releases.push({...line,clearanceId:release.id,submissionId:release.submission_id})
    return {...line,lotVersion:lot.version,linkedRejections:linked,...inspected}
  })
  requireLink(!documents.size&&!manifest.size&&order.lots.every(l=>Number.isSafeInteger(l.remaining)&&l.remaining>=0&&
    l.remaining+(planned.get(l.id)??0)===l.quantity))
  return {trace,shipments,releases,received:{open,hadDefects}}
}
