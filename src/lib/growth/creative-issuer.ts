// Private case service. Pin the set of issuers, never the data they return.
// Each owner still reads its own current original on the supplied transaction.
import { stableRecord } from './archive'
import { readAssignedDraftOriginal, type CreativeDispatch } from './creative-assigned'
import { connectCreativeService } from './creative-owner'
import type { CreativeQuotaReader } from './creative-quota'
import type { RecoveryRoster } from './creative-recovery'
import { checkCreativeCommit, type CreativeSession } from './creative-transaction'
import { requireActive } from './job-store'
import { canonicalId } from './lead'
import type { SalesQuota } from './sales-quota'

type Service=Parameters<typeof connectCreativeService>[1]
export type CreativeIssuer=Readonly<{
  dealId:string
  service:Service & {dispatch:CreativeDispatch;quota:CreativeQuotaReader}
  roster:RecoveryRoster
  // Invalidate on owner replacement, even on a temporary change. This
  // signal is separate from a worker's right to start a particular job.
  invalidated:AbortSignal
}>

// Read-only projection of the independent appointment owner's existing
// records. Invalidate on any change, including an undo, through commit ACK.
type Expense=NonNullable<SalesQuota['expense']>
export type CreativeReviewAppointment=Readonly<{
  dealId:string;campaignId:string;reviewerId:string;ownerId:string;directorId:string
  salesRequestId:string;requestId:string;permitId:string;permitRevision:number
  initialExpense:Expense;revisedExpense:Expense;invalidated:AbortSignal
}>

// A review never starts a worker or restarts a job. The independent
// reviewer uses the existing completed draft and its registered assignment.
export type CreativeReviewIssuer=Pick<CreativeIssuer,'dealId'|'invalidated'> & Readonly<{
  service:Pick<CreativeIssuer['service'],'planning'|'writer'|'current'|'quota'|'retain'>
  appointment?:()=>CreativeReviewAppointment|null
}>

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('制作の受付・担当・権利・費用の発行元を再確認してください')
}

// read() returns the current server binding synchronously, without I/O.
// Reopening after a lost ACK still requires the original, an independent
// recovery appointment and the existing retained database decision.
export function connectIssuedCreativeService(session:CreativeSession,dealId:string,
  read:()=>CreativeIssuer|null,identify?:Parameters<typeof connectCreativeService>[3]){
  check(typeof window==='undefined'&&canonicalId(dealId))
  const issued=read()
  check(issued&&issued.dealId===dealId&&issued.service?.dispatch&&issued.service.planning&&issued.roster)
  const {service,roster}=issued
  const {dispatch}=service
  const {guarded,active,bindings}=bindOwners(issued,dealId,read,()=>{
    check(issued.roster===roster&&service.dispatch===dispatch)
    return [dispatch.original,dispatch.pin,dispatch.claimAssignedDraft,roster.original,roster.pin,roster.stopped]
  })
  const selected:CreativeDispatch={
    original:guarded(readAssignedDraftOriginal(dispatch.original.bind(dispatch))),
    pin:guarded(dispatch.pin.bind(dispatch)),
    claimAssignedDraft:dispatch.claimAssignedDraft,
  }
  return connectCreativeService(session,{
    ...service,...bindings,
    get dispatch(){active();return selected},
    get quota(){active();return bindings.quota},
  },dealId,identify,{
    original:guarded(roster.original.bind(roster)),pin:guarded(roster.pin.bind(roster)),
    stopped:guarded(roster.stopped.bind(roster)),
  })
}

function pinAppointment(issued:CreativeReviewIssuer){
  if(!('appointment' in issued))return null
  const read=issued.appointment
  check(typeof read==='function')
  const record=read.call(issued)
  check(record)
  const {dealId,campaignId,reviewerId,ownerId,directorId,salesRequestId,requestId,permitId,permitRevision,
    initialExpense:first,revisedExpense:next,invalidated}=record
  const amount=(n:unknown)=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0
  check(first&&next&&dealId===issued.dealId&&
    [dealId,campaignId,reviewerId,ownerId,directorId,salesRequestId,requestId,first.requestId,permitId].every(canonicalId)&&
    new Set([reviewerId,ownerId,directorId]).size===3&&new Set([salesRequestId,first.requestId,requestId]).size===3&&
    amount(permitRevision)&&permitRevision>0&&next.requestId===requestId&&
    first.jobId!==next.jobId&&first.evidenceId!==next.evidenceId&&
    [first,next].every(e=>e.confirmed===true&&e.ownerId===ownerId&&e.attempt===1&&
      typeof e.jobId==='string'&&/^[1-9]\d*$/.test(e.jobId)&&typeof e.evidenceId==='string'&&
      !!e.evidenceId&&e.evidenceId===e.evidenceId.trim()&&amount(e.revision)&&e.revision>0&&
      typeof e.model==='string'&&e.model.trim()&&amount(e.units)&&amount(e.amountJpy)))
  const version=stableRecord(record)
  return {record,active(){
    check(issued.appointment===read&&read.call(issued)===record&&record.invalidated===invalidated&&
      stableRecord(record)===version)
    requireActive(invalidated)
  }}
}

