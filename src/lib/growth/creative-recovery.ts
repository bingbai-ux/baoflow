// Server only. Pin the currently authenticated recovery duty and the original
// ticket, independently of contact consent and the permission to create copy.
// A stopped campaign is NOT a revoked recovery duty. Neither the actor nor the
// stop signal may be supplied by a form. Hold both through transaction commit.
import type { Job, StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import { databaseTime } from './clock'
import { checkCreativeCommit, trackCreativeSource } from './creative-transaction'
import { withinRights } from './editorial'
import { CrmReadError } from './crm'
import type { Database, Transaction } from './crm-save'
import { requireActive } from './job-store'
import type { bindCreativeDispatch } from './creative-assigned'
import { canonicalId } from './lead'

export type CreativeRecoveryDuty=Readonly<{
  operator:StaffScope; revoked:AbortSignal; canRefer?:true; stopped:boolean
  dealId:string; jobId:string; campaignId:string; campaignRevision:number; rootId:string
  writerId:string; directorId:string; reviewerId:string; requestId:string; revision:number; attempt:0|1
}>
type Action='lookup'|'recover'
type RecoveryPin=Readonly<{
  duty:CreativeRecoveryDuty
  current(tx:Transaction):Promise<CreativeRecoveryDuty|null>
  beforeCommit(tx:Transaction,guard:()=>Promise<void>):void
}>
// A trusted server provider, not a decision supplied by an operator. Pin
// the independent appointment AND its revocation order on this exact tx.
// The transaction owner must await the guard once after the application
// callback, immediately before COMMIT, rolling back on rejection. Retain
// the pin until commit/rollback and retire its signal even on a temporary
// change. No such authority or transaction boundary means no recovery.
export interface CreativeRecoveryAuthority {
  pin(tx:Transaction,request:Readonly<{writer:StaffScope;operator:StaffScope;dealId:string;action:Action}>):
    Promise<RecoveryPin|null>
}
export type ResolveCreativeRecovery=(tx:Transaction,action:Action)=>Promise<RecoveryPin|null>
type Ticket=Omit<CreativeRecoveryDuty,'revoked'>
type Status={status:Job['status'];expired:boolean}
type Result=Pick<Ticket,'requestId'|'revision'|'attempt'>&Pick<Status,'status'>
export class CreativeRecoveryUnconfirmed extends Error {
  readonly next='lookup'
  constructor(){super('復旧結果を確定できません。同じ受付の状態だけを確認してください')}
}
function verify(ok:unknown):asserts ok {
  if(!ok)throw new CrmReadError('mismatch')
}

type RecoveryRequest=Parameters<CreativeRecoveryAuthority['pin']>[1]
type Appointment=Readonly<{
  id:string; revision:number; action:Action; validUntil:string|null; duty:CreativeRecoveryDuty
}>
// The trusted reader locks the independent appointment and its withdrawal
// record on this transaction. Neither a login nor a CRM assignment is such
// an appointment. null expiry must explicitly mean no term in the original.
export type ReadAppointment=(tx:Transaction,request:RecoveryRequest)=>Promise<Appointment|null>
type Pending={requested:boolean;guard?:()=>Promise<void>}

export function bindCreativeRecovery(db:Database & Transaction,read?:ReadAppointment){
  verify(typeof window==='undefined')
  const active=new WeakMap<Transaction,Pending>()
  const owner:Database & Transaction={
    query:db.query.bind(db),
    transaction:run=>db.transaction(async tx=>{
      verify(!active.has(tx))
      const state:Pending={requested:false}
      active.set(tx,state)
      try{
        const result=await run(tx)
        if(state.requested){
          verify(state.guard)
          await state.guard()
        }
        return result
      }finally{active.delete(tx)}
    }),
  }
  if(!read)return {db:owner}
  const recovery:CreativeRecoveryAuthority={
    async pin(tx,request){
      const state=active.get(tx)
      verify(state&&!state.requested)
      state.requested=true
      const grant=await read(tx,request)
      verify(grant&&canonicalId(grant.id)&&Number.isSafeInteger(grant.revision)&&grant.revision>0)
      const {id,revision,action,validUntil,duty}=grant
      const {revoked}=duty
      verify(action===request.action&&duty.writerId===request.writer.actorId&&
        duty.dealId===request.dealId&&stableRecord(duty.operator)===stableRecord(request.operator))
      async function check(current:Appointment|null){
        verify(active.get(tx)===state&&current?.id===id&&current.revision===revision&&
          current.action===action&&current.validUntil===validUntil&&current.duty.revoked===revoked)
        requireActive(revoked)
        if(validUntil!==null)verify(withinRights(validUntil,await databaseTime(tx)))
        requireActive(revoked)
        return current.duty
      }
      await check(grant)
      checkCreativeCommit(tx,at=>{
        requireActive(revoked)
        verify(validUntil===null||withinRights(validUntil,at))
      })
      return {duty,
        async current(connection){
          verify(connection===tx&&active.get(tx)===state)
          return check(await read(tx,request))
        },
        beforeCommit(connection,guard){
          verify(connection===tx&&active.get(tx)===state&&!state.guard)
          state.guard=async()=>{
            await guard()
            await check(grant)
          }
        },
      }
    },
  }
  return {db:owner,recovery}
}

// Only an independent server owner may issue a current, action-specific
// appointment. It must lock both the assignment and withdrawal order on tx
// through its completion. Never infer the appointment, attempt or operator
// from the job, a client input, the campaign's state or a CRM role.
type OriginalTicket=Omit<Ticket,'jobId'|'canRefer'|'stopped'>
export type RecoveryRoster={
  // Resolve the original work item independently of the current roster.
  // Its owner must retain the ticket across connections, including an
  // unknown reply. Only a separate lookup appointment can resolve it.
  // A new appointment alone cannot replace an unresolved work item.
  original(tx:Transaction,operatorId:string,dealId:string):Promise<Readonly<{
    ticket:OriginalTicket;action:Action;invalidated:AbortSignal
  }>|null>
  pin(tx:Transaction,operatorId:string,dealId:string,action:Action,
    original:Readonly<OriginalTicket>):Promise<Readonly<{
    id:string;revision:number;validUntil:string|null;action:Action;withdrawn:boolean|null
    revoked:AbortSignal
    ticket:OriginalTicket
  }> | null>
  // Stopping a campaign is separate from retiring a recovery authorization.
  stopped(tx:Transaction,campaignId:string,revision:number):Promise<boolean|null>
}

// The directory selects the original request, never a caller-selected job
// or the latest revision. A change of attempt needs its own appointment.
// Lookup can outlive a campaign but cannot refer a job or retrieve a draft.
export function connectRecoveryRoster(db:Database & Transaction,roster?:RecoveryRoster,
  match?:ReturnType<typeof bindCreativeDispatch>['match']){
  if(!roster)return bindCreativeRecovery(db)
  return bindCreativeRecovery(db,async(tx,request)=>{
    const original=await roster.original(tx,request.operator.actorId,request.dealId)
    verify(original&&original.action===request.action)
    const {invalidated}=original
    const fingerprint=stableRecord(original.ticket)
    const current=()=>{
      requireActive(invalidated)
      verify(original.invalidated===invalidated&&original.action===request.action&&
        original.ticket.dealId===request.dealId&&original.ticket.writerId===request.writer.actorId&&
        stableRecord(original.ticket.operator)===stableRecord(request.operator)&&
        stableRecord(original.ticket)===fingerprint)
    }
    current()
    checkCreativeCommit(tx,current)
    const row=await roster.pin(tx,request.operator.actorId,request.dealId,request.action,
      structuredClone(original.ticket))
    current()
    if(!row||stableRecord(row.ticket)!==fingerprint)return null
    const {revoked,ticket,id,revision,validUntil,action}=row
    const scope=structuredClone(ticket)
    const live=()=>{
      current()
      requireActive(revoked)
      verify(row.revoked===revoked&&row.withdrawn===false&&row.id===id&&row.revision===revision&&
        row.validUntil===validUntil&&row.action===action&&stableRecord(scope)===stableRecord(row.ticket))
    }
    live()
    const {writerId,operator,dealId,requestId,campaignId,campaignRevision,attempt}=scope
    verify(canonicalId(id)&&action===request.action&&writerId===request.writer.actorId&&
      request.writer.role==='sales'&&operator.actorId!==writerId&&stableRecord(operator)===stableRecord(request.operator)&&
      dealId===request.dealId&&canonicalId(requestId)&&canonicalId(campaignId)&&
      (attempt===0||attempt===1)&&Number.isSafeInteger(scope.revision)&&scope.revision>0&&
      !('jobId' in scope)&&!('canRefer' in scope)&&!('stopped' in scope)&&!('revoked' in scope))
    if(validUntil!==null)verify(withinRights(validUntil,await databaseTime(tx)))
    const stopped=await roster.stopped(tx,campaignId,campaignRevision)
    verify(typeof stopped==='boolean')
    live()
    const {rows}=await tx.query<{id:string}>(`
      select id::text from bao_jobs.work
        where owner_id=auth.uid() and owner_id=$1 and kind='draft' and request_id=$2
          and source_id=$3 and revision=$4 and attempts=$5
          and creative_archive is not null and sales_archive is null limit 2`,
      [writerId,requestId,campaignId,scope.revision,attempt])
    live()
    verify(rows.length===1)
    // A fresh lookup appointment must still refer to the retained work item.
    // The expired worker appointment itself is never used to allow lookup.
    const dispatch=await match?.(tx,{dealId,rootId:scope.rootId,jobId:rows[0].id,ownerId:writerId,
      sourceId:campaignId,requestId,revision:scope.revision,campaignRevision})
    if(dispatch)checkCreativeCommit(tx,dispatch.current)
    live()
    trackCreativeSource(tx,{kind:'recovery',campaignId,campaignRevision,dealId,requestId,rootId:scope.rootId,
      jobId:rows[0].id,revision:scope.revision,attempt,operatorId:operator.actorId,writerId,
      appointmentId:id,appointmentRevision:revision,action,validUntil,stopped},invalidated,revoked,...(dispatch?[dispatch.invalidated]:[]))
    return {id,revision,action,validUntil,duty:{...scope,revoked,stopped,jobId:rows[0].id,
      ...(action==='recover'?{canRefer:true as const}:{})}}
  })
}

async function checkOperator(tx:Transaction,d:Ticket,lock:boolean){
  const {operator,writerId,reviewerId,directorId,campaignId,requestId,rootId}=d
  verify([d.dealId,operator.actorId,writerId,reviewerId,directorId,campaignId,requestId,rootId].every(canonicalId)&&
    (operator.role==='sales'||operator.role==='admin')&&operator.actorId!==writerId&&
    new Set([writerId,reviewerId,directorId]).size===3&&
    typeof d.stopped==='boolean'&&typeof d.jobId==='string'&&/^[1-9]\d*$/.test(d.jobId)&&
    requestId!==campaignId&&rootId!==campaignId&&(d.attempt===0||d.attempt===1)&&
    [d.revision,d.campaignRevision].every(v=>Number.isSafeInteger(v)&&v>0))
  const {rows}=await tx.query(`select 1 from public.profiles w
    join public.profiles p on p.id=$2 and p.role::text=$3 and p.id<>w.id
    where auth.uid()=$1 and w.id=auth.uid() and w.role='sales'
      and current_setting('transaction_isolation')='read committed'
    ${lock?'for share of w,p nowait':''}`,[writerId,operator.actorId,operator.role])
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
       and (case when status='done' then result_id=request_id
              and jsonb_typeof(creative_archive->'copy')='object'
              and jsonb_typeof(creative_archive->'units')='number'
            else result_id is null and creative_archive @> '{"copy":null,"units":null}' end)
    ${lock?'for update nowait':''}`,[d.jobId,writerId,requestId,campaignId,revision,attempt,JSON.stringify(expected)])
  verify(rows.length===1&&['queued','running','done','review','failed'].includes(rows[0].status)&&
    typeof rows[0].expired==='boolean')
  return rows[0]
}

async function refer(tx:Transaction,d:Ticket,pending:boolean){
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
  verify((await receipt(tx,d,false)).status==='review')
}

export function connectCreativeRecovery(db:Database,resolve:ResolveCreativeRecovery){
  // This request-scoped restriction cannot establish a fresh session's
  // authority. The provider must always resolve the original appointment.
  let uncertain:string|undefined
  async function act(action:Action){
    verify(typeof window==='undefined'&&typeof resolve==='function')
    const write=action==='recover'
    if(write&&uncertain)throw new CreativeRecoveryUnconfirmed()
    let open=true,entered=false,issued=false
    let finish:(()=>Result)|undefined
    try{
      await db.transaction(async tx=>{
        verify(!entered)
        entered=true
        const grant=await resolve(tx,action)
        verify(grant&&typeof grant.current==='function'&&typeof grant.beforeCommit==='function')
        const {duty}=grant
        const {revoked,...scope}=duty
        const d=structuredClone(scope)
        const key=stableRecord([d.operator,d.dealId,d.writerId,d.jobId,d.requestId,d.campaignId,
          d.campaignRevision,d.rootId,d.reviewerId,d.directorId,d.revision,d.attempt])
        verify((!write||d.canRefer===true)&&(!uncertain||key===uncertain))
        const verifyDuty=(current:CreativeRecoveryDuty|null)=>{
          requireActive(revoked)
          verify(open&&grant.duty===duty&&current?.revoked===revoked&&
            stableRecord({...current,revoked:undefined})===stableRecord(d))
        }
        const live=()=>verifyDuty(duty)
        const recheck=async()=>{
          live()
          verifyDuty(await grant.current(tx))
          live()
        }
        live()
        await checkOperator(tx,d,write)
        live()
        let armed=false,executed=false
        grant.beforeCommit(tx,async()=>{
          verify(armed&&!executed)
          executed=true
          await recheck()
          const before=await receipt(tx,d,write)
          live()
          const pending=before.status==='queued'&&d.stopped
          let {status}=before
          if(write&&(pending||before.status==='running'&&before.expired)){
            verify(!uncertain)
            uncertain=key
            issued=true
            await refer(tx,d,pending)
            await recheck()
            status='review'
          }
          live()
          finish=()=>{
            live()
            return {requestId:d.requestId,revision:d.revision,attempt:d.attempt,status}
          }
        })
        armed=true
      })
      verify(finish)
      const result=finish()
      if(issued)uncertain=undefined
      return result
    }catch(error){
      if(issued)throw new CreativeRecoveryUnconfirmed()
      throw error
    }finally{open=false}
  }
  return {lookup:()=>act('lookup'),recover:()=>act('recover')}
}
