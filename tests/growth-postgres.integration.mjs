// Separate, disposable PostgreSQL run. No endpoint, project, role or document arguments.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'

if(process.argv.length!==2 || process.env.BAO_TEST_STACK!=='isolated')
  throw Error('Use only the dedicated BAO test VM without arguments')
const {startSandbox,testEnv}=await import('../scripts/local-supabase-stack.mjs')
const {inspectStack}=await import('../scripts/run-local-supabase-e2e.mjs')
if(testEnv.DOCKER_CONTEXT!=='colima-bao-phase1')throw Error('Unexpected test environment')

// One process per backend, no credential handling or database output in the report.
function session(project){
  const child=spawn('docker',['--context',testEnv.DOCKER_CONTEXT,'exec','-i','supabase_db_'+project,
    'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-v','VERBOSITY=sqlstate','-U','postgres','-d','postgres'],
    {env:testEnv,stdio:['pipe','pipe','ignore']})
  const closed=new Promise(resolve=>{
    child.once('close',resolve)
    child.once('error',()=>resolve(-1))
    child.stdin.once('error',()=>resolve(-1))
  })
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]()
  return {
    async sql(statement){
      const timer=setTimeout(()=>child.kill(),20000)
      try{
        child.stdin.write(statement+';\n\\echo END_OF_EXERCISE\n')
        const result=[]
        while(true){
          const {value,done}=await lines.next()
          if(done)throw Error('Test session closed early')
          if(value==='END_OF_EXERCISE')return result.join('\n')
          result.push(value)
        }
      }finally{clearTimeout(timer)}
    },
    async close(){
      if(!child.stdin.writableEnded)child.stdin.end()
      const timer=setTimeout(()=>child.kill(),5000)
      try{assert.equal(await closed,0)}finally{clearTimeout(timer)}
    },
  }
}

const require=createRequire(import.meta.url)
const {claimDraft,currentEvent,currentRecord,exerciseConnection,isolatedJob,setupArchive}=require('./fixtures/growth-archive.ts')
const {id,pilot,mockPlanner,accepted,reviewer,alternateIdentity}=require('./fixtures/growth.ts')
const {sales}=require('./fixtures/standard-cup.ts')
const {dateInJapan}=require('../src/lib/leads/lead.ts')
const policy={...pilot,maxUnits:5}
const started=currentEvent(),sample=currentRecord()
// Keep the sample licence valid across the next business-day boundary,
// including a trial started just before midnight in Japan.
const day=86400000
const record={...sample,guide:{...sample.guide,validUntil:new Date(Date.now()+2*day).toISOString()}}
const other={...started,eventId:id(4320),sourceId:id(4321),
  lead:{...started.lead,leadId:id(4321),clientId:id(4322),contactId:id(4323)}}
const alternate={...record,ref:other.lead,evidence:{...record.evidence,contact_id:other.lead.contactId,
  contact_tag:'d'.repeat(64)},identity:alternateIdentity(other.lead.clientId)}
const total="select count(*),sum(units),count(assessment) from test_growth.drafts"
const bootstrap="set statement_timeout='10s';set idle_in_transaction_session_timeout='30s';select pg_backend_pid()"
let calls=0
const model={...mockPlanner,async generate(input,signal){
  calls++
  return mockPlanner.generate(input,signal)
}}

// Release only after PostgreSQL observes the other process actually waiting
// for this backend. Missing contention and timeouts both fail the test.
async function waitForLock(first,pid){
  assert.ok(Number.isSafeInteger(pid)&&pid>0)
  await first.sql(`do $lock$
    begin
      for i in 1..500 loop
        if pg_backend_pid()=any(pg_blocking_pids(${pid})) then return; end if;
        perform pg_sleep(0.01);
      end loop;
      raise exception 'missing lock contention';
    end $lock$`)
}
async function compete(first,pid,left,right,statement,values=[]){
  await first.sql('begin isolation level read committed')
  const winner=await left.query(statement,values)
  const pending=right.query(statement,values).catch(()=>null)
  await waitForLock(first,pid)
  await first.sql('commit')
  const other=await pending
  assert.ok(other)
  return [winner.rows,other.rows]
}

// Pause a real archive transaction after its write, before COMMIT. Reuse the
// identical archive and SalesFlow from the single-connection exercise.
function observeWrites(db,observe){
  return {...db,transaction:run=>db.transaction(async tx=>{
    let written
    const result=await run({query:async(sql,params)=>{
      const response=await tx.query(sql,params)
      if(sql.startsWith('insert into test_growth.drafts'))written='reserve'
      if(sql.startsWith('update test_growth.drafts set assessment='))written='assess'
      if(sql.startsWith('insert into test_growth.withdrawals'))written='withdraw'
      return response
    }})
    if(written)await observe(written)
    return result
  })}
}

