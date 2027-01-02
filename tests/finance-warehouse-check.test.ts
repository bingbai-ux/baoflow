import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import type { Candidate } from '../src/lib/finance/accounting'
import { exerciseNow, sales } from './fixtures/standard-cup'
import { bill, terms, statement } from './fixtures/finance-warehouse'
import { checkWarehouse, correctionExample, readWarehouseActual, reviewWarehouseDocuments, transferWarehouse,
  warehouseBookExample, warehouseSetup, warehouseExample,
  warehouseRef, type Documents, type WarehouseBookRead, type WarehouseRead } from './fixtures/finance-warehouse-check'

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
    // No unique matching entry has been observed in this recovery scenario.
    // Once one is observed, the cases below forbid falling back to a draft.
    assert.deepEqual(await saved(db),rows)
    const held=await read()
    assert.ok(held.state==='review' && 'holdId' in held)
    assert.equal((await checkWarehouse(db,officer,request,ref,()=>packet,{resume:held.holdId})).state,'resumed')
    assert.deepEqual(await read(),restored)
  }finally{await db.close();await rm(dir,{recursive:true,force:true})}
})

type WarehouseMode=Parameters<typeof checkWarehouse>[5]
async function requireAccountingHold(result:ReturnType<typeof checkWarehouse>){
  const reason=/仕訳|履歴|会計|処理番号/
  await result.then(value=>{
    assert.equal(value.state,'review')
    assert.match(value.reason,reason)
  },error=>{
    assert.ok(error instanceof Error)
    assert.match(error.message,reason)
  })
}

for(const scenario of ['同じAを再読','保留中にAからBへ差替え','保留中に受付履歴と仕訳が消失',
  '受付履歴だけ消失','保留なしで受付履歴と仕訳が消失','原本復旧後に仕訳が消失'] as const){
  test('倉庫月報と会計 | 仕訳照合後の再開 | '+scenario,async()=>{
    const db=new PGlite()
    try{
      await db.exec(warehouseSetup('pglite'))
      const check=(mode:WarehouseMode,patch:Partial<WarehouseRead>={})=>
        checkWarehouse(db,officer,request,ref,()=>({...packet,...patch}),mode)
      assert.equal((await check('record')).state,'recorded')
      const original=await saved(db)
      const [{candidate}]=original
      const attempts=[{attempt:candidate,result:'unknown' as const}]
      const a={...candidate,externalId:'warehouse-A'}
      const complete={attempts,journals:[a]}
      let operation:WarehouseMode='read'
      if(scenario.startsWith('保留中')){
        await assert.rejects(check('read',{documents:corrected}),/訂正/)
        const held=await check('read')
        assert.ok(held.state==='review' && 'holdId' in held)
        operation={resume:held.holdId}
      }
      const matched={state:'matched',externalId:a.externalId}
      assert.deepEqual(await check('read',complete),matched)
      if(scenario==='同じAを再読'){
        assert.deepEqual(await check('read',structuredClone(complete)),matched)
        assert.deepEqual(await check('record',complete),matched)
      }else{
        if(scenario==='原本復旧後に仕訳が消失'){
          await assert.rejects(check('read',{...complete,documents:null}),/原本/)
          // Even a fresh hold from the restored bill must not release a
          // missing journal. An explicit accounting error is also a stop.
          const restored=check('read')
          const token=await restored.then(r=>'holdId' in r?r.holdId:null,()=>null)
          if(token)operation={resume:token}
          else await requireAccountingHold(restored)
        }
        const changed=scenario==='保留中にAからBへ差替え'
          ? {attempts,journals:[{...a,externalId:'warehouse-B'}]}
          : scenario==='受付履歴だけ消失'?{journals:[a]}:{}
        await requireAccountingHold(check(operation,changed))
        // The original bill is intact, but an empty read no longer proves
        // there has never been a posting. No mode may recreate the draft.
        await requireAccountingHold(check('read'))
        await requireAccountingHold(check('record'))
        if(typeof operation!=='string')await requireAccountingHold(check(operation))
      }
      assert.deepEqual(await saved(db),original)
      const jobs=await db.query(`select w.request_id,w.status,w.attempts,w.result_id=c.receipt_id as linked
        from bao_jobs.work w full join exercise_warehouse_check c on c.job_id=w.id`)
      assert.deepEqual(jobs.rows,[{request_id:request,status:'done',attempts:1,linked:true}])
    }finally{await db.close()}
  })
}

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

