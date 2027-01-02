import { stableRecord, validTime } from './archive'
import { databaseTime } from './clock'
import { checkCreativeCommit, trackCreativeSource } from './creative-transaction'
import type { Transaction } from './crm-save'
import type { PilotPolicy } from './engine'
import { requireActive } from './job-store'
import { canonicalId } from './lead'
import type { SalesQuota } from './sales-quota'
import type { JobRequest } from '../contracts/work'

type Ticket=Readonly<{jobId:string;job:JobRequest;attempt:number}>
type Bound=Ticket & Readonly<{rootId:string;campaignRevision:number;authority:string;binding:string}>
type Terms=Omit<SalesQuota['terms'],'assignment'> & Readonly<{assignment:'marketing'}>
type Reservation=Readonly<{
  id:string;revision:number;target:Bound;termsRevision:number
  reservedUnits:number;reservedJpy:number;expense:SalesQuota['expense']
}>
type Record=Omit<SalesQuota,'terms'|'charge'> & Readonly<{
  terms:Terms;policy:PilotPolicy;calls:number;units:number;stopped:boolean
  reservation:Reservation;invalidated:AbortSignal
}>

// Read only the owner's existing reservation, with inclusive usage totals.
// The same transaction must pin the unique allocation and the independent
// expense attribution until commit. Revoke on withdrawal even after restore.
// No network call, new reservation, release or charge is authorized here.
export type CreativeQuotaReader=(tx:Transaction,ticket:Ticket)=>Promise<readonly Record[]|null>

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('制作の原受付・利用枠・費用根拠を照合してください。再実行できません')
}
const amount=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
const id=(s:string)=>typeof s==='string'&&s.length>0&&s.trim()===s
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)

type Expense=NonNullable<SalesQuota['expense']>
function matches(ticket:Ticket,campaignId:string,expense:Expense){
  return ticket.job.kind==='draft'&&ticket.jobId===expense.jobId&&ticket.attempt===expense.attempt&&
    ticket.job.request_id===expense.requestId&&ticket.job.owner_id===expense.ownerId&&ticket.job.source_id===campaignId
}

// Bind each registered edition to its own private reader. The revision's
// inclusive usage totals can never supply a missing first receipt. Forward
// the original transaction and live records to verifyCreativeQuota unchanged.
export function bindCreativeQuota(target:Ticket&{rootId:string},read:CreativeQuotaReader,
  prior?:Readonly<{expense:Expense;read:CreativeQuotaReader}>):CreativeQuotaReader{
  const {job,jobId,attempt,rootId}=structuredClone(target)
  check(typeof window==='undefined'&&typeof read==='function'&&job.kind==='draft'&&attempt===1&&
    /^[1-9]\d*$/.test(jobId)&&amount(job.revision)&&job.revision>0&&
    [rootId,job.source_id,job.owner_id,job.request_id].every(canonicalId))
  const initial=prior?.read,first=prior&&structuredClone(prior.expense)
  if(rootId===job.request_id)check(!prior)
  else check(first&&typeof initial==='function'&&first.requestId===rootId&&first.ownerId===job.owner_id&&
    first.confirmed===true&&first.attempt===1&&first.jobId!==jobId&&/^[1-9]\d*$/.test(first.jobId))
  return async(tx,key)=>{
    if(same(key,{job,jobId,attempt}))return read(tx,key)
    check(first&&initial&&matches(key,job.source_id,first)&&key.job.revision<job.revision)
    const rows=await initial(tx,key)
    check(rows?.length===1&&same(rows[0].expense,first))
    return rows
  }
}

// Distinguish the narrowed reader from the general worker's budget reader.
// This records only the adapter type. The live appointment, its revocations
// and both actual charges are still checked independently on every read.
const reviewReaders=new WeakSet<CreativeQuotaReader>()
export function isAppointedCreativeQuota(read:CreativeQuotaReader){
  return reviewReaders.has(read)
}

// Limit the existing quota reader to the two receipts named by the
// independent appointment. Both tickets come from the stored job chain.
export function appointedCreativeQuota(read:CreativeQuotaReader,campaignId:string,
  first:Expense,revision:Expense):CreativeQuotaReader{
  const review:CreativeQuotaReader=async(tx,ticket)=>{
    const expense=ticket.job.request_id===first.requestId?first:revision
    check(matches(ticket,campaignId,expense))
    const rows=await read(tx,ticket)
    check(rows?.length===1&&rows[0].reservation.target.rootId===first.requestId&&same(rows[0].expense,expense))
    return rows
  }
  reviewReaders.add(review)
  return review
}

