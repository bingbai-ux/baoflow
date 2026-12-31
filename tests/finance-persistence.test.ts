import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PDFDocument } from 'pdf-lib'
import { mockAccounting } from '../src/lib/finance/accounting'
import { mockPayout } from '../src/lib/finance/treasury'
import { reserveSettlement, reviewSettlement, type SettlementRecord } from '../src/lib/finance/settlement'
import { order100, sales } from './fixtures/standard-cup'
import { fundingSql, mapping, officer, reconcileExercise, reserveDemoSql, settlementStore,
  supplierExercise } from './fixtures/finance'

const schema=()=>readFile('tests/fixtures/finance-exercise.sql','utf8')
const limits=async(db:PGlite)=>(await db.query(
  'select daily_left::int,funds_left::int,(select count(*)::int from finance_exercise.attempt) as attempts from finance_exercise.funding')).rows[0]
const empty=mockAccounting(mapping.officeId,[])

test('請求原本、契約、発注、検収、口座、別担当の承認を再取得。変更時に受付を作らない',async()=>{
  const {reader,requestId,review,approvals,policy,draft,bytes}=await supplierExercise()
  const store={reserve:async():Promise<never>=>assert.fail('承認条件を満たしていない')}
  const apply=(changes: Partial<typeof reader>)=>reserveSettlement(officer,requestId,{...reader,...changes},store)
  const file={draft,bytes,ref:order100,prior:[]}
  assert.equal(review.required,2)
  await assert.rejects(reviewSettlement(sales,requestId,reader),/管理者/)
  await assert.rejects(apply({documents:async()=>({...file,bytes:bytes.slice(0,-1)})}),/原本/)
  await assert.rejects(apply({agreement:async()=>null}),/注文版/)
  await assert.rejects(apply({agreement:async()=>({...order100,source:'record'})}),/注文版/)
  await assert.rejects(apply({agreement:async()=>({...order100,round:order100.round+1})}),/再承認/)
  await assert.rejects(apply({transfer:async()=>({requestId,state:'unknown',reference:null,amount:draft.bill.total})}),/既存/)
  await assert.rejects(apply({payable:async()=>null}),/最新版/)
  const row=draft.payables[0]
  await assert.rejects(apply({payable:async()=>({...row.payable,state:'settled'})}),/発注/)
  await assert.rejects(apply({payable:async()=>({...row.payable,dealId:'other'})}),/案件/)
  const match={kind:'goods' as const,inspected:false,qualityApproved:true,receiptId:'x',qualityId:'y'}
  await assert.rejects(apply({documents:async()=>({...file,draft:{...draft,payables:[{...row,match}]}})}),/検収/)
  for(const patch of [{accountId:'swapped'},{independentlyVerified:false},{revision:5},{stopped:true},
    {allowedApprovers:['director']},{nowMs:draft.quote.expiresMs}])
    await assert.rejects(apply({policy:async()=>({...policy,...patch})}))
  for(const group of [approvals.slice(0,1),[approvals[0],{...approvals[0],approvalId:'other'}],
    [approvals[0],{...approvals[1],mfa:false}],[approvals[0],{...approvals[1],actor:officer}]])
    await assert.rejects(apply({approvals:async()=>group}))
})

