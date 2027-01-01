// Private #11 entry for a server-appointed creative worker. Original identity
// and the *current* permission to claim it have different lifetimes: only
// the former may be read after a withdrawal or a lost acknowledgement.
import { stableRecord } from './archive'
import type { Transaction } from './crm-save'
import { requireActive } from './job-store'
import { retainCreativeClaim } from './creative-transaction'
import { canonicalId } from './lead'

type Receipt=Readonly<{dealId:string;campaignRevision:number;rootId:string;jobId:string;
  ownerId:string;requestId:string;sourceId:string;revision:number}>
type Start=Pick<Receipt,'jobId'|'ownerId'|'requestId'|'sourceId'|'revision'>&Readonly<{
  attempt:0;appointmentId:string;appointmentRevision:number
}>
type Pin=Start & Readonly<{transaction:Transaction;action:'claim-draft';legacyStopped:boolean;
  legacyInUse:number;invalidated:AbortSignal;confirmed():boolean|null}>
type Guard=Readonly<{invalidated:AbortSignal;beforeCommit():void;confirmed():boolean}>

// Supply #11's claimAssignedDraft directly. The operator must resolve the
// retained original even after reconnect, never substitute the latest
// request, and fence old processes at the source until the DB decides.
// pin must not yield an appointment on an unresolved acknowledgement.
export interface CreativeDispatch {
  original(tx:Transaction,dealId:string):Promise<Receipt & Readonly<{
    appointmentId:string;appointmentRevision:number;invalidated:AbortSignal
  }>|null>
  pin(tx:Transaction):Promise<Pin|null>
  claimAssignedDraft(tx:Transaction,original:Start,owner:{
    pin(tx:Transaction):Promise<Pin|null>
    retain(tx:Transaction,guard:Guard):boolean
  }):Promise<{id:string}|null>
}

// These are two server-owned reads on the writer, not a cached supervisor
// flag. The appointment points at the exact retirement edition for this
// unstarted attempt. Each owner must hold its current record through ACK,
// invalidate even on a temporary change and return null on an unresolved
// earlier decision. No local process state can establish a durable stop.
type HeldAttempt=Omit<Start,'appointmentId'|'appointmentRevision'> &
  Pick<Pin,'transaction'|'invalidated'|'confirmed'> & Readonly<{retirementRevision:number}>
export type AssignedDraftSources=Readonly<{
  retirement(tx:Transaction):Promise<HeldAttempt & Pick<Pin,'legacyStopped'|'legacyInUse'>|null>
  appointment(tx:Transaction):Promise<HeldAttempt & Start & Readonly<{action:'claim-draft'|'lookup'|'recover'}>|null>
}>

// Bind only the start capability. Original lookup has its own authorization
// and must remain available if either of these owners cannot be reached.
export function bindAssignedDraftPin(sources:AssignedDraftSources|null,attached=()=>true):CreativeDispatch['pin']{
  const missing=async()=>null
  if(typeof window!=='undefined'||!sources)return missing
  const {retirement,appointment}=sources
  if(typeof retirement!=='function'||typeof appointment!=='function'||Object.is(retirement,appointment))return missing
  const bound=()=>attached()&&sources.retirement===retirement&&sources.appointment===appointment
  return async tx=>{
    if(!tx||typeof tx.query!=='function'||!bound())return null
    const stop=await retirement.call(sources,tx)
    if(!stop||!bound())return null
    const {jobId,ownerId,requestId,sourceId,revision,retirementRevision}=stop
    if(typeof jobId!=='string'||!/^[1-9]\d*$/.test(jobId)||![ownerId,requestId,sourceId].every(canonicalId)||
      !Number.isSafeInteger(revision)||revision<=0||!Number.isSafeInteger(retirementRevision)||retirementRevision<=0)return null
    function hold(row:HeldAttempt){
      const {invalidated,confirmed}=row
      return ()=>row.transaction===tx&&row.invalidated===invalidated&&invalidated instanceof AbortSignal&&
        !invalidated.aborted&&typeof confirmed==='function'&&row.confirmed===confirmed&&
        row.jobId===jobId&&row.ownerId===ownerId&&row.requestId===requestId&&row.sourceId===sourceId&&
        row.revision===revision&&row.attempt===0&&row.retirementRevision===retirementRevision
    }
    const held=hold(stop)
    const stopped=()=>bound()&&held()&&stop.legacyStopped===true&&stop.legacyInUse===0
    if(!stopped())return null
    const work=await appointment.call(sources,tx)
    if(!work||Object.is(work,stop)||!stopped())return null
    const {appointmentId,appointmentRevision}=work
    if(!canonicalId(appointmentId)||!Number.isSafeInteger(appointmentRevision)||appointmentRevision<=0)return null
    const assigned=hold(work)
    if(!assigned()||work.action!=='claim-draft')return null
    const changed=new AbortController()
    const invalidated=AbortSignal.any([stop.invalidated,work.invalidated,changed.signal])
    const current=()=>{
      if(!stopped()||!assigned()||work.action!=='claim-draft'||work.appointmentId!==appointmentId||
        work.appointmentRevision!==appointmentRevision)changed.abort()
      return !invalidated.aborted
    }
    return Object.freeze({
      jobId,ownerId,requestId,sourceId,revision,attempt:0,appointmentId,appointmentRevision,
      transaction:tx,action:'claim-draft',invalidated,
      get legacyStopped(){return current()},
      get legacyInUse(){return stop.legacyInUse},
      confirmed(){
        if(current()&&stop.confirmed()===true&&current()&&work.confirmed()===true&&current())return true
        changed.abort()
        return null
      },
    } as const)
  }
}

