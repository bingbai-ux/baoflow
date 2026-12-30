import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { imageFormat, filePreview } from '../src/lib/process/file-preview'

test('preview only verified passive raster; leave the original URL untouched',()=>{
  const url='/api/case-files/'+uuid()
  assert.equal(filePreview(url),url+'?preview=1')
  assert.equal(filePreview('https://example.test/old.jpg'),'https://example.test/old.jpg')
  for(const input of ['<svg onload="x"/>','<html>test case</html>','PNG','%PDF-1.7 FAKE'])assert.equal(imageFormat(Buffer.from(input)),null)
  assert.equal(imageFormat(Buffer.from('89504e470d0a1a0a0000000d494844520000000100000001','hex')),'image/png')
})

test('staff files · ownership, no public reads, loss recovery, cancellation, frozen evidence and stale versions',async()=>{
  const db=new PGlite(),sales=uuid(),staff=uuid(),buyer=uuid(),deal=uuid(),client=uuid(),other=uuid()
  const user=(id:string)=>db.exec(`reset role;set test.uid='${id}';set role authenticated`)
  const setup=(q:string)=>db.exec('reset role;'+q)
  const row=async(q:string,args:unknown[]=[])=> (await db.query<{x:any}>('select '+q+' x',args)).rows[0].x
  const migration=await readFile('supabase/migrations/20261230105000_phase1_staff_files.sql','utf8')
  try {
    await db.exec(`
      create schema bao_files;
      create role anon;create role authenticated;create schema auth;create schema storage;
      create function auth.uid() returns uuid language sql stable as $fn$select current_setting('test.uid',true)::uuid$fn$;
      create function public.is_staff() returns boolean language sql stable security definer as $fn$
        select auth.uid() in ('${sales}','${staff}')$fn$;
      create function bao_files.incoming_file(uuid) returns jsonb language sql as $fn$select null::jsonb$fn$;
      create table profiles(id uuid primary key);insert into profiles values ('${sales}'),('${staff}'),('${buyer}');
      create table deals(id uuid primary key,client_id uuid,archived_at timestamptz);
      insert into deals values ('${deal}','${client}',null);
      create table deal_design_files(id uuid primary key,deal_id uuid,file_url text,storage_path text,file_name text,
        file_type text,file_extension text,file_size_bytes bigint,version_number int,category text,comment text,
        uploaded_by_user_id uuid,thumbnail_generated boolean,is_final boolean default false);
      create table deal_intakes(deal_id uuid,production_started_at timestamptz,template_received_at timestamptz,artwork_received_at timestamptz);
      create table deal_productions(deal_id uuid,started_on date);
      create table sample_rounds(deal_id uuid,round int,result text,completed_at timestamptz);
      create table deal_shipments(deal_id uuid,shipped_on date,completion_received_at timestamptz,packed_at timestamptz);
      create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
      create table storage.objects(id uuid primary key default gen_random_uuid(),version text default gen_random_uuid()::text,
        bucket_id text,name text,metadata jsonb,user_metadata jsonb,owner_id text,updated_at timestamptz default now());
      alter table storage.objects enable row level security;
      alter table deal_design_files enable row level security;
      grant usage on schema storage,auth to anon,authenticated;
      grant all on storage.objects to anon,authenticated;
      grant select,insert,update,delete on deal_design_files to authenticated;
      create policy old_permissive on storage.objects for all to anon,authenticated using(true) with check(true);
      create policy old_staff on deal_design_files for all to authenticated using(is_staff()) with check(is_staff());
    `)
    await db.exec(migration)
    const request=uuid(),digest='d'.repeat(64)
    const attrs={size:10,name:'原稿.ai',type:'',digest,category:'intake_artwork',extension:'ai',comment:null}
    const plan=(changes={},id=request)=>row('public.phase1_plan_staff_file($1,$2,$3)',[deal,id,JSON.stringify({...attrs,...changes})])
    await user(buyer)
    await assert.rejects(plan(),/STAFF_FILE_DENIED/)
    await user(sales)
    await assert.rejects(plan({name:'../a'}),/STAFF_FILE_INPUT/)
    await assert.rejects(plan({category:'mail_in'}),/STAFF_FILE_LOCKED/)
    const slot=await plan()
    assert.equal(slot.stamp,null)
    assert.equal(slot.path,deal+'/work/'+slot.id)
    assert.deepEqual(await plan(),slot)
    await assert.rejects(plan({digest:'b'.repeat(64)}),/STAFF_FILE_CHANGED/)
    const upload=(path=slot.path)=>db.query(`insert into storage.objects(bucket_id,name,metadata,user_metadata,owner_id)
     values('bao-work-files',$1,'{"size":10,"mimetype":"application/octet-stream"}',$2,auth.uid()::text)`,[path,JSON.stringify({sha256:digest})])
    const count=()=>row('(select count(*)::int from storage.objects)')
    const read=()=>row('public.phase1_case_file($1)',[slot.id])
    await assert.rejects(upload(deal+'/work/'+uuid()),/row-level security/)
    await user(staff)
    await assert.rejects(upload(),/row-level security/)
    await assert.rejects(plan(),/STAFF_FILE_CHANGED/)
    await user(sales)
    await upload()
    const stamp=(await plan()).stamp
    assert.ok(stamp.object&&stamp.generation)
    const finish=(version:number|null=null,sha=digest,mark=stamp)=>row('public.phase1_commit_staff_file($1,$2,$3,$4)',
      [slot.id,sha,JSON.stringify(mark),version])
    const withdraw=(version:number)=>row('public.phase1_withdraw_staff_file($1,$2)',[slot.id,version])
    const recover=(v:number)=>row('public.phase1_begin_file_restore($1,$2,$3)',[deal,slot.id,v])
    await user(staff)
    assert.equal(await count(),0)
    await assert.rejects(finish(),/STAFF_FILE_DENIED/)
    await user(sales)
    await assert.rejects(finish(null,'c'.repeat(64)),/STAFF_FILE_CHANGED/)
    await assert.rejects(finish(null,digest,{...stamp,generation:'stale'}),/STAFF_FILE_CHANGED/)
    assert.equal(await read(),null)
    const saved=await finish()
    assert.deepEqual(await finish(),saved)
    assert.equal(saved.version_number,1)
    assert.equal(saved.file_url,'/api/case-files/'+slot.id)
    assert.equal((await read()).valid,true)
    await user(buyer)
    assert.equal(await read(),null)
    assert.equal(await count(),0)
    await assert.rejects(withdraw(1),/STAFF_FILE_DENIED/)
    await assert.rejects(row('public.phase1_withdrawn_staff_files($1)',[deal]),/STAFF_FILE_DENIED/)
    await db.exec('reset role; set role anon')
    assert.equal(await count(),0)
    await user(staff)
    assert.equal(await count(),1)
    assert.equal((await db.query('delete from storage.objects returning id')).rows.length,0)
    assert.equal((await db.query('delete from deal_design_files returning id')).rows.length,0)
    await assert.rejects(db.exec("update deal_design_files set category='other'"),/STAFF_FILE_LOCKED/)
    await assert.rejects(db.exec("update deal_design_files set file_url='fake'"),/STAFF_FILE_LOCKED/)
    assert.equal(await withdraw(1),true)
    assert.equal(await withdraw(1),true)
    assert.equal(await read(),null)
    assert.equal(await count(),0)
    await assert.rejects(finish(1),/STAFF_FILE_DENIED/)
    assert.equal((await recover(1)).path,slot.path)
    assert.equal(await count(),1)
    await user(sales)
    assert.equal(await count(),0)
    await user(staff)
    assert.equal((await finish(1)).version_number,2)
    await assert.rejects(withdraw(1),/STAFF_FILE_CHANGED/)
    await setup(`insert into deal_intakes(deal_id,artwork_received_at) values('${deal}',now())`)
    await user(sales)
    await assert.rejects(withdraw(2),/STAFF_FILE_LOCKED/)
    await assert.rejects(plan({},uuid()),/STAFF_FILE_LOCKED/)
    await setup(`update deals set client_id='${other}'`)
    await user(sales)
    assert.equal(await read(),null)
    assert.equal(await count(),0)
    await setup(`update deals set client_id='${client}';update storage.objects set version='replaced'`)
    await user(sales)
    assert.equal((await read()).valid,false)
    assert.equal(await count(),0)
    await assert.rejects(plan(),/STAFF_FILE_CHANGED/)
    await setup('select 1')
    assert.equal(await row('(select count(*)::int from bao_files.staff_file_events)'),3)
  } finally {await db.close()}
})
