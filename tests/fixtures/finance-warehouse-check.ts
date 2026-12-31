// Local synthetic readback exercise only. Neither the inbox nor the table
// below is a production permission, invoice, posting or receipt adapter.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { PGlite } from '@electric-sql/pglite'
import type { JobRequest, StaffScope } from '../../src/lib/contracts/work'
import { accountingReview, mockAccounting, type Candidate, type JournalReceipt,
  type Mapping, type Source, type Synchronization } from '../../src/lib/finance/accounting'
import { admin, amount, check, id, instantNs, isoDay, stableSnapshot } from '../../src/lib/finance/check'
import { reviewWarehouseBill } from '../../src/lib/finance/warehouse'
import { bill, terms, statement } from './finance-warehouse'
import { cupOffer, exerciseNow, order100 } from './standard-cup'

type Inputs=Parameters<typeof reviewWarehouseBill>
export type Documents={
  taskId:string; contractId:string; invoiceId:string; reportRevision:number; asOf:string
  offer:Inputs[1]; terms:Inputs[2]; report:Inputs[3]; invoice:Inputs[4]; mapping:Mapping
}

// An assigned task identifies the selected originals independently of the
// submitted invoice. The existing warehouse model uses a storage location.
export function warehouseRef(d:Documents){
  return {taskId:d.taskId,companyId:d.mapping.companyId,clientId:d.terms.clientId,dealId:d.mapping.dealId,
    contractId:d.contractId,contractRevision:d.terms.revision,month:d.terms.month,
    locationId:d.terms.holding.locationId,itemId:d.terms.holding.itemId,
    reportId:d.report.evidenceId,reportRevision:d.reportRevision,
    invoiceId:d.invoiceId,invoiceVersion:d.invoice.version,asOf:d.asOf}
}
type Ref=ReturnType<typeof warehouseRef>
export type WarehouseRead={
  assignment:{id:string;actorId:string;ref:Ref}|null; documents:Documents|null
  attempts:readonly Synchronization[]|null; journals:readonly JournalReceipt[]|null
}

const officer={role:'admin',actorId:'70000000-0000-4000-8000-000000000001'} as const
const successor={role:'admin',actorId:'70000000-0000-4000-8000-000000000002'} as const
const taskId='70000000-0000-4000-8000-000000000003',transferId='70000000-0000-4000-8000-000000000004'

// Only the task, the assignment and the common observation time are exercise
// assumptions. All rates, totals, quantities and identifiers of the goods are
// from the existing two-open-carton example.
export function warehouseExample(){
  const docs:Documents={
    taskId,contractId:'storage-A',invoiceId:'invoice-A',reportRevision:1,
    asOf:'2026-01-06T00:00:00Z',offer:{...cupOffer,price:null},terms,report:statement,invoice:bill,
    mapping:{companyId:'demo',officeId:'demo-office',partyId:order100.clientId,dealId:order100.dealId,
      partner:'demo',project:'cup',department:'operations',account:'storage',taxCategory:'verified',
      bankCompanyId:'demo',closedThrough:'2025-12-31'},
  }
  const ref=warehouseRef(docs)
  const assignment={id:taskId,actorId:officer.actorId,ref:structuredClone(ref)}
  const packet:WarehouseRead={assignment,documents:docs,attempts:[],journals:[]}
  const transferred={...packet,assignment:{id:transferId,actorId:successor.actorId,ref:structuredClone(ref)}}
  const request='70000000-0000-4000-8000-000000000005'
  const corrected={...docs,report:{...statement,movements:statement.movements.map((m,i)=>
    i===1?{...m,id:'corrected-shipment'}:m)}}
  return structuredClone({docs,ref,assignment,packet,request,corrected,officer,successor,transferred})
}

// The fixture's independent clock and the invoice validator's Japan calendar
// are used only for these snapshots. The due date may still be in the future.
const issueCalendar=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'})
function checkDates({asOf,invoice}:Documents) {
  const at=instantNs(asOf),issued=invoice.input.issue_date
  check(at<=instantNs(exerciseNow) && instantNs(invoice.created_at)<=at &&
    isoDay(issued) && issued<=issueCalendar.format(Date.parse(asOf)),'照合時点と請求の発行日・作成日を確認してください')
}