async function recordedCandidate(db:PGlite){
  await db.exec(warehouseSetup('pglite'))
  assert.equal((await checkWarehouse(db,officer,request,ref,()=>packet,'record')).state,'recorded')
  const [{candidate}]=await saved(db)
  return candidate
}

test('倉庫月報と会計 | 保存した仕訳の復旧は担当交替・再起動後も最初の番号と受付根拠に限定',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bao-warehouse-journal-'))
  let db=new PGlite(dir)
  try{
    const candidate=await recordedCandidate(db)
    const a={...candidate,externalId:'warehouse-A'}
    const complete={attempts:[{attempt:candidate,result:'unknown' as const}],journals:[a]}
    const matched={state:'matched',externalId:a.externalId}
    const current=(data:Partial<WarehouseRead>)=>checkWarehouse(db,successor,request,ref,
      ()=>({...transferred,...data}),'read')
    // A failure of the final read must not roll back the already observed journal.
    let reads=0
    await requireAccountingHold(checkWarehouse(db,officer,request,ref,()=>{
      if(++reads===2)throw Error('模擬の再読失敗')
      return {...packet,...complete}
    },'read'))
    assert.equal(reads,2)
    await requireAccountingHold(checkWarehouse(db,officer,request,ref,()=>packet,'record'))
    assert.deepEqual(await checkWarehouse(db,officer,request,ref,()=>({...packet,...complete}),'read'),matched)
    await db.exec(transferWarehouse)
    await db.close()
    db=new PGlite(dir)
    await assert.rejects(checkWarehouse(db,officer,request,ref,()=>({...packet,...complete}),'read'),/担当割当/)
    await requireAccountingHold(current({...complete,journals:[{...a,externalId:'warehouse-B'}]}))
    await requireAccountingHold(current({...complete,journals:null}))
    await requireAccountingHold(current({...complete,attempts:null}))
    await requireAccountingHold(current({...complete,journals:[{...a,differenceJpy:1}]}))
    await requireAccountingHold(current({}))
    assert.deepEqual(await current(complete),matched)
    await requireAccountingHold(current({}))
    assert.deepEqual(await current(complete),matched)
    const ledger=await db.query(`select journal_proof,hold_id,w.attempts from exercise_warehouse_check c
      full join bao_jobs.work w on c.job_id=w.id and c.receipt_id=w.result_id`)
    assert.deepEqual(ledger.rows,[{journal_proof:{receipt:a,results:['unknown']},hold_id:null,attempts:1}])
  }finally{await db.close();await rm(dir,{recursive:true,force:true})}
})

test('倉庫月報と会計 | 初回から仕訳済みなら照合根拠だけを残し、消失後も下書き・ジョブを作らない',async()=>{
  // Derive the external sample from the real projection in a separate, disposable fixture.
  const source=new PGlite()
  let candidate:Candidate
  try{candidate=await recordedCandidate(source)}finally{await source.close()}
  const db=new PGlite()
  try{
    await db.exec(warehouseSetup('pglite'))
    const a={...candidate,externalId:'existing-at-registration'}
    const matched={state:'matched',externalId:a.externalId}
    for(const mode of ['read',{resume:'stale'}] as const)
      assert.deepEqual(await checkWarehouse(db,officer,request,ref,()=>assert.fail('未受付で仕訳照合'),mode),{state:'missing'})
    assert.deepEqual(await saved(db),[])
    const check=(mode:WarehouseMode,patch:Partial<WarehouseRead>={})=>
      checkWarehouse(db,officer,request,ref,()=>({...packet,...patch}),mode)
    const complete={journals:[a]}
    await assert.rejects(check('record',complete).then(result=>{
      assert.deepEqual(result,matched)
      throw Error('模擬の照合応答消失')
    }),/模擬の照合応答消失/)
    await requireAccountingHold(check('record'))
    await requireAccountingHold(check({resume:'stale'},{journals:[{...a,externalId:'replacement'}]}))
    await assert.rejects(checkWarehouse(db,officer,'other',ref,()=>packet,'record'),/受付番号/)
    assert.deepEqual(await check('read',complete),matched)
    assert.deepEqual(await check('record',complete),matched)
    const records=await db.query('select candidate,job_id,journal_proof from exercise_warehouse_check')
    assert.deepEqual(records.rows,[{candidate:null,job_id:null,journal_proof:{receipt:a,results:[]}}])
    assert.deepEqual((await db.query('select id from bao_jobs.work')).rows,[])
  }finally{await db.close()}
})

