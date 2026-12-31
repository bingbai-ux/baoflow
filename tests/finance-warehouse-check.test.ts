import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import type { Candidate } from '../src/lib/finance/accounting'
import { exerciseNow, sales } from './fixtures/standard-cup'
import { bill, terms, statement } from './fixtures/finance-warehouse'
import { checkWarehouse, transferWarehouse, warehouseSetup, warehouseExample, warehouseRef, type Documents,
  type WarehouseRead } from './fixtures/finance-warehouse-check'

const {docs,ref,assignment,packet,request,corrected,officer,successor,transferred}=warehouseExample()
const saved=async(db:PGlite)=>(await db.query<{request_id:string;candidate:Candidate;
  evidence:Pick<WarehouseRead,'assignment'|'documents'>}>(
  'select request_id,candidate,evidence from exercise_warehouse_check')).rows

test('倉庫月報と会計 | 原本、入数、実棚、担当、照合時点を独立に確認し、不足時は確認記録なし',async()=>{
  const db=new PGlite()
  try{
    await db.exec(warehouseSetup('pglite'))
    const record=(patch:Partial<WarehouseRead>)=>checkWarehouse(db,officer,request,ref,()=>({...packet,...patch}),'record')
    const altered=(patch:Partial<Documents>)=>record({documents:{...docs,...patch}})
    assert.deepEqual(await checkWarehouse(db,officer,request,ref,()=>packet,'read'),{state:'missing'})
    await assert.rejects(record({documents:null}),/原本/)
    await assert.rejects(record({assignment:null}),/担当割当/)
    await assert.rejects(record({assignment:{...assignment,actorId:'someone-else'}}),/担当割当/)
    await assert.rejects(checkWarehouse(db,sales,request,ref,()=>packet,'record'),/管理者/)
    for(const change of [{clientId:'other'},{locationId:'other'},{contractId:'other'},{taskId:'other'},
      {reportId:'other'},{invoiceVersion:2},{asOf:'2026-01-06T01:00:00Z'}])
      await assert.rejects(record({assignment:{...assignment,ref:{...ref,...change}}}),/担当割当/)
    for(const change of [{contractId:'other'},{invoiceId:'other'},{reportRevision:2},
      {invoice:{...bill,version:2}},{terms:{...terms,revision:'old'}},{asOf:'2026-01-06T01:00:00Z'}])
      await assert.rejects(altered(change),/原本/)
    for(const change of [{clientId:'other'},{locationId:'other'},{month:'2025-11'},
      {verified:false},{evidenceId:''},{contractRevision:'old'},{closingUnits:91},
      {movements:[...statement.movements,statement.movements[0]]}])
      await assert.rejects(altered({report:{...statement,...change}}),/確定月報|原本|実棚|重複/)
    await assert.rejects(altered({offer:{...docs.offer,packing:null}}),/梱包/)
    await assert.rejects(altered({offer:{...docs.offer,packing:{...terms.master.packing,unitsPerCarton:200}}}),/梱包/)
    await assert.rejects(altered({invoice:{...bill,total:bill.total-1}}),/発行済み/)
    await assert.rejects(altered({mapping:{...docs.mapping,partyId:'other'}}),/取引先/)
    assert.equal((await record({attempts:null})).state,'review')
    assert.equal((await record({journals:null})).state,'review')
    // Simulate a reassignment at the last read, after the insert but before commit.
    let reads=0
    await assert.rejects(checkWarehouse(db,officer,request,ref,
      ()=>++reads===3?{...packet,assignment:null}:packet,'record'),/照合中/)
    assert.equal(reads,3)
    assert.deepEqual((await db.query('select id from bao_jobs.work')).rows,[])
    assert.deepEqual(await saved(db),[])
    // Both requests run on one PGlite connection. This is not a lock-contention test.
    const pair=await Promise.all([record({}),record({})])
    assert.deepEqual(pair.map(r=>r.state).sort(),['existing','recorded'])
    const restored=pair.find(r=>r.state==='recorded')!
    assert.equal(restored.state,'recorded')
    assert.deepEqual([restored.review.units,restored.review.cartons,restored.review.fees.total],[90,2,407])
    assert.equal((await saved(db)).length,1)
  }finally{await db.close()}
})

