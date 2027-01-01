// Server projection of the owner's existing budget and the single draft
// receipt. Amounts are supplied by their owners, never converted from units.
import { createHash } from 'node:crypto'
import { stableRecord, validTime } from './archive'
import { CrmReadError } from './crm'
import type { ArchiveReceipt, ArchiveSnapshot } from './crm-archive'
import type { DraftAssignment } from './job-store'

type Terms=Readonly<{
  ownerId:string;assignment:'sales';revision:number;policyVersion:string;validFrom:number;validUntil:number
  maxJpy:number;perCallJpy:number
}>
type Expense=Readonly<{
  evidenceId:string;revision:number;confirmed:boolean;jobId:string;requestId:string
  ownerId:string;attempt:number;model:string;units:number;amountJpy:number|null
}>
export type SalesCharge=Readonly<{terms:string;binding:string;reservedJpy:number;expense:Expense|null}>
export type SalesQuota=Readonly<{
  terms:Terms
  // Includes unsettled and held reservations. The charge is a field of
  // this request's original receipt, not another payment or expense row.
  allocatedJpy:number;charge:SalesCharge|null
  // Independently supplied final usage. Pin its unique ID and existing
  // attribution through commit, including on a retry after a lost reply.
  expense:Expense|null;appliedTo:string|null
}>
function check(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}
const amount=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
function reservation(row:ArchiveSnapshot,receipt:ArchiveReceipt):SalesCharge{
  const {terms}=row.quota!
  return {terms:createHash('sha256').update(stableRecord([terms,row.policy])).digest('hex'),
    binding:receipt.binding,reservedJpy:terms.perCallJpy,expense:null}
}
function actual(a:DraftAssignment,row:ArchiveSnapshot,units:number){
  const {expense:e,terms}=row.quota!
  check(e&&e.confirmed===true&&typeof e.evidenceId==='string'&&e.evidenceId.trim()&&
    amount(e.revision)&&e.revision>0&&e.ownerId===a.ownerId&&e.requestId===a.requestId&&
    e.jobId===row.receipt?.jobId&&e.attempt===row.receipt.attempt&&e.model===row.policy.model&&
    amount(e.units)&&e.units===units&&amount(e.amountJpy)&&e.amountJpy<=terms.perCallJpy)
  const {evidenceId,revision,confirmed,jobId,requestId,ownerId,attempt,model,amountJpy}=e
  return {evidenceId,revision,confirmed,jobId,requestId,ownerId,attempt,model,units,amountJpy}
}

export function checkSalesQuota(a:DraftAssignment,row:ArchiveSnapshot,at:number){
  const {receipt:r,quota:q}=row
  if(!q)throw new CrmReadError('unavailable')
  const {terms:t,allocatedJpy,charge}=q
  check(t.assignment==='sales'&&t.ownerId===a.ownerId&&t.policyVersion===row.policy.version&&
    amount(t.revision)&&t.revision>0&&validTime(t.validFrom)&&validTime(t.validUntil)&&
    t.validFrom<=at&&at<t.validUntil&&amount(t.maxJpy)&&amount(t.perCallJpy)&&
    amount(allocatedJpy)&&allocatedJpy<=t.maxJpy)
  if(!r)check(charge===null&&q.appliedTo===null&&q.expense===null)
  else{
    const expense=r.state==='received'?actual(a,row,r.units):null
    check(same(charge,{...reservation(row,r),expense})&&
      q.appliedTo===(expense?r.requestId:null)&&allocatedJpy>=(expense?.amountJpy??t.perCallJpy))
  }
  return q
}

// Both transitions replace the same receipt under the existing owner lock.
// A missing expense leaves the reservation for human reconciliation.
export function reserveSalesQuota(row:ArchiveSnapshot,receipt:ArchiveReceipt){
  const q=row.quota!
  check(!row.receipt&&q.terms.perCallJpy<=q.terms.maxJpy-q.allocatedJpy)
  return reservation(row,receipt)
}
export function settleSalesQuota(a:DraftAssignment,row:ArchiveSnapshot,used:number){
  const q=row.quota!
  check(row.receipt?.state==='reserved'&&q.charge&&q.charge.expense===null&&q.appliedTo===null)
  return {...q.charge,expense:actual(a,row,used)}
}
export function checkQuotaWrite(before:ArchiveSnapshot,after:ArchiveSnapshot,charge:SalesCharge){
  const prev=before.quota!,next=after.quota!
  const amountAfter=charge.expense
    ?prev.allocatedJpy-charge.reservedJpy+charge.expense.amountJpy!
    :prev.allocatedJpy+charge.reservedJpy
  check(same(prev.terms,next.terms)&&same(next.charge,charge)&&next.allocatedJpy===amountAfter)
}