let step
async function isolated(run){
  step='isolated stack'
  const sandbox=startSandbox()
  try{
    assert.equal(dirname(realpathSync(sandbox.workdir)),realpathSync(tmpdir()))
    const {project}=inspectStack(sandbox.workdir)
    assert.match(project,/^bao-check-[a-f0-9]{12}$/)
    await run(project)
  }catch{
    throw Error('Growth PostgreSQL check stopped at '+step+'. Raw database output withheld.')
  }finally{
    sandbox.close()
  }
}

async function marketing(project){
  const first=session(project),second=session(project)
  let original,verdict,midnight,firstPid,secondPid
  const campaign=flow=>flow.campaign(sales,started.eventId,(lead,date)=>({lead,date}))
  try{
    step='independent connections and pinned queue'
    firstPid=Number(await first.sql(bootstrap))
    secondPid=Number(await second.sql(bootstrap))
    assert.ok([firstPid,secondPid].every(id=>Number.isSafeInteger(id)&&id>0)&&firstPid!==secondPid)
    const left=exerciseConnection(first.sql),right=exerciseConnection(second.sql)
    await setupArchive(left,policy)
    step='concurrent enqueue'
    const admitted=await compete(first,secondPid,left,right,
      "select bao_jobs.enqueue($1,'draft',$2,$3,$4) as id",
      [sales.actorId,started.eventId,started.sourceId,started.revision])
    assert.equal(admitted[0].length,1)
    assert.deepEqual(admitted[0],admitted[1])
    assert.equal(await second.sql('select count(*) from bao_jobs.work'),'1')
    step='concurrent claim'
    assert.deepEqual(await compete(first,secondPid,left,right,'select request_id from bao_jobs.claim()'),
      [[{request_id:started.eventId}],[]])
    await claimDraft(right,other)

    let admission,assessment,observer
    const denied=promise=>promise.then(()=>null,error=>error.message)
    const gate=observeWrites(left,async action=>{
      if(action==='reserve'){
        assert.equal(admission,undefined)
        admission=denied(isolatedJob(right,alternate,model,policy).flow.prepare(other,sales))
      }else{
        assert.equal(assessment,undefined)
        assessment=denied(observer.review(reviewer,started.eventId,accepted))
      }
      await waitForLock(first,secondPid)
    })
    step='independent workers and durable budget'
    const sessionJob=isolatedJob(gate,record,model,policy)
    const {flow:worker}=sessionJob
    original=await worker.prepare(started,sales)
    assert.match(await admission,/上限/)
    assert.equal(await second.sql(total),'1|2|0')
    assert.equal(calls,1)

    step='same draft, two independent reviews'
    observer=isolatedJob(right,record,model,policy).flow
    assert.deepEqual(await observer.prepare(started,sales),original)
    await worker.review(reviewer,started.eventId,accepted)
    assert.match(await assessment,/審査の最新|審査済み/)
    assert.equal(await second.sql(total),'1|2|1')
    assert.deepEqual(await worker.handoff(sales,started.eventId),started.lead)
    step='hold a decision at midnight without withdrawing or reserving again'
    assert.equal(worker.reviews.length,1)
    verdict=worker.reviews[0]
    midnight=Date.parse(dateInJapan(new Date(verdict.at))+'T00:00:00+09:00')+day
    assert.ok(midnight>verdict.at && midnight<Date.parse(record.guide.validUntil))
    let samples=0
    sessionJob.source.now=()=>++samples===1?midnight-1:midnight
    await assert.rejects(campaign(worker),/時刻.*保留/)
    assert.equal(samples,2)
    assert.equal(await second.sql(total),'1|2|1')
    assert.equal(await second.sql('select count(*) from test_growth.withdrawals'),'0')
    assert.equal(calls,1)
    step='shut down original clients'
  }finally{await Promise.all([first.close(),second.close()])}

  // Drop both psql processes and all workflow objects, then read the saved
  // evidence through a new backend. No provider, payment or outbound job.
  step='new worker and new connection'
  const resumed=session(project)
  try{
    const pid=Number(await resumed.sql(bootstrap))
    assert.ok(Number.isSafeInteger(pid)&&pid>0&&pid!==firstPid&&pid!==secondPid)
    const db=exerciseConnection(resumed.sql)
    const revive=()=>isolatedJob(db,record,model,policy)
    const worker=revive()
    worker.source.now=()=>midnight
    assert.deepEqual(await worker.flow.prepare(started,sales),original)
    assert.deepEqual(await worker.flow.handoff(sales,started.eventId),started.lead)
    step='resume the same reviewed draft on the new day'
    assert.deepEqual(await campaign(worker.flow),{lead:started.lead,date:dateInJapan(new Date(midnight))})
    assert.deepEqual(worker.flow.reviews,[verdict])
    assert.equal(await resumed.sql(total),'1|2|1')
    assert.equal(await resumed.sql('select count(*) from test_growth.withdrawals'),'0')
    assert.equal(calls,1)
    await assert.rejects(isolatedJob(db,alternate,model,policy).flow.prepare(other,sales),/上限/)
    assert.equal(await resumed.sql(total),'1|2|1')
    assert.equal(await resumed.sql("select count(*) from bao_jobs.work where kind<>'draft'"),'0')
    step='withdrawn permission and edited text'
    worker.source.growth=async()=> 'stopped'
    await assert.rejects(worker.flow.handoff(sales,started.eventId),/保留/)
    await assert.rejects(isolatedJob(db,{...record,approvedUse:false},model,policy).flow.prepare(started,sales),/保留/)
    await resumed.sql("update test_growth.drafts set draft=jsonb_set(draft,'{text}',to_jsonb('差し替え'::text))")
    await assert.rejects(revive().flow.prepare(started,sales),/原稿または利用量/)
    assert.equal(calls,1)
    step='close recovery client'
  }finally{await resumed.close()}
}