test('訂正月報の単独照合 | 同額でも別版。未確認の請求・仕訳の重複・受付結果不明は照合済みにしない',()=>{
  const {first,second,a,b,updated,unconfirmed,proposed,complete}=correctionExample()
  assert.deepEqual([first.review.fees.total,second.review.fees.total],[407,407])
  assert.deepEqual([a.revision,b.revision],[1,2])
  assert.notEqual(a.key,b.key)
  assert.deepEqual(JSON.parse(b.content).slice(9,11),['correct',a.externalId])
  const inspect=(data:WarehouseRead)=>reviewWarehouseDocuments(successor,updated,data,a.externalId).decision
  assert.throws(()=>reviewWarehouseDocuments(successor,unconfirmed,complete,a.externalId),/根拠/)
  assert.equal(inspect(proposed).state,'draft')
  assert.equal(inspect({...complete,journals:[a]}).state,'review')
  assert.equal(inspect({...complete,journals:[a,b,b]}).state,'review')
  assert.deepEqual(inspect(complete),{state:'matched',externalId:b.externalId})
})

test('確定帳簿 | 同じ月報の訂正前後とも1件407円。旧仕訳は来歴だけに残し、不明時は件数も返さない',async t=>{
  const {original,current,proposed,complete,first,latest,posting,a,b,previous,book}=warehouseBookExample()
  const db=new PGlite()
  try{
    await recordedCandidate(db)
    let initialReads=0
    const initial=(approval:WarehouseBookRead['approval']=first.approval)=>
      readWarehouseActual(db,officer,request,ref,()=>{initialReads++;return {...first,approval}})
    const before={state:'confirmed',count:1,totalJpy:407,externalId:'warehouse-A'}
    const after={...before,externalId:'warehouse-B'}
    const blocked=async(result:ReturnType<typeof readWarehouseActual>,reason:string)=>
      assert.deepEqual(await result,{state:'review',reason,count:null,totalJpy:null})
    await blocked(initial(),'pending')
    assert.equal(initialReads,0)
    await checkWarehouse(db,officer,request,ref,()=>original,'read')
    await blocked(initial(null),'approval')
    assert.deepEqual(await initial(),before)
    assert.equal(initialReads,2)
    await db.exec(transferWarehouse)
    await blocked(initial(),'scope')
    assert.equal(initialReads,2)
    const check=(data:WarehouseRead)=>checkWarehouse(db,successor,request,current,()=>data,'read')
    const actual=(change:Partial<WarehouseBookRead>={})=>
      readWarehouseActual(db,successor,request,current,()=>({...latest,...change}))
    await requireAccountingHold(check(proposed))
    await blocked(actual(),'pending')
    assert.deepEqual(await check(complete),{state:'matched',externalId:'warehouse-B'})
    const savedCheck=async()=> (await db.query('select * from exercise_warehouse_check')).rows
    const snapshot=await savedCheck()
    let reads=0
    assert.deepEqual(await readWarehouseActual(db,successor,request,current,()=>{reads++;return latest}),after)
    assert.equal(reads,1)
    assert.deepEqual(await actual({book:{...book,entries:[b,previous]}}),after)
    await blocked(readWarehouseActual(db,successor,request,current,()=>{throw Error('unavailable')}),'read')
    await blocked(readWarehouseActual(db,successor,request,{...current,companyId:'other'},()=>{reads++;return latest}),'scope')
    assert.equal(reads,1)
    await blocked(readWarehouseActual(db,successor,request,ref,()=>first),'source')
    await blocked(actual({documents:null}),'source')
    await blocked(actual({documents:{...complete.documents,report:docs.report}}),'source')
    for(const approval of [null,first.approval,{...latest.approval,status:'pending' as const},
      {...latest.approval,status:'revoked' as const},{...latest.approval,correctionOf:undefined},
      {...latest.approval,correctionOf:{ref,externalId:'warehouse-A',shipment:{from:'shipment-2',to:'corrected-shipment'}}}])
      await blocked(actual({approval}),'approval')
    const incomplete=structuredClone(previous)
    Reflect.deleteProperty(incomplete,'receipt')
    for(const entries of [[],[a],[b],[previous,b,b],[a,b],[previous,previous,b],[incomplete,b],
      [{...previous,receipt:{...a.receipt,externalId:'different'}},b]])
      await blocked(actual({book:{...book,entries}}),'history')
    for(const attempts of [null,complete.attempts.slice(1),[...complete.attempts,complete.attempts[0]]])
      await blocked(actual({attempts}),'history')
    await blocked(actual({attempts:complete.attempts.slice(0,1)}),'book')
    await blocked(actual({book:null}),'book')
    await blocked(actual({book:{...latest.book,companyId:'other'}}),'book')
    await blocked(actual({book:{...latest.book,officeId:'other'}}),'book')
    for(const entry of [{...b,status:'pending' as const},{...b,totalJpy:408},
      {...b,receipt:{...b.receipt,externalId:'warehouse-A'}},{...b,receipt:posting(2,'warehouse-B',null)}])
      await blocked(actual({book:{...book,entries:[previous,entry]}}),'book')
    assert.deepEqual(await actual(),after)
    assert.deepEqual(await savedCheck(),snapshot)
    await requireAccountingHold(check({...complete,journals:null}))
    await blocked(readWarehouseActual(db,successor,request,current,()=>{reads++;return latest}),'pending')
    assert.equal(reads,1)
    await check(complete)
    assert.deepEqual(await actual(),after)
    await t.test('帳簿の版 | 前後の根拠がない、対象が違う、取得時刻が逆行する場合は不明',async()=>{
      await blocked(actual({versionAt:undefined}),'version')
      for(const missing of ['before','after']){
        await blocked(actual({versionAt:stage=>stage===missing?null:latest.versionAt(stage)}),'version')
        await blocked(actual({versionAt:stage=>({...latest.versionAt(stage),
          version:stage===missing?'':book.version})}),'version')
      }
      await blocked(actual({versionAt:stage=>{
        if(stage==='after')throw Error('unavailable')
        return latest.versionAt(stage)
      }}),'version')
      for(const change of [{version:''},{retrievedAt:''},{retrievedAt:'2026-01-06T00:00:00Z'},
        {retrievedAt:'2026-01-06T00:00:03.000000001Z'}])
        await blocked(actual({book:{...book,...change}}),'version')
      await blocked(actual({versionAt:stage=>stage==='before'
        ? {...latest.versionAt(stage),retrievedAt:'2026-01-05T23:59:59Z'}:latest.versionAt(stage)}),'version')
      for(const change of [{companyId:'other'},{officeId:'other'},{invoiceId:'other'},
        {retrievedAt:'2026-01-06T09:00:01.999999999+09:00'},{retrievedAt:'2026-01-06T00:00:04'},
        {retrievedAt:'2027-01-05T00:00:00.000000001Z'}])
        await blocked(actual({versionAt:stage=>stage==='after'
          ? {...latest.versionAt(stage),...change}:latest.versionAt(stage)}),'version')
      assert.deepEqual(await actual({book:{...book,retrievedAt:'2026-01-06T09:00:02+09:00'}}),after)
    })
    await t.test('帳簿の版 | 照合途中で改版。同額の旧明細を再利用せず現行版だけで復旧',async()=>{
      const phases:string[]=[]
      const mark=latest.versionAt('before')
      const versionAt:WarehouseBookRead['versionAt']=stage=>{
        phases.push(stage)
        if(stage==='after')Object.assign(mark,latest.versionAt('after'),{version:'book-H'})
        return mark
      }
      await blocked(readWarehouseActual(db,successor,request,current,()=>({
        ...latest,versionAt,get book(){phases.push('book');return book},
      })),'version')
      assert.deepEqual(phases,['before','book','after'])
      // The version changed again between the opening observation and the
      // body. The adapter reuses its object, so the first observation must be copied.
      Object.assign(mark,latest.versionAt('before'))
      await blocked(actual({versionAt,book:{...book,version:'book-H'}}),'version')
      const fresh:WarehouseBookRead['versionAt']=stage=>({...mark,
        retrievedAt:stage==='before'?'2026-01-06T00:00:04Z':'2026-01-06T00:00:06Z'})
      await blocked(actual({versionAt:fresh,book:{...book,retrievedAt:'2026-01-06T00:00:05Z'}}),'version')
      const refreshed={...book,version:'book-H',retrievedAt:'2026-01-06T00:00:05Z'}
      assert.deepEqual(await actual({versionAt:fresh,book:refreshed}),after)
      assert.deepEqual(await savedCheck(),snapshot)
    })
  }finally{await db.close()}
})

