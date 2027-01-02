// Separate, disposable PostgreSQL run. No endpoint, project, role or document arguments.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { createInterface } from 'node:readline'
import { mock } from 'node:test'

const evidenceOnly=process.argv.length===3&&process.argv[2]==='--sales-evidence'
const recoveryOnly=process.argv.length===3&&process.argv[2]==='--sales-recovery'
const creativeHold=process.argv.length===3&&process.argv[2]==='--creative-hold'
const creativeRevision=creativeHold||process.argv.length===3&&process.argv[2]==='--creative-revision'
const salesAssigned=process.argv.length===3&&process.argv[2]==='--sales-assigned'
const assignedOnly=recoveryOnly||creativeRevision||salesAssigned
const workflowOnly=assignedOnly||(process.argv.length===3&&process.argv[2]==='--sales-workflow')
if((process.argv.length!==2&&!workflowOnly&&!evidenceOnly) || process.env.BAO_TEST_STACK!=='isolated')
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
const {growthCrmCommands}=require('./fixtures/growth-crm.ts')
const {openCrmDraft,nextFollow,sharedRecipient}=require('./fixtures/growth-crm-save.ts')
const {CrmReadError}=require('../src/lib/growth/crm.ts')
const {createSalesDesk}=require('../src/lib/growth/desk.ts')
const {createCaseInbox}=require('../src/lib/growth/case-inbox.ts')
const {readCrmAccount,readCrmAccountTask}=require('../src/lib/growth/crm-account.ts')
const {verifyCompanyEvidence}=require('./fixtures/growth-company-postgres.ts')
const {seedPartnerDocuments,verifyPartnerHistory}=require('./fixtures/growth-partner-postgres.ts')
const {createSalesPartner}=require('../src/lib/growth/partner-orders.ts')
const {readCrmReferral}=require('../src/lib/growth/crm-referral.ts')
const {referralCase}=require('./fixtures/growth-crm-referral.ts')
const {salesClock}=require('../src/lib/growth/clock.ts')
const {id,pilot,mockPlanner,accepted,reviewer,alternateIdentity,director,datedOutcome,campaignCosts}=require('./fixtures/growth.ts')
const {costStore,installCosts,propose,funds}=require('./fixtures/growth-costs.ts')
const {jobFor}=require('../src/lib/growth/sales.ts')
const {adviseCurrentGrowth}=require('../src/lib/growth/director.ts')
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

// Compare the committed evidence even after a withdrawal. The 5-unit cap
// is shared by the exercise and has no daily reset.
async function checkSaved(db,draft,verdict,withdrawals){
  const request=started.eventId
  assert.equal(draft.requestId,request)
  assert.equal(draft.writerId,sales.actorId)
  assert.notEqual(draft.writerId,reviewer.actorId)
  assert.ok(Number.isSafeInteger(draft.at)&&Number.isSafeInteger(verdict.at)&&draft.at<=verdict.at)
  assert.deepEqual(verdict,{...accepted,requestId:request,reviewerId:reviewer.actorId,at:verdict.at})
  const {rows}=await db.query(`select d.draft,d.assignment,d.state,d.units,d.assessment,v.original,
      w.status,w.kind,w.request_id,w.result_id,w.attempts,w.owner_id,w.source_id,w.revision,
      l.policy->'maxUnits' as budget,
      (select count(*) from bao_jobs.work where request_id=$1) as requests,
      (select count(*) from test_growth.drafts) as drafts,
      (select count(*) from test_growth.verdicts) as verdicts,
      (select count(*) from test_growth.withdrawals where request=$1) as withdrawals
    from test_growth.drafts d join bao_jobs.work w on d.job=w.id
    join test_growth.verdicts v on d.request=v.request
    cross join test_growth.limits l where d.request=$1`,[request])
  assert.deepEqual(rows,[{draft,assignment:draft.assignment,state:'received',units:2,assessment:verdict,original:verdict,
    status:'done',kind:'draft',request_id:request,result_id:request,attempts:1,
    owner_id:sales.actorId,source_id:started.sourceId,revision:started.revision,budget:5,
    requests:1,drafts:1,verdicts:1,withdrawals}])
}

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
// Exercise sign-out and a fresh sign-in only on the verified disposable
// Auth service. The returned callback exposes neither credentials nor IDs
// supplied by a browser. Archive writes still use the private test backend.
async function fixtureStaff(status,scope){
  step='local synthetic desk login'
  if(status.API_URL!=='http://127.0.0.1:56081' || !status.ANON_KEY || !status.SERVICE_ROLE_KEY)
    throw Error('Expected the disposable local Auth service')
  const local=key=>createClient(status.API_URL,key,{auth:{autoRefreshToken:false,persistSession:false,
    detectSessionInUrl:false},global:{fetch:(input,init)=>{
    if(new URL(typeof input==='string'?input:input.url??input).origin!==status.API_URL)
      throw Error('Nonlocal request')
    // Each isolated scenario starts a different local service on the same
    // port. A pooled connection from the previous sandbox must not survive it.
    const headers=new Headers(init?.headers??input?.headers)
    headers.set('connection','close')
    return fetch(input,{...init,headers,redirect:'error'})
  }}})
  const email='desk-'+randomUUID()+'@example.test',password=randomUUID()+randomUUID()
  step='create local '+scope.role+' fixture'
  const created=await local(status.SERVICE_ROLE_KEY).auth.admin.createUser({
    id:scope.actorId,email,password,email_confirm:true,
  })
  assert.ok(!created.error && created.data.user?.id===scope.actorId)
  const signIn=async()=>{
    const db=local(status.ANON_KEY)
    const previous=step
    step='open local '+scope.role+' fixture login'
    const result=await db.auth.signInWithPassword({email,password})
    assert.ok(!result.error && result.data.user?.id===scope.actorId)
    step=previous
    const identify=async()=>{
      const {data,error}=await db.auth.getUser()
      if(error||data.user?.id!==scope.actorId)return null
      const profile=await db.from('profiles').select('role').eq('id',data.user.id).single()
      return !profile.error&&profile.data?.role===scope.role?{actor:data.user.id,db}:null
    }
    return {identify,async signOut(){
      assert.ok(!(await db.auth.signOut({scope:'local'})).error)
      assert.equal(await identify(),null)
    }}
  }
  return signIn
}

async function isolated(run,withLogin=false){
  step='isolated stack'
  const sandbox=startSandbox()
  try{
    assert.equal(dirname(realpathSync(sandbox.workdir)),realpathSync(tmpdir()))
    const {project,status}=inspectStack(sandbox.workdir)
    assert.match(project,/^bao-check-[a-f0-9]{12}$/)
    if(withLogin)await run(project,await fixtureStaff(status,sales),
      withLogin==='both'?await fixtureStaff(status,reviewer):null,
      withLogin==='both'&&(evidenceOnly||assignedOnly&&!recoveryOnly)?await fixtureStaff(status,director):null)
    else await run(project)
  }catch(error){
    // Retain only test locations and small assertion counters. No values
    // from authentication, SQL, the submitted text or the browser.
    const frames=String(error?.stack).split('\n').slice(1)
      .map(line=>line.match(/\/(growth-[\w-]+\.(?:ts|mjs)):(\d+):\d+\)?$/))
      .filter(Boolean).slice(0,5).map(row=>row[1]+'#'+row[2])
    if(frames.length)console.error('Exercise locations',frames.join(' '))
    if(error instanceof assert.AssertionError){
      const counts=value=>Array.isArray(value)&&value.length>0&&value.length<12&&
        value.every(n=>Number.isSafeInteger(n)&&n>=0&&n<30)
      if(counts(error.expected)&&counts(error.actual))console.error('Exercise count check',
        error.actual.join(','),'expected',error.expected.join(','))
    }
    throw Error('Growth PostgreSQL check stopped at '+step+'. Raw database output withheld.')
  }finally{
    sandbox.close()
  }
}

// Both writers hold the same original. The losing update must wait and
// re-evaluate its version condition after the winner commits.
async function reviseCosts(first,secondPid,left,right,trial){
  const other=costStore(right,trial)
  const original=await costStore(left,trial).read(),stale=await other.read()
  assert.deepEqual(original,{revision:1,terms:funds})
  assert.deepEqual(stale,original)
  let rejected
  await left.transaction(async tx=>{
    const zero=await costStore(tx,trial).replace(original,0)
    assert.deepEqual(zero,{revision:2,terms:{...funds,availableBudgetJpy:0}})
    rejected=other.replace(stale,600).then(()=>null,error=>error.message)
    await waitForLock(first,secondPid)
  })
  assert.equal(await rejected,'費用原本の改訂が必要です')
  const second=await other.read()
  assert.deepEqual(second,{revision:2,terms:{...funds,availableBudgetJpy:0}})
  const held=await propose(right,trial,2)
  assert.equal(held.proposalJpy,null)
  assert.deepEqual(held.reasons,['予算枠と提案額を確認'])
  assert.deepEqual(await other.replace(second,600),{revision:3,terms:funds})
}

async function marketing(project){
  const first=session(project),second=session(project)
  let original,verdict,midnight,firstPid,secondPid,trial
  const dates=[]
  const campaign=flow=>flow.campaign(sales,started.eventId,(lead,date)=>{dates.push(date);return {lead,date}})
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
    assert.equal(original.assignment,'marketing')
    assert.match(await admission,/上限/)
    assert.equal(await second.sql(total),'1|2|0')
    assert.equal(calls,1)

    step='same draft, two independent reviews'
    observer=isolatedJob(right,record,model,policy).flow
    assert.deepEqual(await observer.prepare(started,sales),original)
    await worker.review(reviewer,started.eventId,accepted)
    assert.match(await assessment,/審査の最新|審査済み/)
    assert.equal(worker.reviews.length,1)
    verdict=worker.reviews[0]
    await checkSaved(right,original,verdict,0)
    assert.deepEqual(await worker.handoff(sales,started.eventId),started.lead)
    step='hold a decision at midnight without withdrawing or reserving again'
    midnight=Date.parse(dateInJapan(new Date(verdict.at))+'T00:00:00+09:00')+day
    assert.ok(midnight>verdict.at && midnight<Date.parse(record.guide.validUntil))
    let samples=0
    sessionJob.source.now=()=>++samples===1?midnight-1:midnight
    await assert.rejects(campaign(worker),/時刻.*保留/)
    assert.equal(samples,2)
    assert.deepEqual(dates,[])
    await checkSaved(right,original,verdict,0)
    step='competing changes to one stored campaign cost revision'
    trial={record,started,job:jobFor(started,sales),at:midnight,day:dateInJapan(new Date(midnight)),
      expires:Date.parse(record.guide.validUntil)}
    await installCosts(left,trial)
    await assert.rejects(propose(left,trial,1,()=>reviseCosts(first,secondPid,left,right,trial)),/費用・紹介条件の再照合まで保留/)
    assert.deepEqual(await costStore(left,trial).read(),{revision:3,terms:funds})
    await checkSaved(right,original,verdict,0)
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
    const reviewDay=dateInJapan(new Date(verdict.at))
    const nextDay=new Date(Date.parse(reviewDay)+day).toISOString().slice(0,10)
    assert.deepEqual(await campaign(worker.flow),{lead:started.lead,date:nextDay})
    assert.deepEqual(worker.flow.reviews,[verdict])
    await checkSaved(db,original,verdict,0)
    assert.equal(calls,1)
    step='recover the current cost revision only after reconnect'
    assert.equal(trial.day,nextDay)
    assert.deepEqual(await costStore(db,trial).read(),{revision:3,terms:funds})
    for(const revision of [1,2])await assert.rejects(propose(db,trial,revision),/改訂番号/)
    const current=await propose(db,trial,3)
    assert.deepEqual([current.referralJpy,current.contributionJpy,current.proposalJpy],[80,13,300])
    await checkSaved(db,original,verdict,0)
    // Keep the independent in-memory invalidation case as well.
    step='budget changes during acknowledgement after reconnect'
    const costs=campaignCosts(datedOutcome(nextDay,'original'),funds)
    const approved=()=>adviseCurrentGrowth(director,worker.flow,sales,started.eventId,costs)
    const archive=worker.source.archive
    const decide=archive.decide
    let decisions=0
    archive.decide=async(binding,check)=>{
      const result=await decide(binding,check)
      if(++decisions===2)costs.replace({...funds,availableBudgetJpy:0})
      return result
    }
    try{await assert.rejects(approved(),/費用.*保留/)}
    finally{archive.decide=decide}
    assert.equal(decisions,2)
    const held=await approved()
    assert.equal(held.proposalJpy,null)
    assert.deepEqual(held.reasons,['予算枠と提案額を確認'])
    costs.replace(funds)
    const proposal=await approved()
    assert.deepEqual([proposal.bookedJpy,proposal.referralJpy,proposal.contributionJpy,proposal.proposalJpy],
      [2533,80,13,300])
    assert.deepEqual(worker.flow.reviews,[verdict])
    assert.equal(calls,1)
    await checkSaved(db,original,verdict,0)
    // The alternate queue lease still uses real database time.
    await assert.rejects(isolatedJob(db,alternate,model,policy).flow.prepare(other,sales),/上限/)
    await checkSaved(db,original,verdict,0)
    assert.equal(await resumed.sql("select count(*) from bao_jobs.work where kind<>'draft'"),'0')
    step='licence expiry retires the original marketing review'
    worker.source.now=()=>Date.parse(record.guide.validUntil)
    await assert.rejects(campaign(worker.flow),/有効期限/)
    await checkSaved(db,original,verdict,1)
    // Even a fresh reader presented with the original, in-date evidence
    // must see the withdrawal and refuse the old verdict.
    const stale=revive()
    stale.source.now=()=>midnight
    await assert.rejects(stale.flow.prepare(started,sales),/結果不明・停止中または異なる受付/)
    await assert.rejects(propose(db,trial,3),/結果不明・停止中または異なる受付/)
    assert.deepEqual(dates,[nextDay])
    step='withdrawn permission and edited text'
    worker.source.growth=async()=> 'stopped'
    await assert.rejects(worker.flow.handoff(sales,started.eventId),/連絡を保留/)
    await assert.rejects(isolatedJob(db,{...record,approvedUse:false},model,policy).flow.prepare(started,sales),/連絡を保留/)
    await checkSaved(db,original,verdict,1)
    await resumed.sql("update test_growth.drafts set draft=jsonb_set(draft,'{text}',to_jsonb('差し替え'::text))")
    await assert.rejects(revive().flow.prepare(started,sales),/原稿または利用量/)
    assert.equal(calls,1)
    step='close recovery client'
  }finally{await resumed.close()}
}

// Use the same clock as the server desk. The separate next-day marketing
// simulation retains its explicit trial clock.
function salesJob(db){
  const worker=isolatedJob(db,record,model,policy,'sales')
  Object.assign(worker.source,salesClock(db))
  return worker
}

// A failed review must expose only a fixed stage label. Diagnose after
// failure so normal operations retain their original clock and timing.
async function diagnoseSalesReview(db,error){
  const {rows}=await db.query(`select
      floor(extract(epoch from w.started_at)*1000)>(d.draft->>'at')::bigint as early,
      floor(extract(epoch from w.updated_at)*1000)<(d.draft->>'at')::bigint as late,
      floor(extract(epoch from v.recorded_at)*1000)<(d.assessment->>'at')::bigint as future
    from test_growth.drafts d join bao_jobs.work w on d.job=w.id
    left join test_growth.verdicts v on v.request=d.request where d.request=$1`,[started.eventId])
  const timing=rows[0]
  if(timing?.early)step+=' / draft before job start'
  else if(timing?.late)step+=' / draft after job finish'
  else if(timing?.future)step+=' / review after recorded time'
  else if(error?.message==='審査時刻を照合できません。保留です')step+=' / review ahead of archive clock'
  else if(error?.message?.includes('時刻'))step+=' / receipt order'
}

