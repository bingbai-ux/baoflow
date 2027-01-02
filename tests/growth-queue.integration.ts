// Run separately. The queue SQL belongs to reviewed PR #11 and is NOT
// vendored, deployed or automatically added to the migration history.
import { test } from 'node:test'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setupArchive, archiveFor, currentEvent, currentRecord, isolatedJob, claimDraft, exerciseConnection } from './fixtures/growth-archive'
import { PGlite } from '@electric-sql/pglite'
import { stableRecord, type Assessment } from '../src/lib/growth/archive'
import { adviseCurrentGrowth } from '../src/lib/growth/director'
import { dateInJapan } from '../src/lib/leads/lead'
import { SalesFlow, jobFor, type SalesSource, type DraftInput } from '../src/lib/growth/sales'
import { AgentExercise, type DraftLease, type ExerciseModel } from '../src/lib/growth/engine'
import type { EvidenceState, Evidence } from '../src/lib/leads/evidence'
import type { GrowthDecision, StaffScope } from '../src/lib/contracts/work'
import { sales, lead, paperCup } from './fixtures/standard-cup'
import { id, reviewer, event, example, accepted, pilot, mockPlanner, alternateIdentity,
  campaignCosts, conditions, correctedFactsOn, director } from './fixtures/growth'

test('isolated #9 consent and #11 queue → retry before work → one draft → reviewed → suppression',async()=>{
  const db=new PGlite()
  try {
    await db.exec(`create role anon; create role authenticated; create schema auth;
      create function auth.uid() returns uuid language sql stable as $$select current_setting('test.actor')::uuid$$;
      create table profiles(id uuid primary key,role text,display_name text);
      insert into profiles values ('${sales.actorId}','sales','模擬営業'),('${reviewer.actorId}','admin','模擬審査');
      create function public.is_staff() returns boolean language sql stable security definer set search_path=public as $$
        select exists(select from public.profiles where id=auth.uid() and role in ('admin','sales')) $$;
      create table sales_leads(id uuid primary key,client_id uuid,version integer,lost_reason text);
      insert into sales_leads values ('${lead.leadId}','${lead.clientId}',1,null);
      create table client_contacts(id uuid primary key,client_id uuid,name text,email text,phone text,is_primary boolean);
      insert into client_contacts values ('${lead.contactId}','${lead.clientId}','模擬連絡先','example@example.test',null,true);
      create table brands(id uuid primary key,client_id uuid,name text);
      create table client_addresses(id uuid primary key,client_id uuid,label text);`)
    await db.exec(await readFile(new URL('../supabase/migrations/20261231090000_phase1_lead_evidence.sql',import.meta.url),'utf8'))
    await setupArchive(db,pilot)
    async function one<T>(sql:string,params:unknown[]=[]) {
      const reply=await db.query<{value:T}>(sql,params)
      assert.equal(reply.rows.length,1)
      return reply.rows[0].value
    }
    async function staff<T>(who:StaffScope,run:()=>Promise<T>) {
      assert.ok([sales.actorId,reviewer.actorId].includes(who.actorId))
      await db.exec(`set test.actor='${who.actorId}';set role authenticated`)
      try {return await run()} finally {await db.exec('reset role')}
    }
    const evidence=()=>staff(sales,()=>one<EvidenceState>(
      'select phase1_lead_evidence($1,$2,null,null) as value',[lead.leadId,lead.clientId]))
    let evidenceRevision=0
    const save=async(revision:number,data:Evidence)=>{
      evidenceRevision=await staff(sales,()=>one<number>(
        'select phase1_save_lead_evidence($1,$2,$3,$4,$5,$6,$7) as value',
        [lead.leadId,lead.clientId,sales.actorId,id(901+revision),1,revision,data]))
      return evidenceRevision
    }
    const record={...example.evidence,acquired_on:'2020-01-01',contact_tag:(await evidence()).contacts[0].tag}
    const started={...event,occurredAt:new Date(Date.now()-5000).toISOString()}
    const request=jobFor(started,sales)
    const guide={...example.guide,validUntil:new Date(Date.now()+86400000).toISOString()}
    const source:SalesSource={
      now:Date.now, archive:archiveFor(db),
      authorizationStamp:()=>String(evidenceRevision),
      async current(){
        const state=await evidence()
        return {record:{...example,guide,evidence:state.history[0].data,evidenceVersion:state.revision},product:paperCup}
      },
      growth:(actor,ref)=>staff(actor,()=>one<GrowthDecision>('select phase1_lead_growth($1,$2,$3) as value',
        [ref.leadId,ref.clientId,ref.contactId])),
      lookup:r=>one<DraftLease>(`select to_jsonb(w) as value from bao_jobs.work w
        where owner_id=$1 and request_id=$2 and kind=$3`,[r.owner_id,r.request_id,r.kind]),
    }
    assert.equal(await source.growth(sales,lead),'unknown')
    await save(0,record)
    assert.equal(await source.growth(sales,lead),'allowed')
    await assert.rejects(staff(sales,()=>db.query('select * from bao_jobs.work')),/permission denied/)
    await assert.rejects(staff(sales,()=>db.query('select * from test_growth.drafts')),/permission denied/)
    const enqueue=(rev=1)=>one<string>('select bao_jobs.enqueue($1,$2,$3,$4,$5) as value',
      [request.owner_id,request.kind,request.request_id,request.source_id,rev])
    const key=await enqueue()
    assert.equal(key,await enqueue())
    await assert.rejects(enqueue(2),/idempotency conflict/)
    const claim=()=>one<number>('select attempts as value from bao_jobs.claim()')
    const finish=(attempt:number,state:string,result:string|null)=>one<string>(
      'select bao_jobs.finish($1,$2,$3,$4) as value',[key,attempt,state,result])
    assert.equal(await claim(),1)
    assert.equal(await finish(1,'retry',null),'queued')
    // Advance the one in-memory test fixture to its next eligible time.
    await db.query("update bao_jobs.work set available_at=clock_timestamp() where id=$1 and status='queued'",[key])
    assert.equal(await claim(),2)
    await assert.rejects(finish(1,'done',id(950)),/lease expired/)
    const engine=new AgentExercise(pilot)
    const flow=new SalesFlow(engine,source,mockPlanner)
    const draft=await flow.prepare(started,sales)
    assert.equal(engine.history[0].attempt,2)
    assert.equal((await source.lookup(request))?.status,'done')
    assert.equal((await flow.prepare(started,sales)).text,draft.text)
    assert.equal(engine.history.length,1)
    await flow.review(reviewer,draft.requestId,accepted)
    assert.deepEqual(await flow.handoff(sales,draft.requestId),lead)
    const reload=new SalesFlow(new AgentExercise(pilot),source,mockPlanner)
    assert.deepEqual(await reload.prepare(started,sales),draft)
    assert.deepEqual(await reload.handoff(sales,draft.requestId),lead)
    await save(1,{...record,stopped:true})
    assert.equal(await source.growth(sales,lead),'stopped')
    await assert.rejects(flow.handoff(sales,draft.requestId),/保留/)
    await assert.rejects(reload.prepare(started,sales),/保留/)
    assert.equal(await one<number>("select count(*)::int as value from bao_jobs.work where kind<>'draft'"),0)
  } finally { await db.close() }
})

