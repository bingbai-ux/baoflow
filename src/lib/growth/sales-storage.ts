// Private #16 archive in the original #11 draft row. The caller already
// holds #9's scope, the review assignment and the job, in that order.
import { inOrder, stableRecord } from './archive'
import { databaseTime } from './clock'
import { CrmReadError } from './crm'
import type { ArchiveReceipt, ArchiveSnapshot, CrmArchiveStore } from './crm-archive'
import type { Transaction } from './crm-save'
import type { PilotPolicy } from './engine'
import { draftJob, type DraftAssignment } from './job-store'
import { requireReview } from './review'
import { checkSalesQuota, reserveSalesQuota, settleSalesQuota, type SalesCharge, type SalesQuota } from './sales-quota'

// The source pins the owner's current policy, budget, stop flag and
// independent usage evidence through commit on tx. No remote I/O. A missing
// charge is null, not a confirmed zero or an estimate from token counts.
export type SalesStorageSource=(tx:Transaction,a:DraftAssignment)=>Promise<Readonly<{
  policy:PilotPolicy;terms:SalesQuota['terms'];stopped:boolean;expense:SalesQuota['expense']
}>|null>
type Stored=ArchiveReceipt&{charge:SalesCharge}
type Summary={
  jobId:string;attempts:number;status:string;saved:Stored|null
  calls:number;units:number;allocated:number;held:boolean;complete:boolean;appliedTo:string|null
}
function verify(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}
const count=(n:number)=>Number.isSafeInteger(n)&&n>=0
const same=(left:unknown,right:unknown)=>stableRecord(left)===stableRecord(right)
const digest=(value:string)=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)

// Only the selected receipt leaves the database. Count all this owner's
// previous reservations, including holds and withdrawals. Never sum through
// a missing/invalid amount. Zero is the empty sum only if no charge is missing.
const history=`
  with prior as (
    select id,request_id,sales_archive as r,sales_archive->'charge' as c,
      sales_archive#>'{charge,expense}' as e
    from bao_jobs.work where kind='draft' and owner_id=$1 and sales_archive is not null
  ), usage_totals as (
    select count(*)::integer as calls,
      coalesce(sum((r->>'units')::numeric),0)::double precision as units,
      coalesce(sum(case when r->>'state'='received' then (e->>'amountJpy')::numeric
        else (c->>'reservedJpy')::numeric end),0)::double precision as allocated,
      count(*) filter(where r->>'state'='held')>0 as held,
      (select request_id::text from prior where e->>'evidenceId'=$5) as "appliedTo",
      count(*) filter(where (
        r->>'jobId'=id::text and r->>'requestId'=request_id::text and r->'attempt'='1'::jsonb
        and jsonb_typeof(r->'units')='number' and (r->>'units')~'^[0-9]+$'
        and c->>'binding'=r->>'binding' and jsonb_typeof(c->'reservedJpy')='number'
        and (c->>'reservedJpy')~'^[0-9]+$'
        and ((r->>'state' in ('reserved','held') and e='null'::jsonb)
          or (r->>'state'='received' and e->'confirmed'='true'::jsonb
            and e->>'jobId'=id::text and e->>'requestId'=request_id::text and e->>'ownerId'=$1::uuid::text
            and e->'attempt'=r->'attempt' and e->'units'=r->'units'
            and jsonb_typeof(e->'evidenceId')='string' and btrim(e->>'evidenceId')<>''
            and jsonb_typeof(e->'amountJpy')='number' and (e->>'amountJpy')~'^[0-9]+$'
            and (e->>'amountJpy')::numeric<=(c->>'reservedJpy')::numeric))
      ) is not true)=0 as complete
    from prior
  )
  select w.id::text as "jobId",w.attempts,w.status,w.sales_archive as saved,t.*
    from bao_jobs.work w cross join usage_totals t
    where w.owner_id=$1 and auth.uid()=$1 and w.kind='draft' and w.request_id=$2
      and w.source_id=$3 and w.revision=$4 and current_setting('transaction_isolation')='read committed'
    for update of w nowait`

