// Private #11 entry for a server-appointed creative worker. Original identity
// and the *current* permission to claim it have different lifetimes: only
// the former may be read after a withdrawal or a lost acknowledgement.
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