test('marketing | two contenders, durable budget and review, restart, lost acknowledgement, no duplicate calls',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bao-growth-'))
  let db=new PGlite(join(dir,'isolated'))
  const record=currentRecord(),started=currentEvent()
  let calls=0
  const model:ExerciseModel<DraftInput>={...mockPlanner,async generate(input,signal){
    calls++
    return mockPlanner.generate(input,signal)
  }}
  try{
    await setupArchive(db,pilot)
    await claimDraft(db,started)
    const attempts=await Promise.allSettled([1,2].map(()=>isolatedJob(db,record,model).flow.prepare(started,sales)))
    assert.ok(attempts.some(r=>r.status==='fulfilled'))
    assert.equal(calls,1)
    const resumed=isolatedJob(db,record,model).flow
    await resumed.prepare(started,sales)
    const verdicts=await Promise.allSettled([1,2].map(()=>resumed.review(reviewer,started.eventId,{...accepted,decision:'revise'})))
    assert.equal(verdicts.filter(r=>r.status==='fulfilled').length,1)

    await db.close()
    db=new PGlite(join(dir,'isolated'))
    const revived=isolatedJob(db,record,model)
    assert.equal((await revived.flow.prepare(started,sales)).revision,1)
    assert.equal(revived.flow.reviews[0].decision,'revise')
    assert.equal(calls,1)
    const duplicate={...started,eventId:id(1900)}
    await claimDraft(db,duplicate)
    await assert.rejects(isolatedJob(db,record,model).flow.prepare(duplicate,sales),/unique constraint/)
    assert.equal(calls,1)
    const next={...started,eventId:id(1901),revision:2,lead:{...started.lead,version:2}}
    record.ref=next.lead
    await claimDraft(db,next)
    const complete=revived.source.archive!.finish
    revived.source.archive!.finish=async(...args)=>{await complete(...args);throw Error('完了応答の喪失')}
    await assert.rejects(revived.flow.prepare(next,sales),/応答/)
    assert.equal(calls,2)
    await db.close()
    db=new PGlite(join(dir,'isolated'))
    const recovered=isolatedJob(db,record,model)
    const saved=await recovered.flow.prepare(next,sales)
    assert.equal(saved.revision,2)
    await assert.rejects(recovered.flow.review(reviewer,next.eventId,{...accepted,decision:'revise'}),/修正上限/)
    await recovered.flow.review(reviewer,next.eventId,accepted)
    assert.deepEqual(await recovered.flow.handoff(sales,next.eventId),next.lead)
    const other={...started,eventId:id(1902),sourceId:id(1903),
      lead:{...lead,leadId:id(1903),clientId:id(1904),contactId:id(1905)}}
    const otherRecord={...record,ref:other.lead,evidence:{...record.evidence,contact_id:other.lead.contactId,
      contact_tag:'e'.repeat(64)},identity:alternateIdentity(other.lead.clientId)}
    await claimDraft(db,other)
    await assert.rejects(isolatedJob(db,otherRecord,model).flow.prepare(other,sales),/上限/)
    assert.equal(calls,2)
    assert.deepEqual((await db.query('select count(*)::int as total,sum(units)::int as used from test_growth.drafts')).rows,
      [{total:2,used:4}])
    await db.exec('update test_growth.limits set stopped=true')
    await assert.rejects(recovered.flow.handoff(sales,next.eventId),/停止/)
  }finally{
    if(!db.closed)await db.close()
    await rm(dir,{recursive:true,force:true})
  }
})