// A fresh exercise keeps the marketing trial's one-draft budget intact.
// The CRM stop is synthetic. Only the withdrawal, verdict and draft persist.
async function salesWithdrawal(project){
  step='sales connections'
  const first=session(project),second=session(project)
  const job=salesJob
  const before=calls
  const stopped=/結果不明・停止中または異なる受付/
  let firstPid,secondPid,draft,verdict
  try{
    firstPid=Number(await first.sql(bootstrap))
    secondPid=Number(await second.sql(bootstrap))
    assert.ok([firstPid,secondPid].every(id=>Number.isSafeInteger(id)&&id>0)&&firstPid!==secondPid)
    const left=exerciseConnection(first.sql),right=exerciseConnection(second.sql)
    step='sales archive setup'
    await setupArchive(left,policy)
    step='sales claim'
    await claimDraft(left,started)
    const {flow,source}=job(left)
    step='sales draft creation'
    draft=await flow.prepare(started,sales)
    assert.equal(draft.assignment,'sales')
    step='sales independent review'
    try{verdict=await flow.review(reviewer,started.eventId,accepted)}
    catch(error){await diagnoseSalesReview(left,error);throw error}
    step='sales first handoff'
    const release=()=>flow.handoff(sales,started.eventId,'sales')
    assert.deepEqual(await release(),started.lead)
    step='sales original verdict'
    await checkSaved(right,draft,verdict,0)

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
      assert.deepEqual(saved.assessment,verdict)
      withdrawal=assert.rejects(observer.flow.prepare(started,sales),/連絡を保留/)
      // A failed observer must also wake the reader instead of hanging.
      await Promise.race([writing,withdrawal])
      return saved
    }
    await assert.rejects(release(),stopped)
    await withdrawal
    assert.ok(waited)
    await checkSaved(left,draft,verdict,1)
    await assert.rejects(release(),stopped)
  }finally{await Promise.all([first.close(),second.close()])}

  step='recheck previously approved sales draft after reconnect'
  const reopened=session(project)
  try{
    const pid=Number(await reopened.sql(bootstrap))
    assert.ok(Number.isSafeInteger(pid)&&pid>0&&pid!==firstPid&&pid!==secondPid)
    const db=exerciseConnection(reopened.sql)
    await assert.rejects(job(db).flow.prepare(started,sales),stopped)
    await checkSaved(db,draft,verdict,1)
    assert.equal(await reopened.sql("select count(*) from bao_jobs.work where kind<>'draft'"),'0')
    assert.equal(calls,before+1)
  }finally{await reopened.close()}
}

// The verdict can be committed while the UI still awaits the response.
// Stop the same contact on an independent backend in that interval. Retain
// the verdict as evidence but never return it as the current permission.
async function stoppedBeforeAcknowledgement(project){
  step='sales review in flight'
  const first=session(project),second=session(project)
  const job=salesJob
  const stopped=/結果不明・停止中または異なる受付/
  const before=calls
  let draft,verdict,firstPid,secondPid
  try{
    firstPid=Number(await first.sql(bootstrap))
    secondPid=Number(await second.sql(bootstrap))
    assert.ok([firstPid,secondPid].every(n=>Number.isSafeInteger(n)&&n>0)&&firstPid!==secondPid)
    const left=exerciseConnection(first.sql),right=exerciseConnection(second.sql)
    await setupArchive(left,policy)
    await claimDraft(left,started)
    const {flow,source}=job(left)
    draft=await flow.prepare(started,sales)
    const observer=job(right)
    const {archive}=source
    const assess=archive.assess
    let responses=0
    archive.assess=async(binding,value)=>{
      assert.equal(++responses,1)
      step='sales second independent review'
      try{await assess(binding,value)}
      catch(error){await diagnoseSalesReview(left,error);throw error}
      step='committed verdict before acknowledgement'
      verdict=value
      await checkSaved(right,draft,verdict,0)
      observer.source.growth=async()=> 'stopped'
      await assert.rejects(observer.flow.prepare(started,sales),/連絡を保留/)
      await checkSaved(right,draft,verdict,1)
      step='acknowledgement after committed withdrawal'
    }
    await assert.rejects(flow.review(reviewer,started.eventId,accepted),stopped)
    assert.equal(responses,1)
    assert.deepEqual(flow.reviews,[])
    await assert.rejects(flow.handoff(sales,started.eventId))
    await checkSaved(left,draft,verdict,1)
  }finally{await Promise.all([first.close(),second.close()])}
  step='review still withheld after reconnect'
  const reopened=session(project)
  try{
    const pid=Number(await reopened.sql(bootstrap))
    assert.ok(Number.isSafeInteger(pid)&&pid>0&&pid!==firstPid&&pid!==secondPid)
    const db=exerciseConnection(reopened.sql)
    await assert.rejects(job(db).flow.prepare(started,sales),stopped)
    await checkSaved(db,draft,verdict,1)
    assert.equal(await reopened.sql("select count(*) from bao_jobs.work where kind<>'draft'"),'0')
    assert.equal(calls,before+1)
  }finally{await reopened.close()}
}

// Exercise the real COMMIT first. Advance only the caller's elapsed time
// before returning the transaction result. No sleep, SQL clock changes or
// fabricated driver error. A rolled-back verdict must not trigger a delay.
async function lateDesk(left,crm,writer,sample,onOtherBackend){
  let elapsed=0
  const pending=[],seen=[]
  const now=performance.now.bind(performance)
  const timer=mock.method(performance,'now',()=>now()+elapsed)
  const delayed={...left,async transaction(run){
    let stage
    const result=await left.transaction(tx=>run({async query(sql,params){
      const response=await tx.query(sql,params)
      if(sql.startsWith('update test_growth.drafts set units='))stage='draft'
      if(sql.startsWith('update test_growth.drafts set assessment='))stage='review'
      if(sql.startsWith('update test_growth.drafts set handed_at='))stage='handoff'
      if(sql==='rollback to savepoint growth_permission')stage=undefined
      return response
    }}))
    // exerciseConnection.transaction has awaited psql's COMMIT at this point.
    if(stage){
      pending.push(stage)
      elapsed+=pilot.timeoutMs+1
    }
    return result
  }}
  try{
    await assignedDesk(delayed,crm,writer,sample,{async late(stage,check){
      step='CRM desk second backend at '+stage
      assert.deepEqual(pending,stage==='reserved'?[]:[stage])
      pending.length=0
      await onOtherBackend(check)
      seen.push(stage)
    }})
    assert.deepEqual(seen,['reserved','draft','review','handoff'])
    assert.deepEqual(pending,[])
    assert.equal(elapsed,3*(pilot.timeoutMs+1))
  }finally{timer.mock.restore()}
}

// Synthetic login and review assignment only. The existing second backend
// runs #9 as authenticated for each actor. The first keeps the sales uid
// and the fixture's private archive privileges, never granted to either user.
// No production assignment source or staff login is exercised here.
async function assignedDesk(left,crm,writer,sample,{interrupt,late,returning,signIn,signInReviewer}={}){
  const before=calls
  const {event,target,evidence,receipt}=sample
  const {lead,dealId}=target
  const request=event.eventId
  const assigned={...currentRecord(),ref:lead,evidence,evidenceVersion:target.evidenceVersion}
  // Only reuse the fixture snapshot and storage. The desk must obtain
  // authorization through #9, not isolatedJob's synthetic permission.
  const {source:{archive,current,lookup}}=isolatedJob(left,assigned,model,pilot,'sales')
  const lease=await lookup(jobFor(event,sales))
  assert.equal(lease?.status,'running')
  assert.equal(lease.attempts,1)
  assert.notEqual(request,target.requestId)
  const claimed={lease,target,reviewerId:reviewer.actorId}
  const task={event,target,archive,current,ownerDb:left,authorizationStamp:crm.authorizationStamp}
  const services={
    planner:model,policy:pilot,
    resolve:async(key,actor)=>key===request&&[sales.actorId,reviewer.actorId].includes(actor)?task:null,
    ownerDb:async actor=>actor===sales.actorId?left:null,
    reviewRequest:async(actor,deal,tx)=>actor!==reviewer.actorId||deal!==dealId?null:
      tx?{requestId:request,revoked:new AbortController().signal}:request,
  }
  const readers=new Set()
  const login=(scope,commands=writer)=>async()=>({actor:scope.actorId,db:{async rpc(name,args){
    assert.equal(name,'phase1_lead_growth')
    assert.deepEqual(args,{p_lead_id:lead.leadId,p_client_id:lead.clientId,p_contact_id:lead.contactId})
    const data=await commands.growth(scope,lead)
    assert.equal(data,'allowed')
    readers.add(scope.actorId)
    return {data,error:null}
  }}})
  const original=signIn?await signIn():null
  const admin=signInReviewer?await signInReviewer():null
  // Count only the real permission response, not a profile lookup. The
  // session-bound RPC checks the owner or reviewer under their own login.
  const observe=session=>async()=>{
    const staff=await session.identify()
    if(!staff)return null
    const {actor,db}=staff
    return {actor,db:{async rpc(name,args){
      assert.equal(name,'phase1_lead_growth')
      assert.deepEqual(args,{p_lead_id:lead.leadId,p_client_id:lead.clientId,p_contact_id:lead.contactId})
      const result=await db.rpc(name,args)
      if(!result.error&&result.data==='allowed')readers.add(actor)
      return result
    }}}
  }
  const seller=original?observe(original):login(sales)
  let activeReviewer=admin
  const verifying=admin?()=>observe(activeReviewer)():login(reviewer)
  let fresh
  const restricted={canContact:false,canOrder:false}
  const saved={...restricted,state:'saved',next:null}
  const hold=reason=>({...restricted,state:'hold',reason,next:null})
  const acknowledgement=late?hold('unavailable'):saved
  const worker=createSalesDesk({...services,claimed},seller)
  const inbox=createCaseInbox(services,seller)
  const review=createCaseInbox(services,verifying)
  step='CRM desk requires an assigned reviewer before generation'
  const missing=createSalesDesk({...services,claimed,reviewRequest:undefined},seller)
  assert.deepEqual(await missing.prepareAssigned(request),hold('unavailable'))
  assert.equal(calls,before)
  if(interrupt){
    step='CRM desk interruption between staging and first commit'
    let pinned=false
    const interrupted=createSalesDesk({...services,claimed,async reviewRequest(actor,deal,tx){
      const pin=await services.reviewRequest(actor,deal,tx)
      if(!tx||!pin)return pin
      const {rows}=await tx.query(`select d.request from test_growth.drafts d join bao_jobs.work w on w.id=d.job
        where d.request=$1 and d.state='received' and d.units=2 and w.status='done' and w.result_id=d.request`,[request])
      assert.deepEqual(rows,[{request}])
      const current=await interrupt(pin)
      pinned=true
      return current
    }},seller)
    const result=await interrupted.prepareAssigned(request)
    assert.equal(pinned,true)
    assert.equal(result.state,'hold')
    assert.equal('text' in result,false)
    assert.equal(calls,before+1)
    const held={draft:null,assessment:null,original:null,held:false,handed:null,
      status:'review',result:null,attempts:1,units:pilot.unitsPerCall}
    assert.deepEqual(await receipt(left),held)
    assert.equal((await worker.prepareAssigned(request)).state,'hold')
    assert.deepEqual(await receipt(left),held)
    const verifyCompany={status:'hold',brand:'unspecified',site:'unspecified',contact:'matched',
      ownerChanged:false,declaredAnnualJpy:null,next:'年間購買見込みの申告があるか確認する',
      canContact:false,canOrder:false}
    if(original){
      step='CRM desk sales login reads only the company check'
      assert.deepEqual(await inbox.accountTask(dealId),verifyCompany)
      step='CRM desk closed login cannot read the reservation'
      await original.signOut()
      assert.deepEqual(await inbox.draftTask(dealId),{...hold('access'),action:null})
      assert.deepEqual(await inbox.accountTask(dealId),{status:'hold',reason:'unassigned',
        next:null,canContact:false,canOrder:false})
      fresh=await signIn()
      assert.equal((await fresh.identify())?.actor,sales.actorId)
    }
    step='CRM desk reloads an interrupted reservation by case on the other backend'
    await returning(async(other,unique)=>{
      const expected=unique?{...hold('result-unknown'),next:'sales',action:'draftTask'}:
        {...hold('verification'),action:null}
      if(original){
        step='CRM company check on restored login and after ownership change'
        const company=createCaseInbox({ownerDb:async actor=>actor===sales.actorId?other:null},fresh.identify)
        const result=await company.accountTask(dealId)
        if(unique)assert.deepEqual(result,verifyCompany)
        else assert.deepEqual(result,{status:'hold',reason:'mismatch',next:null,canContact:false,canOrder:false})
      }
      await readBackOnLogin(other,held,expected,true)
    })
    assert.deepEqual(await receipt(left),held)
    assert.equal(calls,before+1)
    return
  }
  async function readBackOnLogin(other,expected,result,unresolved){
    const {source}=isolatedJob(other,assigned,model,pilot,'sales')
    const observed={event,target,archive:source.archive,current:source.current,ownerDb:other,
      authorizationStamp:writer.authorizationStamp}
    const reader=createCaseInbox({...services,
      resolve:async(key,actor)=>actor===sales.actorId&&key===request?observed:null,
      ownerDb:async actor=>actor===sales.actorId?other:null,
    },signIn?fresh.identify:login(sales,crm))
    assert.deepEqual(await receipt(other),expected)
    assert.deepEqual(await reader.draftTask(dealId),result)
    if(unresolved){
      assert.equal('text' in await reader.open(dealId),false)
      assert.deepEqual(await reader.draftTask(dealId),result)
    }
    assert.deepEqual(await receipt(other),expected)
  }
  async function checkTask(stage,expected,state,next,action){
    step='CRM desk next action at '+stage
    const result={...restricted,state,next,action}
    assert.deepEqual(await inbox.draftTask(dealId),result)
    assert.deepEqual(await receipt(left),expected)
    if(late)await late(stage,other=>readBackOnLogin(other,expected,result,false))
  }
  // The reservation is committed, but the synthetic planner has not run.
  // Observe it outside any transaction and outside the model's time limit.
  const reserve=archive.reserve
  archive.reserve=async entry=>{
    await reserve(entry)
    assert.equal(calls,before)
    await checkTask('reserved',{draft:null,assessment:null,original:null,held:false,handed:null,
      status:'running',result:null,attempts:1,units:pilot.unitsPerCall},'reserved','sales','draftTask')
    step='CRM desk completes the same reservation'
  }
  step='CRM desk prepares the existing claim once'
  assert.deepEqual(await inbox.draftTask(dealId),{...hold('verification'),action:null})
  assert.deepEqual(await worker.prepareAssigned(request),acknowledgement)
  if(!late)assert.deepEqual(await worker.prepareAssigned(request),hold('existing'))
  assert.equal(calls,before+1)
  const initial=await receipt(left)
  const {draft}=initial
  assert.ok(draft.text&&draft.requestId===request&&draft.writerId===sales.actorId)
  assert.deepEqual(initial,{draft,assessment:null,original:null,held:false,handed:null,
    status:'done',result:request,attempts:1,units:2})
  await checkTask('draft',initial,'review','reviewer','openReview')
  function version(view,state,next){
    const {draftVersion,revision}=view
    assert.match(draftVersion,/^[a-f0-9]{64}$/)
    assert.deepEqual(view,{...restricted,state,next,text:draft.text,revision:lead.version,draftVersion})
    return {draftVersion,revision}
  }
  step='CRM desk status and independent reviewer opening'
  assert.deepEqual(await inbox.status(dealId),{...restricted,state:'review',next:'reviewer'})
  assert.deepEqual(await inbox.openReview(dealId),hold('access'))
  assert.deepEqual([...readers],[sales.actorId])
  readers.clear()
  const mark=version(await review.openReview(dealId),'review','reviewer')
  if(admin){
    step='CRM desk signed-out reviewer cannot save or see the prior text'
    await admin.signOut()
    assert.deepEqual(await review.openReview(dealId),hold('access'))
    assert.deepEqual(await review.review(dealId,mark,accepted),hold('access'))
    assert.deepEqual(await receipt(left),initial)
    activeReviewer=await signInReviewer()
    assert.deepEqual(version(await review.openReview(dealId),'review','reviewer'),mark)
  }
  // The assignment is supplied by the exercise. Read the staged decision
  // on the same transaction, then revoke the assignment before it commits.
  // This does not assume #11 contains a production reviewer registry.
  step='CRM desk rejects a reassignment during the verdict write'
  let staged=false
  const revoked=createCaseInbox({...services,async reviewRequest(actor,deal,tx){
    if(!tx)return services.reviewRequest(actor,deal)
    const {rows}=await tx.query(
      "select assessment->>'reviewerId' as actor from test_growth.drafts where request=$1 for update",[request])
    assert.equal(rows.length,1)
    if(rows[0].actor===null)return services.reviewRequest(actor,deal,tx)
    staged=rows[0].actor===reviewer.actorId
    return null
  }},verifying)
  const rejected=await revoked.review(dealId,mark,accepted)
  assert.equal(staged,true)
  assert.equal(rejected.state,'hold')
  assert.equal('text' in rejected,false)
  assert.deepEqual(await receipt(left),initial)
  step='CRM desk saves the independent verdict'
  assert.deepEqual(await review.review(dealId,mark,accepted),acknowledgement)
  assert.deepEqual([...readers],[reviewer.actorId])
  readers.clear()
  const approved=await receipt(left)
  assert.ok(Number.isSafeInteger(draft.at)&&Number.isSafeInteger(approved.original?.at)&&draft.at<=approved.original.at)
  assert.deepEqual(approved.original,{...accepted,requestId:request,reviewerId:reviewer.actorId,at:approved.original.at})
  assert.deepEqual(approved,{...initial,assessment:approved.original,original:approved.original})
  await checkTask('review',approved,'ready','sales','open')
  if(late)assert.deepEqual(await inbox.status(dealId),{...restricted,state:'ready',next:'sales'})
  step='CRM desk sales handoff with the reviewed version'
  const ready=version(await inbox.open(dealId),'ready','sales')
  assert.notEqual(ready.draftVersion,mark.draftVersion)
  if(!late)assert.deepEqual(await inbox.handoff(dealId,mark),hold('verification'))
  assert.deepEqual(await receipt(left),approved)
  assert.deepEqual(await inbox.handoff(dealId,ready),acknowledgement)
  const done=await receipt(left)
  assert.ok(done.handed)
  assert.deepEqual(done,{...approved,handed:done.handed})
  await checkTask('handoff',done,'handed',null,null)
  step='CRM desk reopens without disclosing text or repeating the handoff'
  const reopened=createCaseInbox(services,seller)
  const handed={...restricted,state:'handed',next:null}
  assert.deepEqual(await reopened.status(dealId),handed)
  assert.deepEqual(await reopened.open(dealId),handed)
  if(!late)assert.deepEqual(await reopened.handoff(dealId,ready),hold('existing'))
  assert.deepEqual([...readers],[sales.actorId])
  assert.deepEqual(await receipt(left),done)
  if(admin){
    step='CRM desk restores the current decision under the original sales login'
    const hidden={...restricted,state:'hold',canReuse:false}
    assert.deepEqual(await reopened.brandReview(dealId),
      {...restricted,state:'recorded',decision:accepted.decision,canReuse:false})
    const removed=createCaseInbox({...services,reviewRequest:async()=>null},seller)
    assert.deepEqual(await removed.brandReview(dealId),hidden)
    assert.deepEqual(await receipt(left),done)
    await activeReviewer.signOut()
    await original.signOut()
    assert.deepEqual(await reopened.status(dealId),hold('access'))
    assert.deepEqual(await reopened.brandReview(dealId),hidden)
  }
  assert.equal(calls,before+1)
}