test('合成PDFから二人承認、同時受付、応答消失、DB再起動、受取確認、MF照合まで1件だけ進む',async()=>{
  const folder=await mkdtemp(join(tmpdir(),'bao-finance-'))
  let db=new PGlite(folder)
  try {
    await db.exec(await schema())
    await db.exec(fundingSql)
    const {reader,requestId,fact,receipt,bytes}=await supplierExercise()
    const reserve=()=>reserveSettlement(officer,requestId,reader,settlementStore(db))
    const pair=await Promise.all([reserve(),reserve()])
    assert.deepEqual(pair.map(a=>a.state).sort(),['existing','new'])
    assert.deepEqual(await limits(db),{daily_left:1643,funds_left:4150,attempts:1})
    assert.equal((await db.query('select * from finance_exercise.observation')).rows.length,0)
    await db.close()
    db=new PGlite(folder)
    const saved=(await db.query<{original:Uint8Array;evidence:SettlementRecord}>(
      'select original,evidence from finance_exercise.attempt')).rows[0]
    assert.deepEqual(saved.original,bytes)
    assert.equal((await PDFDocument.load(saved.original)).getTitle(),'invoice-A')
    assert.equal(saved.evidence.approvals.length,2)
    assert.equal(saved.evidence.order.agreementId,order100.agreementId)
    const proof={route:mockPayout('domestic',fact),notices:[fact],receipt}
    const unknown=await reconcileExercise(db,officer,requestId,
      {...proof,route:mockPayout('domestic',null),receipt:null},empty)
    assert.equal(unknown.state,'review')
    assert.equal((await reserveSettlement(officer,requestId,
      {...reader,approvals:async()=>(await reader.approvals()).reverse()},settlementStore(db))).state,'existing')
    await assert.rejects(reconcileExercise(db,sales,requestId,proof,empty),/管理者/)
    await assert.rejects(reconcileExercise(db,officer,requestId,proof,empty,{...mapping,companyId:'other'}),/受付/)
    const awaiting=await reconcileExercise(db,officer,requestId,{...proof,receipt:null},empty)
    assert.equal(awaiting.state,'awaiting-receipt')
    const mismatch=await reconcileExercise(db,officer,requestId,{...proof,receipt:{...receipt,bankDebitJpy:1800}},empty)
    assert.equal(mismatch.state,'review')
    const first=await reconcileExercise(db,officer,requestId,proof,empty)
    assert.equal(first.state,'reconciled')
    assert.equal(first.journal.state,'draft')
    const candidate=first.journal.candidate
    assert.deepEqual(JSON.parse(candidate.content).slice(4,9),['JPY',1800,1800,1800,50])
    assert.equal(candidate.bankReference,receipt.statementId)
    await db.close()
    db=new PGlite(folder)
    const lost=await reconcileExercise(db,officer,requestId,proof,empty)
    assert.equal(lost.journal?.state,'review')
    const synced=mockAccounting(mapping.officeId,[{...candidate,externalId:'journal-A'}])
    const complete=await reconcileExercise(db,officer,requestId,proof,synced)
    assert.deepEqual(complete.journal,{state:'matched',externalId:'journal-A'})
    const old={...fact,state:'pending' as const,revision:1}
    const newer={...old,revision:3}
    const olderSettled={...fact,revision:1}
    const changed={...receipt,receivedOn:'2027-01-07'}
    const wrongReference={...fact,reference:'another-id',revision:3}
    const conflicts=[
      {route:mockPayout('domestic',old),notices:[old],receipt:null},
      {route:mockPayout('domestic',newer),notices:[newer],receipt:null},
      {route:mockPayout('domestic',olderSettled),notices:[olderSettled],receipt},
      {route:mockPayout('domestic',wrongReference),notices:[wrongReference],
        receipt:{...receipt,reference:wrongReference.reference}},
      {...proof,receipt:null},
      {...proof,receipt:changed},
      {...proof,receipt:{...receipt,statementId:'other-statement'}},
    ]
    for(const conflict of conflicts){
      const held=await reconcileExercise(db,officer,requestId,conflict,synced)
      assert.equal(held.state,'review')
      assert.equal(held.journal,undefined)
    }
    const restored=await reconcileExercise(db,officer,requestId,proof,synced)
    assert.deepEqual(restored.journal,complete.journal)
    assert.equal((await db.query<{n:number}>("select count(*)::int n from finance_exercise.observation where result#>>'{journal,state}'='draft'")).rows[0].n,1)
    const reused=mockAccounting(mapping.officeId,[{...candidate,externalId:'second-journal'}])
    await assert.rejects(reconcileExercise(db,officer,requestId,proof,reused),/unique/)
    assert.deepEqual((await db.query('select result->>\'state\' s from finance_exercise.observation order by seq')).rows,
      ['review','awaiting-receipt','review','reconciled','reconciled','reconciled',
        ...conflicts.map(()=>'review'),'reconciled'].map(s=>({s})))
    assert.deepEqual(await limits(db),{daily_left:1643,funds_left:4150,attempts:1})
  } finally {
    await db.close()
    await rm(folder,{recursive:true,force:true})
  }
})