test('a lost reservation response or model result never frees spend or authorizes a queue retry',async()=>{
  for(const interruption of ['reserved','unknown','overcharge']){
    const dir=await mkdtemp(join(tmpdir(),'bao-growth-'))
    let db=new PGlite(join(dir,'isolated'))
    const record=currentRecord(),started=currentEvent()
    let calls=0
    const model:ExerciseModel<DraftInput>={...mockPlanner,async generate(){
      calls++
      if(interruption==='overcharge')return {units:pilot.unitsPerCall+1,output:{topic:'CREATE'}}
      throw Error('応答不明')
    }}
    try{
      await setupArchive(db,pilot)
      await claimDraft(db,started)
      const worker=isolatedJob(db,record,model)
      if(interruption==='reserved'){
        const reserve=worker.source.archive!.reserve
        worker.source.archive!.reserve=async entry=>{await reserve(entry);throw Error('予約応答の喪失')}
      }
      await assert.rejects(worker.flow.prepare(started,sales),/応答|不明/)
      if(interruption==='reserved'){
        await db.exec("update bao_jobs.work set lease_until=clock_timestamp()-interval '1 second'")
        await db.exec('select * from bao_jobs.claim()')
        await db.exec("update bao_jobs.work set available_at=clock_timestamp() where status='queued'")
        assert.equal((await db.query<{attempts:number}>('select attempts from bao_jobs.claim()')).rows[0].attempts,2)
      }else{
        assert.equal((await db.query<{status:string}>('select status from bao_jobs.work')).rows[0].status,'review')
      }
      await db.close()
      db=new PGlite(join(dir,'isolated'))
      await assert.rejects(isolatedJob(db,record,model).flow.prepare(started,sales),/不明|停止/)
      assert.equal(calls,interruption==='reserved'?0:1)
      assert.deepEqual((await db.query('select units,state from test_growth.drafts')).rows,
        [{units:4,state:interruption==='reserved'?'reserved':'hold'}])
    }finally{
      if(!db.closed)await db.close()
      await rm(dir,{recursive:true,force:true})
    }
  }
})