// A fresh exercise keeps the marketing trial's one-draft budget intact.
// The CRM stop is synthetic. Only the withdrawal, verdict and draft persist.
async function salesWithdrawal(project){
  step='sales approval'
  const first=session(project),second=session(project)
  const job=db=>isolatedJob(db,record,model,policy,'sales')
  const before=calls
  const cancelled=`select count(*) from test_growth.withdrawals w join test_growth.verdicts v
    on w.request=v.request where v.original->>'decision'='recommend'`
  const stopped=/結果不明・停止中または異なる受付/
  let firstPid,secondPid
  try{
    firstPid=Number(await first.sql(bootstrap))
    secondPid=Number(await second.sql(bootstrap))
    assert.ok([firstPid,secondPid].every(id=>Number.isSafeInteger(id)&&id>0)&&firstPid!==secondPid)
    const left=exerciseConnection(first.sql),right=exerciseConnection(second.sql)
    await setupArchive(left,policy)
    await claimDraft(left,started)
    const {flow,source}=job(left)
    const draft=await flow.prepare(started,sales)
    assert.equal(draft.assignment,'sales')
    await flow.review(reviewer,started.eventId,accepted)
    const release=()=>flow.handoff(sales,started.eventId,'sales')
    assert.deepEqual(await release(),started.lead)
    assert.equal(await second.sql(total),'1|2|1')
    assert.equal(await second.sql(cancelled),'0')

    step='sales withdrawal during final handoff'
    // Pause after the first read has genuinely returned the approved draft.
    // The other worker starts a withdrawal and holds it uncommitted until
    // PostgreSQL confirms that the unmodified final decision is waiting.
    let inserted,withdrawal,waited=false
    const writing=new Promise(resolve=>{inserted=resolve})
    const observer=job(observeWrites(right,async action=>{
      assert.equal(action,'withdraw')
      inserted()
      await waitForLock(second,firstPid)
      waited=true
    }))
    observer.source.growth=async()=> 'stopped'
    const {archive}=source
    const read=archive.read
    archive.read=async binding=>{
      archive.read=read
      const saved=await read(binding)
      assert.equal(saved.assessment.decision,'recommend')
      withdrawal=assert.rejects(observer.flow.prepare(started,sales),/連絡を保留/)
      // A failed observer must also wake the reader instead of hanging.
      await Promise.race([writing,withdrawal])
      return saved
    }
    await assert.rejects(release(),stopped)
    await withdrawal
    assert.ok(waited)
    assert.equal(await first.sql(cancelled),'1')
    await assert.rejects(release(),stopped)
  }finally{await Promise.all([first.close(),second.close()])}

  step='recheck previously approved sales draft after reconnect'
  const reopened=session(project)
  try{
    const pid=Number(await reopened.sql(bootstrap))
    assert.ok(Number.isSafeInteger(pid)&&pid>0&&pid!==firstPid&&pid!==secondPid)
    await assert.rejects(job(exerciseConnection(reopened.sql)).flow.prepare(started,sales),stopped)
    assert.equal(await reopened.sql(total),'1|2|1')
    assert.equal(await reopened.sql(cancelled),'1')
    assert.equal(await reopened.sql("select count(*) from bao_jobs.work where kind<>'draft'"),'0')
    assert.equal(calls,before+1)
  }finally{await reopened.close()}
}

await isolated(marketing)
await isolated(salesWithdrawal)
console.log('PASS isolated growth: marketing 4 verified waits, sales 1 withdrawal wait. Each used 2 backends, 1 draft, 1 review, 2/5 units. Fresh backends recovered marketing across midnight and held sales. Both sandboxes removed.')
