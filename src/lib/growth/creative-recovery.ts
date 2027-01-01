// Server only. Pin the currently authenticated recovery duty and the original
// ticket, independently of contact consent and the permission to create copy.
// A stopped campaign is NOT a revoked recovery duty. Neither the actor nor the
// stop signal may be supplied by a form. Hold both through transaction commit.
import type { Job, StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import { CrmReadError } from './crm'
import type { Database, Transaction } from './crm-save'
import { requireActive } from './job-store'
import { canonicalId } from './lead'

export type CreativeRecoveryDuty=Readonly<{
  operator:StaffScope; revoked:AbortSignal; canRefer?:true; stopped:boolean
  dealId:string; jobId:string; campaignId:string; campaignRevision:number; rootId:string
  writerId:string; directorId:string; reviewerId:string; requestId:string; revision:number; attempt:0|1
}>
export type ResolveCreativeRecovery=(tx:Transaction,action:'lookup'|'recover')=>Promise<CreativeRecoveryDuty|null>
type Ticket=Omit<CreativeRecoveryDuty,'revoked'>
type Status={status:Job['status'];expired:boolean}
function verify(ok:unknown):asserts ok {
  if(!ok)throw new CrmReadError('mismatch')
}

async function checkOperator(tx:Transaction,d:Ticket,lock:boolean){
  const {operator,writerId,reviewerId,directorId,campaignId,requestId,rootId}=d
  verify([d.dealId,operator.actorId,writerId,reviewerId,directorId,campaignId,requestId,rootId].every(canonicalId)&&
    (operator.role==='sales'||operator.role==='admin')&&new Set([writerId,reviewerId,directorId]).size===3&&
    typeof d.stopped==='boolean'&&typeof d.jobId==='string'&&/^[1-9]\d*$/.test(d.jobId)&&
    requestId!==campaignId&&rootId!==campaignId&&(d.attempt===0||d.attempt===1)&&
    [d.revision,d.campaignRevision].every(v=>Number.isSafeInteger(v)&&v>0))
  const {rows}=await tx.query(`select 1 from public.profiles
    where auth.uid()=$1 and id=$2 and role::text=$3
      and current_setting('transaction_isolation')='read committed'
    ${lock?'for share nowait':''}`,[writerId,operator.actorId,operator.role])
  verify(rows.length===1)
}

// Only status leaves the database. No campaign copy, assessment, contact
// or CRM identifiers are loaded, including for a previously completed ticket.
async function receipt(tx:Transaction,d:Ticket,lock:boolean){
  const {writerId,campaignId,campaignRevision,requestId,rootId,reviewerId,directorId,revision,attempt}=d
  const expected={dealId:d.dealId,writerId,campaignId,campaignRevision,requestId,rootId,reviewerId,directorId,revision,attempt}
  const {rows}=await tx.query<Status>(`
    select status,(status='running' and lease_until<=clock_timestamp()) as expired
      from bao_jobs.work where id=$1 and owner_id=$2 and auth.uid()=$2 and kind='draft'
       and request_id=$3 and source_id=$4 and revision=$5 and attempts=$6
       and sales_archive is null and creative_archive @> $7::jsonb
       and ((status='queued' and attempts=0) or status='review'
         or (status in ('running','done','failed') and attempts=1))
       and (status='running')=(lease_until is not null)
       and (case when status='done' then result_id=request_id else result_id is null end)
    ${lock?'for update nowait':''}`,[d.jobId,writerId,requestId,campaignId,revision,attempt,JSON.stringify(expected)])
  verify(rows.length===1&&['queued','running','done','review','failed'].includes(rows[0].status)&&
    typeof rows[0].expired==='boolean')
  return rows[0]
}

export function connectCreativeRecovery(db:Database,resolve:ResolveCreativeRecovery){
  async function act(action:'lookup'|'recover'){
    verify(typeof window==='undefined'&&typeof resolve==='function')
    const write=action==='recover'
    return db.transaction(async tx=>{
      const duty=await resolve(tx,action)
      verify(duty&&(!write||duty.canRefer===true))
      const {revoked,...scope}=duty
      const d=structuredClone(scope)
      function live(){
        requireActive(revoked)
        verify(duty?.revoked===revoked&&stableRecord({...duty,revoked:undefined})===stableRecord(d))
      }
      live()
      await checkOperator(tx,d,write)
      const before=await receipt(tx,d,write)
      live()
      const pending=before.status==='queued'&&d.stopped
      const expired=before.status==='running'&&before.expired
      let {status}=before
      if(write&&(pending||expired)){
        // #11's existing recovery does not retire a never-claimed draft.
        // Its draft_boundary and work_places triggers release the same slots.
        const result=pending
          ?await tx.query<{id:string;status:string}>(`
            update bao_jobs.work set status='review',updated_at=clock_timestamp()
              where id=$1 and owner_id=auth.uid() and kind='draft' and status='queued' and attempts=0
                and creative_archive is not null and sales_archive is null returning id::text,status`,[d.jobId])
          :await tx.query<{id:string;status:string}>(
            'select id::text,status from bao_jobs.recover_draft($1,$2,$3,$4::bigint)',
            [d.writerId,d.requestId,d.campaignId,d.revision])
        verify(result.rows.length===1&&result.rows[0].id===d.jobId&&result.rows[0].status==='review')
        status=(await receipt(tx,d,false)).status
        verify(status==='review')
      }
      live()
      return {requestId:d.requestId,revision:d.revision,attempt:d.attempt,status}
    })
  }
  return {lookup:()=>act('lookup'),recover:()=>act('recover')}
}
