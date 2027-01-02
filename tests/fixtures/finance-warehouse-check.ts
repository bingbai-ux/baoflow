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
  // Supplied by the synthetic reader only. No correction is inferred from a changed amount.
  // In this one example the warehouse also names both shipment IDs
  // independently of the monthly report. A journal total cannot identify them.
  correctionOf?:{ref:Ref;externalId:string;shipment?:{from:string;to:string}}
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
    report_id text not null, task_id text not null, evidence jsonb not null, candidate jsonb, journal_proof jsonb, correction jsonb,
    job_id bigint unique references bao_jobs.work(id), receipt_id uuid unique not null default gen_random_uuid(),
    assignment_id uuid not null references bao_handoffs.tasks(id), hold_id uuid,
    check (correction is null or journal_proof is not null),
    check ((candidate is null)=(job_id is null)), check (candidate is not null or journal_proof is not null),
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

type Proof={receipt:JournalReceipt;results:Synchronization['result'][]}
type Saved={request_id:string;evidence:{assignment:NonNullable<WarehouseRead['assignment']>;documents:Documents}
  candidate:Candidate|null;journal_proof:Proof|null
  correction:{ref:Ref|null;documents?:Documents;proof?:Proof}|null
  assignment_id:string;hold_id:string|null;job_id:string|null;receipt_id:string}
type Operation='record'|'read'|{resume:string}
const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)
function jobFor(owner_id:string,request_id:string,ref:Ref):JobRequest{
  return {kind:'draft',owner_id,request_id,source_id:ref.taskId,revision:ref.invoiceVersion}
}
// A projection for the exercise. Even a valid correction draft is not evidence of posting.
export function reviewWarehouseDocuments(actor:StaffScope,d:Documents,
  {attempts,journals}:WarehouseRead,replaces:string|null){
  const ref=warehouseRef(d)
  checkDates(d)
  const review=reviewWarehouseBill(actor,d.offer,d.terms,d.report,d.invoice)
  const total=review.fees.total
  const row:Source={companyId:ref.companyId,kind:'storage',sourceId:ref.invoiceId,revision:d.invoice.version,
    partyId:review.clientId,dealId:ref.dealId,originalId:d.report.evidenceId,bankReference:null,
    postedOn:d.invoice.input.issue_date,amount:{currency:'JPY',minor:total},carryingJpy:total,settledJpy:total,
    feeJpy:0,state:'matched',action:replaces===null?'propose':'correct',replaces}
  // Capture only the receipt selected by the same office and source lookup
  // accountingReview uses. An unrelated journal can reuse an external number.
  const observed:{receipt?:JournalReceipt}={}
  const decision=accountingReview(actor,row,d.mapping,{officeId:d.mapping.officeId,find(candidate){
    const entries=journals===null?null:mockAccounting(d.mapping.officeId,journals).find(candidate)
    observed.receipt=entries?.find(e=>e.key===candidate.key)
    return entries
  }},attempts)
  return {review,decision,observed}
}

function shipmentMatches(original:Documents,updated:Documents,source:NonNullable<WarehouseRead['correctionOf']>){
  const change=source.shipment
  if(!change || !id(change.from) || !id(change.to) || change.from===change.to)return false
  const {movements}=original.report
  if(movements.filter(m=>m.id===change.from && m.tx_type==='outbound').length!==1 ||
    movements.some(m=>m.id===change.to))return false
  const amended=movements.map(m=>m.id===change.from?{...m,id:change.to}:m)
  return same(updated.report,{...original.report,movements:amended}) &&
    same(updated.invoice,{...original.invoice,version:updated.invoice.version})
}

function proofFor(receipt:JournalReceipt,attempts:readonly Synchronization[]):Proof{
  return {receipt,results:attempts.filter(a=>a.attempt.key===receipt.key).map(a=>a.result).sort()}
}

