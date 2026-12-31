import { createHash } from 'node:crypto'
import { PDFDocument } from 'pdf-lib'
import type { PGlite } from '@electric-sql/pglite'
import { exerciseNow, order100, paperCup } from './standard-cup'
import type { ApprovedOrder } from '../../src/lib/contracts/operations'
import type { StaffScope } from '../../src/lib/contracts/work'
import type { Mapping, MoneyForward, Synchronization } from '../../src/lib/finance/accounting'
import { admin, check, id } from '../../src/lib/finance/check'
import { reviewSettlement, reviewSettlementResult, reserveSettlement, type ExerciseStore,
  type SettlementReader, type SettlementRecord, type VerifiedPayout } from '../../src/lib/finance/settlement'
import type { Approval, CheckedPayable, PayoutReceipt, TransferDraft, TransferFact,
  TreasuryPolicy } from '../../src/lib/finance/treasury'

const nowMs=Date.parse(exerciseNow)
const companyId='DEMO-company', supplierId='DEMO-paper', accountId='DEMO-confirmed'
export const officer={role:'admin',actorId:'operator'} as const
export const fundingSql="insert into finance_exercise.funding values ('DEMO-company','DEMO-bank','2027-01-05',4,false,3500,6000)"
export const mapping:Mapping={companyId,officeId:'DEMO-office',partyId:supplierId,dealId:order100.dealId,
  partner:'DEMO-supplier',project:'cup',department:'DEMO',account:'DEMO-expense',taxCategory:'DEMO-tax',
  bankCompanyId:companyId,closedThrough:'2026-12-31'}

// A synthetic, manually reviewed PDF projection. No OCR, portal or bank.
export async function supplierExercise(suffix='A',order: ApprovedOrder=order100) {
  const invoiceId='invoice-'+suffix,requestId='request-'+suffix
  const pdf=await PDFDocument.create()
  pdf.setCreationDate(new Date(exerciseNow))
  pdf.setModificationDate(new Date(exerciseNow))
  pdf.setTitle(invoiceId)
  pdf.addPage().drawText('DEMO '+invoiceId+' / PO-'+suffix+' / 100 cups / JPY 1800')
  const bytes=await pdf.save()
  const digest=createHash('sha256').update(bytes).digest('hex')
  const total={minor:1800,currency:'JPY' as const}
  const line={payableId:'payable-'+suffix,revision:2,orderId:'PO-'+suffix,dealId:order.dealId,
    minor:total.minor,units:100,unit:paperCup.unit}
  const row:CheckedPayable={companyId,termsId:'terms-'+suffix,units:line.units,unit:line.unit,
    match:{kind:'goods',inspected:true,qualityApproved:true,receiptId:'receipt-'+suffix,qualityId:'qc-'+suffix},
    payable:{payableId:line.payableId,revision:line.revision,supplierId,dealId:line.dealId,
      orderId:line.orderId,invoiceId,amount:total,dueOn:'2027-01-08',state:'approved'}}
  const policy:TreasuryPolicy={revision:4,companyId,supplierId,accountId,routeId:'DEMO-local',fundingId:'DEMO-bank',
    stopped:false,accountChanged:true,independentlyVerified:true,remainingDailyJpy:3500,fundsJpy:6000,
    maxOutlayJpy:3000,dualFromJpy:2000,allowedApprovers:['reviewer','director'],nowMs}
  const draft:TransferDraft={requestId,bill:{companyId,supplierId,invoiceId,version:2,creatorId:officer.actorId,
    originalId:'pdf-'+suffix,digest,receivedOn:'2027-01-04',accountId,total,lines:[line]},payables:[row],
    quote:{kind:'domestic',routeId:policy.routeId,quoteId:'quote-'+suffix,destination:total,
      arrivalOn:'2027-01-07',quotedMs:nowMs-1200,expiresMs:nowMs+60000,principalJpy:1800,
      feeJpy:50,intermediaryJpy:0,recipientJpy:0,fixedAllocationJpy:7,midpointJpy:1800}}
  const source:SettlementReader={
    documents:async()=>({draft,bytes,ref:order,prior:[]}),agreement:async()=>order,
    payable:async()=>row.payable,transfer:async()=>null,policy:async()=>policy,
  }
  const review=await reviewSettlement(officer,requestId,source)
  const approvals: Approval[]=policy.allowedApprovers.map((actorId,n)=>({
    actor:{role:'admin',actorId},mfa:true,approvalId:'decision-'+suffix+n,
    approvedMs:nowMs-100+n,reviewKey:review.reviewKey,
  }))
  const fact:TransferFact={companyId,accountId,verified:true,revision:2,requestId,amount:total,
    state:'settled',routeId:policy.routeId,reference:'DEMO-provider-'+suffix,returnedMinor:0}
  const receipt:PayoutReceipt={companyId,accountId,reference:fact.reference!,statementId:'debit-'+suffix,
    recipientReceiptId:'ack-'+suffix,reviewer:officer,received:total,receivedOn:'2027-01-06',
    fundingId:policy.fundingId,bankDebitJpy:1850}
  return {requestId,reader:{...source,approvals:async()=>approvals},draft,policy,approvals,bytes,review,fact,receipt}
}