// The two real #9 writers know nothing about the in-process authorization
// counter. No synthetic archive withdrawal is issued by the other backend.
// Use the ordinary case entry, not a claim injected into a test-only desk.
// Host ownership and storage are disposable; CRM, staff logins and the shared
// job state use the same isolated services as the rest of this exercise.
// The assigned scenario owns this disposable DB only. No temporary registry,
// second receipt store or fallback to the general-purpose dispatcher.
async function installAssigned(left){
  const {setupJobs}=require('./fixtures/growth-archive.ts')
  const {readFileSync}=await import('node:fs')
  const {createHash}=await import('node:crypto')
  const pins={
    'scripts/perf/jobs/draft.sql': 'e7c42e05acd5ba9ad206095d82b79e0136a2ca53a3b52c20b800bd4d655dfd09',
    'scripts/phase1/sales-scope.sql': '494df14fab24a31216ab6a1f894ba93ad0effe9c4e700caf6b1eda5044f90872'
  }
  await setupJobs(left)
  for(const [name,expected] of Object.entries(pins)){
    assert.equal(realpathSync(name),process.cwd()+'/'+name)
    const sql=readFileSync(name,'utf8')
    assert.equal(createHash('sha256').update(sql).digest('hex'),expected)
    await left.exec(sql)
  }
  // Verify effective permissions on the disposable database only. This
  // test neither grants access nor assumes a raw table is a service API.
  const guard=await left.query(`select count(*)::int as n,
    bool_and(not (has_schema_privilege(r.oid,'bao_jobs','USAGE') and
      (has_column_privilege(r.oid,'bao_jobs.work','creative_archive','UPDATE')
       or has_function_privilege(r.oid,'bao_jobs.write_creative(bigint,text,integer,jsonb,uuid,text,jsonb)','EXECUTE')))) as private
    from pg_catalog.pg_roles r where rolname in ('anon','authenticated','service_role')`)
  assert.deepEqual(guard.rows,[{n:3,private:true}])
}

// Only the independent policy, expense and provider records are synthetic.
// The server resolves the registered assignment, reservation and lease.
function assignedSource(db,assignment,evidence,signal,recovery){
  const {ownerId,requestId}=assignment
  return {db,policy:pilot,planner:model,
    current:a=>{assert.deepEqual(a,assignment);return signal},evidence,recovery,
    async budget(tx,a){
      assert.deepEqual(a,assignment)
      return {policy:pilot,stopped:false,terms:{ownerId,assignment:/** @type {const} */('sales'),revision:1,
        policyVersion:pilot.version,validFrom:0,validUntil:Date.UTC(2099,0,1),maxJpy:100,perCallJpy:100}}
    },
    async expense(tx,ticket){
      assert.deepEqual(ticket,{jobId:ticket.jobId,requestId,ownerId,attempt:1})
      return {...ticket,evidenceId:'synthetic-'+requestId,revision:1,confirmed:true,
        model:pilot.model,units:2,amountJpy:63}
    },
    async delivery(tx,scope,jobId){
      assert.deepEqual(scope.assignment,assignment)
      return {jobId,scope,invalidated:signal,evidenceId:'synthetic-unsent-'+requestId,state:/** @type {const} */('unsent')}
    },
  }
}

// Existing #9 synthetic transfer, under the authenticated fixture owner.
async function moveFixtureCase(tx,dealId,from,to){
  const moved=await tx.query('update public.deals set sales_user_id=$1 where id=$2 and sales_user_id=$3 returning id',
    [to,dealId,from])
  assert.deepEqual(moved.rows,[{id:dealId}])
}

// One consultation and two authenticated backends. The recovery duty is
// synthetic and limited to referring the first attempt, never executing it.
async function caseRecovery(left,right,writer,sample,signIn,signInReviewer){
  const {acceptSalesAssignment,connectAssignedSales,createAssignedSalesCase}=require('../src/lib/growth/sales-owner.ts')
  const {createSalesWorkflow}=require('../src/lib/growth/workflow.ts')
  const {target,evidence,event}=sample
  const {lead,dealId}=target
  const operator=await signIn(),admin=await signInReviewer()
  const ownerId=(await operator.identify()).actor,reviewerId=(await admin.identify()).actor
  assert.deepEqual([ownerId,reviewerId],[sales.actorId,reviewer.actorId])
  const initial={ownerId,reviewerId,target,requestId:randomUUID()}
  const before=calls,active=new AbortController()
  const accept=(a,compete)=>left.transaction(async tx=>{
    await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[reviewerId])
    assert.equal(await acceptSalesAssignment(tx,a),a.requestId)
    if(compete)await compete()
  })
  let materialReads=0
  const source=(db,a,recovery)=>({
    ...assignedSource(db,a,async()=>{materialReads++;return null},active.signal,recovery),
    delivery:null,async expense(){assert.fail('Interrupted before reservation')},
  })
  const runtime=(db,a,recovery)=>connectAssignedSales({...source(db,a,recovery),ownerId,dealId}).runtime
  const work=(db,a)=>createSalesWorkflow(runtime(db,a),operator.identify)
  step='recovery / stop wins before admission, regrant cannot revive old assignment'
  await accept(initial)
  assert.equal(await writer.record(lead,1,{...evidence,stopped:true}),2)
  assert.equal((await work(left,initial).request(dealId)).state,'hold')
  assert.equal(await writer.record(lead,2,{...evidence,resume_reason:'合成の再許諾'}),3)
  assert.equal((await work(left,initial).request(dealId)).state,'hold')
  const next={...initial,requestId:randomUUID(),target:{...target,evidenceVersion:3}}
  await accept(next)
  step='recovery / case transfer and restoration close the unregistered assignment'
  for(const [from,to] of [[ownerId,reviewerId],[reviewerId,ownerId]]){
    await right.transaction(async tx=>{
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[reviewerId])
      await moveFixtureCase(tx,dealId,from,to)
    })
    assert.equal((await work(left,next).request(dealId)).state,'hold')
  }
  const closed=await left.query(`select count(*) as n from bao_spec.commands where action='sales.assignment'
    and id in ($1,$2) and result->>'revokedAt' is not null and result->>'registeredAt' is null`,
    [initial.requestId,next.requestId])
  assert.deepEqual(closed.rows,[{n:2}])
  assert.deepEqual((await left.query('select id from bao_jobs.work')).rows,[])

  step='recovery / same consultation version, second assignment blocked before and after commit'
  await right.exec('reset role')
  const a={...next,requestId:event.eventId},duplicate={...a,requestId:randomUUID()}
  // Catch only the expected PostgreSQL conflicts inside the disposable psql
  // process. A successful second assignment or any unrelated error must fail.
  const rejectDuplicate=code=>right.transaction(async tx=>{
    await tx.query(`select set_config('request.jwt.claim.sub',$1,true),set_config('test_growth.proposal',$2,true)`,
      [reviewerId,duplicate])
    await right.exec(`do $check$
      declare idx text;
      begin
        perform bao_evidence.assign_sales(current_setting('test_growth.proposal')::jsonb);
        raise exception 'duplicate assignment accepted';
      exception when lock_not_available or unique_violation then
        get stacked diagnostics idx=constraint_name;
        if sqlstate<>'${code}' or (sqlstate='23505' and idx is distinct from 'sales_assignment_once') then raise; end if;
      end $check$`)
  })
  await accept(a,()=>rejectDuplicate('55P03'))
  await rejectDuplicate('23505')
  step='recovery / two requests by the same owner saw no ticket before admission'
  const admission={state:'queued',action:'lookup',canContact:false,canOrder:false}
  const first=runtime(left,a)
  let raced=false
  const overlapping=createSalesWorkflow({...first,async proposed(...args){
    const grant=await first.proposed(...args)
    assert.deepEqual(grant,a)
    assert.deepEqual(await work(right,a).request(dealId),admission)
    raced=true
    return grant
  }},operator.identify)
  assert.deepEqual(await overlapping.request(dealId),admission)
  assert.equal(raced,true)
  const ticket=async()=>{
    const {rows}=await left.query(`select j.*,k.result->>'registeredAt' as registered from bao_jobs.work j
      left join bao_spec.commands k on k.id=j.request_id and k.action='sales.assignment'
        and k.deal_id=$1 and k.result->>'revokedAt' is null where j.kind='draft'`,[dealId])
    assert.equal(rows.length,1)
    const row=rows[0]
    assert.ok(row.registered)
    assert.deepEqual([row.request_id,row.owner_id,row.source_id,row.revision,row.sales_archive,row.result_id,calls,materialReads],
      [a.requestId,ownerId,lead.leadId,lead.version,null,null,before,0])
    return row
  }
  const queued=await ticket()
  assert.deepEqual([queued.status,queued.attempts],['queued',0])
  const dispatch=async expected=>{
    assert.deepEqual((await right.query('select id from bao_jobs.claim_dispatch()')).rows,[])
    assert.deepEqual(await ticket(),expected)
  }
  await dispatch(queued)
  step='recovery / dedicated claim expires before any reservation'
  const claimed=await work(left,a).claimDraft(dealId)
  assert.equal(claimed.state,'claimed')
  assert.deepEqual([claimed.lease.request_id,claimed.lease.attempts],[a.requestId,1])
  // Move only the synthetic lease deadline, never an actual stored result.
  const expired=await right.query(`update bao_jobs.work set lease_until=clock_timestamp()-interval '1 second'
    where id=$1 and owner_id=auth.uid() and request_id=$2 and kind='draft' and attempts=1
      and status='running' and lease_until=$3::timestamptz and lease_until>clock_timestamp() returning id`,
    [queued.id,a.requestId,claimed.lease.lease_until])
  assert.deepEqual(expired.rows,[{id:queued.id}])
  const interrupted=await ticket()
  await dispatch(interrupted)

  step='recovery / lookup only, followed by explicit referral on the same ticket'
  const duty=new AbortController()
  const recovery=async(tx,ticket)=>{
    assert.deepEqual(ticket,{jobId:String(queued.id),ownerId,requestId:a.requestId,attempt:1})
    return {jobId:ticket.jobId,operatorId:reviewerId,revoked:duty.signal,canRefer:true}
  }
  const assigned=db=>runtime(db,a,recovery)
  const lookup=(db,login)=>createAssignedSalesCase(async()=>source(db,a,recovery),login.identify)(
    {dealId,action:'lookup'})
  const routed={state:'unknown',action:'lookup',next:'recovery'}
  assert.deepEqual(await lookup(left,operator),routed)
  const seller=createSalesWorkflow(assigned(left),operator.identify)
  const offered=await seller.lookup(dealId)
  assert.ok('version' in offered)
  assert.match(offered.version,/^[a-f0-9]{64}$/)
  assert.equal((await seller.claimDraft(dealId)).state,'hold')
  assert.equal((await seller.processClaim(dealId,claimed.lease)).state,'hold')
  assert.deepEqual(await ticket(),interrupted)
  assert.deepEqual(await seller.recover(dealId,offered.version),
    {state:'referred',action:'lookup',canContact:false,canOrder:false})
  const pending=await ticket()
  assert.deepEqual([pending.id,pending.registered,pending.status,pending.attempts,pending.lease_until],
    [queued.id,queued.registered,'review',1,null])
  await operator.signOut()
  assert.deepEqual(await lookup(left,operator),{state:'hold',action:null})
  step='recovery / fresh login on the other backend cannot requeue or charge'
  const again=await signIn()
  assert.deepEqual(await lookup(right,again),{...routed,recovery:'pending'})
  const resumed=createSalesWorkflow(assigned(right),again.identify)
  assert.equal((await resumed.recover(dealId,offered.version)).state,'hold')
  assert.deepEqual(await resumed.request(dealId),{...routed,state:'hold',reason:'result-unknown',
    canContact:false,canOrder:false,recovery:'pending'})
  await dispatch(pending)
  await again.signOut()
  await admin.signOut()
}