export function connectIssuedCreativeReview(session:CreativeSession,dealId:string,
  read:()=>CreativeReviewIssuer|null,identify?:Parameters<typeof connectCreativeService>[3]){
  check(typeof window==='undefined'&&canonicalId(dealId))
  const issued=read()
  check(issued&&issued.dealId===dealId&&issued.service?.planning)
  const pin=pinAppointment(issued),a=pin?.record
  const {bindings,active}=bindOwners(issued,dealId,read,()=>{
    if(pin)pin.active()
    else check(!('appointment' in issued))
    return []
  })
  // The existing storage readers still validate the full #11 chain, terms,
  // usage and grant. Only compare the independent appointment's coordinates.
  const quota:CreativeQuotaReader=async(tx,ticket)=>{
    if(a)check(ticket.jobId===a.revisedExpense.jobId&&ticket.attempt===a.revisedExpense.attempt&&
      ticket.job.request_id===a.requestId&&ticket.job.owner_id===a.ownerId&&ticket.job.source_id===a.campaignId)
    const rows=await bindings.quota(tx,ticket)
    if(a)check(rows?.length===1&&rows[0].reservation.target.rootId===a.initialExpense.requestId&&
      stableRecord(rows[0].expense)===stableRecord(a.revisedExpense))
    return rows
  }
  return connectCreativeService(session,{
    ...bindings,get quota(){active();return quota},
    async current(tx,actor,id,lock){
      if(actor.role!=='admin'||a&&actor.actorId!==a.reviewerId)return null
      const row=await bindings.current(tx,actor,id,lock)
      if(!row||row.assignment.reviewerId!==actor.actorId)return null
      if(!a)return row
      check(id===a.dealId&&row.assignment.target.dealId===id&&row.assignment.ownerId===a.ownerId&&
        row.assignment.requestId===a.salesRequestId&&row.event.eventId===a.requestId&&
        row.campaign.directorId===a.directorId&&row.campaign.id===a.campaignId)
      return {...row,invalidated:AbortSignal.any([row.invalidated,a.invalidated])}
    },
    planning:{...bindings.planning,async plan(...args){
      const plan=await bindings.planning.plan(...args)
      if(a)check(plan&&plan.permitId===a.permitId&&plan.permitRevision===a.permitRevision)
      return plan
    }},
    async retain(tx,keys){
      if(a)check(keys.length===3&&keys.every(k=>k.campaignId===a.campaignId)&&
        keys.some(k=>k.kind==='assignment'&&k.dealId===a.dealId&&k.salesRequestId===a.salesRequestId&&k.requestId===a.requestId)&&
        keys.some(k=>k.kind==='rights'&&k.permitId===a.permitId&&k.permitRevision===a.permitRevision)&&
        keys.some(k=>k.kind==='quota'&&k.requestId===a.requestId&&k.expenseId===a.revisedExpense.evidenceId&&
          k.expenseRevision===a.revisedExpense.revision))
      return bindings.retain(tx,keys)
    },
  },dealId,identify).reviewDesk()
}

function bindOwners(issued:CreativeReviewIssuer,dealId:string,read:()=>CreativeReviewIssuer|null,
  additional:()=>readonly unknown[]){
  const {service,invalidated}=issued
  const {planning,writer,current,quota,retain}=service
  const owners=()=>[service.writer,service.current,service.retain,service.quota,planning.plan,planning.permit,...additional()]
  const bound=owners()
  check(bound.every(owner=>typeof owner==='function'))
  const active=()=>{
    check(read()===issued&&issued.dealId===dealId&&issued.invalidated===invalidated&&
      issued.service===service&&service.planning===planning&&owners().every((owner,i)=>owner===bound[i]))
    requireActive(invalidated)
  }
  function guarded<Args extends unknown[],T>(readOwner:(...args:Args)=>Promise<T>){
    return async(...args:Args)=>{
      active()
      const result=await readOwner(...args)
      active()
      return result
    }
  }
  active()
  const bindings:CreativeReviewIssuer['service']={
    quota:guarded(quota.bind(service)),
    planning:{plan:guarded(planning.plan.bind(planning)),permit:guarded(planning.permit.bind(planning))},
    writer:guarded(writer.bind(service)),
    current:guarded(current.bind(service)),
    async retain(tx,keys){
      active()
      const held=await retain.call(service,tx,keys)
      active()
      if(!held)return null
      const confirm=held.confirmed
      check(typeof confirm==='function')
      function retained(){
        active()
        check(held?.confirmed===confirm)
      }
      checkCreativeCommit(tx,retained)
      // Do not snapshot mutable ownership or approval coordinates. The
      // transaction owner must still detect their replacement through ACK.
      return {
        get transaction(){return held.transaction},
        get records(){return held.records},
        get invalidated(){return held.invalidated},
        confirmed(){
          retained()
          const result=confirm.call(held)
          retained()
          return result
        },
      }
    },
  }
  return {active,guarded,bindings}
}