async function verifyEntry(read:CreativeQuotaReader,tx:Transaction,target:Bound,
  policy:PilotPolicy,used:number|null,initialFor?:string){
  const {job,jobId,attempt}=target
  check(typeof window==='undefined'&&job.kind==='draft'&&/^[1-9]\d*$/.test(jobId)&&attempt===1)
  if(initialFor!==undefined)check(used!==null&&id(initialFor)&&initialFor!==job.request_id&&target.rootId===job.request_id)
  const rows=await read(tx,structuredClone({job,jobId,attempt}))
  check(Array.isArray(rows)&&rows.length===1)
  const row:Record=rows[0]
  const {terms:t,policy:approved,reservation:r,allocatedJpy,calls,units,expense,appliedTo,invalidated}=row
  const initial=stableRecord(row)
  function current(at:number){
    requireActive(invalidated)
    check(row.invalidated===invalidated&&stableRecord(row)===initial&&validTime(at)&&t.validFrom<=at&&at<t.validUntil)
  }
  check(row.stopped===false&&policy.disabled===false&&same(approved,policy)&&
    t.assignment==='marketing'&&t.ownerId===job.owner_id&&t.policyVersion===policy.version&&
    amount(t.revision)&&t.revision>0&&validTime(t.validFrom)&&validTime(t.validUntil)&&
    amount(t.maxJpy)&&amount(t.perCallJpy)&&t.perCallJpy<=t.maxJpy&&
    amount(calls)&&calls>0&&calls<=policy.maxCalls&&amount(units)&&units<=policy.maxUnits&&
    amount(allocatedJpy)&&allocatedJpy<=t.maxJpy)
  check(id(r.id)&&amount(r.revision)&&r.revision>0&&r.termsRevision===t.revision&&
    same(r.target,target)&&r.reservedUnits===policy.unitsPerCall&&r.reservedJpy===t.perCallJpy)
  // A confirmed zero requires the same cost evidence as any other amount.
  // Never treat the budget ceiling or the model's unit count as an expense.
  if(used===null){
    check(expense===null&&r.expense===null&&appliedTo===null&&
      units>=r.reservedUnits&&allocatedJpy>=r.reservedJpy)
  }else{
    check(amount(used)&&used<=r.reservedUnits&&units>=used&&expense&&expense.confirmed===true&&
      id(expense.evidenceId)&&amount(expense.revision)&&expense.revision>0&&expense.jobId===jobId&&
      expense.requestId===job.request_id&&expense.ownerId===job.owner_id&&expense.attempt===attempt&&
      expense.model===policy.model&&expense.units===used&&amount(expense.amountJpy)&&
      expense.amountJpy<=r.reservedJpy&&allocatedJpy>=expense.amountJpy&&
      appliedTo===job.request_id&&same(r.expense,expense))
  }
  const reservation=stableRecord([t,approved,{...r,expense:null}])
  const receipt=stableRecord([reservation,expense])
  const at=await databaseTime(tx)
  current(at)
  trackCreativeSource(tx,{kind:'quota',campaignId:job.source_id,campaignRevision:target.campaignRevision,
    requestId:job.request_id,reservationId:r.id,revision:r.revision,termsRevision:t.revision,
    expenseId:expense?.evidenceId??null,expenseRevision:expense?.revision??null,validUntil:t.validUntil,
    ...(initialFor===undefined?{}:{initialFor})},invalidated)
  checkCreativeCommit(tx,current)
  return {reservation,receipt,current,at,row}
}

// The owner's totals already include this ticket. Only the original's
// confirmed consumption belongs in the lower bound, never its historic
// totals. Other reservations can share the same budget.
export async function verifyCreativeQuota(read:CreativeQuotaReader,tx:Transaction,target:Bound,
  policy:PilotPolicy,used:number|null,prior?:Readonly<{target:Bound;units:number}>){
  const {job,rootId}=target
  if(prior){
    const first=prior.target
    check(first.rootId===rootId&&first.job.request_id===rootId&&first.jobId!==target.jobId&&
      first.job.owner_id===job.owner_id&&first.job.source_id===job.source_id&&first.job.revision<job.revision&&
      first.campaignRevision===target.campaignRevision&&first.authority===target.authority)
  }else check(rootId===job.request_id)
  const initial=prior&&await verifyEntry(read,tx,prior.target,policy,prior.units,job.request_id)
  const entry=await verifyEntry(read,tx,target,policy,used)
  const {row,reservation,receipt}=entry
  if(initial){
    initial.current(entry.at)
    const first=initial.row.expense
    check(first&&amount(first.amountJpy)&&same(initial.row.terms,row.terms)&&
      initial.row.reservation.id!==row.reservation.id&&first.evidenceId!==row.expense?.evidenceId&&
      row.calls>=2&&row.units-(used??row.reservation.reservedUnits)>=first.units&&
      row.allocatedJpy-(row.expense?.amountJpy??row.reservation.reservedJpy)>=first.amountJpy)
  }
  return {reservation,receipt,initialReceipt:initial?.receipt??null,amountJpy:row.expense?.amountJpy??null,
    current(at:number){initial?.current(at);entry.current(at)}}
}