export function createSalesStorage(source:SalesStorageSource):Pick<CrmArchiveStore,'lock'|'write'>{
  if(typeof window!=='undefined')throw Error('営業の原稿保管はサーバー専用です')
  async function read(tx:Transaction,a:DraftAssignment){
    const job=draftJob(a)
    const key=[job.owner_id,job.request_id,job.source_id,job.revision]
    // One non-waiting transaction lock per owner. Read totals in the NEXT
    // statement so that a just-committed reservation cannot be missed.
    const guard=await tx.query<{locked:boolean}>(`select pg_try_advisory_xact_lock(
      hashtextextended('bao.sales.quota:'||$1::uuid::text,0)) as locked where auth.uid()=$1`,[a.ownerId])
    if(guard.rows.length!==1||guard.rows[0].locked!==true)throw new CrmReadError('unavailable')
    const facts=structuredClone(await source(tx,structuredClone(a)))
    if(!facts?.terms||!facts.policy||typeof facts.stopped!=='boolean'||facts.expense===undefined)
      throw new CrmReadError('unavailable')
    const {policy,terms,expense}=facts
    if(expense!==null)verify(typeof expense.evidenceId==='string'&&expense.evidenceId&&
      expense.evidenceId.trim()===expense.evidenceId)
    const {rows}=await tx.query<Summary>(history,[...key,expense?.evidenceId??null])
    const item=rows[0]
    verify(rows.length===1&&item.complete===true&&[item.calls,item.units,item.allocated].every(count)&&
      typeof item.held==='boolean'&&terms.ownerId===a.ownerId&&terms.assignment==='sales')
    const {saved,jobId,calls,units,allocated,appliedTo}=item
    let receipt:ArchiveReceipt|null=null,charge:SalesCharge|null=null
    if(saved!==null){
      const {charge:previous,...record}=saved
      verify(previous&&record.jobId===jobId&&record.requestId===a.requestId&&
        record.clientId===a.target.lead.clientId&&record.attempt===1&&record.attempt===item.attempts)
      receipt=record
      charge=previous
    }
    const row:ArchiveSnapshot={policy,calls,units,receipt,stopped:facts.stopped||item.held,
      quota:{terms,allocatedJpy:allocated,charge,expense,appliedTo}}
    return {row,key,item}
  }
  return {
    async lock(tx,a){return (await read(tx,a)).row},
    async write(tx,input,change){
      const a=structuredClone(input)
      change=structuredClone(change)
      const {row,key,item}=await read(tx,a)
      const {saved,status,jobId}=item
      const {policy:p}=row
      const closing=change.kind==='hold'||change.kind==='withdraw'
      const initial=change.kind==='reserve'||change.kind==='receive'
      if(!closing){
        verify(!row.stopped&&!saved?.withdrawn&&p.disabled===false&&row.calls<=p.maxCalls&&row.units<=p.maxUnits)
        checkSalesQuota(a,row,await databaseTime(tx))
        verify(item.attempts===1&&status===(initial?'running':'done'))
      }
      let next:Stored
      switch(change.kind){
        case 'reserve':{
          const {receipt:r,charge}=change
          verify(saved===null&&r.jobId===jobId&&r.attempt===1&&r.requestId===a.requestId&&
            r.clientId===a.target.lead.clientId&&digest(r.contactTag)&&digest(r.binding)&&digest(r.source)&&
            r.state==='reserved'&&r.withdrawn===false&&r.draft===null&&r.assessment===null&&
            r.recorded===null&&r.handed===null&&r.units===p.unitsPerCall&&count(r.units)&&r.units>0&&
            row.calls<p.maxCalls&&r.units<=p.maxUnits-row.units&&same(charge,reserveSalesQuota(row,r)))
          next={...r,charge}
          break
        }
        case 'receive':{
          const {draft,used,charge}=change
          verify(saved?.state==='reserved'&&saved.draft===null&&draft.requestId===a.requestId&&
            draft.revision===a.target.lead.version&&draft.writerId===a.ownerId&&draft.assignment==='sales'&&
            count(used)&&used<=saved.units&&same(charge,settleSalesQuota(a,row,used)))
          next={...saved,state:'received',draft,units:used,charge}
          break
        }
        case 'assess':{
          const {assessment}=change
          verify(saved?.state==='received'&&saved.draft&&saved.assessment===null&&saved.recorded===null&&
            saved.handed===null&&assessment.reviewerId===a.reviewerId&&assessment.requestId===a.requestId&&
            inOrder(saved.draft,assessment,await databaseTime(tx)))
          requireReview(assessment)
          next={...saved,assessment}
          break
        }
        case 'handoff':
          verify(saved?.state==='received'&&saved.assessment?.decision==='recommend'&&saved.recorded!==null&&
            saved.assessment.reviewerId===a.reviewerId&&saved.assessment.requestId===a.requestId&&saved.handed===null)
          requireReview(saved.assessment)
          next=saved
          break
        case 'hold':
          verify(saved?.state==='reserved')
          next={...saved,state:'held'}
          break
        case 'withdraw':
          verify(saved)
          next={...saved,withdrawn:true}
          break
        default:throw new CrmReadError('mismatch')
      }
      // Preserve work.updated_at (#11 completion time). The three first-draft
      // and expense unique indexes also protect against different owners.
      const time=change.kind==='assess'?'recorded':change.kind==='handoff'?'handed':null
      const timestamp=time?`||jsonb_build_object('${time}',floor(extract(epoch from clock_timestamp())*1000)::bigint)`:''
      const {rows}=await tx.query(`update bao_jobs.work set sales_archive=$6::jsonb${timestamp}
        where owner_id=$1 and auth.uid()=$1 and kind='draft' and request_id=$2 and source_id=$3 and revision=$4
          and id=$5 and sales_archive is not distinct from $7::jsonb and attempts=1 and status=$8
          ${initial?'and lease_until>clock_timestamp()':''} returning id`,[...key,jobId,next,saved,status])
      verify(rows.length===1)
    },
  }
}