test('訂正月報の共通受付 | 交替後も元の確認・仕訳・ジョブを保持。訂正中の旧版復帰と二重計上を防ぐ',async()=>{
  const db=new PGlite()
  try{
    const {a,b,original,unconfirmed,current,proposed,complete}=correctionExample()
    const candidate=await recordedCandidate(db)
    assert.deepEqual({...candidate,externalId:a.externalId},a)
    assert.deepEqual(await checkWarehouse(db,officer,request,ref,()=>original,'read'),
      {state:'matched',externalId:a.externalId})
    // At most one current matching receipt. No monetary aggregate or payment is inferred.
    const stored=async()=>{
      const {rows}=await db.query<{original:unknown;correction:unknown;hold_id:string|null;current_id:string|null}>(`
        select jsonb_build_array(c.request_id,c.receipt_id,c.evidence,c.candidate,c.journal_proof,w) as original,
          c.correction,c.hold_id,case when c.hold_id is null then
            (case when c.correction is null then c.journal_proof else c.correction->'proof' end)->'receipt'->>'externalId'
          end as current_id from exercise_warehouse_check c full join bao_jobs.work w on w.id=c.job_id`)
      assert.equal(rows.length,1)
      return rows[0]
    }
    const before=await stored()
    assert.equal(before.current_id,a.externalId)
    await db.exec(transferWarehouse)
    const inspect=(data:WarehouseRead,mode:WarehouseMode='read')=>
      checkWarehouse(db,successor,request,current,()=>data,mode)
    await assert.rejects(checkWarehouse(db,officer,request,current,()=>complete,'record'),/担当割当/)
    // One directly succeeding edition only. A skipped statement or invoice
    // is not evidence of the intervening edition, even with the same amount.
    for(const [reportRevision,version] of [[3,2],[2,3],[3,3]]){
      const documents={...proposed.documents,reportRevision,invoice:{...proposed.documents.invoice,version}}
      const next=warehouseRef(documents)
      const jump={...proposed,documents,assignment:{...proposed.assignment,ref:next}}
      await assert.rejects(checkWarehouse(db,successor,request,next,()=>jump,'read'),/訂正元の月報/)
      const gap=await stored()
      assert.ok(gap.hold_id)
      assert.equal(gap.current_id,null)
      assert.deepEqual(gap.correction,{ref:null})
      assert.deepEqual(gap.original,before.original)
    }
    await assert.rejects(inspect({...complete,documents:unconfirmed}),/訂正後の確定月報/)
    const pending=await stored()
    assert.ok(pending.hold_id)
    assert.equal(pending.current_id,null)
    assert.deepEqual(pending.original,before.original)
    // A fresh monthly report can still change back to the previous
    // shipment ID or fail while the candidate is being recorded.
    const incomplete={...proposed,documents:{...proposed.documents,report:docs.report}}
    assert.deepEqual(warehouseRef(incomplete.documents),current)
    await requireAccountingHold(inspect(incomplete))
    assert.deepEqual((await stored()).correction,{ref:current})
    for(const stop of [2,3]){
      let reads=0
      await requireAccountingHold(checkWarehouse(db,successor,request,current,()=>{
        if(++reads<stop)return proposed
        if(stop===2)return incomplete
        throw Error('一時的な読取失敗')
      },'record'))
      assert.equal(reads,stop)
      const held=await stored()
      assert.ok(held.hold_id)
      assert.deepEqual(held.original,before.original)
      assert.deepEqual(held.correction,{ref:current})
      assert.equal(held.current_id,null)
    }
    assert.equal((await inspect(proposed,'record')).state,'review')
    assert.equal((await stored()).current_id,null)
    await assert.rejects(checkWarehouse(db,successor,'other',current,()=>complete,'record'),/受付番号/)
    const matched={state:'matched',externalId:b.externalId}
    // Even on the first sighting of B, retain its proof but leave it on
    // hold if the reader fails before returning. Never expose A as current.
    let initial=0
    await requireAccountingHold(checkWarehouse(db,successor,request,current,()=>{
      if(++initial===1)return complete
      throw Error('初回照合後の再読失敗')
    },'read'))
    const uncertain=await stored()
    assert.equal(initial,2)
    assert.ok(uncertain.hold_id)
    assert.deepEqual(uncertain.original,before.original)
    assert.deepEqual(uncertain.correction,{ref:current,documents:complete.documents,
      proof:{receipt:b,results:['unknown']}})
    assert.equal(uncertain.current_id,null)
    await requireAccountingHold(inspect(proposed))
    assert.deepEqual((await stored()).correction,uncertain.correction)
    assert.deepEqual(await inspect(complete),matched)
    assert.deepEqual(await inspect(complete,'record'),matched)
    const after=await stored()
    assert.deepEqual(after.original,before.original)
    assert.equal(after.current_id,b.externalId)
    const unchanged=async()=>{
      const held=await stored()
      assert.ok(held.hold_id)
      assert.equal(held.current_id,null)
      assert.deepEqual(held.original,before.original)
      assert.deepEqual(held.correction,after.correction)
    }
    const rollback={...original,assignment:transferred.assignment}
    await assert.rejects(checkWarehouse(db,successor,request,ref,()=>rollback,'read'),/訂正元/)
    await unchanged()
    await assert.rejects(inspect({...complete,documents:null}),/訂正後の原本/)
    await unchanged()
    await assert.rejects(inspect({...complete,correctionOf:{ref,externalId:b.externalId}}),/訂正元/)
    await unchanged()
    // B alone can match its own key. We still require the previously observed A.
    for(const journals of [[b],[a,b]]){
      await requireAccountingHold(inspect({...complete,attempts:complete.attempts.slice(1),journals}))
      await unchanged()
    }
    let reads=0
    await requireAccountingHold(checkWarehouse(db,successor,request,current,()=>{
      if(++reads===1)return complete
      throw Error('照合後の再読失敗')
    },'read'))
    assert.equal(reads,2)
    await unchanged()
    for(const journals of [[a,a,b],[a,b,b],[a],[b],[],[a,{...b,externalId:'swapped'}]]){
      assert.equal((await inspect({...complete,journals},{resume:pending.hold_id})).state,'review')
      await unchanged()
    }
    assert.deepEqual(await inspect(complete),matched)
    assert.deepEqual(await stored(),after)
  }finally{await db.close()}
})

