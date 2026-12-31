// Run separately. The queue SQL belongs to reviewed PR #11 and is NOT
// vendored, deployed or automatically added to the migration history.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { SalesFlow, jobFor, type SalesSource } from '../src/lib/growth/sales'
import { AgentExercise, type DraftLease } from '../src/lib/growth/engine'
import type { EvidenceState, Evidence } from '../src/lib/leads/evidence'
import type { GrowthDecision, StaffScope } from '../src/lib/contracts/work'
import { sales, lead, paperCup } from './fixtures/standard-cup'
import { id, reviewer, event, example, accepted, pilot, mockPlanner } from './fixtures/growth'

test('isolated #9 consent and #11 queue → retry before work → one draft → reviewed → suppression',async()=>{
  const sql=execFileSync('git',['show','e101c8297b90c0f60157662c3f9fb981ac2296c7:scripts/perf/jobs/candidate.sql'])
  assert.equal(createHash('sha256').update(sql).digest('hex'),'39d6c8f22642e242a60c552f8d80a93da77378dc3d91963924af9f165db7e475')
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
    await db.exec(sql.toString('utf8'))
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
    const save=(revision:number,data:Evidence)=>staff(sales,()=>one<number>(
      'select phase1_save_lead_evidence($1,$2,$3,$4,$5,$6,$7) as value',
      [lead.leadId,lead.clientId,sales.actorId,id(901+revision),1,revision,data]))
    const record={...example.evidence,acquired_on:'2020-01-01',contact_tag:(await evidence()).contacts[0].tag}
    const started={...event,occurredAt:new Date(Date.now()-5000).toISOString()}
    const request=jobFor(started,sales)
    const source:SalesSource={
      now:Date.now,
      async current(){
        const state=await evidence()
        return {record:{...example,evidence:state.history[0].data,evidenceVersion:state.revision},product:paperCup}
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
    assert.equal(await finish(2,'done',draft.requestId),'done')
    assert.equal((await flow.prepare(started,sales)).text,draft.text)
    assert.equal(engine.history.length,1)
    await flow.review(reviewer,draft.requestId,accepted)
    assert.deepEqual(await flow.handoff(sales,draft.requestId),lead)
    await save(1,{...record,stopped:true})
    assert.equal(await source.growth(sales,lead),'stopped')
    await assert.rejects(flow.handoff(sales,draft.requestId),/保留/)
    assert.equal(await one<number>("select count(*)::int as value from bao_jobs.work where kind<>'draft'"),0)
  } finally { await db.close() }
})