// A single, scoped read of one bill and its history. The synthetic reader
// supplies approval and book status separately from the BAO receipt match.
type BookStamp=Readonly<{companyId:string;officeId:string;invoiceId:string;version:string;retrievedAt:string}>
type WarehouseBookData=Omit<WarehouseRead,'journals'> & {
  approval:{id:string;status:'approved'|'pending'|'revoked';ref:Ref;correctionOf?:WarehouseRead['correctionOf']}|null
  book:(BookStamp & {entries:readonly {
    status:'final'|'previous'|'pending';receipt:JournalReceipt;totalJpy:number
  }[]})|null
}
export type WarehouseBookRead=WarehouseBookData & {
  // Local simulation of the provider's scoped version observations only.
  versionAt:(stage:'before'|'after')=>BookStamp|null
}

// The one corrected shipment ID comes from the existing sample. Keep the
// contract, amounts, count and observation time; identify both new editions.
export function correctionExample(){
  const {docs,packet,ref,corrected,transferred}=warehouseExample()
  const first=reviewWarehouseDocuments(officer,docs,packet,null)
  check(first.decision.state==='draft','元の月報の試験条件を確認してください')
  const a={...first.decision.candidate,externalId:'warehouse-A'}
  const oldAttempt={attempt:first.decision.candidate,result:'unknown' as const}
  const original={...packet,attempts:[oldAttempt],journals:[a]}
  const updated={...corrected,reportRevision:2,invoice:{...bill,version:2}}
  const unconfirmed={...updated,invoice:{...updated.invoice,input:{...updated.invoice.input,confirmed:false}}}
  const current=warehouseRef(updated)
  const proposed={...original,documents:updated,assignment:{...transferred.assignment,ref:current},
    correctionOf:{ref,externalId:a.externalId,shipment:{from:'shipment-1',to:'corrected-shipment'}}}
  const second=reviewWarehouseDocuments(successor,updated,proposed,a.externalId)
  check(second.decision.state==='draft','訂正後の月報の試験条件を確認してください')
  const b={...second.decision.candidate,externalId:'warehouse-B'}
  const complete={...proposed,journals:[a,b],
    attempts:[oldAttempt,{attempt:second.decision.candidate,result:'unknown' as const}]}
  return {first,second,a,b,original,updated,unconfirmed,current,proposed,complete}
}

export function warehouseBookExample(){
  const {ref,assignment,docs}=warehouseExample()
  const {original,current,proposed,complete}=correctionExample()
  // Construct the book response from the fixed facts, not the receipt candidates.
  function posting(revision:number,externalId:string,replaces:string|null):JournalReceipt{
    const origin=JSON.stringify(['demo-office','demo','storage','invoice-A'])
    const content=JSON.stringify([ref.clientId,ref.dealId,'warehouse-ledger-12','2026-01-05','JPY',
      407,407,407,0,replaces?'correct':'propose',replaces,'demo','cup','operations','storage','verified'])
    return {officeId:'demo-office',origin,key:JSON.stringify([origin,revision]),revision,content,
      externalId,bankReference:null,differenceJpy:0}
  }
  const a={status:'final',receipt:posting(1,'warehouse-A',null),totalJpy:407} as const
  const b={status:'final',receipt:posting(2,'warehouse-B','warehouse-A'),totalJpy:407} as const
  const previous={...a,status:'previous'} as const
  const scope={companyId:'demo',officeId:'demo-office',invoiceId:'invoice-A'}
  const versionAt=(version:string)=>(stage:'before'|'after')=>({...scope,version,
    retrievedAt:stage==='before'?'2026-01-06T00:00:01Z':'2026-01-06T00:00:03Z'})
  const book={...scope,version:'book-G',retrievedAt:'2026-01-06T00:00:02Z',entries:[previous,b]}
  const first={assignment,documents:docs,attempts:original.attempts,
    versionAt:versionAt('book-F'),book:{...book,version:'book-F',entries:[a]},
    approval:{id:'approval-A',status:'approved',ref}} satisfies WarehouseBookRead
  const latest={assignment:complete.assignment,documents:complete.documents,attempts:complete.attempts,
    correctionOf:complete.correctionOf,versionAt:versionAt('book-G'),book,
    approval:{id:'approval-B',status:'approved',ref:current,correctionOf:{ref,externalId:'warehouse-A',
      shipment:{from:'shipment-1',to:'corrected-shipment'}}}} satisfies WarehouseBookRead
  return {original,current,proposed,complete,first,latest,posting,a,b,previous,book}
}

