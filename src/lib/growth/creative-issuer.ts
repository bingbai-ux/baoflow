// Private case service. Pin the set of issuers, never the data they return.
// Each owner still reads its own current original on the supplied transaction.
import type { CreativeDispatch } from './creative-assigned'
import { connectCreativeService } from './creative-owner'
import type { CreativeQuotaReader } from './creative-quota'
import type { RecoveryRoster } from './creative-recovery'
import { checkCreativeCommit, type CreativeSession } from './creative-transaction'
import { requireActive } from './job-store'
import { canonicalId } from './lead'

type Service=Parameters<typeof connectCreativeService>[1]
export type CreativeIssuer=Readonly<{
  dealId:string
  service:Service & {dispatch:CreativeDispatch;quota:CreativeQuotaReader}
  roster:RecoveryRoster
  // Invalidate on owner replacement, even on a temporary change. This
  // signal is separate from a worker's right to start a particular job.
  invalidated:AbortSignal
}>

// A review never starts a worker or restarts a job. The independent
// reviewer uses the existing completed draft and its registered assignment.
export type CreativeReviewIssuer=Pick<CreativeIssuer,'dealId'|'invalidated'> & Readonly<{
  service:Pick<CreativeIssuer['service'],'planning'|'writer'|'current'|'quota'|'retain'>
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
  return connectCreativeService(session,{
    ...service,...bindings,
    get dispatch(){active();return dispatch},
    get quota(){active();return bindings.quota},
  },dealId,identify,{
    original:guarded(roster.original.bind(roster)),pin:guarded(roster.pin.bind(roster)),
    stopped:guarded(roster.stopped.bind(roster)),
  })
}

export function connectIssuedCreativeReview(session:CreativeSession,dealId:string,
  read:()=>CreativeReviewIssuer|null,identify?:Parameters<typeof connectCreativeService>[3]){
  check(typeof window==='undefined'&&canonicalId(dealId))
  const issued=read()
  check(issued&&issued.dealId===dealId&&issued.service?.planning)
  const {bindings,active}=bindOwners(issued,dealId,read,()=>[])
  return connectCreativeService(session,{
    ...bindings,get quota(){active();return bindings.quota},
    async current(tx,actor,id,lock){
      if(actor.role!=='admin')return null
      const record=await bindings.current(tx,actor,id,lock)
      return record?.assignment.reviewerId===actor.actorId?record:null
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