// Use the same pinned enqueue/claim/finish implementation as the growth exercise.
// No worker is started. The job result identifies only the first stored draft.
function queueSql(){
  const sql=execFileSync('git',['show','e101c8297b90c0f60157662c3f9fb981ac2296c7:scripts/perf/jobs/candidate.sql'],{encoding:'utf8'})
  check(createHash('sha256').update(sql).digest('hex')==='39d6c8f22642e242a60c552f8d80a93da77378dc3d91963924af9f165db7e475',
    '共通ジョブの検証対象版が違います')
  return sql
}

const {clientId,dealId}=order100
// The sandbox already has #9 and the synthetic stock exercise's client.
// In PGlite take the original tasks DDL, with only the referenced columns of the parent tables.
export function warehouseSetup(engine:'pglite'|'sandbox'){
  const source=readFileSync('supabase/migrations/20261230093000_phase1_handoffs.sql','utf8')
  const tasks=source.match(/create table bao_handoffs\.tasks \([\s\S]*?(?=create table bao_handoffs\.requests )/)
  check(tasks,'担当履歴の定義を確認してください')
  const setup=engine==='pglite'?`
    create schema bao_handoffs;
    create table public.profiles(id uuid primary key,role text);
    create table public.clients(id uuid primary key);
    create table public.deals(id uuid primary key,client_id uuid,deal_code text,deal_name text,archived_at timestamptz);
    insert into public.clients values ('${clientId}');
    insert into public.profiles values ('${officer.actorId}','admin'),('${successor.actorId}','admin');
    ${tasks[0]}`:`
    insert into auth.users(id,email,aud,role,raw_user_meta_data) values
      ('${officer.actorId}','warehouse-first@example.invalid','authenticated','authenticated','{}'),
      ('${successor.actorId}','warehouse-second@example.invalid','authenticated','authenticated','{}');
    update public.profiles set role='admin' where id in ('${officer.actorId}','${successor.actorId}');`
  return `${queueSql()}
  ${setup}
  insert into public.deals(id,client_id,deal_code,deal_name)
    values ('${dealId}','${clientId}','TEST-STORAGE','Synthetic warehouse');
  insert into bao_handoffs.tasks(id,thread_id,deal_id,client_id,subject,subject_id,party,owner_id,
      action,importance,due_at,opened_at,opened_by)
    values ('${taskId}','${taskId}','${dealId}','${clientId}','deal','${dealId}','us','${officer.actorId}',
      '倉庫請求の照合','review',now()+interval '1 day',now(),'${officer.actorId}');
  create table exercise_warehouse_check (
    request_id text primary key, company_id text not null, invoice_id text not null,
    report_id text not null, task_id text not null, evidence jsonb not null, candidate jsonb not null,
    job_id bigint unique not null references bao_jobs.work(id), receipt_id uuid unique not null default gen_random_uuid(),
    assignment_id uuid not null references bao_handoffs.tasks(id), hold_id uuid,
    unique(company_id,task_id), unique(company_id,invoice_id), unique(company_id,report_id)
  )`
}

// Synthetic transfer history only. No production handoff or notification is sent.
export const transferWarehouse=`
  begin;
  update bao_handoffs.tasks set closed_at=now(),closed_by='${officer.actorId}',outcome='transfer',evidence='模擬交替'
    where id='${taskId}' and closed_at is null;
  insert into bao_handoffs.tasks(id,thread_id,previous_id,deal_id,client_id,subject,subject_id,party,owner_id,
    action,importance,due_at,opened_at,opened_by)
    select '${transferId}',thread_id,id,deal_id,client_id,subject,subject_id,party,'${successor.actorId}',
      action,importance,now()+interval '1 day',now(),'${officer.actorId}'
    from bao_handoffs.tasks where id='${taskId}' and outcome='transfer';
  commit`

type Saved={request_id:string;evidence:{assignment:NonNullable<WarehouseRead['assignment']>;documents:Documents}
  candidate:Candidate;assignment_id:string;hold_id:string|null;job:JobRequest;completed:boolean}
type Operation='record'|'read'|{resume:string}
const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)
function jobFor(owner_id:string,request_id:string,ref:Ref):JobRequest{
  return {kind:'draft',owner_id,request_id,source_id:ref.taskId,revision:ref.invoiceVersion}
}
export async function checkWarehouse(db:PGlite,actor:StaffScope,requestId:string,ref:Ref,
  read:()=>WarehouseRead,mode:Operation){
  actor=structuredClone(actor)
  ref=structuredClone(ref)
  mode=structuredClone(mode)
  const outcome=await db.transaction(async tx=>{
    admin(actor)
    check(id(requestId) && (mode==='record'||mode==='read'||id(mode?.resume)),'確認の受付番号と操作を確認してください')
    // Recheck AFTER waiting, including the open assignment and its actor's current role.
    const {rows:tasks}=await tx.query<{id:string}>(`select t.id from bao_handoffs.tasks t
      join public.profiles p on p.id=t.owner_id join public.deals d on d.id=t.deal_id
      where t.thread_id::text=$1 and t.deal_id::text=$2 and t.client_id::text=$3 and t.owner_id::text=$4
        and t.closed_at is null and t.party='us' and t.subject='deal' and t.subject_id=d.id and t.depends_on is null
        and d.archived_at is null and d.client_id=t.client_id and p.role::text='admin' for update of t for share of p,d`,
    [ref.taskId,ref.dealId,ref.clientId,actor.actorId])
    check(tasks.length===1,'倉庫照合の担当割当・訂正を確認してください')
    const key=[requestId,ref.companyId,ref.invoiceId,ref.reportId,ref.taskId]
    const {rows}=await tx.query<Saved>(`select c.request_id,c.evidence,c.candidate,c.assignment_id,c.hold_id,
      jsonb_build_object('owner_id',w.owner_id,'kind',w.kind,'request_id',w.request_id,
        'source_id',w.source_id,'revision',w.revision) as job,
      w.status='done' and w.result_id=c.receipt_id as completed
      from exercise_warehouse_check c join bao_jobs.work w on w.id=c.job_id
      where c.request_id=$1 or (c.company_id=$2 and (c.invoice_id=$3 or c.report_id=$4 or c.task_id=$5))
      for update of c,w`,key)
    const existing=rows[0]
    check(rows.length<=1 && (!existing || existing.request_id===requestId),'同じ原本の受付番号を確認してください')
    // A valid owner of a different task must never place this request on hold.
    const authorized=existing?.evidence.assignment.ref
    check(!authorized || (authorized.taskId===ref.taskId && authorized.companyId===ref.companyId &&
      authorized.dealId===ref.dealId && authorized.clientId===ref.clientId),'同じ原本の受付番号と担当割当を確認してください')
    // A new discrepancy invalidates even a previously issued resume token.
    const hold=async()=>{
      const updated=await tx.query<{hold_id:string}>(`update exercise_warehouse_check
        set hold_id=gen_random_uuid(),assignment_id=$2::uuid where request_id=$1 returning hold_id`,
      [requestId,tasks[0].id])
      check(updated.rows.length===1,'保留の記録を確認してください')
      return updated.rows[0].hold_id
    }
    const discrepancy=async(reason:string)=>{
      if(existing)await hold()
      return {error:new Error(reason)}
    }
    const start=structuredClone(read())
    const {assignment,documents:d,attempts,journals}=start
    if(!assignment || assignment.id!==tasks[0].id || assignment.actorId!==actor.actorId || !same(assignment.ref,ref))
      return discrepancy('倉庫照合の担当割当を確認してください')
    if(existing){
      const original=existing.evidence
      if(!existing.completed || !same(existing.job,jobFor(original.assignment.actorId,requestId,original.assignment.ref)))
        return discrepancy('共通ジョブの受付結果を確認してください')
      if(!same(original.assignment.ref,ref) || !same(original.documents,d))
        return discrepancy('保存時から原本が変わりました。訂正の確認が必要です')
    }
    check(d && id(d.taskId) && id(d.contractId) && id(d.invoiceId) && amount(d.reportRevision,1) &&
      stableSnapshot(warehouseRef(d))===stableSnapshot(ref),'原本と請求版、対象と照合時点を確認してください')

    checkDates(d)
    const review=reviewWarehouseBill(actor,d.offer,d.terms,d.report,d.invoice)
    const total=review.fees.total
    const row:Source={companyId:ref.companyId,kind:'storage',sourceId:ref.invoiceId,revision:d.invoice.version,
      partyId:review.clientId,dealId:ref.dealId,originalId:d.report.evidenceId,bankReference:null,
      postedOn:d.invoice.input.issue_date,amount:{currency:'JPY',minor:total},carryingJpy:total,settledJpy:total,
      feeJpy:0,state:'matched',action:'propose',replaces:null}
    const mf=journals===null?{officeId:d.mapping.officeId,find:()=>null}:mockAccounting(d.mapping.officeId,journals)
    const decision=accountingReview(actor,row,d.mapping,mf,attempts)
    const unchanged=()=>same(start,read())
    if(!unchanged())return discrepancy('照合中に記録または担当が変わりました')
    if(decision.state!=='draft'){
      if(existing && decision.state==='review')await hold()
      return decision
    }
    if(existing){
      if(!same(existing.candidate,decision.candidate))return discrepancy('保存した確認内容が異なります')
      const changed=existing.assignment_id!==assignment.id
      const token=changed?await hold():existing.hold_id
      if(token){
        if(changed || typeof mode==='string' || mode.resume!==token)
          return {state:'review' as const,reason:'原本と担当割当を確認し、同じ番号で再開してください',holdId:token}
        const cleared=await tx.query(`update exercise_warehouse_check set hold_id=null
          where request_id=$1 and hold_id=$2::uuid and assignment_id=$3::uuid returning request_id`,
        [requestId,token,assignment.id])
        check(cleared.rows.length===1,'保留と担当を再確認してください')
      }
      if(!unchanged())return discrepancy('照合中に記録または担当が変わりました')
      return {state:token?'resumed' as const:'existing' as const,requestId,review}
    }
    if(mode!=='record')return {state:'missing' as const}

    const job=jobFor(actor.actorId,requestId,ref)
    const queued=await tx.query<{id:string}>(
      'select bao_jobs.enqueue($1::uuid,$2,$3::uuid,$4::uuid,$5::bigint)::text as id',
      [job.owner_id,job.kind,job.request_id,job.source_id,String(job.revision)])
    const jobId=queued.rows[0].id
    const claimed=await tx.query<{id:string;attempts:number}>('select id::text,attempts from bao_jobs.claim()')
    check(claimed.rows.length===1 && claimed.rows[0].id===jobId,'共通ジョブの担当と受付を確認してください')
    const receipt=await tx.query<{receipt_id:string}>(`insert into exercise_warehouse_check
      (request_id,company_id,invoice_id,report_id,task_id,evidence,candidate,job_id,assignment_id)
      values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::bigint,$9::uuid) returning receipt_id`,
    [...key,JSON.stringify({assignment,documents:d}),JSON.stringify(decision.candidate),jobId,assignment.id])
    const finished=await tx.query<{status:string}>(
      "select bao_jobs.finish($1::bigint,$2::int,'done',$3::uuid) as status",
      [jobId,String(claimed.rows[0].attempts),receipt.rows[0].receipt_id])
    check(finished.rows[0]?.status==='done','共通ジョブの完了を確認してください')
    check(unchanged(),'照合中に記録または担当が変わりました')
    return {state:'recorded' as const,requestId,review}
  })
  // Preserve the hold even if the caller loses the rejection after commit.
  if('error' in outcome)throw outcome.error
  return outcome
}