// No connection string or network access. Only a freshly allocated PGlite database.
export function settlementStore(db:PGlite): ExerciseStore {
  return {reserve:async(record,original)=>{
    const result=await db.query<{state:'new'|'existing'}>(
      'select finance_exercise.reserve($1::jsonb,$2::bytea) as state',[JSON.stringify(record),original])
    return result.rows[0].state
  }}
}

type Facts=Parameters<typeof reviewSettlementResult>[2]
export async function reconcileExercise(db:PGlite,actor:StaffScope,requestId:string,
  evidence:Facts,mf:MoneyForward,map=mapping) {
  admin(actor)
  check(id(requestId),'受付番号を確認してください')
  return db.transaction(async tx=>{
    const attempts=await tx.query<{evidence:SettlementRecord}>(
      'select evidence from finance_exercise.attempt where request_id=$1 and company=$2 for update',[requestId,map.companyId])
    const record=attempts.rows[0]?.evidence
    check(record && record.intent.requestId===requestId,'支払受付が見つかりません')
    const history=await tx.query<{result:ReturnType<typeof reviewSettlementResult>}>(
      'select result from finance_exercise.observation where request_id=$1 order by seq',[requestId])
    const prior:Synchronization[]=[]
    let previous:VerifiedPayout|undefined
    for(const {result} of history.rows){
      if(result.state!=='review'){
        check(result.fact,'過去の銀行照合の版を確認してください')
        previous={fact:result.fact,receipt:result.receipt}
      }
      if(result.journal?.state==='draft') prior.push({attempt:result.journal.candidate,result:'unknown'})
    }
    // This fixture has only same-currency domestic invoices.
    check(record.bill.total.currency==='JPY','外貨の既存帳簿価額を確認してください')
    const result=reviewSettlementResult(actor,record,evidence,{mapping:map,carryingJpy:record.bill.total.minor,mf,prior},previous)
    const matched=history.rows.some(({result})=>result.journal?.state==='matched')
    check(!(matched && result.journal?.state==='draft'),'照合済みの会計記録が見つかりません')
    if(result.state==='reconciled'){
      const proof=result.receipt
      const claims=[['statement',proof.statementId],['receipt',proof.recipientReceiptId],['provider',proof.reference]]
      if(result.journal.state==='matched')claims.push(['journal',JSON.stringify([map.officeId,result.journal.externalId])])
      for(const [kind,key] of claims){
        const claim=await tx.query(
          'insert into finance_exercise.claim as c values ($1,$2,$3,$4) on conflict(company,kind,evidence_id) '+
          'do update set request_id=c.request_id where c.request_id=excluded.request_id returning request_id',
          [map.companyId,kind,key,requestId])
        check(claim.rows.length===1,'支払明細がほかの受付に割り当て済みです')
      }
    }
    await tx.query('insert into finance_exercise.observation(request_id,reviewer,result) values ($1,$2,$3::jsonb)',
      [requestId,actor.actorId,JSON.stringify(result)])
    return result
  })
}

// For the integrator's isolated PostgreSQL race test. Returns SQL text, never
// executes a connection. Call twice on separate sessions in the same test DB.
export async function reserveDemoSql(suffix:'A'|'B'='A') {
  const {requestId,reader}=await supplierExercise(suffix)
  let sql=''
  await reserveSettlement(officer,requestId,reader,{reserve:async(record,original)=>{
    sql="select finance_exercise.reserve(convert_from(decode('"+Buffer.from(JSON.stringify(record)).toString('hex')+
      "','hex'),'UTF8')::jsonb,decode('"+Buffer.from(original).toString('hex')+"','hex'))"
    return 'new'
  }})
  return sql
}
