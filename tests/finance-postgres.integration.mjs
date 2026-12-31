// Separate run only. Fixed local Docker context, empty sandbox, synthetic documents.
// No connection string, existing project, real payment, mail or migration allowed.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { startSandbox, testEnv } from '../scripts/local-supabase-stack.mjs'
import { inspectStack } from '../scripts/run-local-supabase-e2e.mjs'

if(process.argv.length!==2 || process.env.BAO_TEST_STACK!=='isolated' || testEnv.DOCKER_CONTEXT!=='colima-bao-phase1')
  throw Error('Use the dedicated, isolated BAO test VM without project or endpoint arguments')
const require=createRequire(import.meta.url)
const {fundingSql,mapping,officer,reconcileExercise,reserveDemoSql,supplierExercise}=require('./fixtures/finance.ts')
const {warehouseActor,asWarehouseStaff,stockRace}=require('./fixtures/finance-warehouse-race.ts')
const {warehouseSetup,transferWarehouse,warehouseExample,checkWarehouse,
  warehouseBookExample,readWarehouseActual}=require('./fixtures/finance-warehouse-check.ts')
const {mockAccounting}=require('../src/lib/finance/accounting.ts')
const {mockPayout}=require('../src/lib/finance/treasury.ts')

// One process per actual SQL connection. Neither the statements, CLI output,
// errors nor returned records appear in the test report. The session accepts
// only this fixture's hardcoded commands and encoded synthetic string values.
function session(project){
  const child=spawn('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i','supabase_db_'+project,
    'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate','-U','postgres','-d','postgres'],
  {env:testEnv,stdio:['pipe','pipe','ignore']})
  const closed=new Promise(resolve=>{
    child.once('close',resolve)
    child.once('error',()=>resolve(-1))
  })
  child.stdin.on('error',()=>{})
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  async function sql(input){
    const timer=setTimeout(()=>child.kill(),20000)
    try{
      child.stdin.write(input+';\n\\echo END_OF_EXERCISE\n')
      const output=[]
      while(true){
        const {value,done}=await lines.next()
        if(done)throw Error('Isolated PostgreSQL command failed')
        if(value==='END_OF_EXERCISE')return output.join('\n')
        output.push(value)
      }
    }finally{clearTimeout(timer)}
  }
  // Keep the same read-back and evidence checks as in the PGlite exercise.
  const query=async(text,values)=>{
    const statement=text.replace(/\$(\d+)/g,(_,index)=>{
      const s=values[Number(index)-1]
      assert.equal(typeof s,'string')
      return "convert_from(decode('"+Buffer.from(s).toString('hex')+"','hex'),'UTF8')"
    })
    // Updates that mark a pending correction return no rows. PostgreSQL does
    // not allow their result to be selected through a WITH clause.
    if(/^\s*(insert|update)\b/i.test(statement)&&!/\breturning\b/i.test(statement)){
      await sql(statement)
      return {rows:[]}
    }
    const data=await sql("with r as ("+statement+") select coalesce(jsonb_agg(r),'[]') from r")
    return {rows:JSON.parse(data)}
  }
  return {
    sql,
    async transaction(run){
      await sql('begin')
      try{
        const result=await run({query})
        await sql('commit')
        return result
      }catch(error){await sql('rollback');throw error}
    },
    async close(){
      child.stdin.end()
      const timer=setTimeout(()=>child.kill(),5000)
      try{assert.equal(await closed,0,'PostgreSQL test connection closed unexpectedly')}
      finally{clearTimeout(timer)}
    },
  }
}

// Release only after PostgreSQL confirms the other backend actually blocked.
// The short local wait is bounded by statement_timeout even on a test failure.
let verifiedWaits=0
let verifiedBookWaits=0
const lockWait=otherPid=>`do $lock$
    begin
      for i in 1..500 loop
        if pg_backend_pid()=any(pg_blocking_pids(${otherPid})) then return; end if;
        perform pg_sleep(0.01);
      end loop;
      raise exception 'no competing transaction observed';
    end $lock$`
