// Local synthetic readback exercise only. Neither the inbox nor the table
// below is a production permission, invoice, posting or receipt adapter.
import type { PGlite } from '@electric-sql/pglite'
import type { StaffScope } from '../../src/lib/contracts/work'
import { accountingReview, mockAccounting, type Candidate, type JournalReceipt,
  type Mapping, type Source, type Synchronization } from '../../src/lib/finance/accounting'
import { admin, amount, check, id, isoDay, stableSnapshot } from '../../src/lib/finance/check'
import { reviewWarehouseBill } from '../../src/lib/finance/warehouse'
import { officer } from './finance'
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
  assignment:{actorId:string;ref:Ref}|null; documents:Documents|null
  attempts:readonly Synchronization[]|null; journals:readonly JournalReceipt[]|null
}

// Only the task, the assignment and the common observation time are exercise
// assumptions. All rates, totals, quantities and identifiers of the goods are
// from the existing two-open-carton example.
export function warehouseExample(){
  const docs:Documents={
    taskId:'storage-check-A',contractId:'storage-A',invoiceId:'invoice-A',reportRevision:1,
    asOf:'2026-01-06T00:00:00Z',offer:{...cupOffer,price:null},terms,report:statement,invoice:bill,
    mapping:{companyId:'demo',officeId:'demo-office',partyId:order100.clientId,dealId:order100.dealId,
      partner:'demo',project:'cup',department:'operations',account:'storage',taxCategory:'verified',
      bankCompanyId:'demo',closedThrough:'2025-12-31'},
  }
  const ref=warehouseRef(docs)
  const assignment={actorId:officer.actorId,ref:structuredClone(ref)}
  const packet:WarehouseRead={assignment,documents:docs,attempts:[],journals:[]}
  const request='warehouse-request-A'
  const corrected={...docs,report:{...statement,movements:statement.movements.map((m,i)=>
    i===1?{...m,id:'corrected-shipment'}:m)}}
  return structuredClone({docs,ref,assignment,packet,request,corrected})
}

// The fixture's independent clock and the invoice validator's Japan calendar
// are used only for these snapshots. The due date may still be in the future.
function instant(value:string) {
  check(typeof value==='string' && isoDay(value.slice(0,10)) &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)),'原本の日付と時差を確認してください')
  return Date.parse(value)
}
const issueCalendar=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tokyo',year:'numeric',month:'2-digit',day:'2-digit'})
function checkDates({asOf,invoice,report}:Documents) {
  const at=instant(asOf),issued=invoice.input.issue_date
  check(at<=Date.parse(exerciseNow) && instant(invoice.created_at)<=at &&
    isoDay(issued) && issued<=issueCalendar.format(at),'照合時点と請求の発行日・作成日を確認してください')
  for(const movement of report.movements)instant(movement.created_at)
}

export const warehouseCheckTable=`
  create table exercise_warehouse_check (
    request_id text primary key, company_id text not null, invoice_id text not null,
    report_id text not null, task_id text not null, evidence jsonb not null, candidate jsonb not null,
    unique(company_id,task_id), unique(company_id,invoice_id), unique(company_id,report_id)
  )`

type Saved={request_id:string;evidence:{assignment:WarehouseRead['assignment'];documents:Documents};candidate:Candidate}
export function checkWarehouse(db:PGlite,actor:StaffScope,requestId:string,ref:Ref,
  read:()=>WarehouseRead,mode:'record'|'read'){
  actor=structuredClone(actor)
  ref=structuredClone(ref)
  return db.transaction(async tx=>{
    admin(actor)
    check(id(requestId) && (mode==='record'||mode==='read'),'確認の受付番号と操作を確認してください')
    const start=structuredClone(read())
    const {assignment,documents:d,attempts,journals}=start
    check(assignment && assignment.actorId===actor.actorId &&
      stableSnapshot(assignment.ref)===stableSnapshot(ref),'倉庫照合の担当割当を確認してください')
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
    const key=[requestId,ref.companyId,ref.invoiceId,ref.reportId,ref.taskId]
    const evidence={assignment,documents:d}
    const unchanged=()=>check(stableSnapshot(start)===stableSnapshot(read()),'照合中に記録または担当が変わりました')
    unchanged()

    // Locking a missing row cannot reserve a request. The unique insert waits
    // for the first transaction, then a separate statement sees the winner.
    const record=mode==='record' && decision.state==='draft'
    let inserted=false
    if(record){
      const result=await tx.query<{request_id:string}>(
        'insert into exercise_warehouse_check values ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) '+
        'on conflict do nothing returning request_id',[...key,JSON.stringify(evidence),JSON.stringify(decision.candidate)])
      inserted=result.rows.length===1
    }
    const {rows}=await tx.query<Saved>(
      'select request_id,evidence,candidate from exercise_warehouse_check where request_id=$1 '+
      'or (company_id=$2 and (invoice_id=$3 or report_id=$4 or task_id=$5)) for update',key)
    unchanged()
    const existing=rows[0]
    check(!record || existing,'受付結果を再確認してください')
    check(rows.length<=1 && (!existing || existing.request_id===requestId),'同じ原本の受付番号を確認してください')
    check(!existing || stableSnapshot(existing.evidence)===stableSnapshot(evidence),
      '保存時から原本または担当が変わりました。訂正の確認が必要です')
    // A local check is never used as evidence of an external submission.
    if(decision.state!=='draft')return decision
    if(!existing)return {state:'missing' as const}
    check(stableSnapshot(existing.candidate)===stableSnapshot(decision.candidate),'保存した確認内容が異なります')
    return {state:inserted?'recorded' as const:'existing' as const,requestId,review}
  })
}
