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
  return {claim,match}
}