test('durable preauthorization checks remaining units across workers and rejects a changed policy',async()=>{
  const db=new PGlite()
  const record=currentRecord(),started=currentEvent()
  const limits={...pilot,maxUnits:5}
  const other={...started,eventId:id(1950),sourceId:id(1951),lead:{...lead,leadId:id(1951),clientId:id(1952),contactId:id(1953)}}
  const otherRecord={...record,ref:other.lead,evidence:{...record.evidence,contact_id:other.lead.contactId,
    contact_tag:'f'.repeat(64)},identity:alternateIdentity(other.lead.clientId)}
  try{
    await setupArchive(db,limits)
    await claimDraft(db,started)
    await claimDraft(db,other)
    const attempts=await Promise.allSettled([
      isolatedJob(db,record,mockPlanner,limits).flow.prepare(started,sales),
      isolatedJob(db,otherRecord,mockPlanner,limits).flow.prepare(other,sales),
    ])
    assert.equal(attempts.filter(row=>row.status==='fulfilled').length,1)
    assert.match(attempts.find(row=>row.status==='rejected')!.reason.message,/上限/)
    await assert.rejects(isolatedJob(db,record,mockPlanner,pilot).flow.prepare(started,sales),/設定版/)
    assert.deepEqual((await db.query('select units,state from test_growth.drafts')).rows,[{units:2,state:'received'}])
  }finally{await db.close()}
})

test('changing the configured model or the persisted decision invalidates both live and reopened handoffs',async()=>{
  const db=new PGlite()
  const record=currentRecord(),started=currentEvent()
  try{
    await setupArchive(db,pilot)
    await claimDraft(db,started)
    const {flow}=isolatedJob(db,record,mockPlanner)
    await flow.prepare(started,sales)
    await flow.review(reviewer,started.eventId,accepted)
    assert.deepEqual(await flow.handoff(sales,started.eventId),started.lead)
    const replacement={...pilot,model:'mock-replaced',prompt:'changed',evaluation:'other'}
    await db.query('update test_growth.limits set policy=$1',[replacement])
    await assert.rejects(isolatedJob(db,record,{...mockPlanner,version:replacement.model},replacement).flow.prepare(started,sales),/異なる受付/)
    await db.query('update test_growth.limits set policy=$1',[pilot])
    await db.exec("update test_growth.drafts set assessment=jsonb_set(assessment,'{checks,rights}','false')")
    await assert.rejects(flow.handoff(sales,started.eventId),/異なる受付/)
    await assert.rejects(isolatedJob(db,record,mockPlanner).flow.prepare(started,sales),/異なる受付/)
  }finally{await db.close()}
})

test('再起動後も同意失効、原稿の差し替え、予約済み利用量の減額で配布・追加実行を停止する',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'bao-growth-'))
  let db=new PGlite(join(dir,'isolated'))
  const started=currentEvent(),record=currentRecord()
  let calls=0
  const model:ExerciseModel<DraftInput>={...mockPlanner,async generate(input,signal){
    calls++
    return mockPlanner.generate(input,signal)
  }}
  try{
    await setupArchive(db,pilot)
    await claimDraft(db,started)
    const original=isolatedJob(db,record,model)
    const draft=await original.flow.prepare(started,sales)
    await original.flow.review(reviewer,started.eventId,accepted)
    await db.close()
    db=new PGlite(join(dir,'isolated'))
    const restart=()=>isolatedJob(db,record,model).flow.prepare(started,sales)
    assert.deepEqual(await restart(),draft)
    const active=isolatedJob(db,record,model)
    await active.flow.prepare(started,sales)
    await db.exec("update test_growth.drafts set draft=jsonb_set(draft,'{text}',to_jsonb('差し替え'::text))")
    await assert.rejects(active.flow.handoff(sales,started.eventId),/原稿または利用量/)
    await assert.rejects(restart(),/原稿または利用量/)
    await db.query('update test_growth.drafts set draft=$1',[draft])
    assert.deepEqual(await restart(),draft)
    await db.query('update test_growth.drafts set client=$1',[id(2949)])
    await assert.rejects(restart(),/原稿または利用量/)
    await db.query('update test_growth.drafts set client=$1',[record.ref.clientId])
    await db.exec('update test_growth.drafts set units=0')
    await assert.rejects(restart(),/原稿または利用量/)
    const other={...started,eventId:id(1987)}
    await claimDraft(db,other)
    await assert.rejects(isolatedJob(db,record,model).flow.prepare(other,sales),/原稿または利用量/)
    await db.exec('update test_growth.drafts set units=2')
    await assert.rejects(isolatedJob(db,{...record,approvedUse:false},model).flow.prepare(started,sales),/保留/)
    await assert.rejects(isolatedJob(db,{...record,evidence:{...record.evidence,consent:'denied'}},model)
      .flow.prepare(started,sales),/保留/)
    active.source.growth=async()=> 'stopped'
    await assert.rejects(active.flow.handoff(sales,started.eventId),/保留/)
    active.source.growth=async()=> 'allowed'
    await assert.rejects(active.flow.handoff(sales,started.eventId),/保留/)
    await db.close()
    db=new PGlite(join(dir,'isolated'))
    await assert.rejects(restart(),/停止中/)
    assert.equal((await db.query('select request from test_growth.withdrawals')).rows.length,1)
    assert.equal(calls,1)
  }finally{
    if(!db.closed)await db.close()
    await rm(dir,{recursive:true,force:true})
  }
})