// Synthetic internal-text grant for this accepted assignment only. The
// reviewer may verify the same edition. No reusable example was issued.
function salesMaterials(assignment,evidence,record){
  const grant=new AbortController()
  const original=structuredClone(assignment)
  const scope={clientId:original.target.lead.clientId,brandId:evidence.brand_id,
    guide:structuredClone(record.guide),use:/** @type {const} */('sales')}
  const validUntil=new Date(Date.now()+day/2).toISOString()
  const material={...scope,reference:'synthetic-cup',revision:2,approved:true,validUntil}
  const kit={...scope,revision:3,approved:true,forbidden:['無料保証'],materials:[material],examples:[]}
  const expected={state:'available',purpose:record.segment.purpose,use:scope.use,brandVersion:record.brandVersion,
    revision:kit.revision,validUntil,materials:[{reference:material.reference,revision:material.revision}],
    forbidden:kit.forbidden,examples:[],canReuse:false,canContact:false,canOrder:false}
  let reads=0
  return {expected,grant,reads:()=>reads,async brandLibrary(actor,a){
    assert.ok(actor===original.ownerId||actor===original.reviewerId)
    assert.deepEqual(a,original)
    reads++
    return {...kit,invalidated:grant.signal}
  }}
}

// Only lose the caller's acknowledgement after the existing writer has
// committed the exact handoff or follow event. A rollback is never a save.
function loseSalesReply(db,committed){
  return {...db,async transaction(run){
    const writes=[]
    const value=await db.transaction(tx=>run({async query(sql,args){
      const response=await tx.query(sql,args)
      if(sql.startsWith('update bao_jobs.work set sales_archive=')&&sql.includes("jsonb_build_object('handed',")&&
        response.rows.length===1)writes.push({action:'handoff',requestId:args[1]})
      if(sql.startsWith('select public.save_sales_lead_v1(')&&response.rows.length===1)
        writes.push({action:'record',requestId:args[0]})
      if(sql==='rollback to savepoint growth_permission')writes.length=0
      return response
    }}))
    if(!writes.length)return value
    committed.push(...writes)
    throw Error('Synthetic loss of the committed sales reply')
  }}
}

