import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {randomUUID as uuid} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import {deliveryQuery,deliveryReview,reviewTarget} from '../src/lib/operations/delivery-review.ts'

test('dispatch ledgers · one scoped snapshot, original references, order, pages and no message data',async()=>{
  const db=new PGlite()
  try{
    const [actor,other,deal,doc,plan,order,quote,rfq]=Array.from({length:8},uuid)
    await db.exec(`create role authenticated;create role anon;create schema auth;
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('actor.id',true),'')::uuid$$;
      create function public.is_staff() returns boolean language sql stable as $$select auth.uid()='${actor}'$$;
      create table profiles(id uuid,display_name text);
      create table deals(id uuid,deal_code text,archived_at timestamptz);
      create table documents(id uuid,document_number text,payload text default 'SECRET');
      create table rfq_requests(id uuid,deal_id uuid,rfq_number text);
      create table rfq_factory_invitations(id uuid,rfq_id uuid);
      create table client_document_packets(id uuid,deal_id uuid,document_type text,status text,document_id uuid);
      create table sample_invoices(id uuid,deal_id uuid,document_number text,status text);
      create table shipment_plans(id uuid,deal_id uuid,order_id uuid);
      create table customer_confirmations(id uuid,deal_id uuid,status text,send_status text,sent_at timestamptz,created_at timestamptz,created_by uuid);
      create table price_offers(like customer_confirmations,round int);
      create table order_agreements(like customer_confirmations,invoice_number text);
      create table deal_receipts(like customer_confirmations,delivery_note_number text);
      create function phase1_reply_delivery_review()
        returns table(kind text,ref uuid,deal_id uuid,status text,created_at timestamptz,created_by uuid)
        language sql stable as $$select null::text,null::uuid,null::uuid,null::text,now(),null::uuid where false$$;
      create function phase1_receipt_delivery_review()
        returns table(receipt_id uuid,deal_id uuid,status text,created_at timestamptz,created_by uuid)
        language sql stable as $$select id,deal_id,
          case delivery_note_number when 'DLV-3' then 'accepted' else 'unknown' end,
          created_at,created_by from public.deal_receipts where status='received'$$;
      create table deal_shipments(deal_id uuid,notify_status text,notified_at timestamptz);
      create table client_finance_requests(id uuid,operation text,created_at timestamptz,created_by uuid,payload jsonb,result jsonb);
      create table factory_purchase_orders(id uuid,deal_id uuid,order_no text);
      create table phase1_talk_receipts(id uuid,deal_id uuid,created_by uuid,created_at timestamptz,status text,factory_id uuid);
      create table rfq_email_receipts(invitation_id uuid,status text,started_at timestamptz,actor_id uuid);
      create table sample_mail_receipts(invoice_id uuid,status text,created_at timestamptz,created_by uuid);
      create table client_document_mail_receipts(packet_id uuid,status text,created_at timestamptz,created_by uuid);
      create table document_email_receipts(document_id uuid,status text,started_at timestamptz,actor_id uuid);
      create table shipment_mail_receipts(id uuid,status text,created_at timestamptz,created_by uuid,plan_id uuid);
      grant usage on schema auth,public to authenticated;
      grant select on all tables in schema public to authenticated;
      alter table shipment_mail_receipts enable row level security;
      create policy limited on shipment_mail_receipts for select to authenticated using (created_by=auth.uid());
      insert into profiles values('${actor}','担当'),('${other}','secret@example.test');
      insert into deals values('${deal}','CASE-100',null);
      insert into documents values('${doc}','STI-300'),('${quote}','Q-002');
      insert into rfq_requests values('${rfq}','${deal}','RFQ-09');
      insert into rfq_factory_invitations values('${rfq}','${rfq}');
      insert into client_document_packets values('${quote}','${deal}','quotation','superseded','${quote}');
      insert into sample_invoices values('${doc}','${deal}','S-123','cancelled');
      insert into shipment_plans values('${plan}','${deal}','${order}');
      insert into factory_purchase_orders values('${order}','${deal}','ORD-111');
      insert into rfq_email_receipts values('${rfq}','unknown',now()-interval '2 days','${actor}');
      insert into sample_mail_receipts values('${doc}','rejected',now(),'${actor}');
      insert into client_document_mail_receipts values('${quote}','unknown',now(),'${actor}');
      insert into shipment_mail_receipts values(gen_random_uuid(),'reserved',now(),'${actor}','${plan}'),
        (gen_random_uuid(),'unknown',now(),'${other}','${plan}');
      insert into document_email_receipts values('${doc}','attempting',now(),'${other}'),
        (gen_random_uuid(),'accepted',now(),'${actor}');`)
    await db.exec(await readFile(new URL('../supabase/migrations/20261230112800_phase1_link_delivery.sql',import.meta.url),'utf8'))
    await db.exec(await readFile(new URL('../supabase/migrations/20261230113000_phase1_delivery_review.sql',import.meta.url),'utf8'))
    const query=async(mode='all',offset=0)=>(await db.query('select phase1_delivery_review($1,$2) d',[mode,offset])).rows[0].d
    await db.exec('set role anon')
    await assert.rejects(query(),/permission denied/)
    await db.exec(`reset role;set actor.id='${other}';set role authenticated`)
    await assert.rejects(query(),/STAFF_REVIEW_DENIED/)
    await db.exec(`reset role;set actor.id='${actor}';set role authenticated`)
    for(const bad of [['accepted',0],['all',-1],['pending',1],[null,0]])await assert.rejects(query(...bad),/STAFF_REVIEW_FILTER/)
    const page=await query()
    assert.deepEqual(page.counts,{all:5,unknown:2,rejected:1,pending:2})
    assert.deepEqual(page.rows.map(r=>r.kind),['rfq','quotation','sample','shipping','storage'])
    assert.equal(page.rows[4].owner,null)
    assert.doesNotMatch(JSON.stringify(page),/SECRET|@example|payload|attemptId|provider|actor_id/)
    assert.equal(page.rows[1].inactive,true)
    assert.equal(page.rows[2].inactive,true)
    const parsed=await deliveryReview({rpc:async()=>({data:page,error:null})},deliveryQuery('all','1'))
    assert.equal(parsed.rows.length,5)
    assert.deepEqual(parsed.rows.map(reviewTarget),[
      '/deals/'+deal+'?step=3','/deals/'+deal+'/settlement','/deals/'+deal+'/samples',
      '/deals/'+deal+'/shipping?order='+order+'&plan='+plan,'/inventory?tab=fees&invoice='+doc,
    ])
    for(const f of ['unknown','rejected','pending'])assert.equal((await query(f)).rows.length,page.counts[f])
    await db.exec(`reset role;insert into documents(id,document_number) select gen_random_uuid(),'SEQ-'||i from generate_series(1,51) i;
      insert into document_email_receipts select id,'rejected',now(),'${actor}' from documents where document_number like 'SEQ-%';
      set role authenticated`)
    const combined=[]
    for(const offset of [0,25,50]){
      const p=await query('rejected',offset)
      assert.equal(p.counts.rejected,52)
      assert.equal(p.rows.length,offset===50?2:25)
      combined.push(...p.rows.map(r=>r.number))
    }
    assert.equal(new Set(combined).size,52)
    const [manual,interrupted,retry]=[uuid(),uuid(),uuid()]
    await db.exec(`reset role;
      insert into customer_confirmations values
        ('${manual}','${deal}','pending',null,null,now(),'${actor}'),
        ('${interrupted}','${deal}','pending',null,null,now(),'${actor}');
      insert into phase1_link_attempts(kind,record_id,created_by) values('confirmation','${interrupted}','${actor}');
      insert into price_offers values(gen_random_uuid(),'${deal}','cancelled','unknown',now(),now(),'${actor}',2);
      insert into order_agreements values(gen_random_uuid(),'${deal}','sent','unknown',now(),now(),'${actor}','INV-1');
      insert into deal_receipts values(gen_random_uuid(),'${deal}','sent','unknown',now(),now(),'${actor}','DLV-1');
      insert into deal_receipts values(gen_random_uuid(),'${deal}','received','accepted',now(),now(),'${actor}','DLV-2'),
        (gen_random_uuid(),'${deal}','received','accepted',now(),now(),'${actor}','DLV-3');
      insert into deal_shipments values('${deal}','unknown',now());
      insert into client_finance_requests values
        ('${retry}','reserve_document_resend',now(),'${actor}','{"packet_id":"${quote}"}','{}'),
        (gen_random_uuid(),'finish_document_resend',now(),'${actor}','{"attempt_id":"${retry}"}','{"status":"unknown","provider_id":"SECRET"}'),
        (gen_random_uuid(),'reserve_document_resend',now(),'${other}','{"packet_id":"${quote}"}','{}');
      set role authenticated`)
    const details=await query('unknown')
    assert.equal(details.counts.unknown,8)
    assert.deepEqual(details.rows.filter(r=>r.kind==='delivery_note').map(r=>r.number),['DLV-2'])
    assert.equal(details.counts.pending,3)
    assert.doesNotMatch(JSON.stringify(details),/SECRET|@example|payload|attemptId|provider|actor_id/)
    for(const [kind,target] of Object.entries({offer:'?step=6',agreement:'?step=8',dispatch:'?step=11',receipt:'?step=12',delivery_note:'?step=12',resend:'/settlement'})){
      assert.equal(reviewTarget(details.rows.find(r=>r.kind===kind)),'/deals/'+deal+target)
    }
    assert.equal(details.rows.find(r=>r.kind==='offer').inactive,true)
    const pending=(await query('pending')).rows.filter(r=>r.kind==='confirmation')
    assert.equal(pending.length,1)
    assert.equal(reviewTarget(pending[0]),'/deals/'+deal+'?step=3')
    await assert.rejects(db.exec(`insert into phase1_link_attempts(kind,record_id) values('receipt','${manual}')`),/permission denied/)
    await db.exec(`reset role;set actor.id='${other}';set role authenticated`)
    assert.equal((await db.query('select count(*) n from phase1_link_attempts')).rows[0].n,0)
    await db.exec(`reset role;set actor.id='${actor}';revoke select on shipment_mail_receipts from authenticated;set role authenticated`)
    await assert.rejects(query(),/permission denied/)
  }finally{await db.close()}
})

