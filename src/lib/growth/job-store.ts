// Server-only ports. The host binds db to the authenticated sales owner.
// No session switch, public action, queue creation or retry loop.
import { createHash } from 'node:crypto'
import type { JobRequest, StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import { CrmReadError, readCrmFields, type CrmTarget } from './crm'
import type { Database, Transaction } from './crm-save'
import type { DeskServices } from './desk'
import type { DraftLease } from './engine'
import { canonicalId } from './lead'

export type DraftAssignment=Readonly<{requestId:string;ownerId:string;target:CrmTarget;reviewerId:string}>
// Read a current #11 recovery assignment only. The host verifies that the
// operator is authorised for this attempt and invalidates even on reassignment
// followed by restoration. No registration, provider call or delivery receipt.
type RecoveryDuty=Readonly<{
  jobId:string;lease:DraftLease;operatorId:string;revoked:AbortSignal
  // Explicit permission to refer *this* attempt for reconciliation only.
  // A duty alone never confers this permission.
  canRefer?:true
}>
export type DraftRegistry={
  // Resolve one current assignment or fail on ambiguity. Reserve its request
  // AND owner/consultation/revision exactly once in this transaction.
  find(tx:Transaction,ownerId:string,dealId:string):Promise<DraftAssignment|null>
  // Resolve only a previously saved follow event on the next lead version.
  previousFollow?(tx:Transaction,ownerId:string,dealId:string):Promise<DraftAssignment|null>
  register(tx:Transaction,assignment:DraftAssignment):Promise<void>
  // #9 pins the project, contact suppression keys (including shared and
  // unlinked records) and transfers in its own writer order through commit.
  lockScope(tx:Transaction,assignment:DraftAssignment):Promise<AbortSignal>
  // Pin the actual review assignment and prevent competing registrations.
  pin(tx:Transaction,assignment:DraftAssignment):Promise<AbortSignal>
  // #11 owns admission and acquisition. No exercise-wide advisory key here.
  enqueue(tx:Transaction,job:JobRequest):Promise<void>
  claim?(tx:Transaction):Promise<DraftLease>
  targeted?(tx:Transaction,job:JobRequest,action:'claim'|'recover'):Promise<{id:string;lease:DraftLease}>
  recovery?(tx:Transaction,jobId:string):Promise<RecoveryDuty|null>
}

function requireMatch(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}

export function draftJob(a:DraftAssignment):JobRequest{
  const {lead,dealId,requestId,evidenceVersion}=a.target
  requireMatch([a.ownerId,a.requestId,a.reviewerId,requestId,dealId,lead.leadId,
    lead.clientId,lead.contactId].every(canonicalId)&&a.ownerId!==a.reviewerId&&a.requestId!==requestId&&
    Number.isSafeInteger(lead.version)&&lead.version>0&&Number.isSafeInteger(evidenceVersion)&&evidenceVersion>0)
  return {kind:'draft',owner_id:a.ownerId,request_id:a.requestId,source_id:lead.leadId,revision:lead.version}
}

export function requireActive(...signals:AbortSignal[]){
  if(signals.some(s=>!(s instanceof AbortSignal)||s.aborted))throw new CrmReadError('unavailable')
}

export async function pinDraft(tx:Transaction,registry:DraftRegistry,a:DraftAssignment){
  const signal=await registry.pin(tx,a)
  requireActive(signal)
  requireMatch(stableRecord(await registry.find(tx,a.ownerId,a.target.dealId))===stableRecord(a))
  const {rows}=await tx.query(`select 1 from public.profiles reviewer
    where reviewer.id=$2 and reviewer.role='admin' and auth.uid()=$1`,[a.ownerId,a.reviewerId])
  requireMatch(rows.length===1)
  requireActive(signal)
  return signal
}

type Work=DraftLease & {id:string;started:number|null;finished:number;live:boolean|null}
export const draftLeaseFields='id::text,owner_id,kind,request_id,source_id,revision::integer,status,attempts,lease_until::text,result_id'
export async function draftReceipt(tx:Transaction,a:DraftAssignment){
  const j=draftJob(a)
  // Filtering on request_id alone would miss a second ticket for this version.
  const {rows}=await tx.query<Work>(`select ${draftLeaseFields},
    floor(extract(epoch from started_at)*1000)::double precision as started,
    floor(extract(epoch from updated_at)*1000)::double precision as finished,
    lease_until>clock_timestamp() as live from bao_jobs.work
    where kind='draft' and owner_id=$1 and auth.uid()=$1
      and current_setting('transaction_isolation')='read committed'
      and (request_id=$2 or (source_id=$3 and revision=$4)) limit 2 for update nowait`,
  [j.owner_id,j.request_id,j.source_id,j.revision])
  if(!rows.length)return null
  const w=rows[0]
  requireMatch(rows.length===1&&typeof w.id==='string'&&/^[1-9]\d*$/.test(w.id)&&
    w.request_id===j.request_id&&w.owner_id===j.owner_id&&
    w.kind===j.kind&&w.source_id===j.source_id&&w.revision===j.revision&&
    Number.isSafeInteger(w.attempts)&&w.attempts>=0&&w.attempts<=3&&
    ['queued','running','done','review','failed'].includes(w.status)&&
    (w.status==='done'?w.result_id===j.request_id:w.result_id===null)&&
    (w.status==='running'?!!w.lease_until:w.lease_until===null))
  const {id,started,finished,live,...lease}=w
  return {id,started,finished,live,lease}
}

function interrupted({lease,live}:NonNullable<Awaited<ReturnType<typeof draftReceipt>>>){
  if(lease.status==='queued')return lease.attempts!==0
  if(lease.status==='running')return lease.attempts!==1||live!==true
  return lease.status==='review'||lease.status==='failed'
}

export function createDraftJobs(db:Database,registry:DraftRegistry,actor:StaffScope){
  const {actorId,role}=actor
  function owner(dealId:string){
    requireMatch(role==='sales'&&canonicalId(actorId)&&canonicalId(dealId))
  }
  async function run(dealId:string,options:{
    requested?:DraftAssignment;action?:'queue'|'claim'|'recover';claimed?:DraftLease;inspect?:CrmTarget;version?:string
  }={}){
    const {requested,action,inspect}=options
    let {claimed}=options
    owner(dealId)
    if(requested)requireMatch(requested.ownerId===actorId&&requested.target.dealId===dealId)
    return db.transaction(async tx=>{
      const found=await registry.find(tx,actorId,dealId)
      if(!found&&!requested)return null
      const a=structuredClone(requested??found!)
      const job=draftJob(a)
      if(inspect&&stableRecord(inspect)!==stableRecord(a.target))return null
      requireMatch(a.ownerId===actorId&&a.target.dealId===dealId&&
        (found?stableRecord(found)===stableRecord(a):action==='queue'))
      const scope=await registry.lockScope(tx,a)
      requireActive(scope)
      await readCrmFields(tx,{actorId,role},a.target)
      if(!found)await registry.register(tx,a)
      const pin=await pinDraft(tx,registry,a)
      const initial=await draftReceipt(tx,a)
      if(!found){
        requireMatch(!initial)
        await registry.enqueue(tx,job)
      }else requireMatch(initial)
      // #11 can requeue an expired draft under the same number. Only the
      // original, still live first claim can run here. A recovery lookup
      // cannot confirm, claim, retry or allocate any usage.
      let assigned:AbortSignal|undefined
      let version:string|undefined
      if(inspect&&initial&&interrupted(initial)&&initial.lease.attempts>0&&
        (initial.lease.status!=='running'||typeof initial.live==='boolean')){
        const duty=await registry.recovery?.(tx,initial.id)
        if(duty){
          requireMatch(canonicalId(duty.operatorId)&&duty.jobId===initial.id&&
            stableRecord(duty.lease)===stableRecord(initial.lease))
          requireActive(duty.revoked)
          assigned=AbortSignal.any([scope,pin,duty.revoked])
          if(registry.targeted&&duty.canRefer===true&&
            (initial.lease.status==='queued'||initial.lease.status==='running'))
            version=createHash('sha256').update(stableRecord([a,initial.id,initial.lease,duty.operatorId])).digest('hex')
        }
      }
      let returned:{id:string;lease:DraftLease}|undefined
      if(action==='claim'&&claimed===undefined){
        requireMatch(initial?.lease.status==='queued'&&initial.lease.attempts===0)
        if(registry.targeted){
          returned=await registry.targeted(tx,job,'claim')
          claimed=returned.lease
        }else{
          requireMatch(registry.claim)
          claimed=await registry.claim(tx)
        }
      }
      if(action==='recover'){
        requireMatch(registry.targeted&&assigned&&version&&version===options.version)
        requireActive(assigned)
        returned=await registry.targeted(tx,job,'recover')
      }
      await readCrmFields(tx,{actorId,role},a.target)
      const current=await draftReceipt(tx,a)
      requireActive(scope,pin)
      requireMatch(current&&(!initial||initial.id===current.id))
      if(returned)requireMatch(returned.id===current.id&&stableRecord(returned.lease)===stableRecord(current.lease))
      if(action==='recover')requireMatch(initial&&current.lease.status==='review'&&
        initial.lease.attempts===current.lease.attempts)
      else if(inspect)requireMatch(initial&&stableRecord(initial.lease)===stableRecord(current.lease))
      if(assigned)requireActive(assigned)
      const {lease}=current
      if(!found)requireMatch(lease.status==='queued'&&lease.attempts===0)
      if(action==='claim'){
        requireMatch(lease.status==='running'&&current.live===true&&lease.attempts===1&&claimed?.lease_until&&
          stableRecord({...claimed,lease_until:lease.lease_until})===stableRecord(lease))
        // PostgreSQL text and JSON timestamps can spell the same instant
        // differently. Compare at DB precision, not rounded JS milliseconds.
        if(claimed.lease_until!==lease.lease_until){
          const {rows}=await tx.query<{matches:boolean}>(
            'select $1::timestamptz=$2::timestamptz and $1::timestamptz>clock_timestamp() as matches',
            [claimed.lease_until,lease.lease_until])
          requireMatch(rows.length===1&&rows[0].matches===true)
          requireActive(scope,pin)
        }
      }
      return {assignment:a,lease,existing:!!found,interrupted:interrupted(current),assigned,version}
    })
  }
  return {
    async enqueue(input:DraftAssignment):Promise<'queued'|'existing'>{
      const result=await run(input.target.dealId,{requested:structuredClone(input),action:'queue'})
      requireMatch(result)
      return result.existing?'existing':'queued'
    },
    async status(dealId:string){
      const row=await run(dealId)
      return row&&{assignment:row.assignment,lease:row.lease}
    },
    async inspect(target:CrmTarget){
      const row=await run(target.dealId,{inspect:structuredClone(target)})
      return row&&{status:row.lease.status,interrupted:row.interrupted,assigned:row.assigned,version:row.version}
    },
    async recover(target:CrmTarget,version:string){
      const row=await run(target.dealId,{inspect:structuredClone(target),action:'recover',version})
      requireMatch(row?.assigned)
      requireActive(row.assigned)
    },
    async claim(input:DraftAssignment,claimed?:DraftLease):Promise<NonNullable<DeskServices['claimed']>>{
      const result=await run(input.target.dealId,{requested:structuredClone(input),action:'claim',claimed:structuredClone(claimed)})
      requireMatch(result)
      return {lease:result.lease,target:result.assignment.target,reviewerId:result.assignment.reviewerId}
    },
  }
}