// Both paths lock the assignment first. Writes still require the exclusive
// task lock, and both paths keep the role and deal stable through the check.
async function lockWarehouseTasks(tx:Pick<PGlite,'query'>,actor:StaffScope,ref:Ref,mode:'read'|'write'){
  const lock=mode==='write'?'for update of t for share of p,d':'for share of t,p,d'
  const {rows}=await tx.query<{id:string}>(`select t.id from bao_handoffs.tasks t
    join public.profiles p on p.id=t.owner_id join public.deals d on d.id=t.deal_id
    where t.thread_id::text=$1 and t.deal_id::text=$2 and t.client_id::text=$3 and t.owner_id::text=$4
      and t.closed_at is null and t.party='us' and t.subject='deal' and t.subject_id=d.id and t.depends_on is null
      and d.archived_at is null and d.client_id=t.client_id and p.role::text='admin' ${lock}`,
  [ref.taskId,ref.dealId,ref.clientId,actor.actorId])
  return rows
}

type ActualCheck=Pick<Saved,'assignment_id'|'hold_id'|'evidence'|'journal_proof'|'correction'>
function unknown(reason:'scope'|'pending'|'read'|'source'|'approval'|'history'|'book'|'version'){
  return {state:'review',reason,count:null,totalJpy:null} as const
}

// No posting, hold release or accumulation. The callback is a synchronous
// in-memory snapshot only. Never hold these locks across a remote call.
export async function readWarehouseActual(db:PGlite,actor:StaffScope,requestId:string,ref:Ref,
  read:()=>WarehouseBookRead|null){
  actor=structuredClone(actor)
  ref=structuredClone(ref)
  if(actor.role!=='admin' || !id(actor.actorId))return unknown('scope')
  return db.transaction(async tx=>{
    const tasks=await lockWarehouseTasks(tx,actor,ref,'read')
    if(tasks.length!==1)return unknown('scope')
    const {rows}=await tx.query<ActualCheck>(`select assignment_id,hold_id,evidence,journal_proof,correction
      from exercise_warehouse_check
      where request_id=$1 and company_id=$2 and invoice_id=$3 and report_id=$4 and task_id=$5
        and assignment_id::text=$6 for share`,
    [requestId,ref.companyId,ref.invoiceId,ref.reportId,ref.taskId,tasks[0].id])
    if(rows.length!==1)return unknown('scope')
    return inspectWarehouseActual(rows[0],actor,ref,read)
  })
}