test('会社の停止・日次上限・受付番号・原本・請求・債務・承認の重複を保存時に止め、失敗で残枠を失わない',async()=>{
  const db=new PGlite()
  try {
    await db.exec(await schema())
    await db.exec(fundingSql)
    const a=await reserveDemoSql('A'),b=await reserveDemoSql('B')
    await db.exec('update finance_exercise.funding set stopped=true')
    await assert.rejects(db.query(a),/stopped/)
    await db.exec('update finance_exercise.funding set stopped=false, revision=5')
    await assert.rejects(db.query(a),/changed/)
    await db.exec('update finance_exercise.funding set revision=4')
    const pair=await Promise.allSettled([db.query(a),db.query(b)])
    assert.equal(pair.filter(p=>p.status==='fulfilled').length,1)
    const failed=pair.find(p=>p.status==='rejected')
    assert.ok(failed)
    assert.match(failed.reason.message,/limit/)
    assert.deepEqual(await limits(db),{daily_left:1643,funds_left:4150,attempts:1})
    await db.exec('update finance_exercise.funding set daily_left=5000')
    const {evidence:record,original}=(await db.query<{evidence:SettlementRecord;original:Uint8Array}>(
      'select evidence,original from finance_exercise.attempt')).rows[0]
    const store=settlementStore(db)
    await assert.rejects(store.reserve({...record,operatorId:'different'},original),/changed/)
    const next=await supplierExercise(record.intent.requestId==='request-A'?'B':'A')
    const substitute=(change:Partial<SettlementRecord['intent']>)=>reserveSettlement(officer,next.requestId,next.reader,{
      reserve:(r,bytes)=>store.reserve({...r,intent:{...r.intent,...change}},bytes),
    })
    await assert.rejects(substitute({invoiceId:record.intent.invoiceId}),/unique/)
    await assert.rejects(store.reserve({...record,intent:{...record.intent,requestId:'duplicate',invoiceId:'renamed'}},original),
      /attempt_company_digest_key/)
    await assert.rejects(substitute({payableIds:record.intent.payableIds}),/unique/)
    await assert.rejects(reserveSettlement(officer,next.requestId,next.reader,{
      reserve:(r,bytes)=>store.reserve({...r,approvals:record.approvals},bytes),
    }),/unique/)
    await assert.rejects(reserveSettlement(officer,next.requestId,next.reader,{
      reserve:(r)=>store.reserve(r,original),
    }),/check constraint/)
    assert.deepEqual(await limits(db),{daily_left:5000,funds_left:4150,attempts:1})
    await reserveSettlement(officer,next.requestId,next.reader,store)
    assert.deepEqual(await limits(db),{daily_left:3143,funds_left:2300,attempts:2})
    const first=await supplierExercise(record.intent.requestId==='request-A'?'A':'B')
    const accepted={route:mockPayout('domestic',first.fact),notices:[first.fact],receipt:first.receipt}
    const paid=await reconcileExercise(db,officer,first.requestId,accepted,empty)
    assert.equal(paid.journal?.state,'draft')
    const second={route:mockPayout('domestic',next.fact),notices:[next.fact],receipt:next.receipt}
    await assert.rejects(reconcileExercise(db,officer,next.requestId,
      {...second,receipt:{...next.receipt,recipientReceiptId:first.receipt.recipientReceiptId}},empty),/ほかの受付/)
    const orphan=await db.query("select * from finance_exercise.claim where kind='statement' and request_id=$1",[next.requestId])
    assert.equal(orphan.rows.length,0)
    assert.equal((await reconcileExercise(db,officer,next.requestId,second,empty)).journal?.state,'draft')
  } finally { await db.close() }
})
