import type { JobRequest, StaffScope } from '../contracts/work'
import type { PilotPolicy } from './engine'
import type { Assignment } from './lead'
import type { Review } from './review'
import type { CrmTarget, readCrmFields } from './crm'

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
  // Epoch milliseconds from the job and archive, never from the reviewer.
  times?:Readonly<{started:number;finished:number;recorded:number|null;handed:number|null;read:number}>
}>

export function validTime(at:number){
  return Number.isSafeInteger(at) && Number.isFinite(new Date(at).getTime())
}
export function inOrder(draft:Draft,review:Assessment|null,now:number){
  return validTime(now)&&validTime(draft.at)&&draft.at<=now&&
    (!review||(validTime(review.at)&&draft.at<=review.at&&review.at<=now))
}
export function receiptInOrder(row:Saved){
  const {draft,assessment,times:t}=row
  if(!t||!validTime(t.started)||!validTime(t.finished)||!inOrder(draft,assessment,t.read)||
    t.started>draft.at||draft.at>t.finished||t.finished>t.read)return false
  if(!assessment)return t.recorded===null&&t.handed===null
  return t.recorded!==null&&validTime(t.recorded)&&t.finished<=t.recorded&&assessment.at<=t.recorded&&
    t.recorded<=t.read&&(t.handed===null||(assessment.decision==='recommend'&&validTime(t.handed)&&
      t.recorded<=t.handed&&t.handed<=t.read))
}

// A server-side check on the existing private transaction. The host must
// keep the assignment pinned through commit. Never accept it from the form.
export type ReviewerCheck=(tx:Parameters<typeof readCrmFields>[0])=>Promise<AbortSignal>
type Decisions=Pick<GrowthArchive,'read'|'assess'|'decide'>
export type CrmDecisions=Decisions & {
  forReviewer(check:ReviewerCheck):Decisions
  // Owner-only historical read. No authority to assess or hand off.
  readAssigned?(binding:Binding,check:ReviewerCheck):Promise<Saved|null>
  finishAssigned(entry:Reservation,draft:Draft,used:number,check:ReviewerCheck):Promise<void>
}

// One companion to the existing job; never a worker, replacement CRM, or delivery queue.
// The adapter must recheck a lease inside the same transaction as the reservation,
// finish the job with the result atomically, and fence off a lost response on restart.
export interface GrowthArchive {
  // Required for a persisted CRM draft. Never fall back to a preview decision.
  forCrm?(target:CrmTarget,actor:StaffScope):CrmDecisions
  // Compare a trusted source snapshot with the original on reopen. Null is
  // an observed withdrawal. Never clear a previous withdrawal on a retry.
  observe(job:JobRequest,assignment:Assignment,stamp:string|null):Promise<void>
  read(binding:Binding):Promise<Saved|null>
  // Decide synchronously under the same lock that serializes withdrawals.
  decide<T>(binding:Binding,check:(saved:Saved|null)=>T):Promise<T>
  // Only true for the exact live first reservation. 'held' requires the
  // same sealed reservation AND a job stopped for review without a result.
  // Neither a job status alone nor an unavailable reader proves either.
  reserved?(expected:Reservation):Promise<boolean|'held'>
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