test('前回と今回の審査を原本と照合。担当・判定・番号・審査内容の差し替えで修正と再開を止める',async()=>{
  const db=new PGlite()
  const record=currentRecord(),started=currentEvent()
  const next={...started,eventId:id(1911),lead:{...started.lead,version:2},revision:2}
  const open=()=>isolatedJob(db,record,mockPlanner)
  const change=async(request:string,verdict:Assessment|null)=>{
    // Even a replacement with a matching local checksum is not an original.
    const hash=verdict && createHash('sha256').update(stableRecord(verdict)).digest('hex')
    await db.query('update test_growth.drafts set assessment=$1,assessment_hash=$2 where request=$3',[verdict,hash,request])
  }
  try{
    await setupArchive(db,pilot)
    await claimDraft(db,started)
    const {flow,source}=open()
    await flow.prepare(started,sales)
    const prior=await flow.review(reviewer,started.eventId,{...accepted,decision:'revise'})
    record.ref=next.lead
    await claimDraft(db,next)
    await change(started.eventId,{...prior,note:'別の修正理由'})
    await assert.rejects(flow.prepare(next,sales),/修正前/)
    await change(started.eventId,prior)
    await flow.prepare(next,sales)
    const latest=await flow.review(reviewer,next.eventId,accepted)
    source.now=()=>latest.at
    const costs=campaignCosts(correctedFactsOn(dateInJapan(new Date(latest.at))),
      {...conditions,comparison:{evidence:'合成の比較',trialGrossJpy:700,baselineGrossJpy:100}})
    const advise=()=>adviseCurrentGrowth(director,flow,sales,next.eventId,costs)
    const restart=async()=>{
      const resumed=open()
      await resumed.flow.prepare(next,sales)
      return resumed.flow.handoff(sales,next.eventId)
    }
    assert.deepEqual(await restart(),next.lead)
    assert.equal((await advise()).proposalJpy,300)
    const archive=source.archive!
    const read=archive.read
    for(const replacement of [null,{...prior,decision:'hold' as const},{...prior,requestId:id(820)},
      {...prior,reviewerId:id(821)},{...prior,note:'差し替え'},{...prior,at:prior.at+1}]){
      archive.read=async b=>{
        const row=await read(b)
        return row && {...row,prior:replacement}
      }
      await assert.rejects(flow.handoff(sales,next.eventId),/審査の最新/)
      archive.read=read
      await change(started.eventId,replacement)
      await assert.rejects(flow.handoff(sales,next.eventId),/異なる受付/)
      await assert.rejects(restart(),/異なる受付/)
      await assert.rejects(advise(),/異なる受付/)
      await change(started.eventId,prior)
    }
    await change(next.eventId,{...latest,note:'承認理由を変更'})
    await assert.rejects(flow.handoff(sales,next.eventId),/異なる受付/)
    await assert.rejects(restart(),/異なる受付/)
    await change(next.eventId,latest)
    assert.equal((await advise()).proposalJpy,300)
    await db.query('insert into test_growth.withdrawals(request) values($1)',[started.eventId])
    await assert.rejects(flow.handoff(sales,next.eventId),/停止中/)
    await assert.rejects(restart(),/停止中/)
    await assert.rejects(advise(),/停止中/)
    assert.deepEqual((await db.query('select count(*)::int as total,sum(units)::int as used from test_growth.drafts')).rows,
      [{total:2,used:4}])
  }finally{await db.close()}
})