export class AssignedClaimUnconfirmed extends Error {
  readonly next='lookupRecovery'
  constructor(){super('別の照会担当者が元の制作受付だけを確認してください')}
}

function check(test:unknown):asserts test{
  if(!test)throw Error('制作の元受付・旧処理の停止・専用担当を確認してください')
}
// Resolve only the retained work item on this writer. #11 has no worker
// appointment registry: the independent owner must still provide the
// original request and appointment, including after an unknown response.
// A completed or stopped ticket remains identifiable for recovery lookup.
// Its status never implies permission to claim it again.
export function readAssignedDraftOriginal(read:CreativeDispatch['original']):CreativeDispatch['original']{
  return async(tx,dealId)=>{
    check(typeof window==='undefined'&&canonicalId(dealId))
    const ticket=await read(tx,dealId)
    if(!ticket)return null
    const {invalidated,jobId,ownerId,requestId,sourceId,revision,rootId,campaignRevision}=ticket
    requireActive(invalidated)
    const snapshot=stableRecord(ticket)
    check(ticket.dealId===dealId&&[ownerId,requestId,sourceId,rootId].every(canonicalId)&&
      typeof jobId==='string'&&/^[1-9]\d*$/.test(jobId)&&
      Number.isSafeInteger(revision)&&revision>0&&Number.isSafeInteger(campaignRevision)&&campaignRevision>0)
    const archive={dealId,writerId:ownerId,campaignId:sourceId,campaignRevision,rootId,requestId,revision}
    const {rows}=await tx.query<{id:string}>(`
      select id::text from bao_jobs.work
        where owner_id=auth.uid() and owner_id=$1 and kind='draft' and request_id=$2
          and source_id=$3 and revision=$4 and sales_archive is null
          and creative_archive @> $5::jsonb limit 2`,
      [ownerId,requestId,sourceId,revision,JSON.stringify(archive)])
    requireActive(invalidated)
    if(rows.length!==1||rows[0].id!==jobId)return null
    check(ticket.invalidated===invalidated&&stableRecord(ticket)===snapshot)
    return ticket
  }
}

export type AssignedClaim=(tx:Transaction,key:Receipt)=>Promise<{id:string;invalidated:AbortSignal}|null>

// This identifies the adapter, not persistent authority. The writer must
// still retain the actual original, stop and assignment on each claim.
const assignedClaims=new WeakSet<AssignedClaim>()
export function isAssignedClaim(claim:AssignedClaim){
  return assignedClaims.has(claim)
}

export function bindCreativeDispatch(dealId:string,read:()=>CreativeDispatch|null|undefined){
  const source=read()
  check(source&&canonicalId(dealId)&&typeof source.original==='function'&&
    typeof source.pin==='function'&&typeof source.claimAssignedDraft==='function')
  async function match(tx:Transaction,key:Receipt){
    check(source&&source===read()&&key.dealId===dealId)
    const original=await source.original(tx,dealId)
    check(original)
    const {invalidated,appointmentId,appointmentRevision}=original
    const current=()=>{
      requireActive(invalidated)
      check(source===read()&&original.invalidated===invalidated&&original.dealId===dealId&&
        original.campaignRevision===key.campaignRevision&&original.rootId===key.rootId&&
        original.jobId===key.jobId&&original.ownerId===key.ownerId&&original.requestId===key.requestId&&
        original.sourceId===key.sourceId&&original.revision===key.revision&&
        original.appointmentId===appointmentId&&original.appointmentRevision===appointmentRevision)
    }
    current()
    return {current,invalidated,appointmentId,appointmentRevision}
  }
  const claim:AssignedClaim=async(tx,key)=>{
    const original=await match(tx,key)
    const {appointmentId,appointmentRevision}=original
    check(canonicalId(appointmentId)&&Number.isSafeInteger(appointmentRevision)&&appointmentRevision>0)
    const {jobId,ownerId,requestId,sourceId,revision}=key
    let pinned=false
    let signal:AbortSignal|undefined
    const job=await source.claimAssignedDraft(tx,Object.freeze({
      jobId,ownerId,requestId,sourceId,revision,attempt:0,appointmentId,appointmentRevision,
    }),{
      async pin(connection){
        check(connection===tx&&!pinned)
        original.current()
        const grant=await source.pin(tx)
        original.current()
        pinned=!!grant&&grant.transaction===tx
        return grant
      },
      retain(connection,guard){
        check(connection===tx&&pinned&&!signal)
        original.current()
        signal=AbortSignal.any([original.invalidated,guard.invalidated])
        return retainCreativeClaim(tx,key,{
          invalidated:signal,
          beforeCommit(){original.current();guard.beforeCommit()},
          confirmed(){original.current();return guard.confirmed()},
        })
      },
    })
    check(signal&&(!job||job.id===jobId))
    requireActive(signal)
    original.current()
    return job?{id:job.id,invalidated:signal}:null
  }
  assignedClaims.add(claim)
  return {claim,match}
}
