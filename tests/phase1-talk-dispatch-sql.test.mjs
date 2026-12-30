import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {randomUUID as uuid} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'

test('staff mail claim rechecks the active case, destination and version. Only a provider callback commits message and history together',async()=>{
  const db=new PGlite()
  const [actor,boss,other,customer,deal,contact,factory]=Array.from({length:7},uuid)
  try{
    await db.exec(`
      create role anon; create role authenticated; create role service_role;
      create schema auth;
      create schema bao_handoffs;
      create table bao_handoffs.notices(id uuid primary key default gen_random_uuid(),source_id uuid,deal_id uuid,client_id uuid,
        party text,kind text,status text default 'draft',superseded_at timestamptz,confirmed_at timestamptz);
      create table bao_handoffs.tasks(id uuid,deal_id uuid,client_id uuid,party text,subject text,subject_id uuid,
        thread_id uuid,depends_on uuid,opened_at timestamptz default clock_timestamp(),responded_at timestamptz,closed_at timestamptz);
      create table bao_handoffs.dates(id uuid,deal_id uuid,client_id uuid,kind text,next_at timestamptz,
        recorded_at timestamptz default clock_timestamp(),seq bigint generated always as identity);
      alter table bao_handoffs.tasks add due_at timestamptz default now()+interval '1 day',
        add action text default '確認',add importance text default 'routine';
      alter table bao_handoffs.dates add day date default current_date+7;
      create function bao_handoffs.arrival(uuid,uuid) returns jsonb language sql as $$select '{"actualOn":null}'::jsonb$$;
      create table factory_purchase_orders(id uuid,deal_id uuid,factory_id uuid,status text);
      create function bao_handoffs.scopes(uuid,uuid) returns table(subject text,id uuid,name text) language sql
        as $$ select 'deal',$1,'案件' union all select 'order',o.id,'発注' from public.factory_purchase_orders o
          where o.deal_id=$1 and o.status='ordered' $$;
      create table profiles(id uuid primary key,role text);
      create function auth.uid() returns uuid language sql stable as $$ select current_setting('test.actor',true)::uuid $$;
      create function is_staff() returns boolean language sql stable security definer as $$
         select role in ('sales','admin') from public.profiles where id=auth.uid()
      $$;
      create table deals(id uuid primary key,deal_name text,deal_code text,archived_at timestamptz,client_id uuid,contact_id uuid,client_name_text text);
      create table client_contacts(id uuid primary key,client_id uuid,name text,email text,is_primary boolean,created_at timestamptz default now());
      create table factories(id uuid primary key,factory_name text,contact_email text);
      create table deal_quotes(deal_id uuid,factory_id uuid);
      create table chat_rooms(id uuid primary key default gen_random_uuid(),deal_id uuid,peer_role text);
      create table chat_messages(room_id uuid,created_at timestamptz default clock_timestamp());
      create table deal_communications(id uuid primary key default gen_random_uuid(),deal_id uuid,author_user_id uuid,author_role text,
        channel text,subject text,body text,occurred_at timestamptz,created_at timestamptz default clock_timestamp(),needs_followup boolean default false,
        followup_date date,is_read boolean default false,updated_at timestamptz default clock_timestamp());
      create table deal_status_history(deal_id uuid,from_status text,to_status text,from_simple_status text,to_simple_status text,
        changed_by uuid,note text,kind text);
      insert into profiles values('${actor}','sales'),('${boss}','admin'),('${other}','client');
      insert into deals values('${deal}','Coffee','CUP-1',null,'${customer}',null,'Shop');
      insert into client_contacts values('${contact}','${customer}','Contact','buyer@example.test',true,now());
      insert into factories values('${factory}','Plant','factory@example.test');
      alter table factories add column address text;
      alter table client_contacts add column address text;
      grant usage on schema auth to authenticated;grant select,update on public.deals to authenticated;
      grant select,update on public.deal_communications to authenticated;
    `)
    await db.exec(await readFile(new URL('../supabase/migrations/20261230112500_phase1_talk_delivery.sql',import.meta.url),'utf8'))
    await db.exec(await readFile(new URL('../supabase/migrations/20261230121000_phase1_followup_review.sql',import.meta.url),'utf8'))
    const as=async(user=actor)=>db.exec(`reset role;set test.actor='${user}';set role authenticated;`)
    const root=async(query)=>db.exec('reset role;'+query)
    const one=async(sql,params=[])=>Object.values((await db.query(sql,params)).rows[0])[0]
    const envelope={party:'client',recipient:'buyer@example.test',name:'Contact',contactId:contact,clientId:customer,dealCode:'CUP-1',
      dealName:'Coffee',company:'Shop',fingerprint:'a'.repeat(64),revision:0,subject:'Only staff can see it',body:'CONFIDENTIAL'}
    const plant={...envelope,contactId:null,party:'factory',name:'Plant',factoryId:factory,recipient:'factory@example.test',fingerprint:'b'.repeat(64)}
    const send=(key=uuid(),patch={})=>one('select public.phase1_claim_talk_mail($1,$2,$3)',[deal,key,JSON.stringify({...envelope,...patch})])
    const finish=(id,receipt,state='accepted',provider='synthetic')=>one(
      'select public.phase1_finish_talk_mail($1,$2,$3,$4)',[id,receipt,state,provider])
    const status=()=>one('select public.phase1_talk_status($1)',[deal])
    const review=()=>db.query('select id,item from phase1_followup_review()').then(r=>r.rows)
    const reason=async id=>(await review()).find(row=>row.id===id)?.item.reason
    const count=t=>one('select count(*)::int from '+t)
    await as(other)
    await assert.rejects(review(),/FOLLOWUP_DENIED/)
    await assert.rejects(send(),/DENIED/)
    await assert.rejects(status(),/DENIED/)
    await as()
    for(const changed of [{recipient:plant.recipient},{factoryId:factory},{contactId:uuid()},{name:'Not mine'},
      {dealCode:'other'},{company:null},{clientId:uuid()},{revision:2},{subject:'bad\r\nCC: leak'},plant]){
      await assert.rejects(send(uuid(),changed),/CHANGED|INVALID/)
    }
    const notice=uuid()
    await root(`insert into bao_handoffs.notices(source_id,deal_id,client_id,party,kind) values
      ('${notice}','${deal}','${customer}','client','propose');
      insert into bao_handoffs.dates(id,deal_id,client_id,kind,next_at) values
        ('${notice}','${deal}','${customer}','propose',now()+interval '1 day')`)
    await as()
    await assert.rejects(send(uuid(),{noticeSource:notice}),/TALK_NOTICE_CHANGED/)
    await root(`update deals set contact_id='${contact}';update bao_handoffs.dates set next_at=now()-interval '1 hour'`)
    await as()
    await assert.rejects(send(uuid(),{noticeSource:notice}),/TALK_NOTICE_CHANGED/)
    await root("update bao_handoffs.dates set next_at=now()+interval '1 day'")
    await as()
    await root(`insert into chat_rooms(deal_id,peer_role) values ('${deal}','client');
      insert into chat_messages(room_id) select id from chat_rooms`)
    await as()
    await assert.rejects(send(uuid(),{noticeSource:notice}),/TALK_NOTICE_CHANGED/)
    await root("update chat_rooms set peer_role='factory'")
    await as()
    await root(`create or replace function bao_handoffs.arrival(uuid,uuid) returns jsonb language sql
      as $$select '{"actualOn":"2026-01-01"}'::jsonb$$`)
    await as()
    assert.deepEqual(await review(),[])
    await assert.rejects(send(uuid(),{noticeSource:notice}),/TALK_NOTICE_CHANGED/)
    await root(`create or replace function bao_handoffs.arrival(uuid,uuid) returns jsonb language sql
      as $$select '{"actualOn":null}'::jsonb$$`)
    await as()
    const key=uuid()
    envelope.noticeSource=notice
    assert.equal(await reason(notice),'initial')
    const first=await send(key)
    assert.equal(await reason(notice),'unresolved')
    assert.equal(first.claimed,true)
    await root('select 1;')
    assert.equal(await one('select status from bao_handoffs.notices'),'unknown')
    await as()
    assert.equal((await send(key)).claimed,false)
    await assert.rejects(send(key,{fingerprint:'0'.repeat(64)}),/CHANGED/)
    await assert.rejects(send(),/PENDING/)
    await assert.rejects(finish(key,first.receipt),/permission denied/)
    await assert.rejects(count('bao_talk.requests'),/permission denied/)
    await assert.rejects(db.exec("update phase1_talk_receipts set status='accepted'"),/permission denied/)
    await as(other)
    assert.equal(await count('phase1_talk_receipts'),0)
    await as(boss)
    await assert.rejects(send(key),/CHANGED/)
    const statuses=await status()
    assert.equal(statuses[0].state,'attempting')
    assert.doesNotMatch(JSON.stringify(statuses),/CONFIDENTIAL|synthetic|example|recipient|subject/)
    await root(`alter table deal_status_history add constraint simulate check(kind<>'comm');
      grant usage on schema public to service_role;set role service_role;`)
    await assert.rejects(finish(key,first.receipt),/simulate/)
    await root('alter table deal_status_history drop constraint simulate;')
    assert.equal(await count('deal_communications'),0)
    assert.equal(await count('deal_status_history'),0)
    assert.equal(await one('select status from phase1_talk_receipts'),'attempting')
    await db.exec('set role service_role')
    await assert.rejects(finish(key,uuid()),/UNKNOWN/)
    await assert.rejects(finish(key,first.receipt,'accepted',null),/INVALID/)
    const ack=await finish(key,first.receipt)
    assert.equal(ack.state,'accepted')
    assert.deepEqual(await finish(key,first.receipt),ack)
    await assert.rejects(finish(key,first.receipt,'unknown',null),/CHANGED/)
    await root(`insert into deal_quotes values('${deal}','${factory}')`)
    assert.equal(await count('deal_communications'),1)
    assert.equal(await count('deal_status_history'),1)
    assert.equal(await one('select body from bao_talk.requests'),null)
    assert.equal(await one('select status from bao_handoffs.notices'),'accepted')
    assert.equal(await one('select confirmed_at from bao_handoffs.notices'),null)
    assert.equal(await count('bao_handoffs.dates'),1)
    assert.equal(await one('select body from deal_communications'),'CONFIDENTIAL')
    await as()
    assert.equal(await reason(notice),'waiting')
    const [{item}]=await review()
    assert.equal(item.party,'client')
    assert.equal(item.kind,'propose')
    assert.ok(item.acceptedAt)
    assert.doesNotMatch(JSON.stringify(item),/CONFIDENTIAL|synthetic|example|recipient|subject|provider|address_version|Contact/)
    await root("update client_contacts set email='new@example.test'")
    await as()
    assert.equal(await reason(notice),'scope')
    assert.equal((await review())[0].item.task,null)
    await root("update client_contacts set email='buyer@example.test';update chat_rooms set peer_role='client'")
    await as()
    assert.equal(await reason(notice),'activity')
    await root("update chat_rooms set peer_role='factory';update bao_handoffs.dates set next_at=now()-interval '5 minutes'")
    await as()
    assert.equal(await reason(notice),'expired')
    await root("update bao_handoffs.dates set next_at=now()+interval '1 day'")
    for(const fields of ["body='rewritten'","subject='edited'","channel='memo'","author_role='client'",
      "author_user_id=null","occurred_at=null","created_at=null","id=gen_random_uuid()","deal_id=gen_random_uuid()"]){
      await assert.rejects(db.exec('update deal_communications set '+fields),/TALK_RECEIPT_LOCKED/)
    }
    await assert.rejects(db.exec('delete from deal_communications'),/foreign key/)
    await db.exec("update deal_communications set needs_followup=true,body=body")
    assert.equal(await one('select needs_followup from deal_communications'),true)
    await db.exec("insert into deal_communications(body) values('manual'); update deal_communications set body='manual edit' where body='manual'")
    assert.equal(await one("select count(*)::int from deal_communications where body='manual edit'"),1)
    await db.exec("delete from deal_communications where body='manual edit'")
    const snapshot=()=>one('select to_jsonb(m) from deal_communications m where id=$1',[ack.messageId])
    const flag=(row,action='clear',id=deal)=>one('select phase1_review_talk_flag($1,$2,$3)',[id,JSON.stringify(row),action])
    const seen=await snapshot()
    await as()
    assert.equal(await reason(notice),'activity')
    await as(other)
    await assert.rejects(flag(seen),/DENIED/)
    await as()
    await assert.rejects(flag(seen,'read'),/CHANGED/)
    await assert.rejects(flag(seen,'clear',uuid()),/CHANGED/)
    await assert.rejects(flag({...seen,body:'different'}),/CHANGED/)
    await assert.rejects(flag(seen,'send'),/CHANGED/)
    await root("update deal_communications set followup_date='2030-01-10'")
    await as()
    await assert.rejects(flag(seen),/CHANGED/)
    const fresh=await snapshot()
    assert.equal(await flag(fresh),ack.messageId)
    const clear=await snapshot()
    assert.equal(clear.followup_date,'2030-01-10')
    assert.equal(clear.needs_followup,false)
    assert.equal(await reason(notice),'waiting')
    assert.equal(clear.is_read,false)
    await assert.rejects(flag(fresh),/CHANGED/)
    await root("update deal_communications set needs_followup=true")
    await as()
    await assert.rejects(flag(fresh),/CHANGED/)
    await root(`insert into deal_communications(deal_id,body,author_role,channel,needs_followup)
      values('${deal}','reply','client','email',true)`)
    const incoming=await one("select to_jsonb(m) from deal_communications m where author_role='client'")
    await as()
    assert.equal(await flag(incoming,'read'),incoming.id)
    assert.deepEqual(await one("select jsonb_build_array(is_read,needs_followup) from deal_communications where author_role='client'"),[true,true])
    await root(`delete from deal_communications where id='${incoming.id}'`)
    await as()
    assert.equal((await send(key)).messageId,ack.messageId)
    await assert.rejects(send(),/CHANGED/)
    delete envelope.noticeSource
    const secondKey=uuid(),second=await send(secondKey,{revision:statuses[0].revision})
    const plantKey=uuid(),third=await send(plantKey,plant)
    await root('set role service_role;')
    await finish(secondKey,second.receipt,'unknown',null)
    await finish(plantKey,third.receipt,'rejected',null)
    await as()
    const latest=await status()
    assert.deepEqual(latest.map(item=>item.state),['rejected','unknown'])
    await assert.rejects(send(uuid(),{revision:latest[1].revision}),/PENDING/)
    await root('set role service_role')
    await assert.rejects(finish(secondKey,second.receipt,'rejected',null),/CHANGED/)
    await assert.rejects(finish(secondKey,second.receipt,'accepted','synthetic'),/unique|duplicate/)
    const resolved=await finish(secondKey,second.receipt,'accepted','verified-late')
    assert.equal(resolved.state,'accepted')
    assert.deepEqual(await finish(secondKey,second.receipt,'accepted','verified-late'),resolved)
    await root('select 1')
    assert.equal(await count('deal_communications'),2)
    assert.equal(await count('deal_status_history'),2)
    assert.equal(await one("select count(*)::int from phase1_talk_receipts where status='accepted' and first_unknown_at is not null"),1)
    const task=uuid(),po=uuid(),job=uuid()
    const guided={...plant,revision:latest[0].revision,noticeSource:task}
    await root(`insert into bao_handoffs.notices(source_id,deal_id,client_id,party,kind)
      values('${task}','${deal}','${customer}','factory','task');
      insert into bao_handoffs.tasks(id,deal_id,client_id,party,subject,subject_id)
        values('${task}','${deal}','${customer}','factory','order','${po}');
      insert into factory_purchase_orders values('${po}','${deal}','${factory}','cancelled');`)
    await as()
    await assert.rejects(send(job,guided),/NOTICE_CHANGED/)
    await root("update factory_purchase_orders set status='ordered';update bao_handoffs.tasks set responded_at=now()")
    await as()
    await assert.rejects(send(job,guided),/NOTICE_CHANGED/)
    await root("update bao_handoffs.tasks set responded_at=null;update deal_communications set needs_followup=true")
    await as()
    await assert.rejects(send(job,guided),/NOTICE_CHANGED/)
    await root("update deal_communications set needs_followup=false")
    await as()
    await root("update bao_handoffs.tasks set subject='product'")
    await as()
    assert.equal(await reason(task),'scope')
    await assert.rejects(send(uuid(),{...envelope,noticeSource:task}),/CHANGED/)
    await root("update bao_handoffs.tasks set subject='order'")
    await as()
    assert.equal(await reason(task),'initial')
    const reserved=await send(job,guided)
    assert.equal(reserved.claimed,true)
    await root("update bao_handoffs.notices set superseded_at=now() where kind='task';set role service_role;")
    await finish(job,reserved.receipt,'accepted','factory-proof')
    await root("select 1;")
    assert.equal(await one("select status='accepted' and superseded_at is not null and confirmed_at is null from bao_handoffs.notices where kind='task'"),true)
    await root(`update factories set contact_email='different@example.test';`)
    await as()
    assert.equal(await reason(task),'scope')
    await assert.rejects(send(uuid(),{...plant,revision:latest[0].revision}),/CHANGED/)
    await root(`update deals set archived_at=now();`)
    await as()
    await assert.rejects(send(key),/CHANGED/)
    assert.deepEqual(await review(),[])
    assert.equal(await count('phase1_talk_receipts'),4)
    await db.exec('reset role;set role anon;')
    await assert.rejects(status(),/permission denied/)
    await assert.rejects(review(),/permission denied/)
  } finally {await db.close()}
})