async function caseWorkflow(openSession,left,right,crm,writer,sample,another,signIn,signInReviewer,signInDirector,transfer=false){
  const {workflowStore}=require('./fixtures/growth-workflow.ts')
  const {paperCup}=require('./fixtures/standard-cup.ts')
  const {createSalesRuntime}=require('../src/lib/growth/sales-runtime.ts')
  const {createSalesWorkflow}=require('../src/lib/growth/workflow.ts')
  const {createSalesCase}=require('../src/lib/growth/sales-case.ts')
  const before=calls
  const {target,evidence,event}=sample
  const {dealId,lead}=target
  const assignment={requestId:event.eventId,target,ownerId:sales.actorId,reviewerId:reviewer.actorId}
  step='case admission / owner scope and synthetic private storage'
  const storage=assignedOnly?null:await workflowStore(left,assignment,pilot)
  // Only the independent grant, catalogue and opportunity are synthetic.
  // The server resolves #9 permission and the actual #11 ticket from the DB.
  const revoked=new AbortController()
  const record=currentRecord()
  for(const k of ['ownerId','reviewerId','ref','evidence','evidenceVersion'])delete record[k]
  const {bindIssuedSales,connectAssignedSales,createAssignedSalesCase}=require('../src/lib/growth/sales-owner.ts')
  const resolveSales=async(staff,selected,db=left,communication,scheduledContact)=>
    staff.actor===assignment.ownerId&&selected===dealId?source(db,communication,scheduledContact):null
  const {createCaseNext}=require('../src/lib/growth/operations-sales.ts')
  const caseNext=session=>createCaseNext(resolveSales,session.identify)(dealId)
  const ordinary=session=>createCaseNext(null,session.identify,{includeOrigin:true})(dealId)
  const inaccessible={canContact:false,canOrder:false,canSend:false,status:'hold',reason:'access',next:null,reminder:null}
  const runtimeForRequest=()=>createSalesRuntime({
    ownerDb:async actor=>actor===assignment.ownerId?left:null,storage,policy:pilot,planner:model,
    async assignment(key){
      const matches='requestId' in key?key.requestId===assignment.requestId:key.dealId===dealId
      return matches?{assignment:structuredClone(assignment),revoked:revoked.signal}:null
    },
    evidence:readEvidence,
  })
  async function readEvidence(observed){
    assert.deepEqual(observed,assignment)
    return {assignment,record,product:paperCup,authorizationStamp:crm.authorizationStamp}
  }
  // Only the unsent evidence and one-use authority are simulated. This
  // in-process fence cannot establish production writer order or recovery.
  // #9 writes its own follow event on the existing transaction.
  let used=null,attempts=0,receivedAt=null
  const privatePermit=assignedOnly?null:{
    async inspect(scope){
      assert.deepEqual(scope.assignment,assignment)
      assert.ok(receivedAt)
      assert.equal(scope.receivedAt,receivedAt)
      return used===null?'unsent':'unknown'
    },
    async begin(tx,scope){
      attempts++
      assert.equal(typeof tx.query,'function')
      assert.equal(used,null)
      assert.deepEqual(scope.assignment,assignment)
      assert.ok(receivedAt)
      assert.equal(scope.receivedAt,receivedAt)
      assert.notEqual(scope.requestId,target.requestId)
      assert.notEqual(scope.requestId,assignment.requestId)
      used=scope.requestId
      return new AbortController().signal
    },
  }
  // Each command gets a new server runtime and rechecks the login. Only
  // the private storage, CRM and shared ticket survive between requests.
  const submit=(session,command,authority=permit,db=left)=>{
    const run=assignedOnly
      ?createAssignedSalesCase(async(staff,selected)=>{
        const owner=await resolveSales(staff,selected,db)
        return owner&&!authority?{...owner,delivery:null}:owner
      },session.identify)
      :createSalesCase(async(staff,selected)=>{
        if(staff.actor!==assignment.ownerId||selected!==dealId)return null
        return {runtime:runtimeForRequest(),follow:authority}
      },session.identify)
    return run({dealId,...command})
  }
  const open={action:'open'},lookup={action:'lookup'}
  const denied={state:'hold',action:null},receipt={state:'saved',action:'lookup'}
  const operator=await signIn(),independent=await signInReviewer()
  if(assignedOnly){
    step='case / assignment bound by independent administrator'
    if(salesAssigned)assert.equal((await operator.identify()).actor,assignment.ownerId)
    const staff=await independent.identify()
    assert.equal(staff.actor,assignment.reviewerId)
    const {acceptSalesAssignment}=require('../src/lib/growth/sales-owner.ts')
    const accept=(a)=>left.transaction(async tx=>{
      // Only this isolated backend substitutes the identity verified above.
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[staff.actor])
      assert.equal(await acceptSalesAssignment(tx,a),a.requestId)
    })
    const obsolete={...structuredClone(assignment),requestId:randomUUID()}
    await accept(obsolete)
    step='case / stop and renewed consent before registration'
    assert.equal(await writer.record(another,0,{...evidence,stopped:true}),1)
    if(salesAssigned)assert.deepEqual(await ordinary(independent),inaccessible)
    assert.equal(await writer.record(another,1,{...evidence,resume_reason:'合成の再許諾'}),2)
    assert.equal(await writer.record(lead,1,evidence),2)
    target.evidenceVersion=2
    await accept(assignment)
    const inactive=await left.query(`select result->>'reason' as reason from bao_spec.commands
      where id=$1 and action='sales.assignment' and result->>'registeredAt' is null`,[obsolete.requestId])
    assert.deepEqual(inactive.rows,[{reason:'superseded-evidence'}])
    assert.equal((await left.query('select auth.uid() as id')).rows[0].id,assignment.ownerId)
  }
  // Bind only the accepted edition. Select the owner's connection and
  // contact reader before binding so they keep the same transaction guards.
  const materials=salesAssigned?salesMaterials(assignment,evidence,record):null
  const issuer=assignedOnly?{...assignedSource(left,assignment,readEvidence,revoked.signal),
    ...(materials?{brandLibrary:materials.brandLibrary}:{}),ownerId:assignment.ownerId,dealId}:null
  function source(db=left,communication,scheduledContact){
    if(!issuer)return null
    const owner=db===left&&!communication&&!scheduledContact?issuer:{...issuer,db,communication,scheduledContact}
    return salesAssigned?bindIssuedSales(assignment,()=>owner):owner
  }
  const connected=assignedOnly?connectAssignedSales(source()):null
  const permit=assignedOnly?connected.follow:privatePermit
  const runtime=assignedOnly?connected.runtime:runtimeForRequest()
  const asSeller=createSalesWorkflow(runtime,operator.identify)
  const asReviewer=createSalesWorkflow(runtime,independent.identify)
  const safe={canContact:false,canOrder:false}
  const saved={...safe,state:'saved',next:null}
  const admission={...safe,state:'queued',action:'lookup'}
  const phase=(label,receipt)=>{
    const reason=['unavailable','access','verification','result-unknown','existing','input'].includes(receipt?.reason)?receipt.reason:'other'
    step='case '+label+(receipt?.state==='hold'?' held / '+reason:'')
  }
  const version=(v,expected)=>{
    phase(expected,v)
    assert.equal(v.state,expected)
    assert.ok(v.text)
    assert.equal(v.revision,lead.version)
    assert.match(v.draftVersion,/^[a-f0-9]{64}$/)
    return {revision:v.revision,draftVersion:v.draftVersion}
  }
  step='case / logged-in sales intake'
  const prepared=await asSeller.inbox.intake(dealId)
  assert.equal(prepared.permission,'allowed')
  assert.equal(prepared.status,'checked')
  assert.equal((await asReviewer.request(dealId)).state,'hold')
  const {createPartnerDesk}=require('../src/lib/growth/partner.ts')
  const sourceOfLead=await createPartnerDesk(null,operator.identify)(dealId)
  assert.equal(sourceOfLead.status,'registered')
  assert.equal(sourceOfLead.bookedJpy,null)
  const request=await asSeller.request(dealId)
  phase('first receipt',request)
  assert.deepEqual(request,admission)
  assert.deepEqual(await asSeller.request(dealId),admission)
  if(salesAssigned){
    step='case / only the assigned seller may consult the approved sales material'
    assert.equal((await asReviewer.brandTask(dealId)).state,'hold')
    assert.deepEqual(await asSeller.brandTask(dealId),materials.expected)
    // A recorded request opens only its own registered company sources.
    // The record here has no separate declaration or published documents.
    const reads=[]
    const companyEvidence={
      async declaration(scope){reads.push(['self',scope.ownerId,scope.target]);return null},
      async company(scope){reads.push(['files',scope.ownerId,scope.target]);return null},
    }
    const record={...issuer,companyEvidence}
    const assigned=connectAssignedSales(bindIssuedSales(assignment,()=>record))
    const lookup=login=>createSalesWorkflow(assigned.runtime,login.identify).inbox.accountTask(dealId)
    assert.equal((await lookup(independent)).status,'hold')
    assert.deepEqual(reads,[])
    const missing=await lookup(operator)
    assert.equal(missing.status,'hold')
    assert.doesNotMatch(JSON.stringify(missing),/Jpy|declaration|company/)
    assert.deepEqual(reads,[['self',assignment.ownerId,target],['files',assignment.ownerId,target]])
    record.companyEvidence=null
    assert.equal((await lookup(operator)).status,'hold')
    assert.equal(reads.length,2)
  }
  assert.equal((await asSeller.caseTask(dealId)).note,'原稿の準備中')
  assert.equal(before,calls)
  step='case / common draft claim'
  let claim
  if(assignedOnly){
    const scoped=await asSeller.claimDraft(dealId)
    phase('assigned claim',scoped)
    assert.equal(scoped.state,'claimed')
    claim=scoped.lease
  }else{
    const claimed=await left.query('select owner_id,request_id,kind,source_id,revision,status,attempts,lease_until::text,result_id from bao_jobs.claim()')
    assert.equal(claimed.rows.length,1)
    claim=claimed.rows[0]
  }
  assert.equal(claim.request_id,event.eventId)
  step='case / current CRM permission bound to the claimed ticket'
  const material=await runtime.materials(sales.actorId,claim.request_id)
  assert.ok(material)
  assert.deepEqual((await material.current()).record.evidence,evidence)
  assert.equal(await runtime.materials(sales.actorId,target.requestId),null)
  step='case / draft commit and cost'
  const draft=await asSeller.processClaim(dealId,claim)
  phase('processing',draft)
  assert.deepEqual(draft,saved)
  assert.equal(calls,before+1)
  assert.equal((await asSeller.lookup(dealId)).action,'openReview')
  assert.equal((await asSeller.inbox.openReview(dealId)).state,'hold')
  step='case / independent review'
  const mark=version(await asReviewer.inbox.openReview(dealId),'review')
  const verdict=await asReviewer.inbox.review(dealId,mark,accepted)
  phase('review',verdict)
  assert.deepEqual(verdict,saved)
  assert.deepEqual(await submit(independent,open),denied)
  let creativeId=null,returned=null,revisedId=null,proposed=null
  if(assignedOnly&&!transfer){
    const {exerciseCreativeCase}=require('./fixtures/growth-creative-pg.ts')
    const manager=await signInDirector()
    try{
      step=creativeRevision?'case / original creative returned for revision':
        'case / creative admission, independent adoption and original receipt'
      const first=await exerciseCreativeCase(left,sample,operator.identify,independent.identify,manager.identify,creativeRevision,
        async requestId=>{
          step='case / second authenticated connection transfers and restores ownership during the campaign read'
          assert.ok(creativeRevision&&!creativeHold&&proposed&&proposed.requestId===requestId)
          const {ownerId,reviewerId}=proposed
          await right.transaction(async tx=>{
            await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[reviewerId])
            await moveFixtureCase(tx,dealId,ownerId,reviewerId)
            await moveFixtureCase(tx,dealId,reviewerId,ownerId)
          })
          const closed=await left.query(`select d.id from public.deals d
            join bao_spec.commands c on c.deal_id=d.id and c.action='sales.assignment' and c.id=$3
            where d.id=$1 and d.sales_user_id=$2 and c.result->>'revokedAt' is not null`,
            [dealId,ownerId,requestId])
          assert.deepEqual(closed.rows,[{id:dealId}])
        })
      if(creativeRevision){
        assert.equal(typeof first.resume,'function')
        returned=first
        creativeId=first.requestId
      }else{
        assert.equal(typeof first,'string')
        creativeId=first
      }
    }finally{await manager.signOut()}
  }
  await independent.signOut()
  assert.equal((await asReviewer.inbox.openReview(dealId)).state,'hold')
  step='case / original operator signs out before reading'
  await operator.signOut()
  assert.deepEqual(await submit(operator,open),denied)
  const reentry=await signIn()
  const reopened=createSalesWorkflow(runtime,reentry.identify)
  const result=await reopened.inbox.salesResult(dealId)
  phase('review result',result)
  assert.equal(result.state,'recorded')
  assert.equal(result.decision,'recommend')
  assert.equal(result.action,'open')
  assert.equal((await reopened.caseTask(dealId)).note,'審査済み・引取前')
  assert.equal(result.receivedAt,null)
  if(salesAssigned){
    step='case / review and handoff retain the shorter material licence on a fresh login'
    assert.deepEqual(await reopened.brandTask(dealId),materials.expected)
    assert.deepEqual(await reopened.inbox.brandReview(dealId),{...safe,state:'recorded',decision:'recommend',canReuse:false})
    assert.deepEqual([result.brandVersion,result.rightsUntil],
      [materials.expected.brandVersion,materials.expected.validUntil])
  }
  assert.equal('text' in result,false)
  const ready=await submit(reentry,open)
  phase('open for sales',ready)
  assert.equal(ready.state,'draft')
  assert.deepEqual(Object.keys(ready).sort(),['state','text','version'])
  assert.ok(ready.text)
  assert.equal(ready.version.revision,mark.revision)
  assert.match(ready.version.draftVersion,/^[a-f0-9]{64}$/)
  const take={action:'handoff',version:ready.version}
  const receiptState={action:'receipts'}
  const handoffId={state:'saved',requestId:assignment.requestId}
  if(transfer){
    assert.ok(salesAssigned)
    // Separate disposable case: no shared-contact stop or revoked licence
    // can mask the committed change of sales owner below.
    const committed=[],lost=loseSalesReply(left,committed)
    const unknown={state:'unknown',action:'lookup'}
    step='case / lost handoff reply, new login reads the original number only'
    assert.deepEqual(await submit(reentry,take,permit,lost),unknown)
    assert.deepEqual(committed,[{action:'handoff',requestId:assignment.requestId}])
    await reentry.signOut()
    const replacement=await signIn()
    assert.deepEqual(await submit(replacement,receiptState,null),{state:'receipts',handoff:handoffId,
      schedule:{state:'unknown',requestId:null}})
    // Keep the actual handoff edition before the follow advances the lead.
    // No new draft or current brand can stand in for this evidence.
    const taken=await createSalesWorkflow(runtime,replacement.identify).inbox.salesResult(dealId)
    assert.equal(taken.state,'recorded')
    assert.ok(materials&&taken.receivedAt!==null&&Number.isSafeInteger(taken.receivedAt))
    assert.deepEqual([taken.revision,taken.brandVersion,taken.rightsUntil],
      [lead.version,materials.expected.brandVersion,materials.expected.validUntil])
    const key=structuredClone({actorId:assignment.ownerId,target,draftId:assignment.requestId,
      receivedAt:taken.receivedAt,brandVersion:taken.brandVersion})
    const editable=await submit(replacement,lookup)
    assert.equal(editable.state,'follow')
    const form={action:'record',version:editable.version,nextAction:'納品予定の根拠を社内で照合',dueOn:'2027-01-08'}
    step='case / lost schedule reply, new login recovers both numbers without replay'
    assert.deepEqual(await submit(replacement,form,permit,lost),unknown)
    await replacement.signOut()
    const fresh=await signIn()
    try{
      const observed=await submit(fresh,receiptState,null)
      const staff=await fresh.identify()
      assert.equal(staff.actor,assignment.ownerId)
      const history=await staff.db.from('sales_lead_events')
        .select('request_id,actor_id,owner_id,deal_id,version,next_action,due_on',{count:'exact'})
        .eq('lead_id',lead.leadId).eq('action','follow')
      assert.equal(history.error,null)
      assert.equal(history.count,1)
      const [{request_id:requestId}]=history.data
      const revision=lead.version+1
      assert.ok(requestId&&requestId!==assignment.requestId&&requestId!==target.requestId)
      assert.deepEqual(history.data,[{request_id:requestId,actor_id:sales.actorId,owner_id:sales.actorId,
        deal_id:null,version:revision,next_action:form.nextAction,due_on:form.dueOn}])
      assert.deepEqual(committed,[{action:'handoff',requestId:assignment.requestId},{action:'record',requestId}])
      assert.deepEqual(observed,{state:'receipts',handoff:handoffId,schedule:{state:'saved',requestId}})
      assert.deepEqual(await submit(fresh,lookup,null),{state:'recorded',nextAction:form.nextAction,dueOn:form.dueOn})
      step='case / link the original handoff and committed follow without a synthetic send'
      // Only the correspondence is synthetic. Unlike the separate delivery
      // exercise, this enquiry has no outgoing receipt or inbound message.
      const match=new AbortController()
      const audience=/** @type {const} */({party:'client',purpose:'growth',language:'ja',recipientId:lead.contactId,attachments:[]})
      /** @type {Pick<import('../src/lib/growth/sales-owner.ts').AssignedSales,'communication'|'scheduledContact'>} */
      const readers={
        async scheduledContact(ids){
          assert.deepEqual(ids,{actorId:assignment.ownerId,dealId,handoffId:assignment.requestId,scheduleId:requestId})
          return {key,revision:1,scheduleId:requestId,rightsUntil:taken.rightsUntil,
            invalidated:AbortSignal.any([match.signal,materials.grant.signal])}
        },
        communication:{async attribution(selected){
          assert.deepEqual(selected,key)
          return {key,version:1,permission:'allowed',approved:audience,recorded:audience,
            attempt:null,manual:null,linkId:null,invalidated:revoked.signal}
        }}}
      const {readCaseSalesRecord}=require('../src/lib/growth/operations-sales.ts')
      /** @type {import('../src/lib/growth/operations-sales.ts').SalesOperationSource} */
      const contactSource=async(login,selected)=>{
        const owner=await resolveSales(login,selected,left,readers.communication,readers.scheduledContact)
        return owner&&{...owner,delivery:null}
      }
      const consult=createAssignedSalesCase(contactSource,fresh.identify)
      /** @type {import('../src/lib/growth/operations-sales.ts').CaseOperationSource} */
      const route=(actor,id)=>actor===assignment.ownerId&&id===dealId?contactSource:null
      /** @param {{identify: typeof import('../src/lib/leads/repository.ts').staffForLeads}} session */
      const readRecord=session=>readCaseSalesRecord(dealId,route,session.identify)
      const contact=()=>consult({action:'communication',dealId})
      const original=await contact()
      assert.ok('history' in original)
      assert.deepEqual(original.history,{link:null,submission:null,arrival:null,reply:null,manual:null})
      assert.deepEqual([original.canSend,original.canRetry,original.canContact,original.canOrder],[false,false,false,false])
      const savedCase={...safe,state:'recorded',leadId:lead.leadId,leadVersion:revision,dueOn:form.dueOn,
        handoff:handoffId,schedule:{state:'saved',requestId},canSend:false,canRetry:false}
      assert.deepEqual(await readRecord(fresh),{...savedCase,history:original.history})
      step='case / withdrawing the contact match hides history but keeps both saved numbers'
      match.abort()
      const hidden=await contact()
      assert.ok('history' in hidden)
      assert.deepEqual([hidden.state,hidden.history,hidden.canSend,hidden.canRetry],['hold',null,false,false])
      assert.deepEqual(await consult({action:'receipts',dealId}),observed)
      assert.deepEqual(await readRecord(fresh),{...savedCase,history:null})
      step='case / the assigned case sees the saved schedule after both reply losses'
      assert.deepEqual(await caseNext(fresh),{...safe,canSend:false,status:'review',reminder:null,
        next:{party:'us',action:'相談に記録した次の対応を確認',dueOn:form.dueOn,zone:'Asia/Tokyo',
          path:'/leads/'+lead.leadId,reason:'営業担当が記録した次の対応'}})
      assert.equal(calls,before+1)
      step='case / authenticated second writer transfers the live lead, hiding both numbers'
      const {assignedCrmTarget}=require('../src/lib/growth/crm-account.ts')
      assert.deepEqual(await assignedCrmTarget(left,assignment.ownerId,dealId),{...target,lead:{...lead,version:revision}})
      assert.deepEqual(await submit(fresh,receiptState,null),observed)
      const moved=await writer.save({...nextFollow,action:'follow',owner_id:assignment.reviewerId,
        lead_id:lead.leadId,version:String(revision),note:'合成の移管'})
      assert.equal(moved.lead_id,lead.leadId)
      assert.equal(moved.version,revision+1)
      const recipient=await signInReviewer()
      try{
        const owner=await recipient.identify()
        assert.equal(owner.actor,assignment.reviewerId)
        const current=await owner.db.from('sales_lead_queue').select('owner_id,version')
          .eq('id',lead.leadId).eq('owner_id',owner.actor).single()
        assert.equal(current.error,null)
        assert.deepEqual(current.data,{owner_id:owner.actor,version:revision+1})
        // Only the enquiry changed hands. Neither login owns both sides.
        step='case / ordinary page hides contact status after the second writer transfers the enquiry'
        assert.deepEqual(await ordinary(recipient),inaccessible)
        assert.deepEqual(await ordinary(fresh),{...inaccessible,reason:'changed',section:{kind:'missing'}})
        for(const actor of [fresh,recipient]){
          assert.deepEqual(await readRecord(actor),denied)
          const result=await caseNext(actor)
          assert.equal(result.status,'hold')
          assert.equal(result.next,null)
        }
      }finally{await recipient.signOut()}
      await assert.rejects(assignedCrmTarget(left,assignment.ownerId,dealId),
        error=>error instanceof CrmReadError&&error.reason==='mismatch')
      assert.deepEqual(await submit(fresh,receiptState,null),denied)
      assert.deepEqual(await submit(fresh,lookup,null),denied)
      assert.equal((await fresh.identify()).actor,assignment.ownerId)
    }finally{await fresh.signOut()}
    return
  }
  assert.deepEqual(await submit(reentry,take,null),denied)
  const handed=await submit(reentry,take)
  phase('handoff',handed)
  assert.deepEqual(handed,receipt)
  const follow=await reopened.inbox.salesResult(dealId)
  phase('next action',follow)
  assert.equal(follow.state,'recorded')
  assert.ok(follow.receivedAt)
  receivedAt=follow.receivedAt
  assert.deepEqual(follow,{...result,receivedAt:follow.receivedAt,action:'brief'})
  assert.equal((await reopened.inbox.brief(dealId)).intake.permission,'allowed')
  assert.deepEqual(await reopened.caseTask(dealId),{...safe,note:'社内引取済み。送信・到達は未確認',
    action:'案件の連絡記録を確認してください',dueOn:null})
  const nextWork=session=>{
    const {createOperationsInbox}=require('../src/lib/growth/operations-inbox.ts')
    const {bindSalesOperation}=require('../src/lib/growth/operations-sales.ts')
    return createOperationsInbox({sales:bindSalesOperation(resolveSales)},session.identify).next(dealId)
  }
  let readContact,attributions=0
  if(salesAssigned){
    assert.deepEqual(await submit(reentry,receiptState,null),{state:'receipts',handoff:handoffId,
      schedule:{state:'unknown',requestId:null}})
    const {bindCommunicationRecords}=require('../src/lib/growth/communication.ts')
    const {assignedCrmTarget}=require('../src/lib/growth/crm-account.ts')
    const live=new AbortController()
    const audience={party:'client',purpose:'growth',language:'ja',recipientId:lead.contactId,attachments:[]}
    // Only an independent attribution to the handed-off draft is synthetic.
    // No mail receipt, delivery issuer or matched reply exists in this case.
    const expectedKey=structuredClone({actorId:assignment.ownerId,target,draftId:assignment.requestId,
      receivedAt:follow.receivedAt,brandVersion:follow.brandVersion})
    let replace=false,withdrawOn=null,arrivals=0,replies=0
    // No outbound receipt or factory link belongs to this handoff. Count
    // forbidden reads even if the ordinary inbox withholds the failed lookup.
    const communication=bindCommunicationRecords({
      async attribution(key){
        attributions++
        assert.deepEqual(key,expectedKey)
        if(attributions===withdrawOn)live.abort()
        return {key,invalidated:live.signal,version:replace&&attributions===3?2:1,permission:'allowed',
          approved:audience,recorded:audience,linkId:null,attempt:null,manual:null}
      },
      async delivery(){arrivals++;assert.fail('no accepted receipt for delivery')},
      async incoming(){replies++;assert.fail('no original receipt or link for a reply')},
    })
    const resolveContact=(staff,selected,db=left)=>resolveSales(staff,selected,db,communication)
    readContact=(session,db=left)=>createAssignedSalesCase(
      (staff,selected)=>resolveContact(staff,selected,db),session.identify)({action:'communication',dealId})
    step='case / handoff shows one private case action, preserving any existing operational priority'
    const {createOperationsInbox}=require('../src/lib/growth/operations-inbox.ts')
    const operations=await createOperationsInbox({},reentry.identify).next(dealId)
    const summary=await caseNext(reentry)
    const personal=await nextWork(reentry)
    assert.deepEqual(personal,summary)
    if(operations.status==='clear'){
      // A closed shape keeps draft text, personal details and actual costs out.
      assert.deepEqual(summary,{...safe,canSend:false,status:'review',reminder:null,next:{
        party:'us',path:'/leads/'+lead.leadId,reason:'社内引取済み。送信・到達は未確認',
        action:'案件の連絡記録を確認してください'}})
      console.log('PASS sales handoff / original owner sees the current intake before scheduling. No dispatch or delivery inferred.')
      step='case / a handed draft and an empty attributed history never establish dispatch'
      const {createCaseNext}=require('../src/lib/growth/operations-sales.ts')
      const read=createCaseNext(resolveContact,reentry.identify)
      assert.deepEqual(await read(dealId),summary)
      assert.equal(attributions,3)
      attributions=0
      replace=true
      const stale=await read(dealId)
      assert.equal(attributions,3)
      assert.deepEqual([stale.status,stale.next],['hold',null])
      replace=false
    }else{
      assert.ok(operations.next)
      assert.deepEqual(summary,operations)
    }
    step='case / reauthenticated owner sees no invented submission, delivery or reply'
    const contact=await readContact(reentry)
    assert.deepEqual(contact.history,{link:null,submission:null,arrival:null,reply:null,manual:null})
    assert.deepEqual([contact.canSend,contact.canRetry,contact.canContact,contact.canOrder],[false,false,false,false])
    step='case / #9 transfer invalidates the old contact read before attribution'
    // Inside this rollback-only branch the second, authenticated #9
    // connection sees its own move. It must stop at assignedCrmTarget,
    // before any private archive access. No new login or role switch.
    const rollback=Error('return to original synthetic assignment')
    const beforeMove=attributions
    assert.deepEqual(await assignedCrmTarget(right,assignment.ownerId,dealId),target)
    await assert.rejects(right.transaction(async tx=>{
      await moveFixtureCase(tx,dealId,assignment.ownerId,assignment.reviewerId)
      await assert.rejects(assignedCrmTarget(tx,assignment.ownerId,dealId),
        e=>e instanceof CrmReadError&&e.reason==='mismatch')
      const blocked=await readContact(reentry,right)
      assert.deepEqual([blocked.state,blocked.history,blocked.canSend,blocked.canRetry],['hold',null,false,false])
      assert.equal(attributions,beforeMove)
      throw rollback
    }),error=>error===rollback)
    assert.deepEqual(await assignedCrmTarget(right,assignment.ownerId,dealId),target)
    assert.deepEqual(await readContact(reentry),contact)
    step='case / signed-in sales owner reads the accepted receipt and exact outgoing email, no delivery or reply'
    const {withAcceptedCommunication}=require('./fixtures/growth-communication-pg.ts')
    await withAcceptedCommunication(left,expectedKey,communication,async(source,withdraw,issued)=>{
      const consult=createAssignedSalesCase((staff,selected)=>resolveSales(staff,selected,left,source()),reentry.identify)
      const observed=await consult({action:'communication',dealId})
      assert.deepEqual(observed,{state:'hold',next:'再送せず受付・到達と相手の記録を確認',
        history:{link:null,submission:'accepted',arrival:null,reply:null,manual:null},
        canSend:false,canRetry:false,canContact:false,canOrder:false})
      // The same assignment still has its synthetic unsent concession.
      // Verify that lookup consults the actual receipt before offering it.
      async function noUnsentForm(){
        const beforeRead=attributions
        assert.deepEqual(await consult({action:'lookup',dealId}),denied)
        assert.ok(attributions>beforeRead)
      }
      step='case / accepted receipt prevents an unsent follow even without a delivery report'
      await noUnsentForm()
      step='case / independent synthetic delivery and later reply attribution on the same receipt'
      issued.arrive()
      const arrived=await consult({action:'communication',dealId})
      assert.deepEqual(arrived.history,{...observed.history,arrival:'delivered'})
      step='case / signed-in sales owner reads the client and contact through the original receipt'
      // This fixture retires both messages before the unsent follow. Check
      // the clientMail input while the original exists, without inventing
      // a schedule or using the newer accepted mail for this destination.
      const owner=await reentry.identify(),records=source()
      assert.ok(owner?.actor===assignment.ownerId&&'dispatch' in records)
      const issuedMail=await records.dispatch(structuredClone(expectedKey))
      assert.ok(issuedMail&&!issuedMail.invalidated.aborted)
      assert.deepEqual(issuedMail.key,expectedKey)
      const {attempt,attributionVersion}=issuedMail
      const {data:row,error}=await owner.db.from('phase1_talk_receipts')
        .select(`id,revision,communication_id,handoff_source,created_by,party,status,
          outgoing:deal_communications!communication_id(id,deal_id,author_user_id,author_role,channel),
          customer:deals!deal_id(id,client_id,contact_id,sales_user_id,archived_at,person:client_contacts!contact_id(id,client_id))`)
        .eq('deal_id',dealId).eq('id',attempt.id).single()
      assert.ok(!error&&row&&!issuedMail.invalidated.aborted)
      /** @type {NonNullable<import('../src/lib/growth/communication.ts').ScheduledContact['clientMail']>} */
      const clientMail={attributionVersion,attempt,handoffSource:row.handoff_source}
      const original=await records.attribution(structuredClone(expectedKey))
      assert.ok(original?.attempt&&!original.invalidated.aborted&&!issuedMail.invalidated.aborted)
      assert.deepEqual(clientMail,{attributionVersion:original.version,attempt:original.attempt,handoffSource:null})
      assert.deepEqual(row,{...attempt,handoff_source:null,created_by:owner.actor,party:'client',status:'accepted',
        outgoing:{id:attempt.communication_id,deal_id:dealId,author_user_id:owner.actor,author_role:'staff',channel:'email'},
        customer:{id:dealId,client_id:lead.clientId,contact_id:lead.contactId,sales_user_id:owner.actor,archived_at:null,
          person:{id:lead.contactId,client_id:lead.clientId}}})
      step='case / independent reply attribution on the same receipt'
      issued.link()
      const linked=await consult({action:'communication',dealId})
      assert.deepEqual(linked.history,{...arrived.history,reply:'matched'})
      assert.deepEqual([linked.canSend,linked.canRetry,linked.canContact,linked.canOrder],[false,false,false,false])
      step='case / resume from the same handoff before a schedule exists'
      const {readCaseSalesRecord}=require('../src/lib/growth/operations-sales.ts')
      const reopen=()=>readCaseSalesRecord(dealId,(actor,id)=>actor===assignment.ownerId&&id===dealId
        ?(staff,selected)=>resolveSales(staff,selected,left,source()):null,reentry.identify)
      const current={...safe,canSend:false,canRetry:false,state:'receipts',leadId:lead.leadId,leadVersion:lead.version,
        handoff:handoffId,schedule:{state:'unknown',requestId:null},dueOn:null}
      assert.deepEqual(await reopen(),{...current,history:linked.history})
      issued.revokeMatch()
      assert.deepEqual(await reopen(),{...current,history:null})
      const revoked=await consult({action:'communication',dealId})
      assert.deepEqual([revoked.state,revoked.history],['hold',null])
      withdraw()
      const hidden=await consult({action:'communication',dealId})
      assert.deepEqual([hidden.state,hidden.history,hidden.canSend,hidden.canRetry],['hold',null,false,false])
      step='case / withdrawn attribution cannot reopen the unsent follow'
      await noUnsentForm()
    })
    // The fixture retires only its own receipt. Another submission would
    // change this read. The later #9 history check requires exactly one follow.
    assert.deepEqual(await readContact(reentry),contact)
    step='case / withdrawal during the next read hides the original, no arrival or inbound lookup'
    withdrawOn=attributions+2
    const withheld=await readContact(reentry)
    assert.deepEqual([attributions,live.signal.aborted,arrivals,replies],[withdrawOn,true,0,0])
    assert.deepEqual([withheld.state,withheld.history,withheld.canSend,withheld.canRetry,
      withheld.canContact,withheld.canOrder],['hold',null,false,false,false,false])
  }
  assert.deepEqual(await submit(reentry,take),denied)
  assert.equal((await reopened.request(dealId)).state,'handed')
  if(assignedOnly){
    step='case / reentry sees a handoff, never a transmission inferred from it'
    let originals=0
    const consult=createAssignedSalesCase((staff,selected)=>resolveSales(staff,selected,left,async key=>{
      originals++
      assert.equal(key.actorId,assignment.ownerId)
      assert.equal(key.target.dealId,dealId)
      assert.equal(key.receivedAt,follow.receivedAt)
      return null
    }),reentry.identify)
    const denied=await consult({action:'communication',dealId})
    assert.equal(originals,1)
    assert.deepEqual([denied.state,denied.history,denied.canSend,denied.canRetry,denied.canContact],
      ['hold',null,false,false,false])
  }
  step='case / same handoff, no injected permission to record a follow-up'
  assert.deepEqual(await reopened.inbox.salesResult(dealId),follow)
  assert.deepEqual(await submit(reentry,lookup,null),denied)
  step='case / record one #9 follow-up after internal handoff'
  const editable=await submit(reentry,lookup)
  assert.equal(editable.state,'follow')
  assert.deepEqual(Object.keys(editable).sort(),['dueOn','state','version'])
  const form={action:'record',version:editable.version,nextAction:'納品予定の根拠を社内で照合',dueOn:'2027-01-08'}
  const revision=lead.version+1
  assert.deepEqual(await submit(reentry,form,null),denied)
  if(salesAssigned){
    step='case / withdrawal during the unsent check stops recording, keeps the handoff receipt'
    // Retire one reader's access while its command is in flight. Do not
    // restore that signal or revoke the current edition for the other reader.
    const access=new AbortController()
    const scoped={...issuer,async brandLibrary(actor,a){
      const kit=await issuer.brandLibrary(actor,a)
      return {...kit,invalidated:AbortSignal.any([kit.invalidated,access.signal])}
    },async delivery(...args){
      const proof=await issuer.delivery(...args)
      access.abort()
      return proof
    }}
    const consult=createAssignedSalesCase(async(staff,selected)=>
      staff.actor===assignment.ownerId&&selected===dealId?bindIssuedSales(assignment,()=>scoped):null,reentry.identify)
    assert.deepEqual(await consult({...form,dealId}),denied)
    assert.equal(access.signal.aborted,true)
    const prior=materials.reads()
    assert.deepEqual(await consult({...receiptState,dealId}),{state:'receipts',handoff:handoffId,
      schedule:{state:'unknown',requestId:null}})
    assert.equal(materials.reads(),prior)
    step='case / current approved material and authenticated owner save the one follow event'
  }
  const response=await submit(reentry,form)
  phase('follow-up receipt',response)
  assert.deepEqual(response,receipt)
  if(assignedOnly){
    step='case / durable handoff, real work receipt and one synthetic charge'
    const record=await left.query(`select k.result->>'followId' as id,k.result->>'deliveryEvidence' as proof,
      (j.sales_archive#>>'{charge,expense,amountJpy}')::integer as amount,
      j.sales_archive#>>'{assessment,reviewerId}' as reviewer
      from bao_spec.commands k join bao_jobs.work j on j.request_id=k.id
      where k.action='sales.assignment' and j.kind='draft' and j.owner_id=auth.uid() and k.id=$1`,[assignment.requestId])
    assert.equal(record.rows.length,1)
    used=record.rows[0].id
    assert.deepEqual(record.rows,[{id:used,proof:'synthetic-unsent-'+assignment.requestId,amount:63,reviewer:assignment.reviewerId}])
  }
  assert.ok(used)
  if(assignedOnly){
    step='case / next proposal never obscures the previously recorded action'
    const login=await signInReviewer()
    const staff=await login.identify()
    assert.equal(staff.actor,assignment.reviewerId)
    const {acceptSalesAssignment}=require('../src/lib/growth/sales-owner.ts')
    const {assignedCrmTarget}=require('../src/lib/growth/crm-account.ts')
    const current=await assignedCrmTarget(left,assignment.ownerId,dealId)
    assert.deepEqual(current,{...target,lead:{...lead,version:revision}})
    proposed={...assignment,requestId:randomUUID(),target:current}
    await left.transaction(async tx=>{
      await tx.query("select set_config('request.jwt.claim.sub',$1,true)",[staff.actor])
      assert.equal(await acceptSalesAssignment(tx,proposed),proposed.requestId)
    })
    await login.signOut()
  }
  await reentry.signOut()
  assert.deepEqual(await submit(reentry,lookup),denied)
  if(salesAssigned){
    step='case / signed-out owner cannot see the previous schedule or contact history'
    assert.deepEqual(await submit(reentry,receiptState,null),denied)
    const beforeRead=attributions
    assert.deepEqual(await readContact(reentry),denied)
    assert.equal(attributions,beforeRead)
    assert.deepEqual(await caseNext(reentry),{...safe,canSend:false,status:'hold',reason:'access',next:null,reminder:null})
  }
  step='case / new login recovers the same #9 event, old draft stays closed'
  const fresh=await signIn()
  const resumed=createSalesWorkflow(runtime,fresh.identify,permit)
  const entry={state:'recorded',nextAction:form.nextAction,dueOn:form.dueOn}
  assert.deepEqual(await submit(fresh,lookup,null),entry)
  if(salesAssigned){
    step='case / retired material cannot reopen text, the original receipts need no new licence'
    materials.grant.abort()
    const prior=materials.reads()
    assert.deepEqual(await submit(fresh,receiptState,null),{
      state:'receipts',handoff:handoffId,schedule:{state:'saved',requestId:used}})
    assert.equal(materials.reads(),prior)
    assert.equal((await resumed.brandTask(dealId)).state,'hold')
  }
  assert.deepEqual(await submit(fresh,form),denied)
  assert.deepEqual(await submit(fresh,open),denied)
  assert.equal((await resumed.caseTask(dealId)).note,'次の対応を記録済み')
  const staff=await fresh.identify()
  const history=await staff.db.from('sales_lead_events')
    .select('request_id,actor_id,owner_id,deal_id,version,next_action,due_on',{count:'exact'})
    .eq('lead_id',lead.leadId).eq('action','follow')
  assert.equal(history.error,null)
  assert.equal(history.count,1)
  assert.deepEqual(history.data,[{request_id:used,actor_id:sales.actorId,owner_id:sales.actorId,
    deal_id:null,version:revision,next_action:form.nextAction,due_on:form.dueOn}])
  assert.deepEqual(await submit(fresh,lookup),entry)
  if(salesAssigned){
    step='case / fresh owner sees the recorded action and date on the original enquiry'
    const personal=await nextWork(fresh)
    assert.deepEqual(personal,{...safe,canSend:false,status:'review',reminder:null,
      next:{party:'us',action:form.nextAction,dueOn:form.dueOn,zone:'Asia/Tokyo',
        path:'/leads/'+lead.leadId,reason:'営業担当が記録した次の対応'}})
    step='case / same date and lead, one fixed instruction without the free-text entry or cost'
    assert.deepEqual(await caseNext(fresh),{...personal,next:{...personal.next,action:'相談に記録した次の対応を確認'}})
    step='case / ordinary owner page before the shared-contact stop, without the private schedule'
    assert.deepEqual(await ordinary(fresh),{...personal,section:{kind:'sales',source:'web',channel:'assisted'},
      next:{party:'us',path:'/leads/'+lead.leadId,action:'法人番号を確認する',reason:'相談記録'}})
  }
  if(creativeRevision){
    // An explicit new sales admission is required by the registeredAt check.
    // Keep that receipt queued. No second sales copy, reservation or charge.
    step='case / explicit new sales admission after verified follow-up'
    assert.ok(returned&&proposed)
    const next=connectAssignedSales({...assignedSource(left,proposed,async()=>{
      assert.fail('next sales copy not requested')
    },revoked.signal),ownerId:proposed.ownerId,dealId})
    const owner=createSalesWorkflow(next.runtime,fresh.identify)
    assert.deepEqual(await owner.request(dealId),admission)
    assert.deepEqual(await owner.lookup(dealId),admission)
    step=creativeHold?'case / held revision after lost response with a fresh reviewer read':
      'case / revised adoption, assigned order and unverified attribution in rollback-only fixture'
    const admin=await signInReviewer(),manager=await signInDirector()
    // Keep the rollback-only agreement, work and manager's invoice reads
    // on one backend. The private draft reader sees only committed jobs.
    const documents=openSession()
    try{
      const id=Number(await documents.sql(bootstrap))
      const {rows}=await left.query('select pg_backend_pid() as id')
      assert.ok(Number.isSafeInteger(id)&&id>0&&rows.length===1&&rows[0].id!==id)
      await documents.sql(`set request.jwt.claim.sub='${sales.actorId}'`)
      const docsDb=exerciseConnection(documents.sql)
      revisedId=await returned.resume(proposed,fresh.identify,admin.identify,manager.identify,docsDb,creativeHold?'held':undefined)
      assert.ok(revisedId&&revisedId!==creativeId)
    }finally{
      await documents.close()
      await manager.signOut()
      await admin.signOut()
    }
  }
  step='case / stop on the shared contact hides the follow-up and blocks resubmission'
  const previous=assignedOnly?2:0
  assert.equal(await writer.record(another,previous,{...evidence,stopped:true}),previous+1)
  assert.equal((await resumed.inbox.brief(dealId)).intake.permission,'stopped')
  assert.deepEqual(await submit(fresh,lookup),denied)
  assert.deepEqual(await submit(fresh,form),denied)
  assert.deepEqual(await submit(fresh,take),denied)
  assert.deepEqual(await submit(fresh,open),denied)
  assert.equal((await resumed.request(dealId)).state,'hold')
  assert.equal((await resumed.caseTask(dealId)).note,'受付内容を確認できません')
  assert.equal((await createPartnerDesk(null,fresh.identify)(dealId)).status,'hold')
  if(salesAssigned){
    step='case / shared-contact stop hides the recorded work and contact history before attribution'
    assert.deepEqual(await submit(fresh,receiptState,null),denied)
    const beforeRead=attributions
    assert.deepEqual(await readContact(fresh),denied)
    assert.equal(attributions,beforeRead)
    const stopped={...safe,canSend:false,status:'hold',reason:'changed',next:null,reminder:null}
    assert.deepEqual(await nextWork(fresh),stopped)
    assert.deepEqual(await caseNext(fresh),stopped)
    step='case / only the ordinary owner page distinguishes an explicit shared-contact stop'
    assert.deepEqual(await ordinary(fresh),{...stopped,reason:'stopped',section:{kind:'contact-stopped'}})
  }
  await fresh.signOut()
  if(!assignedOnly)assert.equal(attempts,1)
  assert.equal(calls,before+1)
  const {rows}=await left.query("select request_id,status,attempts,result_id from bao_jobs.work where kind='draft'")
  const expected=[assignment.requestId]
  if(assignedOnly){assert.ok(creativeId);expected.push(creativeId)}
  if(creativeRevision)expected.push(revisedId)
  const receipts=expected.map(result_id=>({request_id:result_id,status:'done',attempts:1,result_id}))
  if(creativeRevision){
    receipts.push({request_id:proposed.requestId,status:'queued',attempts:0,result_id:null})
    const next=await left.query(`select id from bao_jobs.work where kind='draft' and request_id=$1
      and source_id=$2 and revision=$3 and owner_id=auth.uid() and sales_archive is null
      and creative_archive is null and lease_until is null`,[proposed.requestId,lead.leadId,revision])
    assert.equal(next.rows.length,1)
  }
  const compare=(a,b)=>a.request_id.localeCompare(b.request_id)
  assert.deepEqual(rows.sort(compare),receipts.sort(compare))
}

