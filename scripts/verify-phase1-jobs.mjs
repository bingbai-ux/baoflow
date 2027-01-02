// Isolated integration test for the interface between #9 and #11. No job
// runner, provider, mail, key, or scheduler is installed by this test.
import assert from 'node:assert/strict'
import {randomUUID,createHash} from 'node:crypto'
import {realpathSync,readFileSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {docker} from './local-supabase-stack.mjs'
import {checkedTarget} from './local-supabase-target.cjs'

const candidate='39d6c8f22642e242a60c552f8d80a93da77378dc3d91963924af9f165db7e475'
export async function verifyJobs({env,workdir,staff,buyer,colleague,cases,report,ok,sql}){
  const {reminderCandidate}=await import('../src/lib/handoffs/timing.ts')
  const project=env.BAO_TEST_PROJECT
  assert.equal(checkedTarget(env).url,'http://127.0.0.1:56081')
  assert.match(project,/^bao-check-[a-f0-9]{12}$/)
  const db='supabase_db_'+project
  const guard=()=>{
    const owner=label=>docker('inspect','--format','{{index .Config.Labels "com.supabase.cli.'+label+'"}}',db)
    assert.equal(owner('project'),project)
    assert.equal(realpathSync(owner('workdir')),realpathSync(workdir))
    assert.equal(docker('port',db,'5432/tcp'),'127.0.0.1:56082')
    assert.equal(docker('network','inspect','--format','{{index .Labels "bao.synthetic"}}',project),project)
    return docker('inspect','--format','{{.Id}}',db)
  }
  const id=guard()
  assert.match(id,/^[0-9a-f]{64}$/)
  const source=readFileSync('scripts/perf/jobs/candidate.sql','utf8')
  assert.equal(createHash('sha256').update(source).digest('hex'),candidate,'Review a changed queue schema before running')
  assert.equal(sql("select to_regnamespace('bao_jobs') is null"),'t')
  sql('begin;\n'+source+'\ncommit;')
  assert.equal(sql("select relrowsecurity from pg_class where oid='bao_jobs.work'::regclass"),'t')
  for(const role of ['anon','authenticated']){
    assert.equal(sql(`select has_schema_privilege('${role}','bao_jobs','usage') or
      has_function_privilege('${role}','bao_jobs.claim()','execute') or
      has_table_privilege('${role}','bao_jobs.work','select') or
      has_table_privilege('${role}','bao_jobs.confirmations','select') or
      has_function_privilege('${role}','bao_jobs.confirm_delivery(bigint,uuid,uuid)','execute')`),'f')
  }
  const company=sql(`select client_id from profiles where id='${buyer.id}'`)
  const deal=cases.find(d=>d.client_id===company).id
  assert.notEqual(staff.id,colleague.id)
  assert.equal((await ok(colleague.client.from('deals').select('id').eq('id',deal).single())).id,deal)
  const apply=(client,request,command)=>client.rpc('phase1_handoff_apply',{p_deal_id:deal,p_request_id:request,p_input:command})
  const add=async()=>{
    const request=randomUUID()
    const command={kind:'add',subject:'deal',subjectId:deal,party:'client',ownerId:null,importance:'review',
      dueAt:new Date(Date.now()+86400000).toISOString(),dependsOn:null,action:'INTERNAL-TEST-'+request.slice(0,8)}
    assert.ok((await apply(buyer.client,request,command)).error)
    await ok(apply(staff.client,request,command))
    await ok(apply(staff.client,request,command))
    return request
  }
  const get=(task,viewer=buyer.id)=>JSON.parse(sql(`select json_build_object('task',bao_handoffs.assignment(t),
    'verified',exists(select from profiles p where p.role='client' and p.client_id=d.client_id and p.id='${viewer}')
      and t.client_id=d.client_id and n.client_id=d.client_id and d.archived_at is null,
    'notification',json_build_object('status',n.status,'confirmedAt',n.confirmed_at,'supersededAt',n.superseded_at))
    from bao_handoffs.tasks t join bao_handoffs.notices n on n.source_id=t.id and n.party=t.party and n.deal_id=t.deal_id
      join public.deals d on d.id=t.deal_id where t.id='${task}' and t.party='client' and t.deal_id='${deal}'`))
  let window=Date.parse(new Date(Date.now()+4*86400000).toISOString().slice(0,10)+'T10:00:00+09:00')
  while([0,6].includes(new Date(window).getUTCDay()))window+=86400000
  const eligible=(task,viewer,keys=new Set())=>{
    const row=get(task,viewer)
    return reminderCandidate(row.task,row.notification,{recipientVerified:row.verified,now:window,
      lastSentAt:window-2*3600000,policy:{opens:540,closes:1080,closures:[],warningMinutes:180,minGapMinutes:60},usedKeys:keys})
  }
  const mark=(task,status)=>sql(`update bao_handoffs.notices set status='${status}' where source_id='${task}' and party='client'`)
  // The same task can have several parties. One source is exactly one
  // notice (case, event and party), regardless of the staff member claiming it.
  const notice=task=>{
    const id=sql(`select id from bao_handoffs.notices where source_id='${task}' and deal_id='${deal}'
      and party='client' and client_id='${company}' and kind='task'`)
    assert.match(id,/^[0-9a-f-]{36}$/)
    return id
  }
  const enqueue=(kind,source,key=source,version=1,owner=staff.id)=>
    Number(sql(`select bao_jobs.enqueue('${owner}','${kind}','${key}','${source}',${version})`))
  const claim=()=>JSON.parse(sql("select coalesce((select row_to_json(w) from bao_jobs.claim() w),'null')"))
  const finish=(job,state)=>sql(`select bao_jobs.finish(${job.id},${job.attempts},'${state}',${state==='done'?"gen_random_uuid()":"null"})`)
  const task=await add()
  assert.equal(eligible(task),null)
  mark(task,'accepted') // synthetic prior acceptance only, no delivery or acknowledgement
  assert.equal(eligible(task,staff.id),null)
  const event=eligible(task)
  assert.equal(event.stage,'overdue')
  assert.equal(eligible(task,buyer.id,new Set([event.key])),null)
  const intent=notice(task)
  const job=enqueue('reminder',intent)
  assert.equal(enqueue('reminder',intent),job)
  assert.throws(()=>enqueue('reminder',intent,intent,2),/idempotency conflict/)
  assert.throws(()=>enqueue('reminder',intent,randomUUID(),1,colleague.id),/delivery already registered/)
  await ok(apply(staff.client,randomUUID(),{kind:'respond',taskId:task,evidence:'INTERNAL-SYNTHETIC-REPLY'}))
  const stale=claim()
  assert.equal(stale.source_id,intent)
  assert.equal(eligible(task),null)
  assert.equal(finish(stale,'failed'),'failed')
  const pending=await add()
  mark(pending,'accepted')
  assert.ok(eligible(pending))
  enqueue('reminder',notice(pending))
  const uncertain=claim()
  mark(pending,'unknown')
  assert.equal(uncertain.source_id,notice(pending))
  assert.equal(eligible(pending),null)
  assert.equal(finish(uncertain,'retry'),'review')
  assert.equal(claim(),null)
  report('queueGuards',{candidate:candidate.slice(0,12),browserRolesDenied:2,duplicateAcrossOwnersDenied:1,replayed:1,changedDenied:1,answeredStopped:1,unknownHeld:1,dispatched:0})

  const active=[]
  for(const kind of ['mail','reminder','catalog','draft']){
    const ref=kind==='reminder'?await add():randomUUID()
    if(kind==='reminder'){mark(ref,'accepted');assert.ok(eligible(ref))}
    enqueue(kind,kind==='reminder'?notice(ref):ref)
    const job=claim()
    assert.equal(job.kind,kind)
    active.push(job)
  }
  enqueue('draft',randomUUID())
  assert.equal(claim(),null)
  const states=()=>JSON.parse(sql("select json_object_agg(status,n) from (select status,count(*) n from bao_jobs.work group by status) a"))
  sql("update bao_jobs.work set lease_until=clock_timestamp()-interval '2 seconds' where status='running'")
  assert.deepEqual(states(),{failed:1,review:1,running:4,queued:1})
  // The ID is captured from the private network/label/port-checked fresh
  // instance, then matched again. Never restart a named shared service.
  assert.equal(guard(),id)
  const start=performance.now()
  docker('restart','--time','15',id)
  let ready=false
  for(let i=0;i<40;i++){
    try {
      if(docker('exec',id,'pg_isready','-U','postgres','-d','postgres').includes('accepting connections')){
        ready=true;break
      }
    } catch { /* Recovering locally; the strict deadline below still applies. */ }
    await delay(500)
  }
  assert.equal(ready,true,'Temporary Postgres did not return in time')
  assert.equal(guard(),id)
  const recoveryMs=Math.round(performance.now()-start)
  assert.deepEqual(states(),{failed:1,review:1,running:4,queued:1})
  const fresh=claim()
  assert.equal(fresh.kind,'draft')
  assert.equal(finish(fresh,'done'),'done')
  assert.deepEqual(states(),{failed:1,review:3,queued:2,done:1})
  assert.equal(claim(),null)
  sql("update bao_jobs.work set available_at=clock_timestamp() where status='queued'")
  const retried=[claim(),claim()]
  assert.deepEqual(retried.map(x=>x.kind).sort(),['catalog','draft'])
  for(const former of active)assert.throws(()=>finish(former,'done'),/lease expired/)
  for(const job of retried){
    assert.equal(job.attempts,2)
    assert.equal(finish(job,'done'),'done')
  }
  assert.deepEqual(states(),{failed:1,review:3,done:3})
  assert.equal(claim(),null)
  assert.equal(get(task).notification.status,'accepted')
  assert.equal(get(pending).notification.status,'unknown')
  const staleMail=active.find(item=>item.kind==='mail')
  const proof=randomUUID()
  const reconcile=(item,evidence)=>sql(`select bao_jobs.confirm_delivery(${item.id},'${colleague.id}',${evidence?"'"+evidence+"'":'null'})`)
  assert.throws(()=>reconcile(staleMail,null),/missing proof/)
  assert.equal(reconcile(staleMail,proof),'done')
  assert.equal(reconcile(staleMail,proof),'done')
  assert.throws(()=>reconcile(staleMail,randomUUID()),/not in review/)
  assert.throws(()=>reconcile(uncertain,proof),/duplicate key/)
  assert.equal(sql('select count(*) from bao_jobs.confirmations'),'1')
  assert.equal(sql('select waiting,active,expired,review,failed from bao_jobs.health()'),'0|0|0|2|1')
  assert.equal(claim(),null)
  assert.equal(get(pending).notification.status,'unknown')
  report('queueRecovery',{databaseRestartMs:recoveryMs,retained:7,concurrentLimit:4,recoveredInternal:2,expiredRejected:4,
    staleStopped:1,reviewBeforeProof:3,reviewAfterProof:2,independentReceipts:1,externalCalls:0})
}