async function race(first,second,otherPid,initial,repeat){
  await first.sql('begin')
  const winner=await first.sql(initial)
  const waiting=second.sql(repeat).then(value=>({value}),()=>({failed:true}))
  await first.sql(lockWait(otherPid)+'; commit')
  const loser=await waiting
  assert.ok(!loser.failed,'Second connection did not finish safely')
  verifiedWaits++
  return [winner,loser.value]
}
async function warehouseContention(first,second,otherPid){
  await first.sql(warehouseSetup('sandbox'))
  const {request,ref,packet,corrected,officer:owner,successor,transferred}=warehouseExample()
  const record=(db,id=request,read=()=>packet)=>checkWarehouse(db,owner,id,ref,read,'record')
  const next=(db,mode,read=()=>transferred)=>checkWarehouse(db,successor,request,ref,read,mode)
  // Release each winner only after the other backend waits on its transaction.
  async function compete(start,repeat,kind='check'){
    const ready=Promise.withResolvers()
    const winner=start({transaction:run=>first.transaction(async tx=>{
      const result=await run(tx)
      ready.resolve()
      await first.sql(lockWait(otherPid))
      if(kind==='book')verifiedBookWaits++
      else verifiedWaits++
      return result
    })})
    const contender=Promise.race([ready.promise,winner]).then(()=>repeat(second))
    const results=await Promise.allSettled([winner,contender])
    for(const r of results)if(r.status==='rejected')throw r.reason
    return results.map(r=>r.value)
  }
  const [created,replayed]=await compete(record,record)
  assert.equal(created.state,'recorded')
  assert.equal(created.requestId,request)
  assert.deepEqual([created.review.units,created.review.cartons,created.review.fees.total],[90,2,407])
  assert.deepEqual(replayed,{...created,state:'existing'})
  await assert.rejects(record(second,'other'),/受付番号/)
  await assert.rejects(record(second,request,()=>({...packet,documents:corrected})),/訂正/)
  const prior=await record(first)
  assert.ok(prior.state==='review' && prior.holdId)
  const pending=async()=>JSON.parse(await second.sql(`select jsonb_agg(jsonb_build_object('receipt',c,'job',w))
    from exercise_warehouse_check c full join bao_jobs.work w on c.job_id=w.id`))
  const before=await pending()
  assert.equal(before.length,1)
  assert.equal(before[0].receipt.request_id,request)
  assert.equal(before[0].receipt.assignment_id,packet.assignment.id)
  assert.equal(before[0].receipt.hold_id,prior.holdId)
  assert.equal(before[0].job.result_id,before[0].receipt.receipt_id)

  // Use the fixture's transfer statements inside compete's transaction. It
  // commits only after observing the old owner's request waiting on the lock.
  const transfer=transferWarehouse.trim().match(/^begin;\s*([\s\S]+);\s*commit$/i)
  assert.ok(transfer,'Expected a single transfer transaction')
  let oldReads=0
  const oldInput=()=>{oldReads++;return packet}
  await compete(db=>db.transaction(()=>first.sql(transfer[1])),
    db=>assert.rejects(checkWarehouse(db,owner,request,ref,oldInput,{resume:prior.holdId}),/担当割当/))
  assert.equal(oldReads,0)
  assert.deepEqual(await pending(),before)
  await assert.rejects(record(second,request,oldInput),/担当割当/)
  const {current:edition,complete,latest,first:originalBook}=warehouseBookExample()
  assert.deepEqual(await readWarehouseActual(second,owner,request,ref,()=>{oldReads++;return originalBook}),
    {state:'review',reason:'scope',count:null,totalJpy:null})
  assert.equal(oldReads,0)
  const current=await next(first,{resume:prior.holdId})
  assert.ok(current.state==='review' && current.holdId && current.holdId!==prior.holdId)
  assert.deepEqual(await next(second,'read'),current)

  // The still-open second session has a valid-looking, but now stale, release.
  const stale={resume:current.holdId}
  const [,blocked]=await compete(db=>assert.rejects(next(db,stale,()=>({...transferred,documents:corrected})),/訂正/),
    db=>next(db,stale))
  assert.ok(blocked.state==='review' && blocked.holdId && blocked.holdId!==current.holdId)
  assert.deepEqual(await next(first,'read'),blocked)
  await assert.rejects(checkWarehouse(second,successor,'other',ref,()=>transferred,'record'),/受付番号/)

  const resume=db=>next(db,{resume:blocked.holdId})
  const [recovered,repeated]=await compete(resume,resume)
  assert.deepEqual(recovered,{...created,state:'resumed'})
  assert.deepEqual(repeated,replayed)
  assert.deepEqual(await next(second,'read'),replayed)
  assert.equal(await first.sql(`select count(*),count(*) filter(where w.status='done' and w.attempts=1
    and w.result_id=c.receipt_id and c.hold_id is null and w.owner_id='${owner.actorId}'
    and c.assignment_id='${transferred.assignment.id}') from bao_jobs.work w
    full join exercise_warehouse_check c on c.job_id=w.id`),'1|1')

  // The first session sees a posted journal while the second still sees
  // another number or an empty result. Both recheck after the same locks.
  const candidate=JSON.parse(await first.sql('select candidate from exercise_warehouse_check'))
  const a={...candidate,externalId:'warehouse-A'}
  const attempts=[{attempt:candidate,result:'unknown'}]
  const posting=(db,receipt)=>next(db,'read',()=>({...transferred,attempts,journals:[receipt]}))
  const posted=db=>posting(db,a)
  const matched={state:'matched',externalId:a.externalId}
  const [saved,substitution]=await compete(posted,db=>posting(db,{...a,externalId:'warehouse-B'}))
  assert.deepEqual(saved,matched)
  assert.equal(substitution.state,'review')
  assert.match(substitution.reason,/仕訳/)
  const [restored,vanished]=await compete(posted,resume)
  assert.deepEqual(restored,matched)
  assert.equal(vanished.state,'review')
  assert.match(vanished.reason,/仕訳/)
  const snapshot=()=>second.sql(`select count(*),count(*) filter(where w.status='done' and w.attempts=1
    and w.result_id=c.receipt_id and journal_proof->'receipt'->>'externalId'='warehouse-A'
    and journal_proof->'results'='["unknown"]'::jsonb),count(hold_id) from bao_jobs.work w
    full join exercise_warehouse_check c on c.job_id=w.id`)
  assert.equal(await snapshot(),'1|1|1')
  assert.equal((await next(first,'record')).state,'review')
  assert.deepEqual(await posted(second),matched)
  assert.deepEqual(await posted(first),matched)
  assert.equal(await snapshot(),'1|1|0')

  // Same statement, one corrected shipment. A held check must win against
  // a stale, otherwise complete book response without exposing that data.
  step='warehouse correction before the book read'
  const inspect=(db,packet)=>checkWarehouse(db,successor,request,edition,()=>packet,'read')
  const recover=db=>inspect(db,complete)
  const hold=db=>inspect(db,{...complete,journals:null})
  const b={state:'matched',externalId:'warehouse-B'}
  const confirmed={state:'confirmed',externalId:b.externalId,count:1,totalJpy:407}
  const unknown={state:'review',reason:'pending',count:null,totalJpy:null}
  let reads=0
  const actual=db=>readWarehouseActual(db,successor,request,edition,()=>{reads++;return latest})
  assert.deepEqual(await recover(first),b)
  step='book read after a hold'
  const [held,waiting]=await compete(hold,actual,'book')
  assert.equal(held.state,'review')
  assert.deepEqual(waiting,unknown)
  assert.equal(reads,0)
  assert.deepEqual(await recover(first),b)
  assert.deepEqual(await actual(second),confirmed)
  assert.equal(reads,1)

  // Reverse order: the first read stays protected until its transaction
  // ends. The next read observes the hold, and never reuses the first total.
  step='hold after a book read'
  const [earlier,later]=await compete(actual,hold,'book')
  assert.deepEqual(earlier,confirmed)
  assert.equal(later.state,'review')
  assert.deepEqual(await actual(first),unknown)
  assert.equal(reads,2)
  assert.deepEqual(await recover(second),b)

  // Independently observe the check-row lock, without competing for the task.
  step='record lock during a book read'
  const [restoredBook,locked]=await compete(actual,db=>db.transaction(tx=>tx.query(
    'select request_id from exercise_warehouse_check where request_id=$1 for update',[request])),'book')
  assert.deepEqual(restoredBook,confirmed)
  assert.deepEqual(locked.rows,[{request_id:request}])
  assert.equal(reads,3)
  assert.equal(await snapshot(),'1|1|0')

  // Transfer the same open assignment back on a new task. The former owner
  // still has the complete B snapshot. The blocked reader must not open it.
  step='book read waiting for an assignment transfer'
  const beforeTransfer=await pending()
  const from=transferred.assignment.id
  const handoff=db=>db.transaction(async tx=>{
    const closed=await tx.query(`update bao_handoffs.tasks
      set closed_at=now(),closed_by=owner_id,outcome='transfer',evidence='模擬交替'
      where id=$1::uuid and thread_id=$2::uuid and owner_id=$3::uuid and closed_at is null returning id`,
    [from,ref.taskId,successor.actorId])
    assert.deepEqual(closed.rows,[{id:from}])
    const moved=await tx.query(`insert into bao_handoffs.tasks(id,thread_id,previous_id,deal_id,client_id,
      subject,subject_id,party,owner_id,action,importance,due_at,opened_at,opened_by)
      select gen_random_uuid(),thread_id,id,deal_id,client_id,subject,subject_id,party,$2::uuid,
        action,importance,now()+interval '1 day',now(),owner_id
      from bao_handoffs.tasks where id=$1::uuid and outcome='transfer' returning previous_id,owner_id`,
    [from,owner.actorId])
    assert.deepEqual(moved.rows,[{previous_id:from,owner_id:owner.actorId}])
  })
  const [,denied]=await compete(handoff,actual,'book')
  assert.deepEqual(denied,{state:'review',reason:'scope',count:null,totalJpy:null})
  assert.equal(reads,3)
  assert.deepEqual(await pending(),beforeTransfer)
}

