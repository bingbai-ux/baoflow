import type { JobRequest, StaffScope } from '../contracts/work'
import type { PilotPolicy } from './engine'
import type { Assignment } from './lead'
import type { Review } from './review'
import type { CrmTarget } from './crm'

export type Draft = Readonly<{
  requestId:string; writerId:string; text:string; at:number; score:number|null
  assignment:Assignment; revision:number
}>
export type Assessment = Review & Readonly<{requestId:string; reviewerId:string; at:number}>
export type Binding = Readonly<{
  job:JobRequest; policy:PilotPolicy; stamp:string; assignment:Assignment; reviewerId:string
  crmTarget?:CrmTarget
}>
export type Reservation = Binding & Readonly<{
  attempt:number; clientId:string; contactTag:string; prior:Assessment|null
}>
export type Saved = Readonly<{
  attempt:number; draft:Draft; assessment:Assessment|null; previous:string|null; prior:Assessment|null
}>

// One companion to the existing job; never a worker, replacement CRM, or delivery queue.
// The adapter must recheck a lease inside the same transaction as the reservation,
// finish the job with the result atomically, and fence off a lost response on restart.
export interface GrowthArchive {
  // Required for a persisted CRM draft. Never fall back to a preview decision.
  forCrm?(target:CrmTarget,actor:StaffScope):Pick<GrowthArchive,'assess'|'decide'>
  // Compare a trusted source snapshot with the original on reopen. Null is
  // an observed withdrawal. Never clear a previous withdrawal on a retry.
  observe(job:JobRequest,assignment:Assignment,stamp:string|null):Promise<void>
  read(binding:Binding):Promise<Saved|null>
  // Decide synchronously under the same lock that serializes withdrawals.
  decide<T>(binding:Binding,check:(saved:Saved|null)=>T):Promise<T>
  reserve(entry:Reservation):Promise<void>
  finish(entry:Reservation,draft:Draft,used:number):Promise<void>
  hold(entry:Reservation):Promise<void>
  assess(binding:Binding,result:Assessment):Promise<void>
}

// JSONB may reorder keys, so compare the full set of fields in a stable order.
// Only internal DTOs are accepted here, never raw model, address or uploaded data.
export function stableRecord(value:unknown){
  return JSON.stringify(value,(_,field)=>{
    if(!field || typeof field!=='object'||Array.isArray(field))return field
    return Object.fromEntries(Object.entries(field).sort(([a],[b])=>a<b?-1:a>b?1:0))
  })
}

// Store only the digest. Include the original CRM identifiers and versions
// so neither removing the target nor presenting a newer grant can rebind it.
export function bindingRecord(b:Binding){
  const j=b.job
  return stableRecord([b.stamp,b.policy,b.assignment,b.reviewerId,j.kind,j.owner_id,j.request_id,j.source_id,j.revision,
    ...(b.crmTarget?[b.crmTarget]:[])])
}