for(const mismatch of ['中間版の欠落後に旧版を再読','訂正仕訳と旧出庫の混在'] as const){
  test('訂正月報の切替 | '+mismatch,async()=>{
    const db=new PGlite()
    try{
      const {a,b,original,current,complete}=correctionExample()
      await recordedCandidate(db)
      assert.deepEqual(await checkWarehouse(db,officer,request,ref,()=>original,'read'),
        {state:'matched',externalId:a.externalId})
      await db.exec(transferWarehouse)
      const rollback={...original,assignment:transferred.assignment}
      const prior=()=>checkWarehouse(db,successor,request,ref,()=>rollback,'read')
      const check=(data:WarehouseRead)=>checkWarehouse(db,successor,request,current,()=>data,'read')
      const before=await saved(db)
      if(mismatch==='中間版の欠落後に旧版を再読'){
        const documents={...complete.documents,reportRevision:3}
        const gap=warehouseRef(documents)
        const mixed={...complete,documents,assignment:{...complete.assignment,ref:gap}}
        await assert.rejects(checkWarehouse(db,successor,request,gap,()=>mixed,'record'),/訂正元/)
      }else{
        // Both postings and invoice editions look right. The warehouse source
        // itself still lists the superseded shipment, at the same total.
        const mixed={...complete,documents:{...complete.documents,report:docs.report}}
        assert.deepEqual(warehouseRef(mixed.documents),current)
        await requireAccountingHold(check(mixed))
        await requireAccountingHold(check({...complete,correctionOf:{ref,externalId:a.externalId}}))
        for(const shipment of [{from:'arrival',to:'corrected-shipment'},{from:'shipment-1',to:'another-id'},
          {from:'shipment-1',to:'shipment-2'},{from:'shipment-1',to:'shipment-1'}])
          await requireAccountingHold(check({...complete,correctionOf:{...complete.correctionOf,shipment}}))
      }
      await assert.rejects(prior(),/訂正元/)
      const held=await db.query<{hold_id:string|null;correction:{proof?:unknown;documents?:unknown}}>(
        'select hold_id,correction from exercise_warehouse_check')
      assert.equal(held.rows.length,1)
      assert.ok(held.rows[0].hold_id)
      assert.equal(held.rows[0].correction.proof,undefined)
      assert.equal(held.rows[0].correction.documents,undefined)
      assert.deepEqual(await saved(db),before)
      assert.deepEqual(await check(complete),{state:'matched',externalId:b.externalId})
      assert.deepEqual(await saved(db),before)
    }finally{await db.close()}
  })
}