test('再起動後に初めて読んだ許可版の更新は記録し、元の版を返す読取先でも再利用しない',async()=>{
  const db=new PGlite()
  const record=currentRecord(),started=currentEvent()
  try{
    await setupArchive(db,pilot)
    await claimDraft(db,started)
    const {flow}=isolatedJob(db,record,mockPlanner)
    await flow.prepare(started,sales)
    await flow.review(reviewer,started.eventId,accepted)
    const updated=isolatedJob(db,{...record,authorizationRevision:3},mockPlanner)
    await assert.rejects(updated.flow.prepare(started,sales),/再審査/)
    await assert.rejects(flow.handoff(sales,started.eventId),/停止中/)
    await assert.rejects(isolatedJob(db,record,mockPlanner).flow.prepare(started,sales),/停止中/)
  }finally{await db.close()}
})

test('審査読取後に同じ保存先で別担当が撤回したら集客の引渡しをその場で止め、再開も拒む',async()=>{
  const db=new PGlite()
  const record=currentRecord(),started=currentEvent()
  try{
    await setupArchive(db,pilot)
    await claimDraft(db,started)
    const {flow,source}=isolatedJob(db,record,mockPlanner)
    await flow.prepare(started,sales)
    await flow.review(reviewer,started.eventId,accepted)
    assert.deepEqual(await flow.handoff(sales,started.eventId),started.lead)
    const other=isolatedJob(db,record,mockPlanner)
    const archive=source.archive!
    const read=archive.read,current=source.current
    let pending=false
    archive.read=async binding=>{
      const row=await read(binding)
      pending=true
      return row
    }
    source.current=async()=>{
      if(pending){
        pending=false
        other.source.growth=async()=> 'stopped'
        await assert.rejects(other.flow.prepare(started,sales),/保留/)
      }
      return current()
    }
    await assert.rejects(flow.handoff(sales,started.eventId),/停止中/)
    await assert.rejects(isolatedJob(db,record,mockPlanner).flow.prepare(started,sales),/停止中/)
    assert.deepEqual((await db.query('select request from test_growth.withdrawals')).rows,[{request:started.eventId}])
  }finally{await db.close()}
})

test('専用PostgreSQL試験と同じクエリを単一接続でも照合し、再開・審査・未確定の利用枠を検証する',async()=>{
  const db=new PGlite()
  const run=async(sql:string)=>{
    const results=await db.exec(sql)
    const row=results[0]?.rows[0] as {result?:string}|undefined
    return row?.result??''
  }
  const tx=exerciseConnection(run)
  const record=currentRecord(),started=currentEvent(),limits={...pilot,maxUnits:5}
  try{
    await setupArchive(tx,limits)
    await claimDraft(tx,started)
    const worker=isolatedJob(tx,record,mockPlanner,limits)
    const draft=await worker.flow.prepare(started,sales)
    const result={...accepted,note:"合成の担当者 'A' が確認"}
    await worker.flow.review(reviewer,started.eventId,result)
    const other=isolatedJob(exerciseConnection(run),record,mockPlanner,limits)
    assert.deepEqual(await other.flow.prepare(started,sales),draft)
    assert.equal(other.flow.reviews[0].note,result.note)
    assert.deepEqual(await other.flow.handoff(sales,started.eventId),started.lead)
    const another={...started,eventId:id(2999)}
    await claimDraft(tx,another)
    await assert.rejects(isolatedJob(tx,record,mockPlanner,limits).flow.prepare(another,sales),/上限/)
    assert.deepEqual((await tx.query('select state,units from test_growth.drafts')).rows,[{state:'received',units:2}])
    await assert.rejects(tx.query('select $1 as test',['invalid\nvalue']),/固定値/)
  }finally{await db.close()}
})