async function crmWithdrawal(project,scenario='handoff',signIn=null,signInReviewer=null,signInDirector=null,transfer=false){
  assert.equal(typeof signIn==='function',['unassigned','desk','referral','workflow','project'].includes(scenario))
  const partnerLogin=evidenceOnly&&scenario==='referral'
  assert.equal(typeof signInReviewer==='function',partnerLogin||['desk','workflow'].includes(scenario))
  if(partnerLogin)assert.equal(typeof signInDirector,'function')
  const reopen=scenario==='reopen'
  const first=session(project),second=session(project)
  try{
    step='isolated CRM and job setup'
    const pid=Number(await first.sql(bootstrap)),writerPid=Number(await second.sql(bootstrap))
    assert.ok([pid,writerPid].every(n=>Number.isSafeInteger(n)&&n>0)&&pid!==writerPid)
    let expectTimeout=false,timedOut=0
    const left=exerciseConnection(async statement=>{
      if(!expectTimeout || statement!=='lock table only bao_evidence.entries in share mode')return first.sql(statement)
      // psql exits on an uncaught error. Capture the actual PostgreSQL
      // lock or statement timeout, never manufacture a failed wait.
      const budget=Number(await first.sql("select setting from pg_catalog.pg_settings where name='lock_timeout'"))
      assert.ok(budget>0 && budget<pilot.timeoutMs)
      await first.sql(`do $wait$
        begin
          ${statement};
          raise exception 'expected a bounded wait';
        exception when sqlstate '55P03' or sqlstate '57014' then
          perform set_config('test_growth.observed_wait',sqlstate,true);
        end $wait$`)
      const code=await first.sql("select current_setting('test_growth.observed_wait')")
      assert.ok(code==='55P03'||code==='57014')
      timedOut++
      throw Object.assign(Error('Bounded database wait'),{code})
    }),right=exerciseConnection(second.sql)
    const {account}=require('./fixtures/growth.ts')
    // Only the empty sandbox: synthetic identities, initial assignments and
    // client. The login fixture already has the sales user from local Auth.
    const accounts=[!signIn&&[sales.actorId,'sales'],!signInReviewer&&[reviewer.actorId,'review']].filter(Boolean)
    const seed=accounts.length?'insert into auth.users(id,email,aud,role,raw_user_meta_data) values '+
      accounts.map(([id,name])=>`('${id}','${name}@example.invalid','authenticated','authenticated','{}')`).join(',')+';':''
    await first.sql(`begin;
      ${seed}
      update profiles set role='sales' where id='${sales.actorId}';
      update profiles set role='admin' where id='${reviewer.actorId}';
      ${signInDirector?"update profiles set role='admin' where id='"+director.actorId+"';":''}
      insert into clients(id,company_name) values('${account.clientId}','${account.name}');
      insert into client_contacts(client_id,name,email,is_primary)
        values('${account.clientId}','模擬受付','inquiry@example.invalid',true);
      commit`)
    if(scenario==='project'){
      const other=alternateIdentity(id(973))
      assert.equal(other.state,'matched')
      // One initial job per company and contact. Use a second independent
      // synthetic company, keeping the shared queue and budget unchanged.
      await left.query("insert into clients(id,company_name) values ($1,$2)",[other.clientId,other.registered.name])
      await left.query(`insert into client_contacts(client_id,name,email,is_primary)
        values($1,'別の模擬受付','second@example.invalid',true)`,[other.clientId])
    }
    if(assignedOnly)await installAssigned(left)
    else await setupArchive(left,pilot)
    const actor=`set request.jwt.claim.sub='${sales.actorId}';set role authenticated`
    await first.sql(actor)
    await second.sql(actor)
    const crm=growthCrmCommands(left,'request.jwt.claim.sub')
    const writer=growthCrmCommands(right,'request.jwt.claim.sub')
    if(scenario==='referral'){
      step='registered terms on two sibling projects'
      const c=await referralCase(crm,'agency')
      await c.terms()
      await c.assign('1')
      const sibling=await c.sibling()
      await c.terms('including_repeats')
      await c.assign('2',sibling)
      await c.save({action:'retire',note:'新規のみ停止'})
      const selected=await readCrmReferral(right,sales,c.dealId)
      assert.equal(selected.status,'hold')
      assert.deepEqual([selected.selectedRevision,selected.latestRevision,selected.coverage,selected.retiredForNew],
        [1,2,'first',true])
      const next=await readCrmReferral(right,sales,sibling)
      assert.deepEqual([next.selectedRevision,next.latestRevision,next.coverage],[2,2,'including_repeats'])
      step='CRM referral two cases under one sales login'
      const actor=await signIn()
      const inbox=createCaseInbox({ownerDb:async id=>id===sales.actorId?right:null},actor.identify)
      const snapshot=p=>({status:'hold',source:p.source,selectedRevision:p.selectedRevision,
        cancelledRevision:p.cancelledRevision,next:p.reason,canContact:false,canOrder:false,canPay:false})
      assert.deepEqual(await inbox.referralTask(c.dealId),snapshot(selected))
      assert.deepEqual(await inbox.referralTask(sibling),snapshot(next))
      const referrals=()=>inbox.referralCases(c.currentLead().leadId)
      const expectedCases=first=>({status:'checked',canContact:false,canOrder:false,canPay:false,
        cases:[{dealId:c.dealId,...first},{dealId:sibling,...snapshot(next)}]
          .sort((a,b)=>a.dealId.localeCompare(b.dealId))})
      assert.deepEqual(await referrals(),expectedCases(snapshot(selected)))
      const {createPartnerDesk}=require('../src/lib/growth/partner.ts')
      const {createCaseNext}=require('../src/lib/growth/operations-sales.ts')
      const {createOperationsInbox}=require('../src/lib/growth/operations-inbox.ts')
      const ordinary=createCaseNext(null,actor.identify,{includeOrigin:true})
      const registered=createPartnerDesk(null,actor.identify)
      async function selectedCase(id,revision,cancelled=false){
        const origin=await registered(id)
        assert.equal(origin.status,'registered')
        assert.equal(origin.referral?.revision??null,cancelled?null:revision)
        assert.equal(origin.cancelledRevision,cancelled?revision:null)
        const operations=await createOperationsInbox({},actor.identify).next(id)
        const page=await ordinary(id)
        if(operations.status!=='clear')return assert.deepEqual(page,operations)
        assert.deepEqual(page.next,{party:'us',path:'/leads/'+c.currentLead().leadId,
          reason:'紹介条件 第'+revision+'版の候補を'+(cancelled?'取消済み':'登録済み'),
          action:cancelled?'相談記録の「商談の履歴」で取消内容を確認':'相談記録の「紹介・営業代行」で条件を確認'})
        assert.equal(page.section?.source,'agency')
      }
      step='ordinary owner intake / each case retains its own selected version after retirement'
      await selectedCase(c.dealId,1)
      await selectedCase(sibling,2)
      step='agency candidate alone has no sale or payment proof'
      let missingReads=0
      const missing=createSalesPartner({ownerDb:async id=>id===sales.actorId?right:null,
        history:async()=>{missingReads++;return null},
        review:async()=>assert.fail('no order'),payments:async()=>assert.fail('no order')},actor.identify)
      const pending=await missing(c.dealId)
      assert.ok(pending.status==='hold'&&!('shares' in pending)&&!pending.canPay)
      assert.equal(missingReads,1)
      // Private fixture writes stay inside this transaction. All business
      // reads run as the assigned, logged-in seller. No grant or real payment.
      step='historical synthetic quote and order in rollback-only fixture'
      await first.sql('begin isolation level read committed; reset role')
      try{
        const edition=await seedPartnerDocuments(left,c.dealId)
        await first.sql('set local role authenticated')
        step='sales login / signed lines, independent return, review and payment editions'
        const verify=logins=>verifyPartnerHistory(left,crm,actor.identify,c.dealId,sibling,edition,logins)
        if(partnerLogin){
          step='sales, independent reviewer and director / one corrected synthetic fee and receipt'
          const independent=await signInReviewer()
          try{
            const manager=await signInDirector()
            try{await verify({reviewer:independent.identify,director:manager.identify})}
            finally{await manager.signOut()}
          }finally{await independent.signOut()}
        }else await verify()
      }finally{await first.sql('rollback')}
      assert.deepEqual(await inbox.referralTask(c.dealId),snapshot(selected))
      step='cancellation committed on one project during the other connection read'
      let calls=0
      const observing={async query(sql,args){
        const rows=await right.query(sql,args)
        if(++calls===1)await c.cancel()
        return rows
      }}
      await assert.rejects(readCrmReferral(observing,sales,c.dealId),
        e=>e instanceof CrmReadError && e.reason==='mismatch')
      assert.equal(calls,2)
      const cancelled=await readCrmReferral(right,sales,c.dealId)
      assert.deepEqual([cancelled.selectedRevision,cancelled.cancelledRevision,cancelled.latestRevision],[null,1,2])
      assert.equal((await readCrmReferral(right,sales,sibling)).selectedRevision,2)
      assert.deepEqual(await inbox.referralTask(c.dealId),{...snapshot(cancelled),reason:'cancelled',next:null})
      assert.deepEqual(await inbox.referralTask(sibling),snapshot(next))
      step='ordinary owner intake / only the cancelled candidate changes, then consent stops'
      await selectedCase(c.dealId,1,true)
      await selectedCase(sibling,2)
      const latest=expectedCases({...snapshot(cancelled),reason:'cancelled',next:null})
      assert.deepEqual(await referrals(),latest)
      step='one transferred sibling closes the consultation without partial disclosure'
      const rollback=Error('restore synthetic sibling')
      await assert.rejects(right.transaction(async tx=>{
        await moveFixtureCase(tx,sibling,sales.actorId,reviewer.actorId)
        assert.deepEqual(await referrals(),{status:'hold',reason:'mismatch',next:null,
          canPay:false,canContact:false,canOrder:false})
        throw rollback
      }),error=>error===rollback)
      assert.deepEqual(await referrals(),latest)
      await c.stop()
      assert.deepEqual(await referrals(),{status:'hold',reason:'permission',next:null,
        canPay:false,canContact:false,canOrder:false})
      assert.equal((await registered(c.dealId)).status,'hold')
      assert.notEqual((await ordinary(c.dealId)).section?.kind,'sales')
      for(const id of [sibling,c.dealId]){
        assert.deepEqual(await inbox.referralTask(id),{status:'hold',reason:'permission',next:null,
          canContact:false,canOrder:false,canPay:false})
      }
      assert.equal((await missing(c.dealId)).status,'hold')
      await actor.signOut()
      assert.equal((await missing(c.dealId)).status,'hold')
      assert.equal(missingReads,1)
      assert.equal((await inbox.referralTask(c.dealId)).reason,'unassigned')
      await assert.rejects(readCrmReferral(right,sales,sibling),
        e=>e instanceof CrmReadError && e.reason==='permission')
      return
    }
    step='CRM new project and another enquiry for the same company'
    const sample=await openCrmDraft(crm)
    if(recoveryOnly){
      await first.sql('reset role')
      await caseRecovery(left,right,writer,sample,signIn,signInReviewer)
      return
    }
    const peer=scenario==='project'?await openCrmDraft(crm,undefined,true):null
    const {target:{lead},evidence,receipt}=sample
    const subject=peer?.target.lead??lead
    const other=await writer.save({...nextFollow,action:'open',
      company_name:peer?alternateIdentity(subject.clientId).registered.name:account.name,
      client_id:subject.clientId,source:'sales',title:'別の相談から停止'})
    const another={...subject,leadId:other.lead_id,version:other.version}
    assert.notEqual(another.leadId,subject.leadId)
    if(scenario==='project'){
      step='annual account evidence under the assigned salesperson before any draft'
      const evidence=await readCrmAccount(left,sales,sample.target.dealId)
      assert.deepEqual(evidence,{status:'hold',companyNameMatched:true,leadVersion:lead.version,
        evidenceVersion:1,declaredAnnualJpy:null,annualUnits:null,annualSpendJpy:null,potentialJpy:null,
        missing:['corporationNumber','signal','annual','reference','annualSpendJpy','declaredAnnualJpy'],
        canContact:false,canOrder:false})
      assert.deepEqual(await readCrmAccount(right,sales,sample.target),evidence)
      const followUp={...evidence,contact:'matched',brand:'unspecified',site:'unspecified',
        ownerChanged:false,next:'年間購買見込みの申告があるか確認する'}
      assert.deepEqual(await readCrmAccountTask(left,sales,sample.target.dealId),followUp)
      assert.deepEqual(await readCrmAccountTask(right,sales,sample.target.dealId),followUp)
      const loggedIn=await signIn()
      step='sales login / declared amount, dated company sources and withdrawal'
      await first.sql('begin isolation level read committed')
      try{
        await verifyCompanyEvidence(left,crm,sample.target,loggedIn.identify)
      }finally{await first.sql('rollback')}
      await loggedIn.signOut()
      assert.deepEqual(await readCrmAccount(left,sales,sample.target),evidence)
      if(evidenceOnly)return
    }
    // Private archive writer only. auth.uid() remains the assigned sales owner.
    await first.sql('reset role')
    if(scenario==='workflow'){
      await caseWorkflow(()=>session(project),left,right,crm,writer,sample,another,signIn,signInReviewer,signInDirector,transfer)
      return
    }
    step='CRM draft claim'
    await sample.claim(left)
    if(scenario==='unassigned'||scenario==='duplicate'){
      // Separate fixture backend. Return to the authenticated sales role
      // before another CRM read. Neither staff login gets archive access.
      const duplicate=scenario==='duplicate'
      let observed=false
      await assignedDesk(left,crm,writer,sample,{signIn,interrupt:async pin=>{
        await second.sql('reset role')
        try{
          const other=await receipt(right)
          assert.equal(other.draft,null)
          assert.equal(other.units,pilot.unitsPerCall)
          assert.equal(other.status,'running')
          if(duplicate){
            const newId=id(983)
            assert.notEqual(newId,sample.event.eventId)
            await right.query("select bao_jobs.enqueue($1,'draft',$2,$3,$4)",
              [sales.actorId,newId,lead.leadId,lead.version])
            assert.equal(await second.sql("select count(*) from bao_jobs.work where kind='draft'"),'2')
          }
          observed=true
          // The reviewer directory is synthetic. Only the competing job
          // and its visibility are database-backed evidence in this fixture.
          return duplicate?pin:null
        }finally{await second.sql(actor)}
      },returning:async check=>{
        // Recreate the login and archive reader separately. Reinstated
        // synthetic assignment cannot authorize a second model attempt.
        await first.sql(actor)
        await second.sql('reset role')
        try{
          await check(right,!duplicate)
          if(!duplicate){
            step='CRM desk hides interrupted task from its previous owner'
            await second.sql(actor)
            const updated=await right.query(`update public.deals set sales_user_id=$1
              where id=$2 and sales_user_id=$3 returning id`,[reviewer.actorId,sample.target.dealId,sales.actorId])
            assert.deepEqual(updated.rows,[{id:sample.target.dealId}])
            await second.sql('reset role')
            await check(right,false)
          }
        }finally{
          await first.sql('reset role')
          await second.sql(actor)
        }
      }})
      assert.equal(observed,true)
      assert.equal(await first.sql(total),'1|'+pilot.unitsPerCall+'|0')
      assert.equal(await first.sql("select count(*) from bao_jobs.work where status='done'"),'0')
      return
    }
    if(scenario==='desk'||scenario==='lateDesk'){
      step='CRM desk reads the existing job and case'
      if(scenario==='lateDesk'){
        await lateDesk(left,crm,writer,sample,async check=>{
          // Exchange only the fixture sessions' existing duties after COMMIT.
          // #9 still reads as authenticated sales, never as the archive role.
          await first.sql(actor)
          await second.sql('reset role')
          try{await check(right)}finally{
            await first.sql('reset role')
            await second.sql(actor)
          }
        })
      }else await assignedDesk(left,crm,writer,sample,{signIn,signInReviewer})
      assert.equal(await first.sql('select count(*) from bao_jobs.work'),'1')
      assert.equal(await first.sql(total),'1|2|1')
      return
    }
    const worker=sample.worker(left)
    step='CRM draft creation'
    const draft=await worker.prepare()
    step='CRM original draft receipt'
    const original=await receipt(left)
    assert.deepEqual(original,{draft,assessment:null,original:null,held:false,handed:null,
      status:'done',result:sample.event.eventId,attempts:1,units:2})

    let approved
    if(reopen || scenario==='project'){
      step='CRM approval before assignment check'
      approved=await worker.review()
    }else{
      step='review waits for an uncommitted CRM transfer'
      await second.sql('begin')
      const transfer=await writer.save({...nextFollow,owner_id:reviewer.actorId,action:'follow',
        lead_id:lead.leadId,version:String(lead.version),note:'合成の移管'})
      assert.equal(transfer.version,lead.version+1)
      const reviewing=worker.review().catch(()=>null)
      await waitForLock(second,pid)
      await second.sql('rollback')
      approved=await reviewing
    }
    assert.equal(approved?.decision,'recommend')
    const saved={...original,assessment:approved,original:approved}
    assert.deepEqual(await receipt(left),saved)

    const view=()=>sample.worker(left).flow.reopen(sample.event,sales)
    const history=()=>sample.worker(left).flow.brandReview(sample.event,sales)
    const restricted={canReuse:false,canContact:false,canOrder:false}
    if(reopen){
      step='CRM brand review shows the saved decision without a draft or a new approval'
      assert.deepEqual(await history(),{...restricted,state:'recorded',assignment:'sales',revision:sample.event.revision,
        decision:'recommend',unconfirmed:[]})
      assert.deepEqual(await receipt(left),saved)
    }
    if(scenario==='project'){
      // Same salesperson, two companies and two original receipts.
      // The second job cannot inherit the first one's review.
      step='separate receipt and independent verdict for the second case'
      assert.ok(peer && peer.target.dealId!==sample.target.dealId && peer.target.lead.leadId!==lead.leadId &&
        peer.event.eventId!==sample.event.eventId && peer.target.requestId!==sample.target.requestId)
      await peer.claim(left)
      const colleague=peer.worker(left)
      step='prepare case two within the common job and unit limits'
      const peerDraft=await colleague.prepare()
      step='assign case two to its independent review'
      const verdict=await colleague.review()
      assert.equal(verdict.decision,'recommend')
      const peerState=await peer.receipt(left)
      assert.deepEqual(peerState,{draft:peerDraft,assessment:verdict,original:verdict,held:false,handed:null,
        status:'done',result:peer.event.eventId,attempts:1,units:2})
      const readOther=()=>peer.worker(left).flow.reopen(peer.event,sales)
      const expected={text:peerDraft.text,revision:peerDraft.revision,handed:false,decision:'recommend'}
      step='open the second case without changing its verdict'
      assert.deepEqual(await readOther(),expected)
      step='project reassigned independently of the original enquiry'
      await second.sql('begin')
      assert.equal(await second.sql(`update deals set sales_user_id='${reviewer.actorId}'
        where id='${sample.target.dealId}' and sales_user_id='${sales.actorId}' returning id`),sample.target.dealId)
      const releasing=worker.handoff().then(()=>null,error=>error)
      await waitForLock(second,pid)
      await second.sql('commit')
      const refused=await releasing
      assert.ok(refused instanceof CrmReadError && refused.reason==='mismatch')
      assert.equal(await writer.growth(sales,lead),'allowed')
      assert.deepEqual(await receipt(left),{...saved,held:true})
      await assert.rejects(view())
      await assert.rejects(readCrmAccountTask(right,sales,sample.target.dealId),
        error=>error instanceof CrmReadError && error.reason==='mismatch')
      await assert.rejects(readCrmAccount(right,sales,sample.target.dealId),
        error=>error instanceof CrmReadError && error.reason==='mismatch')
      assert.equal(await first.sql("select count(*) from bao_jobs.work"),'2')
      assert.deepEqual(await receipt(left),{...saved,held:true})
      assert.deepEqual(await readOther(),expected)
      assert.deepEqual(await peer.receipt(left),peerState)

      step='second case timeout has no effect on either original verdict'
      await second.sql('begin')
      assert.equal(await writer.record(another,0,{...peer.evidence,stopped:true}),1)
      expectTimeout=true
      const pending=colleague.handoff().then(()=>null,error=>error)
      await waitForLock(second,pid)
      const timed=await pending
      expectTimeout=false
      assert.equal(timedOut,1)
      assert.ok(timed instanceof CrmReadError && timed.reason==='unavailable')
      await second.sql('rollback')
      assert.deepEqual(await readOther(),expected)
      assert.deepEqual(await peer.receipt(left),peerState)
      step='confirmed cross-enquiry stop holds both original receipts'
      assert.equal(await writer.record(another,0,{...peer.evidence,stopped:true}),1)
      await assert.rejects(readOther())
      await assert.rejects(colleague.handoff())
      assert.deepEqual(await peer.receipt(left),{...peerState,held:true})
      assert.deepEqual(await receipt(left),{...saved,held:true})
      assert.equal(await first.sql("select count(*) from bao_jobs.work"),'2')
      return
    }
    if(!reopen){
      step='bounded wait for a stop on another company sharing the same contact'
      const shared=await sharedRecipient(left,writer,sample)
      await second.sql('begin')
      assert.equal(await writer.record(shared.ref,0,{...shared.evidence,stopped:true}),1)
      assert.equal(await writer.growth(sales,lead),'stopped')
      expectTimeout=true
      const pending=worker.handoff().then(()=>null,error=>error)
      await waitForLock(second,pid)
      const failure=await pending
      expectTimeout=false
      assert.equal(timedOut,1)
      assert.ok(failure instanceof CrmReadError && failure.reason==='unavailable')
      assert.deepEqual(await receipt(left),saved)
      await second.sql('rollback')
      assert.equal(await writer.growth(sales,lead),'allowed')
      assert.deepEqual(await view(),{text:draft.text,revision:draft.revision,handed:false,decision:'recommend'})
      assert.deepEqual(await receipt(left),saved)
    }
    if(reopen){
      step='final CRM read waits for a rolled-back stop'
      await second.sql('begin')
      assert.equal(await writer.record(another,0,{...evidence,stopped:true}),1)
      const pending=view().catch(()=>null)
      await waitForLock(second,pid)
      await second.sql('rollback')
      assert.deepEqual(await pending,{text:draft.text,revision:draft.revision,handed:false,decision:'recommend'})
      assert.deepEqual(await receipt(left),saved)
    }
    step=(reopen?'final CRM read':'handoff')+' waits for an independent stop on another enquiry'
    await second.sql('begin')
    assert.equal(await writer.record(another,0,{...evidence,stopped:true}),1)
    const releasing=(reopen?view():worker.handoff()).then(()=>null,error=>error)
    await waitForLock(second,pid)
    await second.sql('commit')
    const refused=await releasing
    assert.ok(refused instanceof CrmReadError && refused.reason==='permission')
    assert.deepEqual(await receipt(left),{...saved,held:true})

    if(reopen)assert.deepEqual(await history(),{...restricted,state:'hold'})
    step='regrant never revives the original approval'
    assert.equal(await writer.record(another,1,{...evidence,resume_reason:'合成の解除'}),2)
    assert.equal(await writer.growth(sales,lead),'unknown')
    assert.equal(await writer.record(lead,1,evidence),2)
    assert.equal(await writer.growth(sales,lead),'allowed')
    await assert.rejects(sample.worker(left).prepare(),/担当|停止|照合/)
    if(reopen){
      assert.deepEqual(await history(),{...restricted,state:'hold'})
      await assert.rejects(view(),/担当|停止|照合/)
    }
    await assert.rejects(worker.handoff())
    assert.deepEqual(await receipt(left),{...saved,held:true})
    assert.equal(await first.sql("select count(*) from bao_jobs.work"),'1')
  }finally{await Promise.all([first.close(),second.close()])}
}