test('倉庫月報と会計 | 存在しない日、時差のない時刻、発行前と未来の原本は確認に使えない',async()=>{
  const db=new PGlite()
  try{
    await db.exec(warehouseSetup('pglite'))
    const at=(asOf:string,created_at=bill.created_at,issue_date=bill.input.issue_date)=>{
      const documents={...docs,asOf,invoice:{...bill,created_at,input:{...bill.input,issue_date}}}
      const current=warehouseRef(documents)
      return checkWarehouse(db,officer,request,current,
        ()=>({...packet,documents,assignment:{...assignment,ref:current}}),'record')
    }
    for(const bad of ['2026-02-31','2026-02-31T00:00:00Z','2026-02-29T09:00:00+09:00',
      '2026-03-01T00:00:00','2026-01-06T24:00:00Z']){
      await assert.rejects(at(bad),/日付と時差/)
      await assert.rejects(at('2026-03-04T00:00:00Z',bad),/日付と時差/)
    }
    await assert.rejects(at('2026-03-04T00:00:00Z',bill.created_at,'2026-02-31'),/発行日/)
    await assert.rejects(at(new Date(Date.parse(exerciseNow)+1).toISOString()),/照合時点/)
    await assert.rejects(at(docs.asOf,'2026-01-06T09:00:00.001+09:00'),/作成日/)
    await assert.rejects(at('2026-01-06T00:00:00.000001Z','2026-01-06T09:00:00.000002+09:00'),/作成日/)
    await assert.rejects(at('2026-01-06T00:00:00.000000001Z','2026-01-06T09:00:00.000000002+09:00'),/作成日/)
    await assert.rejects(at(docs.asOf,bill.created_at,'2026-01-07'),/発行日/)
    await assert.rejects(at('2026-01-04T14:59:59.999Z','2026-01-04T14:59:59.999Z'),/発行日/)
    assert.deepEqual(await saved(db),[])
    const boundary=await at('2026-01-05T00:00:00+09:00','2026-01-04T15:00:00Z')
    assert.equal(boundary.state,'recorded')
    assert.equal(boundary.review.fees.total,407)
  }finally{await db.close()}
})

test('倉庫月報と会計 | 保存応答を失って再起動。別番号・訂正・未達不明・同じ仕訳の重複を区別する',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bao-warehouse-check-'))
  let db=new PGlite(dir)
  try{
    await db.exec(warehouseSetup('pglite'))
    const record=()=>checkWarehouse(db,officer,request,ref,()=>packet,'record')
    const read=(patch:Partial<WarehouseRead>={})=>checkWarehouse(db,officer,request,ref,()=>({...packet,...patch}),'read')
    // Drop the committed answer at the caller boundary. The next operation
    // after reopening is a read, never another request to create a record.
    await assert.rejects(record().then(()=>{throw Error('模擬の保存応答消失')}),/模擬の保存応答消失/)
    await db.close()
    db=new PGlite(dir)
    const restored=await read()
    assert.equal(restored.state,'existing')
    assert.equal(restored.requestId,request)
    assert.deepEqual(await record(),restored)
    const rows=await saved(db)
    assert.equal(rows.length,1)
    const [{request_id,evidence,candidate}]=rows
    assert.equal(request_id,request)
    assert.deepEqual(evidence,{assignment,documents:docs})
    const movements=evidence.documents!.report.movements
    assert.deepEqual(movements.map(m=>m.quantity_delta),[200,-80,-30])
    assert.equal(movements.reduce((n,m)=>n+m.quantity_delta,statement.openingUnits),restored.review.units)
    assert.deepEqual(restored.review.fees,{storage:250,inbound:50,outbound:70,subtotal:370,tax:37,total:407})
    assert.deepEqual(JSON.parse(candidate.content).slice(0,9),[ref.clientId,ref.dealId,ref.reportId,
      bill.input.issue_date,'JPY',407,407,407,0])
    assert.equal(candidate.revision,bill.version)
    await assert.rejects(checkWarehouse(db,officer,'other',ref,()=>packet,'record'),/受付番号/)
    await assert.rejects(read({assignment:null}),/担当割当/)
    await assert.rejects(read({documents:null}),/原本/)
    const alternate={...officer,actorId:'second-officer'}
    await assert.rejects(checkWarehouse(db,alternate,request,ref,
      ()=>({...packet,assignment:{...assignment,actorId:alternate.actorId}}),'read'),/訂正/)

    // Even a correction with the same quantities, fees and number of movements
    // cannot silently replace the previously checked original.
    await assert.rejects(read({documents:corrected}),/訂正/)
    for(const current of [{...docs,reportRevision:2},{...docs,invoice:{...bill,version:2}},
      {...docs,asOf:'2026-01-07T00:00:00Z'}]){
      const fresh=warehouseRef(current)
      const load=()=>({...packet,documents:current,assignment:{...assignment,ref:fresh}})
      await assert.rejects(checkWarehouse(db,officer,request,fresh,load,'read'),/訂正/)
      await assert.rejects(checkWarehouse(db,officer,'second',fresh,load,'record'),/受付番号/)
    }

    // These are supplied synthetic accounting observations, not writes.
    const attempts=[{attempt:candidate,result:'unknown' as const}]
    const journal={...candidate,externalId:'existing-storage'}
    // An unreadable journal and a successful read with zero matching entries are distinct.
    const unavailable=await read({attempts,journals:null})
    assert.equal(unavailable.state,'review')
    assert.match(unavailable.reason,/仕訳履歴/)
    const unknown=await read({attempts})
    assert.equal(unknown.state,'review')
    assert.match(unknown.reason,/前の受付結果/)
    const duplicate=await read({attempts,journals:[journal,{...journal,externalId:'duplicate'}]})
    assert.equal(duplicate.state,'review')
    assert.match(duplicate.reason,/最新版と処理番号/)
    assert.deepEqual(await read({attempts,journals:[journal]}),{state:'matched',externalId:journal.externalId})
    assert.deepEqual(await saved(db),rows)
    const held=await read()
    assert.ok(held.state==='review' && 'holdId' in held)
    assert.equal((await checkWarehouse(db,officer,request,ref,()=>packet,{resume:held.holdId})).state,'resumed')
    assert.deepEqual(await read(),restored)
  }finally{await db.close();await rm(dir,{recursive:true,force:true})}
})