function inspectWarehouseActual(saved:ActualCheck,actor:StaffScope,ref:Ref,read:()=>WarehouseBookRead|null){
  const {assignment_id,hold_id,evidence,journal_proof:original,correction}=saved
  if(hold_id!==null || !original || (correction && (!correction.documents || !correction.proof)))
    return unknown('pending')
  const current=correction ?? {ref:evidence.assignment.ref,documents:evidence.documents,proof:original}
  if(!same(current.ref,ref))return unknown('source')
  let data:WarehouseBookData,versionAt:WarehouseBookRead['versionAt'],before:BookStamp|null
  try{
    const adapter=read()
    if(!adapter)return unknown('read')
    versionAt=adapter.versionAt
    if(typeof versionAt!=='function')return unknown('version')
    before=structuredClone(versionAt('before'))
    if(!before)return unknown('version')
    const {assignment,documents,attempts,correctionOf,approval,book}=adapter
    data=structuredClone({assignment,documents,attempts,correctionOf,approval,book})
  }catch{return unknown('read')}
  const {assignment,documents,attempts,correctionOf,approval,book}=data
  if(assignment?.actorId!==actor.actorId || assignment.id!==assignment_id || !same(assignment.ref,ref))
    return unknown('scope')
  if(!documents || !same(documents,current.documents))return unknown('source')
  if(!approval || !id(approval.id) || approval.status!=='approved' || !same(approval.ref,ref) ||
    !same(approval.correctionOf,correctionOf))return unknown('approval')
  if(!book || book.companyId!==ref.companyId || book.officeId!==documents.mapping.officeId ||
    !Array.isArray(book.entries))return unknown('book')
  if(!Array.isArray(attempts) || book.entries.length!==(correction?2:1) ||
    Array.from(attempts).some(item=>!item?.attempt) ||
    Array.from(book.entries).some(row=>!row?.receipt))return unknown('history')
  if(correction){
    const previous=book.entries.find(row=>row.status==='previous')
    if(!previous || previous.totalJpy!==evidence.documents.invoice.total ||
      !same(proofFor(previous.receipt,attempts),original) || !correctionOf ||
      !same(correctionOf.ref,evidence.assignment.ref) || correctionOf.externalId!==original.receipt.externalId ||
      !shipmentMatches(evidence.documents,documents,correctionOf))return unknown('history')
  }else if(correctionOf)return unknown('history')
  const final=book.entries.find(row=>row.status==='final')
  if(!final || !same(proofFor(final.receipt,attempts),current.proof))return unknown('book')
  const {review,decision}=reviewWarehouseDocuments(actor,documents,
    {...data,journals:book.entries.map(row=>row.receipt)},correctionOf?.externalId??null)
  if(decision.state!=='matched' || decision.externalId!==final.receipt.externalId ||
    review.fees.total!==final.totalJpy)return unknown('book')
  // Only publish a result if the final observation still brackets the
  // retrieved evidence. A matching invoice revision alone proves no such thing.
  try{
    const after=versionAt('after')
    if(!after || !id(book.version) || book.invoiceId!==ref.invoiceId ||
      ![before,after].every(mark=>mark.companyId===book.companyId && mark.officeId===book.officeId &&
        mark.invoiceId===book.invoiceId && mark.version===book.version))return unknown('version')
    const start=instantNs(before.retrievedAt),at=instantNs(book.retrievedAt),end=instantNs(after.retrievedAt)
    if(start<instantNs(ref.asOf) || start>at || at>end || end>instantNs(exerciseNow))return unknown('version')
  }catch{return unknown('version')}
  return {state:'confirmed',externalId:decision.externalId,count:1,totalJpy:final.totalJpy} as const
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
    const tasks=await lockWarehouseTasks(tx,actor,ref,'write')
    check(tasks.length===1,'倉庫照合の担当割当・訂正を確認してください')
    const key=[requestId,ref.companyId,ref.invoiceId,ref.reportId,ref.taskId]
    const {rows}=await tx.query<Saved>(`select request_id,evidence,candidate,journal_proof,correction,assignment_id,hold_id,
      job_id::text,receipt_id from exercise_warehouse_check
      where request_id=$1 or (company_id=$2 and (invoice_id=$3 or report_id=$4 or task_id=$5))
      for update`,key)
    const existing=rows[0]
    check(rows.length<=1 && (!existing || existing.request_id===requestId),'同じ原本の受付番号を確認してください')
    // A lookup for a missing request does not inspect accounting or begin registration.
    if(!existing && mode!=='record')return {state:'missing' as const}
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
    // An unavailable second read must commit a hold, not discard an observed posting.
    const observe=()=>{
      try{return structuredClone(read())}catch{return null}
    }
    const start=observe()
    if(!start)return discrepancy('倉庫原本と会計履歴を読み直してください')
    const {assignment,documents:d,attempts,journals,correctionOf}=start
    if(!assignment || assignment.id!==tasks[0].id || assignment.actorId!==actor.actorId || !same(assignment.ref,ref))
      return discrepancy('倉庫照合の担当割当を確認してください')
    if(existing){
      const original=existing.evidence
      const previous=original.assignment.ref
      const sameRecord=same(ref,{...previous,reportRevision:ref.reportRevision,invoiceVersion:ref.invoiceVersion})
      const newer=existing.journal_proof && sameRecord &&
        ((amount(ref.reportRevision,1) && ref.reportRevision>previous.reportRevision) ||
          (amount(ref.invoiceVersion,1) && ref.invoiceVersion>previous.invoiceVersion))
      // A later edition was seen for this assigned original. Even a missing
      // intermediate edition must prevent a stale read of A from clearing the
      // hold. A null reference is only a barrier, never a nominated edition.
      if(newer && !existing.correction)await tx.query(`update exercise_warehouse_check
        set correction='{"ref":null}'::jsonb where request_id=$1`,[requestId])
      if(existing.job_id){
        const work=await tx.query<{job:JobRequest}>(`select jsonb_build_object('owner_id',owner_id,'kind',kind,
          'request_id',request_id,'source_id',source_id,'revision',revision) as job from bao_jobs.work
          where id=$1::bigint and status='done' and result_id=$2::uuid for update`,[existing.job_id,existing.receipt_id])
        if(!same(work.rows[0]?.job,jobFor(original.assignment.actorId,requestId,original.assignment.ref)))
          return discrepancy('共通ジョブの受付結果を確認してください')
      }
      if(correctionOf || existing.correction || newer){
        // One correction of the same statement and bill in this exercise. The
        // original job, receipt, source documents and journal are immutable.
        if(!correctionOf || !existing.journal_proof || !same(correctionOf.ref,previous) ||
          correctionOf.externalId!==existing.journal_proof.receipt.externalId ||
          !amount(ref.reportRevision,1) || ref.reportRevision!==previous.reportRevision+1 ||
          !amount(ref.invoiceVersion,1) || ref.invoiceVersion!==previous.invoiceVersion+1 ||
          !sameRecord || (existing.correction?.ref && !same(existing.correction.ref,ref)))
          return discrepancy('訂正元の月報・仕訳と訂正版を確認してください')
        // Remember the new reference even if its invoice is still unconfirmed.
        // A subsequent loss of the correction must not make the old claim current.
        if(!existing.correction?.ref)await tx.query(`update exercise_warehouse_check set correction=$2::jsonb
          where request_id=$1 returning request_id`,[requestId,JSON.stringify({ref})])
        if(!d || !same(d.mapping,original.documents.mapping) || !same(d.terms,original.documents.terms) ||
          !same(d.offer,original.documents.offer) || (existing.correction?.documents && !same(existing.correction.documents,d)))
          return discrepancy('訂正後の原本と請求書を確認してください')
      }else if(!same(original.assignment.ref,ref) || !same(original.documents,d))
        return discrepancy('保存時から原本が変わりました。訂正の確認が必要です')
    }else if(correctionOf)return discrepancy('訂正元の受付と仕訳を確認してください')
    if(!d || !id(d.taskId) || !id(d.contractId) || !id(d.invoiceId) || !amount(d.reportRevision,1) ||
      !same(warehouseRef(d),ref))return discrepancy('原本と請求版、対象と照合時点を確認してください')

    let assessment:ReturnType<typeof reviewWarehouseDocuments>
    try{assessment=reviewWarehouseDocuments(actor,d,start,correctionOf?.externalId??null)}
    catch(error){
      if(!correctionOf)throw error
      return discrepancy('訂正後の確定月報と確認済みの請求を照合してください')
    }
    const {review,decision,observed}=assessment
    const unchanged=()=>same(start,observe())
    const accountingHold=async()=>{
      await hold()
      return {state:'review' as const,reason:'会計の仕訳・処理番号と初回の受付履歴を再確認してください'}
    }
    if(correctionOf && existing){
      if(decision.state==='review' || !shipmentMatches(existing.evidence.documents,d,correctionOf))return accountingHold()
      const previous=existing.journal_proof
      if(!previous || !attempts || !journals || !journals.some(j=>same(j,previous.receipt)) ||
        !same(proofFor(previous.receipt,attempts),previous))return accountingHold()
      if(!existing.correction?.documents && decision.state==='draft'){
        // No new journal yet. A transient mixed snapshot is not a stable
        // edition. Keep the correction reference, never the disputed inputs.
        if(!unchanged())return accountingHold()
        await tx.query(`update exercise_warehouse_check set correction=$2::jsonb where request_id=$1`,
          [requestId,JSON.stringify({ref,documents:d})])
        if(!unchanged())await tx.query(`update exercise_warehouse_check set correction=$2::jsonb where request_id=$1`,
          [requestId,JSON.stringify({ref})])
        return accountingHold()
      }
    }
    // A confirmed posting is never downgraded to a draft, even on an empty read.
    if(existing?.journal_proof && decision.state!=='matched')return accountingHold()
    if(decision.state==='matched'){
      const receipt=observed.receipt
      check(receipt && receipt.externalId===decision.externalId && attempts,'仕訳の照合結果を確認してください')
      // The matching attempts have already been checked against this exact receipt.
      // Keep their outcomes with multiplicity, independent of ordering and other bills.
      const proof=proofFor(receipt,attempts)
      if(correctionOf && existing){
        if(existing.correction?.proof && !same(existing.correction.proof,proof))return accountingHold()
        if(!existing.correction?.proof || existing.hold_id || existing.assignment_id!==assignment.id)
          await tx.query(`update exercise_warehouse_check set correction=$2::jsonb,assignment_id=$3::uuid,hold_id=null
            where request_id=$1 returning request_id`,[requestId,JSON.stringify({ref,documents:d,proof}),assignment.id])
        if(!unchanged())return accountingHold()
        return decision
      }
      if(existing?.journal_proof && !same(existing.journal_proof,proof))return accountingHold()
      if(existing?.candidate && !same({...existing.candidate,externalId:receipt.externalId},receipt))
        return accountingHold()
      if(existing){
        if(!existing.journal_proof || existing.hold_id || existing.assignment_id!==assignment.id)
          await tx.query(`update exercise_warehouse_check set journal_proof=coalesce(journal_proof,$2::jsonb),
            assignment_id=$3::uuid,hold_id=null where request_id=$1 returning request_id`,
          [requestId,JSON.stringify(proof),assignment.id])
      }else{
        // Already posted at first registration. Store the proof without a draft or a job.
        await tx.query(`insert into exercise_warehouse_check
          (request_id,company_id,invoice_id,report_id,task_id,evidence,journal_proof,assignment_id)
          values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8::uuid) returning request_id`,
        [...key,JSON.stringify({assignment,documents:d}),JSON.stringify(proof),assignment.id])
      }
      if(!unchanged())return accountingHold()
      return decision
    }
    if(!unchanged())return discrepancy('照合中に記録または担当が変わったか、再読できませんでした')
    if(decision.state==='review'){
      if(existing)await hold()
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
      if(!unchanged())return discrepancy('照合中に記録または担当が変わったか、再読できませんでした')
      return {state:token?'resumed' as const:'existing' as const,requestId,review}
    }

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
    check(unchanged(),'照合中に記録または担当が変わったか、再読できませんでした')
    return {state:'recorded' as const,requestId,review}
  })
  // Preserve the hold even if the caller loses the rejection after commit.
  if('error' in outcome)throw outcome.error
  return outcome
}