const budget=`select daily_left,funds_left,(select count(*) from finance_exercise.attempt)
  from finance_exercise.funding`
const sandbox=startSandbox()
let step='verify isolated project'
try{
  assert.equal(dirname(realpathSync(sandbox.workdir)),realpathSync(tmpdir()))
  const {project}=inspectStack(sandbox.workdir)
  assert.match(project,/^bao-check-[a-f0-9]{12}$/)
  const first=session(project),second=session(project)
  try{
    step='bootstrap two independent transactions'
    const setup="set statement_timeout='10s';set idle_in_transaction_session_timeout='30s';select pg_backend_pid()"
    const a=Number(await first.sql(setup)),b=Number(await second.sql(setup))
    assert.ok(Number.isSafeInteger(a)&&a>0&&Number.isSafeInteger(b)&&b>0&&a!==b)
    await first.sql(readFileSync('tests/fixtures/finance-exercise.sql','utf8')+'\n'+fundingSql)
    const [request,other]=await Promise.all([reserveDemoSql('A'),reserveDemoSql('B')])
    step='duplicate admission'
    assert.deepEqual(await race(first,second,b,request,request),['new','existing'])
    assert.equal(await second.sql(budget),'1643|4150|1')
    step='daily cap under contention'
    const refuse=`do $cap$ begin
      ${other.replace(/^select /,'perform ')};
      raise exception 'admitted';
      exception when raise_exception then if sqlerrm<>'funding limit' then raise; end if;
      end $cap$; select 'limit'`
    assert.deepEqual(await race(first,second,b,request,refuse),['existing','limit'])
    assert.equal(await second.sql(budget),'1643|4150|1')
    step='lost reply and read-back'
    const {requestId,fact,receipt}=await supplierExercise()
    const mf=mockAccounting(mapping.officeId,[])
    const proof={route:mockPayout('domestic',fact),notices:[fact],receipt}
    const unknown=await reconcileExercise(second,officer,requestId,
      {route:mockPayout('domestic',null),notices:[],receipt:null},mf)
    assert.equal(unknown.state,'review')
    const [one,two]=await Promise.all([first,second].map(db=>reconcileExercise(db,officer,requestId,proof,mf)))
    const reports=[one,two].map(r=>r.journal)
    assert.deepEqual(reports.map(r=>r?.state).sort(),['draft','review'])
    const found=mockAccounting(mapping.officeId,[{...reports.find(r=>r.state==='draft').candidate,externalId:'demo-matched'}])
    const match=await reconcileExercise(first,officer,requestId,proof,found)
    assert.equal(match.journal?.state,'matched')
    assert.equal(await second.sql("select count(*) from finance_exercise.claim where kind in ('statement','receipt','provider','journal')"),'4')
    assert.equal(await second.sql(budget),'1643|4150|1')
    step='synthetic warehouse setup'
    await first.sql(warehouseActor)
    step='warehouse reservation, cancellation and duplicate shipment'
    const asStaff=command=>'begin;'+asWarehouseStaff+command+';commit'
    await stockRace(command=>first.sql(asStaff(command)),command=>second.sql(command),
      (one,two)=>race(first,second,b,asWarehouseStaff+one,asStaff(two)))
    step='warehouse monthly statement, hold and recovery under contention'
    await warehouseContention(first,second,b)
    step='counting observed waits'
    assert.equal(verifiedWaits,10)
    assert.equal(verifiedBookWaits,4)
    step='closing sessions'
  }finally{await Promise.all([first.close(),second.close()])}
}catch{
  throw Error('Finance PostgreSQL check stopped at '+step+'. Raw database output withheld.')
}finally{
  sandbox.close()
}
console.log('PASS isolated PostgreSQL: 2 backends, 10 verified lock waits, 4 additional warehouse book waits, 0 reads on hold or after transfer, 1 corrected total of 407 JPY on recovery, 1 warehouse check, handoff, hold, recovery, journal retention and replay, 1 acceptance, 1 rejected competing bill, 1 draft, 1 journal match, 1 stock rejection, 1 cancellation, 1 dispatch, 20 left. Sandbox removed.')