test('incomplete or malformed history never becomes a clean bill of health or an arbitrary link',async()=>{
  const asOf='2026-12-30T00:00:00Z',counts={all:1,pending:0,rejected:0,unknown:1}
  const sample={status:'unknown',started:asOf,kind:'storage',owner:null,archived:false,inactive:false,
    code:null,number:null,dealId:null,orderId:null,planId:null,storageDocument:uuid()}
  const read=(rows,change={},filter='all')=>deliveryReview({rpc:async()=>({data:{counts,rows,asOf,...change}})},deliveryQuery(filter,'1'))
  assert.equal(await read([]),null)
  assert.equal(await read([sample],{counts:{...counts,all:0}}),null)
  assert.equal(await read([sample],{},'pending'),null)
  for(const patch of [{kind:'__proto__'},{status:'accepted'},{orderId:uuid()},{storageDocument:'../untrusted'},{started:'bad'}]){
    assert.equal(await read([{...sample,...patch}]),null)
  }
  for(const [f,p] of [['all','0'],['bad','1'],['unknown','1e1'],[['all'],'1'],['all','99999999']]){
    assert.equal(deliveryQuery(f,p),null)
  }
  const valid=await read([{...sample,secret:'redacted'}])
  assert.deepEqual(valid.rows,[sample])
})
