import type { JobRequest } from '../contracts/work'
import type { PilotPolicy } from './engine'
import type { Assignment } from './lead'
import type { Review } from './review'

export type Draft = Readonly<{
  requestId:string; writerId:string; text:string; at:number; score:number|null
  assignment:Assignment; revision:number
}>
export type Assessment = Review & Readonly<{requestId:string; reviewerId:string; at:number}>
export type Binding = Readonly<{
  job:JobRequest; policy:PilotPolicy; stamp:string; assignment:Assignment; reviewerId:string
}>
export type Reservation = Binding & Readonly<{
  attempt:number; clientId:string; contactTag:string; previous:string|null
}>
export type Saved = Readonly<{
  attempt:number; draft:Draft; assessment:Assessment|null; prior:Assessment|null
}>

// One companion to the existing job; never a worker, replacement CRM, or delivery queue.
// The adapter must recheck a lease inside the same transaction as the reservation,
// finish the job with the result atomically, and fence off a lost response on restart.
export interface GrowthArchive {
  read(binding:Binding):Promise<Saved|null>
  reserve(entry:Reservation):Promise<void>
  finish(entry:Reservation,draft:Draft,used:number):Promise<void>
  hold(entry:Reservation):Promise<void>
  assess(binding:Binding,result:Assessment):Promise<void>
}