const companyEvidence=()=>isolated((project,login)=>crmWithdrawal(project,'project',login),true)
const partnerEvidence=()=>isolated((project,login,admin,manager)=>
  crmWithdrawal(project,'referral',login,admin,manager),evidenceOnly?'both':true)
if(evidenceOnly){
  await companyEvidence()
  await partnerEvidence()
  console.log('PASS sales evidence / 2 local sales logins, independent review and director logins. Declared and projected annual amounts stay distinct. One synthetic fee through return, settlement and withdrawal. Documents rolled back. No payment or contact.')
}else if(!workflowOnly){
await isolated(crmWithdrawal)
console.log('PASS CRM save: transfer rollback, cross-company shared contact timeout and cross-enquiry stop commit, 3 verified waits. One completed draft, original verdict preserved, 0 handoffs even after regrant. Sandbox removed.')
await companyEvidence()
console.log('PASS CRM assignment / two reviewed projects. Transferred first held separately, second survived a rolled back stop and expired wait, both held after stop. Original verdicts preserved.')
await isolated(project=>crmWithdrawal(project,'reopen'))
console.log('PASS CRM reopen: waited for #9 stop rollback and commit. Saved brand verdict only, hidden on stop and regrant. No text or new approval. Sandbox removed.')
await partnerEvidence()
console.log('PASS CRM referral / local sales login, 2 assigned editions, cancelled first while reading, second preserved until stop. No commission or contact.')
await isolated(marketing)
await isolated(salesWithdrawal)
await isolated(stoppedBeforeAcknowledgement)
console.log('PASS isolated growth: marketing 5 verified waits including a rejected stale cost write, sales 1 withdrawal wait. Each used 2 backends, 1 reviewed draft, 2/5 units. Marketing resumed with one review on the next JST day. Synthetic budget 600 to 0 to 600 held the pending decision, 0 gave no proposal, only revision 3 allowed 300 after reconnect. Licence expiry and sales stop each persisted one withdrawal. Sales stop after committed review and before acknowledgement preserved the verdict, blocked current use and replay. All three sandboxes removed.')
await isolated((project,signIn)=>crmWithdrawal(project,'unassigned',signIn),true)
console.log('PASS CRM first draft / local sign out and sign in. Same task and company check on another backend, both held after transfer. No regeneration.')
await isolated(project=>crmWithdrawal(project,'duplicate'))
console.log('PASS CRM first draft / duplicate job detected. No action, content, completed job or regeneration.')
await isolated((project,seller,admin)=>crmWithdrawal(project,'desk',seller,admin),'both')
console.log('PASS CRM desk: 2 backends, synthetic assignment, two local staff logins and reviewer sign out, one claim, one generation, 2 units. Revoked assignment rolled back. Independent review, internal handoff and text-free reopen verified. Sandbox removed.')
await isolated(project=>crmWithdrawal(project,'lateDesk'))
console.log('PASS CRM desk: 3 real commits followed by synthetic late acknowledgements. No success or content in replies. Same receipt and next task on 2 backends from reservation through handoff, one generation, one verdict, 2 units. Sandbox removed.')
}
if(!evidenceOnly){
await isolated((project,seller,admin,manager)=>crmWithdrawal(project,'workflow',seller,admin,manager),'both')
// Use an independent live assignment for transfer. Resuming the stopped
// contact cannot restore the previous consent or its two private receipts.
if(salesAssigned)await isolated((project,seller,admin,manager)=>
  crmWithdrawal(project,'workflow',seller,admin,manager,true),'both')
console.log(recoveryOnly?'PASS assigned recovery / two backends, one consultation and one expired attempt. Stop and transfer closed old grants. Explicit referral pending after new login. No generation or reservation.':
  creativeHold?'PASS creative hold / original and revision, two expense records. One hold after lost acknowledgement. No adoption, publication or contact.':
  creativeRevision?'PASS creative revision / one CRM follow, next sales receipt queued only, revised copy independently adopted. Synthetic sale matched, actual cost and attribution unconfirmed, staged agreement rolled back. No publication or contact.':
  assignedOnly?'PASS assigned workflow / #9 independent assignment, #11 isolated sales and creative tickets, three logins, independent adoption after reply loss. Two lost sales replies, one follow, exact receipts after login. Stop and transfer independently hid both. Synthetic evidence only.':
  'PASS case workflow / logged-in consultation, admission, shared claim, review, re-login, sales handoff, next action and stop. No live AI or contact.')
}
