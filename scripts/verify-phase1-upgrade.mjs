// Synthetic, localhost only. No connection string or external project parameter.
// One empty pre-Phase-1 stack, two streamed restores and an injected failed upgrade.
import assert from 'node:assert/strict'
import {spawn,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {readFileSync,realpathSync} from 'node:fs'
import {join} from 'node:path'
import {docker,sourceMigrations,startSandbox,testEnv} from './local-supabase-stack.mjs'

if(process.argv.length!==2)throw Error('This check does not accept a database or project')
const read=path=>readFileSync(path,'utf8')
const migrations=sourceMigrations().slice(73)
const reviewed=[
  '20261231090000_phase1_lead_evidence.sql','20261231091000_phase1_reservations.sql',
  '20261231092000_phase1_inbound_units.sql','20261231093000_phase1_receipt_scope.sql',
  '20261231094000_phase1_link_audience.sql','20261231095000_phase1_reply_notices.sql',
]
assert(migrations.length===35+reviewed.length && reviewed.every(file=>migrations.includes(file)) &&
  migrations.every(file=>/^20261230\d{6}_phase1_[a-z_]+\.sql$/.test(file) || reviewed.includes(file)),
  'Confirm the set of Phase 1 candidate migrations')
const upgrade=migrations.map(name=>read('supabase/migrations/'+name)).join('\n')
const before=read('tests/fixtures/phase1-before.sql')
const after=read('tests/fixtures/phase1-after.sql')
const {workdir,close}=startSandbox({beforePhase1:true})
try {
  const project=read(join(workdir,'supabase/config.toml')).match(/^project_id = "(bao-check-[a-f0-9]{12})"$/m)?.[1]
  assert(project)
  const db='supabase_db_'+project
  assert.equal(realpathSync(docker('inspect','--format','{{index .Config.Labels "com.supabase.cli.workdir"}}',db)),workdir)
  assert.equal(docker('inspect','--format','{{index .Config.Labels "com.supabase.cli.project"}}',db),project)
  assert.equal(docker('port',db,'5432/tcp'),'127.0.0.1:56082')
  const exec=['--context',testEnv.DOCKER_CONTEXT,'exec','-i',db]
  const brief=err=>String(err).split(/\n/).filter(s=>/ERROR|error:|FATAL/i.test(s)).map(s=>s.replace(/[A-Za-z0-9_+=-]{32,}/g,'[omitted]').slice(0,170)).slice(0,2).join(' ')
  function sql(database,input,force=false){
    const r=spawnSync('docker',[...exec,'psql','-X','-qAt','-v','ON_ERROR_STOP=1','-v','VERBOSITY=terse','-U','postgres','-d',database],
      {input,encoding:'utf8',env:testEnv})
    if(force){
      assert(r.status!==0 && /BAO_SYNTHETIC_ROLLBACK/.test(r.stderr),'Expected the deliberate rollback marker. '+brief(r.stderr))
    }else assert.equal(r.status,0,brief(r.stderr))
    return r.stdout.trim()
  }
  // Build the comparison from the old schema, not a handpicked set of
  // columns. The same projection after upgrade ignores fields we added.
  // Hash rows in the disposable database. Never print or persist raw values.
  const registry=database=>JSON.parse(sql(database,`
    select jsonb_agg(jsonb_build_object('schema',n.nspname,'name',c.relname,'columns',(
      select jsonb_agg(a.attname order by a.attnum) from pg_attribute a
      where a.attrelid=c.oid and a.attnum>0 and not a.attisdropped
    )) order by n.nspname,c.relname)
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where c.relkind in ('r','p') and not c.relispartition
      and (n.nspname='public' or left(n.nspname,4)='bao_' or
        (n.nspname='storage' and c.relname='objects') or
        (n.nspname='auth' and c.relname in ('users','identities')))
      and not exists(select 1 from pg_depend d where d.classid='pg_class'::regclass
        and d.objid=c.oid and d.deptype='e')`))
  const quote=name=>{assert.match(name,/^[a-zA-Z_][a-zA-Z_0-9]*$/);return '"'+name+'"'}
  const fingerprint=(database,tables,probe='')=>{
    assert(tables.length && tables.every(t=>t.columns?.length))
    const selects=tables.map(({schema,name,columns},index)=>`select ${index} as i,count(*) as n,
      encode(sha256(convert_to(coalesce(string_agg(h,'' order by h),''),'UTF8')),'hex') as digest from (
        select encode(sha256(convert_to(to_jsonb(row(${columns.map(k=>'r.'+quote(k)).join(',')}))::text,'UTF8')),'hex') h
        from ${quote(schema)}.${quote(name)} r) q`)
    const value=JSON.parse(sql(database,`begin ${probe?'':'read only'};set local time zone 'UTC';${probe}
      select jsonb_agg(jsonb_build_array(n,digest) order by i) from (${selects.join(' union all ')}) all_tables;rollback;`))
    assert.equal(value.length,tables.length)
    return value
  }
  function assertPreservedFields(database,tables,expected,stage){
    const current=fingerprint(database,tables)
    const changed=tables.filter((_,i)=>expected[i][0]!==current[i][0]||expected[i][1]!==current[i][1])
    assert(!changed.length,stage+' data changed in '+changed.map(t=>t.schema+'.'+t.name).join(', '))
  }
  const history=database=>sql(database,`select md5(jsonb_build_object(
    -- Unknown additions are compared as explicit nulls on the old side.
    -- Concatenate the real row last so any non-null backfill fails the comparison.
    'stock',(select jsonb_agg('{"cartons_verified":null}'::jsonb||to_jsonb(i) order by id) from public.inventory_items i),
    'movements',(select jsonb_agg('{"quantity_unit":null,"cartons_delta":null}'::jsonb||to_jsonb(t) order by id) from public.inventory_transactions t),
    'quotes',(select jsonb_agg(jsonb_build_array(id,deal_id,quantity,selling_price_jpy,total_billing_jpy,total_billing_tax_jpy,status) order by id) from public.deal_quotes),
    'variants',(select jsonb_agg(jsonb_build_array(id,product_id,variant_label,size_note) order by id) from public.deal_product_variants),
    'confirmations',(select jsonb_agg(to_jsonb(c) order by id) from public.customer_confirmations c),
    'offers',(select jsonb_agg(to_jsonb(o) order by id) from public.price_offers o),
    'contracts',(select jsonb_agg(to_jsonb(a) order by id) from public.order_agreements a),
    'events',(select jsonb_agg(to_jsonb(h) order by id) from public.deal_status_history h),
    'contacts',(select jsonb_agg(to_jsonb(t) order by id) from public.client_contacts t)
  )::text)`)
  const access=database=>sql(database,`select md5(jsonb_build_object(
    'policies',(select jsonb_agg(to_jsonb(p) order by schemaname,tablename,policyname) from pg_policies p where schemaname in ('public','storage') or schemaname like 'bao\\_%'),
    'routines',(select jsonb_agg(jsonb_build_array(n.nspname,p.oid::regprocedure::text,p.prosecdef,p.prosrc,
      has_function_privilege('anon',p.oid,'execute'),has_function_privilege('authenticated',p.oid,'execute')) order by n.nspname,p.oid::regprocedure::text)
       from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' or n.nspname like 'bao\\_%'),
    'tables',(select jsonb_agg(jsonb_build_array(n.nspname,c.relname,c.relrowsecurity,has_table_privilege('anon',c.oid,'select'),
      has_table_privilege('authenticated',c.oid,'select'),has_table_privilege('authenticated',c.oid,'update'))
      order by n.nspname,c.relname) from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where c.relkind='r' and (n.nspname='public' or n.nspname like 'bao\\_%'))
    )::text)`)
  const privacy=database=>{
    assert.equal(sql(database,`select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where c.relkind='r' and (n.nspname='public' or n.nspname like 'bao\\_%')
      and (not c.relrowsecurity or has_table_privilege('anon',c.oid,'truncate') or has_table_privilege('authenticated',c.oid,'truncate')
        or (n.nspname<>'public' and (has_table_privilege('anon',c.oid,'select') or has_table_privilege('authenticated',c.oid,'select'))))`),'0')
    assert.equal(sql(database,`select string_agg(proname,',' order by proname) from pg_proc p
      where pronamespace='public'::regnamespace and proname like 'phase1\\_%' and has_function_privilege('anon',p.oid,'execute')`),
      'phase1_read_confirmation,phase1_rfq_context')
    assert.equal(sql(database,`begin; set local role anon;
      select (select count(*) from public.deal_products)+(select count(*) from public.deal_product_variants);
      rollback;`),'0')
    assert.equal(sql(database,`select count(*) from storage.buckets where not public
      and id in ('bao-spec-proofs','bao-case-files','bao-work-files','bao-item-images')`),'4')
  }
  // Stream directly into a new DB in this stack only. No file or real customer copy.
  async function restore(label,exercise){
    const started=performance.now()
    const target='check_'+randomUUID().replaceAll('-','')
    const rows=history('postgres'),permissions=access('postgres')
    const all=registry('postgres'),baseline=fingerprint('postgres',all)
    sql('postgres','create database '+target)
    try {
      const flags=['--no-publications','--no-subscriptions']
      const dump=spawn('docker',[...exec,'pg_dump','-U','postgres','-d','postgres','--format=custom',...flags],
        {stdio:['ignore','pipe','pipe'],env:testEnv})
      const apply=spawn('docker',[...exec,'pg_restore','-U','supabase_admin','-d',target,'--exit-on-error',...flags],
        {stdio:['pipe','ignore','pipe'],env:testEnv})
      let err=''
      for(const p of [dump,apply])p.stderr.on('data',b=>{if(err.length<8192)err+=b})
      apply.stdin.on('error',e=>{if(e.code!=='EPIPE')err+=e.message})
      apply.on('exit',()=>{if(dump.exitCode===null)dump.stdout.resume()})
      dump.stdout.pipe(apply.stdin)
      const result=await Promise.all([dump,apply].map(p=>new Promise((resolve,reject)=>{
        p.once('error',reject);p.once('close',resolve)
      })))
      assert.deepEqual(result,[0,0],brief(err))
      assert.deepEqual(registry(target),all,'Restored column list differs')
      assertPreservedFields(target,all,baseline,label+' restore')
      console.log('PASS '+label+' restore: '+all.length+' tables ('+baseline.filter(row=>row[0]).length+' populated) match across all fields')
      assert.equal(history(target),rows,'Restored business records differ')
      assert.equal(access(target),permissions,'Restored policies, grants or functions differ')
      const restoredMs=Math.round(performance.now()-started)
      exercise(target)
      console.log('TIME '+label+' streamed dump + restore + data/access checks '+restoredMs+'ms')
      console.log('PASS '+label+': streamed backup, independent restore, records, access and executable checks')
    } finally { sql('postgres','drop database '+target) }
  }
  assert.equal(sql('postgres','select count(*) from supabase_migrations.schema_migrations'),'73')
  sql('postgres','begin;\n'+before+'\ncommit;')
  const staffHelper=()=>sql('postgres',`select (to_jsonb(p)-'prosrc')::text from pg_proc p
    where oid='public.is_staff()'::regprocedure;
    begin read only;
    set local role authenticated;
    set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
    select public.is_staff();
    set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111112';
    select public.is_staff();
    set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
    select public.is_staff();
    rollback;`)
  // Deliberately keep both organization links while switching roles.
  // These changes use an isolated fixture and are always rolled back.
  const memberships=database=>['client','factory','logistics'].map(role=>sql(database,`begin;
    update public.profiles set role='${role}',
      client_id='22222222-2222-4222-a222-222222222222',
      factory_id='44444444-4444-4444-a444-444444444444'
      where id='11111111-1111-4111-a111-111111111111';
    set local role authenticated;
    set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
    select public.current_app_role(),public.my_client_id() is not null,
      jsonb_array_length(public.portal_my_deals())>0,public.my_factory_id() is not null,
      exists(select from public.factories where id='44444444-4444-4444-a444-444444444444');
    rollback;`))
  const orgMetadata=()=>sql('postgres',`select (to_jsonb(p)-'prosrc')::text from pg_proc p
    where oid in ('public.my_client_id()'::regprocedure,'public.my_factory_id()'::regprocedure) order by oid`)
  const oldOrganization=orgMetadata()
  const previous=memberships('postgres')
  assert.deepEqual(previous,['client|t|t|t|t','factory|t|t|t|t','logistics|t|t|t|t'])
  const scoped=['client|t|t|f|f','factory|f|f|t|t','logistics|f|f|f|f']
  const principal=staffHelper()
  assert.ok(principal.endsWith('t\nf\nt'))
  const initial=history('postgres'),permissions=access('postgres')
  const original=registry('postgres'),oldFields=fingerprint('postgres',original)
  const client=original.findIndex(t=>t.schema==='public'&&t.name==='clients')
  assert(client>=0&&oldFields[client][0]>0)
  // Prove the check detects a same-size edit which the old financial digest
  // did not include. This disposable synthetic update always rolls back.
  const probe=fingerprint('postgres',[original[client]],`update public.clients
    set company_name='QA field verification' where id='22222222-2222-4222-a222-222222222222';`)[0]
  assert(probe[0]===oldFields[client][0]&&probe[1]!==oldFields[client][1],'Same-size negative control was missed')
  assertPreservedFields('postgres',original,oldFields,'negative control rollback')
  await restore('Pre-upgrade',target=>{
    assert.deepEqual(memberships(target),previous)
    assert.equal(sql(target,`select public.order_agreement_by_token((select token from public.order_agreements
      where deal_id=(select id from public.deals where deal_code='QA-3')))->>'status'`),'sent')
  })
  sql('postgres',`begin;\n${upgrade}\ndo $$begin raise exception 'BAO_SYNTHETIC_ROLLBACK';end $$;\ncommit;`,true)
  assert.equal(history('postgres'),initial)
  assert.equal(access('postgres'),permissions)
  assert.equal(sql('postgres',"select to_regnamespace('bao_spec') is null"),'t')
  assert.deepEqual(memberships('postgres'),previous)
  assertPreservedFields('postgres',original,oldFields,'forced rollback')
  console.log('PASS injected failure leaves data, schema and access unchanged')
  sql('postgres','begin;\n'+upgrade+'\ncommit;')
  assert.ok(staffHelper()===principal,'The staff role helper changed privileges, attributes or user isolation')
  assert.deepEqual(orgMetadata(),oldOrganization)
  assert.deepEqual(memberships('postgres'),scoped)
  assertPreservedFields('postgres',original,oldFields,'upgrade')
  console.log('PASS all '+original.length+' original tables, '+oldFields.filter(v=>v[0]).length+' populated, same-size negative control detected')
  console.log('PASS customer and factory data follow the current role even with both previous IDs present')
  console.log('PASS staff helper keeps routine identity, owner, privileges and per-statement access')
  assert.equal(history('postgres'),initial)
  privacy('postgres')
  sql('postgres','begin;\n'+after+'\nrollback;')
  sql('postgres','begin;\n'+read('tests/fixtures/phase1-link-identity.sql')+'\nrollback;')
  console.log('PASS shared contact, reassignment, reversion, old and new audiences, reads, claims and decisions')
  sql('postgres','begin;\n'+read('tests/fixtures/phase1-reply-notices.sql')+'\nrollback;')
  console.log('PASS public acknowledgements, team and buyer claims, delivery evidence and no duplicate dispatch')
  // Exercise the same audience, receipt and send-reservation guards as the application.
  // Build a synthetic fixture in this connection only. Do not rewrite older snapshots.
  const receiptFixture=`create function pg_temp.receive_for_test(d public.deals,day date) returns void
    language plpgsql as $$
    declare code text:='test-'||d.deal_code; who uuid:=auth.uid(); r uuid;
    begin
      if current_database()<>'postgres' or who is distinct from '11111111-1111-4111-a111-111111111111'::uuid
         or d.deal_code not like 'QA-%' then raise exception 'Expected synthetic rehearsal'; end if;
      insert into public.deal_shipments(deal_id,shipped_on,shipped_recorded_at) values(d.id,day-2,now());
      insert into public.deal_receipts(deal_id,seq,delivery_note_number,token,arrived_on,snapshot,
        contact_name,contact_email,expires_at,created_by)
      select d.id,1,code,replace(gen_random_uuid()::text||gen_random_uuid()::text,'-',''),day,
        jsonb_build_object('delivery_note_number',code,'shipped_on',day-2,'arrived_on',day,
          'deal_code',d.deal_code,'client_name',d.client_name_text,
          'issuer',jsonb_build_object('id',i.id,'name',i.name),
          'lines',jsonb_build_array(jsonb_build_object('name','Existing paper cup','quantity',1000))),
        c.name,c.email,now()+interval '4 days',who
      from issuer_companies i,client_contacts c where i.archived_at is null and c.id=d.contact_id
      order by i.is_default desc,i.id limit 1 returning id into strict r;
      update public.deal_receipts set status='received',received_at=now(),received_by=who,received_via='staff' where id=r;
    end $$;`
  sql('postgres','begin;\n'+receiptFixture+'\n'+read('tests/fixtures/phase1-forecast.sql')+'\nrollback;')
  console.log('PASS ETA windows, previous audience, changed promise and advance/same-day/late warnings')
  assert.equal(history('postgres'),initial)
  console.log('PASS '+migrations.length+' candidates, 10 old cases, valid, expired, wrong-purpose, changed and cancelled links')
  sql('postgres','begin;\n'+receiptFixture+'\n'+read('tests/fixtures/phase1-evidence.sql')+'\ncommit;')
  assert.equal(history('postgres'),initial)
  // A staff-only new item, independent of the old customer stock above.
  // It must be restored together with the receipt for its first transaction.
  const stockKey='f3000000-0000-4000-8000-000000000010'
  const stockCommand=`select public.phase1_stock_entry('${stockKey}','new',
    '{"item_name":"Synthetic separate stock","unit":"roll","first_quantity":13}',null)`
  const postStock=database=>JSON.parse(sql(database,`begin;
    set local role authenticated;
    set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
    ${stockCommand};
    commit;`))
  const requestKey='f3000000-0000-4000-8000-000000000020'
  const request=`select public.phase1_request_shipment('${requestKey}','{"client_id":"22222222-2222-4222-a222-222222222222",
    "destination_name":"Synthetic location","items":[{"item_id":"c0000000-0000-4000-8000-000000000001","quantity":60}]}')`
  const staffContext=`set local role authenticated;
    set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';`
  sql('postgres',`begin;${staffContext}${request};
    update shipment_requests set status='confirmed',confirmed_by=auth.uid()
      where request_no='SR-${requestKey.replaceAll('-','')}';
    commit;`)
  const company='22222222-2222-4222-a222-222222222222'
  const evidenceKey='f3000000-0000-4000-8000-000000000030'
  const lead=JSON.parse(sql('postgres',`begin;${staffContext}select public.save_sales_lead_v1(gen_random_uuid(),
    jsonb_build_object('action','open','client_id','${company}','company_name','Synthetic customer','title','Paper cup',
    'source','sales','owner_id',auth.uid()::text,'next_action','Check restrictions','due_on',(current_date+2)::text));commit;`))
  assert.match(lead.lead_id,/^[0-9a-f-]{36}$/)
  const stop=`select public.phase1_save_lead_evidence('${lead.lead_id}','${company}',auth.uid(),
    '${evidenceKey}',1,0,'{"basis":"Synthetic opt-out","confidence":"reported","consent":"denied","purpose":"none","stopped":true}')`
  assert.equal(sql('postgres',`begin;${staffContext}${stop};commit;`),'1')
  const posted=postStock('postgres')
  assert.equal(posted.state,'recorded')
  const includingNewStock=history('postgres')
  const evidence=database=>sql(database,`select md5(jsonb_build_array(
    (select jsonb_agg(to_jsonb(x) order by x.seq) from bao_warehouse.access_events x),
    (select jsonb_agg(to_jsonb(x) order by x.request_id) from bao_stock.receipts x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from bao_operations.entries x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from bao_handoffs.dates x),
    (select jsonb_agg(to_jsonb(x) order by x.seq) from bao_handoffs.requests x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from bao_handoffs.tasks x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from bao_handoffs.notices x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from bao_talk.requests x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from public.phase1_talk_receipts x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from public.deal_communications x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from bao_files.staff_parts x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from public.deal_receipts x),
    (select jsonb_agg(to_jsonb(x) order by x.receipt_id) from bao_receipt.audience x),
    (select jsonb_agg(to_jsonb(x) order by x.receipt_id) from bao_receipt.delivery x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from public.shipment_requests x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from public.shipment_request_items x),
    (select jsonb_agg(to_jsonb(x) order by x.request_id) from bao_evidence.entries x),
    (select jsonb_agg(to_jsonb(x) order by x.id) from bao_supplier.reviews x)
  )::text)`)
  const verifyReport=database=>{
    const result=JSON.parse(sql(database,`begin;
      set local role authenticated;
      set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
      select public.phase1_operations_report((now() at time zone 'Asia/Tokyo')::date-1,(now() at time zone 'Asia/Tokyo')::date);
      rollback;`))
    assert.deepEqual(result.delivery,{arrived:2,withoutPromise:1,changed:1,
      original:{due:3,pending:1,onTime:0},latest:{due:3,pending:1,onTime:1}})
    assert.deepEqual(result.forecast,{measured:1,within:1,absoluteDays:2,late:0,early:0,leadDays:null,sameDay:0,after:0})
    assert.equal(result.costs.difference,'-50')
    assert.equal(result.costs.storage,'0')
    assert.equal(result.costs.storageCount,1)
    assert.equal(result.costs.complete,1)
    assert.equal(result.costs.withinTarget,1)
    assert.equal(result.costs.unclassified,1)
    assert.equal(sql(database,`begin;
      set local role authenticated;
      set local request.jwt.claim.sub='a0000000-0000-4000-8000-000000000002';
      select (select sum(quantity_on_hand) from inventory_items),(select sum(quantity_delta) from inventory_transactions),
        (select count(*) from clients),jsonb_array_length(phase1_warehouse_directory()->'clients');
      set local request.jwt.claim.sub='a0000000-0000-4000-8000-000000000003';
      select (select count(*) from inventory_items),(select count(*) from inventory_transactions),
        (select count(*) from clients),jsonb_array_length(phase1_warehouse_directory()->'clients');
      rollback;`),'88|88|0|1\n0|0|0|0')
  }
  verifyReport('postgres')
  const preserved=evidence('postgres')
  await restore('Post-upgrade',target=>{
    assert.deepEqual(memberships(target),scoped)
    assert.equal(evidence(target),preserved,'New work entries, promises, receipts or factory assessments differ')
    verifyReport(target)
    assert.deepEqual(postStock(target),posted)
    assert.equal(JSON.parse(sql(target,`begin;${staffContext}${request};rollback;`)).replayed,true)
    assert.equal(sql(target,`begin;${staffContext}${stop};
      select public.phase1_lead_growth('${lead.lead_id}','${company}','88888888-8888-4888-a888-888888888888');
      rollback;`),'1\nstopped')
    console.log('PASS restored opt-out and evidence retry stay blocked without new consent')
    assert.equal(sql(target,`begin;${staffContext}
      select count(*) from jsonb_array_elements(public.phase1_delivery_review('pending',0)->'rows') entry
       where entry->>'kind'='delivery_note' and entry->>'status'='reserved';
      select count(*) from shipment_requests where status='confirmed';
      select sum(quantity_on_hand) from inventory_items where client_id='22222222-2222-4222-a222-222222222222';
      rollback;`),'2\n1\n88')
    assert.throws(()=>sql(target,`begin;${staffContext} select record_inventory_transaction_atomic(
      '{"item_id":"c0000000-0000-4000-8000-000000000001","tx_type":"outbound","quantity":29}');commit;`),
      /出荷承認済み/)
    console.log('PASS restored pending delivery notes, duplicate request and 60 reserved out of 88')
    assert.equal(history(target),includingNewStock)
    assert.equal(sql(target,`select count(*),sum(quantity_on_hand) from inventory_items
      where item_name='Synthetic separate stock'`),'1|13')
    console.log('PASS restored manual entry returns the original receipt without another movement')
    // A restored pending letter cannot be sent again. Exercise the late
    // positive proof twice against this independent copy, then roll it back.
    sql(target,`begin;
      set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
      do $$
      declare d public.deals; r public.phase1_talk_receipts; x bao_talk.requests; answer jsonb;
      begin
        select * into strict d from public.deals where deal_code='QA-6';
        select * into strict r from public.phase1_talk_receipts
          where deal_id=d.id and status='unknown' and first_unknown_at is not null;
        select * into strict x from bao_talk.requests
          where receipt_id=r.id and notice_id is not null and body='Synthetic question';
        if (select item->>'reason' from public.phase1_followup_review() where id=x.source_id)
          is distinct from 'unresolved' then raise exception 'Restored receipt was not held for review'; end if;
        begin
          perform public.phase1_claim_talk_mail(d.id,gen_random_uuid(),jsonb_build_object(
            'party','client','contactId',d.contact_id,'clientId',d.client_id,'company',d.client_name_text,
            'dealCode',d.deal_code,'dealName',d.deal_name,'recipient','synthetic-customer@example.test',
            'name','Test client','fingerprint',repeat('b',64),'subject','Repeat','body','Repeat','revision',r.revision));
          raise exception 'Duplicate mail accepted after restore';
        exception when raise_exception then
          if sqlerrm<>'TALK_PENDING' then raise; end if;
        end;
        answer:=public.phase1_finish_talk_mail(x.id,r.id,'accepted','test-id-after-restore');
        if answer->>'state' is distinct from 'accepted' or answer is distinct from
           public.phase1_finish_talk_mail(x.id,r.id,'accepted','test-id-after-restore')
        then raise exception 'Lost replay protection after restore'; end if;
        if (select item->>'reason' from public.phase1_followup_review() where id=x.source_id)
          is distinct from 'waiting' then raise exception 'Restored task missing from follow-up review'; end if;
        if (select count(*) from public.deal_communications where deal_id=d.id and body='Synthetic question')<>1
          or (select count(*) from public.deal_status_history where deal_id=d.id and kind='comm' and note='Synthetic follow-up')<>1
          or not exists(select from public.phase1_talk_receipts c join bao_talk.requests a on c.id=a.receipt_id
            join bao_handoffs.notices n on n.id=a.notice_id join bao_handoffs.tasks t on t.id=n.source_id
            where c.id=r.id and c.status='accepted' and c.first_unknown_at=r.first_unknown_at
              and c.communication_id=(answer->>'messageId')::uuid and a.body is null and a.provider_id='test-id-after-restore'
              and n.status='accepted' and n.confirmed_at is null and t.responded_at is null and t.closed_at is null)
        then raise exception 'Restored delivery evidence or reply status invalid'; end if;
      end $$;
      rollback;`)
    assert.equal(evidence(target),preserved,'Recovery exercise leaked changes')
    console.log('PASS restored unknown blocks another email, duplicate positive proof records one message and leaves the task open')
    assert.equal(sql(target,`begin;
      set local role authenticated;
      set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
      select (public.phase1_handoff_details(id,'staff',null)#>'{summary,criteria}' @>
        '{"reserveDays":2,"exposureYen":0,"contracted":null,"evidence":"Synthetic cost signed"}')::text
        from public.deals where deal_code='QA-2';
      rollback;`),'true')
    assert.equal(sql(target,`select count(*) from bao_files.staff_parts where registered_at is null and file_id is null`),'1')
    console.log('PASS legacy inventory 100-12=88, history, image URL and two warehouse accounts with different access')
    console.log('PASS unconfirmed upload is still pending, explicit zero and unknown contract preserved')
    console.log('PASS restored original/revised deadlines, unresolved, unmeasured, zero, negative variance and work history')

    privacy(target)
    const originalRecords=history(target)
    sql(target,'begin;\n'+read('tests/fixtures/phase1-reissued.sql')+'\nrollback;')
    assert.equal(history(target),originalRecords,'The reissue test must leave restored records untouched')
    console.log('PASS restored offers, invoices and receipts reject substitute documents, mail mode changes and stale replies')
    sql(target,'begin;\n'+after+'\ncommit;')
    assert.equal(sql(target,"select count(*) from public.order_agreements where status='agreed'"),'1')
    assert.equal(history('postgres'),includingNewStock)
  })
} finally {
  close()
  console.log('CLEANUP removed the temporary local stack and its volumes')
}