test('倉庫月報と会計 | 担当交替、再起動、古い再開指示を経ても共通ジョブと確認記録は1件',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bao-warehouse-transfer-'))
  let db=new PGlite(dir)
  try{
    await db.exec(warehouseSetup('pglite'))
    const first=()=>checkWarehouse(db,officer,request,ref,()=>packet,'record')
    const next=(mode:Parameters<typeof checkWarehouse>[5],read:()=>WarehouseRead=()=>transferred)=>
      checkWarehouse(db,successor,request,ref,read,mode)
    const original=await first()
    assert.equal(original.state,'recorded')
    const rows=await saved(db)
    await assert.rejects(next('read'),/担当割当/)
    // A real assignment in this deal gives no authority over a different task.
    const other='70000000-0000-4000-8000-000000000006'
    await db.exec(`insert into bao_handoffs.tasks(id,thread_id,deal_id,client_id,subject,subject_id,party,owner_id,
      action,importance,due_at,opened_at,opened_by)
      select '${other}','${other}',deal_id,client_id,subject,subject_id,party,'${successor.actorId}',
        '別の確認',importance,due_at,opened_at,opened_by from bao_handoffs.tasks where id='${ref.taskId}'`)
    const unrelated={...ref,taskId:other}
    await assert.rejects(checkWarehouse(db,successor,request,unrelated,()=>({...transferred,
      assignment:{id:other,actorId:successor.actorId,ref:unrelated}}),'record'),/受付番号と担当割当/)
    assert.deepEqual(await first(),{...original,state:'existing'})
    await assert.rejects(checkWarehouse(db,officer,request,ref,()=>({...packet,documents:corrected}),'read'),/訂正/)
    const earlier=await first()
    assert.ok(earlier.state==='review' && 'holdId' in earlier)
    await db.exec(transferWarehouse)
    await db.close()
    db=new PGlite(dir)
    await assert.rejects(first(),/担当割当/)
    const transferredHold=await next({resume:earlier.holdId})
    assert.ok(transferredHold.state==='review' && 'holdId' in transferredHold)
    assert.notEqual(transferredHold.holdId,earlier.holdId)
    assert.deepEqual(await next('record'),transferredHold)
    await assert.rejects(checkWarehouse(db,successor,'other',ref,()=>transferred,'record'),/受付番号/)
    await assert.rejects(next({resume:transferredHold.holdId},()=>({...transferred,documents:corrected})),/訂正/)
    const held=await next({resume:transferredHold.holdId})
    assert.ok(held.state==='review' && 'holdId' in held)
    assert.notEqual(held.holdId,transferredHold.holdId)
    // Change the original after the conditional release, before the transaction returns.
    let reads=0
    await assert.rejects(next({resume:held.holdId},()=>++reads===3?{...transferred,documents:null}:transferred),/照合中/)
    assert.equal(reads,3)
    const renewed=await next('read')
    assert.ok(renewed.state==='review' && 'holdId' in renewed)
    assert.notEqual(renewed.holdId,held.holdId)
    const resume=()=>next({resume:renewed.holdId})
    await assert.rejects(resume().then(value=>{
      assert.deepEqual(value,{...original,state:'resumed'})
      throw Error('模擬の再開応答消失')
    }),/模擬の再開応答消失/)
    assert.deepEqual(await resume(),{...original,state:'existing'})
    assert.deepEqual(await next('read'),{...original,state:'existing'})
    assert.deepEqual(await saved(db),rows)
    const jobs=await db.query(`select owner_id,kind,w.request_id,source_id,revision::int,status,attempts,
      result_id=receipt_id as linked,assignment_id,hold_id from bao_jobs.work w
      left join exercise_warehouse_check c on c.job_id=w.id`)
    assert.deepEqual(jobs.rows,[{owner_id:officer.actorId,kind:'draft',request_id:request,source_id:ref.taskId,
      revision:bill.version,status:'done',attempts:1,linked:true,assignment_id:transferred.assignment.id,hold_id:null}])
    await db.exec("update bao_jobs.work set revision=revision+1")
    await assert.rejects(next('read'),/共通ジョブ/)
    await db.exec("update bao_jobs.work set revision=revision-1")
    assert.equal((await next('read')).state,'review')
  }finally{await db.close();await rm(dir,{recursive:true,force:true})}
})
