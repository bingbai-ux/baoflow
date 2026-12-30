import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {PGlite} from '@electric-sql/pglite'
import {documentReview, reviewSnapshot} from '../src/lib/portal/document-review'

const staff=randomUUID(),client=randomUUID(),foreign=randomUUID(),party=randomUUID(),other=randomUUID(),deal=randomUUID(),quote=randomUUID(),variant=randomUUID(),product=randomUUID()
async function setup(){
 const db=new PGlite()
 await db.exec(`create role anon;create role authenticated;create schema auth;
 create table clients(id uuid primary key);insert into clients values('${party}'),('${other}');
 create table profiles(id uuid primary key,role text,client_id uuid);insert into profiles values('${staff}','sales',null),('${client}','client','${party}'),('${foreign}','client','${other}');
 create function auth.uid() returns uuid language sql as $$select nullif(current_setting('test.actor',true),'')::uuid$$;
 create function is_staff() returns boolean language sql as $$select coalesce((select role in('sales','admin') from public.profiles where id=auth.uid()),false)$$;
 create table deals(id uuid primary key,client_id uuid,archived_at timestamptz,simple_status text default 'quoting');insert into deals(id,client_id) values('${deal}','${party}');
 create table documents(id uuid primary key,deal_id uuid,document_type text,document_number text,version integer,issued_at timestamptz,metadata jsonb);
 create table deal_quotes(id uuid primary key,deal_id uuid,variant_id uuid,status text,quantity integer,selling_price_jpy numeric,total_billing_jpy numeric,total_billing_tax_jpy numeric);
 insert into deal_quotes values('${quote}','${deal}','${variant}','approved',2,500,1000,1100);
 create function set_deal_simple_status(d uuid,s text,n text,e text) returns void language plpgsql as $$begin if (select simple_status from deals where id=d)<>e then raise exception 'Expected status mismatch';end if;update deals set simple_status=s where id=d;end$$;
 set test.actor='${staff}';`)
 await db.exec(await readFile('supabase/migrations/20261001121648_client_settlement_v1.sql','utf8'))
 return db
}
async function actor(db:PGlite,id:string){await db.query("select set_config('test.actor',$1,false)",[id])}
const cmd=async(db:PGlite,op:string,input:unknown,key=randomUUID())=>(await db.query<any>('select client_finance_command($1,$2,$3) r',[key,op,JSON.stringify(input)])).rows[0].r
async function document(db:PGlite,type='quotation'){
 const id=randomUUID(),snapshot={deal:{client_id:party,deal_name:'Synthetic order',deal_code:'SYNTH-1',client_name_text:'Synthetic customer'},quotes:[{id:quote,variant_id:variant,status:'approved',quantity:2,selling_price_jpy:500,total_billing_jpy:1000,total_billing_tax_jpy:1100,supplier_price_usd:123}],products:[{id:product,description:'Synthetic product'}],variants:[{id:variant,product_id:product,variant_label:'Synthetic variant'}],fees:[],company:{name:'Synthetic issuer'},banks:[{bank_name:'Synthetic bank',account_number:'0000000'}]}
 await db.query('insert into documents values($1,$2,$3,$4,1,clock_timestamp(),$5)',[id,deal,type,`SYNTH-${id}`,JSON.stringify({snapshot,payment_due_date:'2026-10-31'})]);return id
}
async function publish(db:PGlite,id:string,approval:string|null=null){const expected=(await db.query<any>('select preview_client_document($1,$2) r',[id,approval])).rows[0].r;return cmd(db,'publish_document',{document_id:id,approval_packet_id:approval,expected})}
async function invoice(db:PGlite){const q=await publish(db,await document(db));await actor(db,client);await cmd(db,'respond_quote',{packet_id:q.packet_id,token:q.token,decision:'approved',note:''});await actor(db,staff);await cmd(db,'advance_quote',{packet_id:q.packet_id});return publish(db,await document(db,'invoice'),q.packet_id)}

test('approval, declaration, bank evidence and explicit progression are distinct; no factory cost projection',async()=>{const db=await setup();try{
 const bill=await invoice(db);await actor(db,client)
 const ctx=(await db.query<any>('select client_finance_context($1,$2) r',[bill.packet_id,bill.token])).rows[0].r
 assert.equal(JSON.stringify(ctx).includes('supplier_price'),false)
 const input={packet_id:bill.packet_id,token:bill.token,amount_jpy:'1100',paid_on:'2026-10-01',reference:'Synthetic remittance'},key=randomUUID(),report=await cmd(db,'report_payment',input,key)
 assert.deepEqual(await cmd(db,'report_payment',input,key),report);assert.equal(report.payment_confirmed,false)
 assert.deepEqual(await cmd(db,'report_payment',input),report);assert.equal((await db.query('select * from client_payment_reports')).rows.length,1)
 assert.equal((await db.query<any>('select simple_status from deals')).rows[0].simple_status,'quote_confirmed')
 await actor(db,staff);await assert.rejects(cmd(db,'advance_paid',{packet_id:bill.packet_id}),/full bank receipt/)
 await assert.rejects(db.exec("update deals set simple_status='paid'"),/full bank receipt/)
 await cmd(db,'confirm_receipt',{packet_id:bill.packet_id,report_id:report.report_id,amount_jpy:'400',received_on:'2026-10-01',bank_reference:'SYNTH-BANK-1',bank_confirmed:true})
 await assert.rejects(cmd(db,'confirm_receipt',{packet_id:bill.packet_id,report_id:report.report_id,amount_jpy:'400',received_on:'2026-10-01',bank_reference:' synth-bank-1 ',bank_confirmed:true}),/unique/)
 await assert.rejects(cmd(db,'advance_paid',{packet_id:bill.packet_id}),/full bank receipt/)
 await cmd(db,'confirm_receipt',{packet_id:bill.packet_id,report_id:report.report_id,amount_jpy:'700',received_on:'2026-10-01',bank_reference:'SYNTH-BANK-2',bank_confirmed:true})
 assert.equal((await db.query<any>('select simple_status from deals')).rows[0].simple_status,'quote_confirmed')
 await cmd(db,'advance_paid',{packet_id:bill.packet_id});assert.equal((await db.query<any>('select simple_status from deals')).rows[0].simple_status,'paid')
 await assert.rejects(cmd(db,'cancel_packet',{packet_id:bill.packet_id,reason:'Correction'}),/accounting correction/)
 }finally{await db.close()}})

test('other company, expired or wrong packet link, role escalation and replay deny; portal identity is still required',async()=>{const db=await setup();try{
 const bill=await invoice(db);await actor(db,foreign);await assert.rejects(db.query('select client_finance_context($1,$2)',[bill.packet_id,bill.token]),/unavailable/)
 await actor(db,client);await assert.rejects(cmd(db,'confirm_receipt',{packet_id:bill.packet_id}),/Client response operation/)
 await assert.rejects(db.query('select client_finance_context($1,$2)',[bill.packet_id,'a'.repeat(64)]),/expired/)
 // Advance logical time by creating an expired link, without mutating an immutable published link.
 await db.query("insert into client_document_links(packet_id,token,expires_at,created_by) values($1,$2,now()-interval '1 day',$3)",[bill.packet_id,'b'.repeat(64),staff])
 await assert.rejects(cmd(db,'report_payment',{packet_id:bill.packet_id,token:'b'.repeat(64),amount_jpy:'100',paid_on:'2026-10-01',reference:'Synthetic'}),/expired/)
 assert.ok((await db.query<any>('select client_finance_context($1,null) r',[bill.packet_id])).rows[0].r)
 const key=randomUUID(),input={packet_id:bill.packet_id,amount_jpy:'100',paid_on:'2026-10-01',reference:'Synthetic'};await cmd(db,'report_payment',input,key)
 await assert.rejects(cmd(db,'report_payment',{...input,amount_jpy:'200'},key),/different input/)
 await actor(db,foreign);await assert.rejects(cmd(db,'report_payment',input,key),/different input/)
 }finally{await db.close()}})

test('current price drift, legacy missing identity, premature invoice and immutable history are protected',async()=>{const db=await setup();try{
 const id=await document(db),q=await publish(db,id)
 await assert.rejects(document(db,'invoice'),/customer approval/)
 await actor(db,client);await cmd(db,'respond_quote',{packet_id:q.packet_id,decision:'approved',note:''});await actor(db,staff)
 await db.exec('update deal_quotes set selling_price_jpy=600')
 await assert.rejects(cmd(db,'advance_quote',{packet_id:q.packet_id}),/current price/)
 await assert.rejects(document(db,'invoice'),/customer approval/)
 await assert.rejects(db.query("update documents set metadata='{}' where id=$1",[id]),/immutable/)
 await assert.rejects(db.exec('delete from client_document_responses'),/immutable/)
 const legacy=await document(db);await db.query("update documents set metadata=jsonb_set(metadata,'{snapshot,deal,client_id}','null') where id=$1",[legacy]);await assert.rejects(publish(db,legacy),/Frozen customer identity/)
 }finally{await db.close()}})

test('table writes/TRUNCATE and anonymous RPC are denied; private bank details and other-company packets remain hidden',async()=>{const db=await setup();try{
 await invoice(db)
 for(const table of ['client_document_packets','client_document_links','client_document_responses','client_payment_reports','client_payment_receipts','client_finance_requests','client_document_mail_receipts']){
 const g=(await db.query<any>("select has_table_privilege('authenticated',$1,'insert') i,has_table_privilege('authenticated',$1,'update') u,has_table_privilege('authenticated',$1,'delete') d,has_table_privilege('authenticated',$1,'truncate') t",[table])).rows[0];assert.deepEqual(g,{i:false,u:false,d:false,t:false})}
 assert.equal((await db.query<any>("select has_function_privilege('anon','client_finance_context(uuid,text)','execute') a")).rows[0].a,false)
 await db.exec('grant usage on schema auth to authenticated;grant select on profiles to authenticated');await actor(db,client);await db.exec('set role authenticated')
 assert.equal((await db.query('select * from client_document_packets')).rows.length,2);assert.equal((await db.query('select * from client_document_links')).rows.length,0);assert.equal((await db.query('select * from client_payment_receipts')).rows.length,0)
 await db.exec('reset role');await actor(db,foreign);await db.exec('set role authenticated');assert.equal((await db.query('select * from client_document_packets')).rows.length,0)
 }finally{await db.close()}})

test('cancelled packet cannot bypass approval; email uncertain results never allow a long-retry resend',async()=>{const db=await setup();try{
 const bill=await invoice(db),payload={from:'sender@example.test',to:'customer@example.test',token:bill.token,pdf_sha256:'a'.repeat(64)},claim=async()=>(await db.query<any>('select claim_client_document_email($1,$2) r',[bill.packet_id,JSON.stringify(payload)])).rows[0].r
 const first=await claim();assert.equal(first.claimed,true)
 await assert.rejects(db.query("select finish_client_document_email($1,$2,'accepted','synthetic-provider')",[bill.packet_id,randomUUID()]),/mismatch/)
 await db.exec("update client_document_mail_receipts set created_at=now()-interval '2 months'");assert.deepEqual(await claim(),{claimed:false,status:'attempting'})
 await db.query("select finish_client_document_email($1,$2,'unknown',null)",[bill.packet_id,first.attempt_id]);assert.deepEqual(await claim(),{claimed:false,status:'unknown'})
 await cmd(db,'cancel_packet',{packet_id:bill.packet_id,reason:'Synthetic correction'})
 await assert.rejects(db.exec("update deals set simple_status='paid'"),/full bank receipt/)
 await actor(db,client);await assert.rejects(db.query('select client_finance_context($1,$2)',[bill.packet_id,bill.token]),/unavailable/)
 }finally{await db.close()}})

test('late request-save failure rolls back payment declaration; staff privilege downgrade cannot read old privileged requests',async()=>{const db=await setup();try{
 const bill=await invoice(db);await actor(db,client)
 await db.exec("create function fail_finance_request() returns trigger language plpgsql as $$begin raise exception 'Synthetic request failure';end$$;create trigger fail_finance_request before insert on client_finance_requests for each row execute function fail_finance_request();")
 const input={packet_id:bill.packet_id,amount_jpy:'100',paid_on:'2026-10-01',reference:'Synthetic'},key=randomUUID()
 await assert.rejects(cmd(db,'report_payment',input,key),/request failure/);assert.equal((await db.query('select * from client_payment_reports')).rows.length,0)
 await db.exec('drop trigger fail_finance_request on client_finance_requests');await cmd(db,'report_payment',input,key);assert.equal((await db.query('select * from client_payment_reports')).rows.length,1)
 await db.exec('grant usage on schema auth to authenticated;grant select on profiles to authenticated');await actor(db,staff);await db.exec("update profiles set role='factory' where id=auth.uid();set role authenticated")
 assert.equal((await db.query('select * from client_finance_requests')).rows.length,0)
 }finally{await db.close()}})

async function paymentSetup(){const db=await setup();await db.exec(`
create table factory_purchase_orders(id uuid default gen_random_uuid(),deal_id uuid,source_quote_id uuid);
create table shipment_plans(id uuid default gen_random_uuid(),deal_id uuid);
create table shipment_milestones(plan_id uuid);
`);await db.exec(await readFile('supabase/migrations/20261001162000_client_payment_conditions_v1.sql','utf8'));await db.exec('create trigger guard_financed_factory_order before insert on factory_purchase_orders for each row execute function guard_financed_factory_order()');return db}
async function termsPublish(db:PGlite,id:string,approval:string|null,mode:string,balance:string){const expected=(await db.query<any>('select preview_client_document_with_terms($1,$2,$3,$4) r',[id,approval,mode,balance])).rows[0].r;return {published:await cmd(db,'publish_document',{document_id:id,approval_packet_id:approval,expected}),expected}}
async function termsInvoice(db:PGlite,mode:string,balance:string){const q=await termsPublish(db,await document(db),null,mode,balance);await actor(db,client);await cmd(db,'respond_quote',{packet_id:q.published.packet_id,decision:'approved',note:''});await actor(db,staff);await cmd(db,'advance_quote',{packet_id:q.published.packet_id});return termsPublish(db,await document(db,'invoice'),q.published.packet_id,'postpaid','after_delivery')}
async function termsReceipt(db:PGlite,packet:string,amount:string,ref:string){await actor(db,client);const r=await cmd(db,'report_payment',{packet_id:packet,amount_jpy:amount,paid_on:'2026-10-01',reference:ref});await actor(db,staff);return cmd(db,'confirm_receipt',{packet_id:packet,report_id:r.report_id,amount_jpy:amount,received_on:'2026-10-01',bank_reference:ref,bank_confirmed:true})}
test('half prepaid is an approved immutable rule: upfront PO gate and distinct shipment balance, never full receipt',async()=>{const db=await paymentSetup();try{
 const b=await termsInvoice(db,'half_prepaid','before_shipment'),id=b.published.packet_id
 assert.equal(b.expected.payment_conditions.upfront_jpy,'550');assert.equal(b.expected.payment_conditions.shipment_required_jpy,'1100')
 await assert.rejects(cmd(db,'advance_paid',{packet_id:id}),/upfront/)
 await assert.rejects(db.query('insert into factory_purchase_orders(deal_id,source_quote_id) values($1,$2)',[deal,quote]),/Formal PO/)
 await termsReceipt(db,id,'549','SYNTH-HALF-1');await assert.rejects(cmd(db,'advance_paid',{packet_id:id}),/upfront/)
 await termsReceipt(db,id,'1','SYNTH-HALF-2');await cmd(db,'advance_paid',{packet_id:id});await db.query('insert into factory_purchase_orders(deal_id,source_quote_id) values($1,$2)',[deal,quote])
 await actor(db,client);assert.equal((await db.query<any>('select client_finance_context($1,null) r',[id])).rows[0].r.paid_in_full,false);await actor(db,staff)
 await assert.rejects(db.query('insert into shipment_plans(deal_id) values($1)',[deal]),/shipment balance/)
 await termsReceipt(db,id,'550','SYNTH-HALF-3');await db.query('insert into shipment_plans(deal_id) values($1)',[deal])
 await assert.rejects(db.query("update client_document_packets set snapshot=jsonb_set(snapshot,'{payment_conditions,upfront_jpy}','\"0\"') where id=$1",[id]),/immutable/)
 }finally{await db.close()}})
test('postpaid and half balance after delivery preserve actual unpaid invoice; approvals/price match still gate PO and shipment',async()=>{for(const mode of ['postpaid','half_prepaid']){const db=await paymentSetup();try{
 const b=await termsInvoice(db,mode,'after_delivery'),id=b.published.packet_id
 if(mode==='half_prepaid')await termsReceipt(db,id,'550','SYNTH-UPFRONT')
 await cmd(db,'advance_paid',{packet_id:id});await db.query('insert into factory_purchase_orders(deal_id,source_quote_id) values($1,$2)',[deal,quote]);await db.query('insert into shipment_plans(deal_id) values($1)',[deal])
 await actor(db,client);const context=(await db.query<any>('select client_finance_context($1,null) r',[id])).rows[0].r;assert.equal(context.paid_in_full,false);assert.equal(context.confirmed_jpy,mode==='postpaid'?'0':'550');await actor(db,staff)
 await db.exec('update deal_quotes set selling_price_jpy=501');await assert.rejects(db.query('insert into factory_purchase_orders(deal_id,source_quote_id) values($1,$2)',[deal,quote]),/Formal PO/);await assert.rejects(db.query('insert into shipment_plans(deal_id) values($1)',[deal]),/shipment balance/)
 }finally{await db.close()}}})
test('legacy snapshots default full payment; terms preview is staff-only and half odd-yen rounding is deterministic',async()=>{const db=await paymentSetup();try{
 const b=await invoice(db);await assert.rejects(cmd(db,'advance_paid',{packet_id:b.packet_id}),/upfront/)
 const id=await document(db);await actor(db,foreign);await assert.rejects(db.query("select preview_client_document_with_terms($1,null,'postpaid','after_delivery')",[id]),/Sales/);await actor(db,staff)
 const rules=(await db.query<any>("select client_payment_conditions(1101,'half_prepaid','after_delivery') r")).rows[0].r;assert.equal(rules.upfront_jpy,'551');assert.equal(rules.shipment_required_jpy,'551')
 await assert.rejects(db.query("select client_payment_conditions(1101,'postpaid','before_shipment')"),/timing/)
 await assert.rejects(db.query("select client_payment_conditions(1101,null,'before_shipment')"),/Explicit/)
 }finally{await db.close()}})

test('customer revision loop creates a new payment-condition version without altering the rejected quote or approving its invoice',async()=>{const db=await paymentSetup();try{
 const first=await termsPublish(db,await document(db),null,'full_prepaid','before_shipment');await actor(db,client);await cmd(db,'respond_quote',{packet_id:first.published.packet_id,decision:'revision_requested',note:'Synthetic request for half payment'});await actor(db,staff)
 await assert.rejects(cmd(db,'advance_quote',{packet_id:first.published.packet_id}),/approval/)
 const second=await termsPublish(db,await document(db),null,'half_prepaid','after_delivery');await actor(db,client);await cmd(db,'respond_quote',{packet_id:second.published.packet_id,decision:'approved',note:'Synthetic agreement to revised conditions'});await actor(db,staff);await cmd(db,'advance_quote',{packet_id:second.published.packet_id})
 const bill=await termsPublish(db,await document(db,'invoice'),second.published.packet_id,'full_prepaid','before_shipment');assert.equal(bill.expected.payment_conditions.mode,'half_prepaid');assert.equal(bill.expected.payment_conditions.balance_due,'after_delivery')
 const original=(await db.query<any>('select status,snapshot from client_document_packets where id=$1',[first.published.packet_id])).rows[0];assert.equal(original.status,'superseded');assert.equal(original.snapshot.payment_conditions.mode,'full_prepaid')
 assert.equal((await db.query<any>('select decision from client_document_responses where packet_id=$1',[first.published.packet_id])).rows[0].decision,'revision_requested')
 }finally{await db.close()}})

async function correctionSetup(){const db=await paymentSetup();await db.exec("alter table clients add column email text;update clients set email='customer@example.test'");await db.exec(await readFile('supabase/migrations/20261001180000_client_document_corrections_v1.sql','utf8'));return db}
const totals=async(db:PGlite,packet:string)=>(await db.query<any>('select client_payment_totals($1) r',[packet])).rows[0].r
async function reissue(db:PGlite,packet:string,doc:string,key=randomUUID()){
 const expected=(await db.query<any>('select preview_client_reissue($1,$2) r',[packet,doc])).rows[0].r
 return cmd(db,'reissue_invoice',{packet_id:packet,document_id:doc,expected,reason:'Synthetic identical-obligation document correction',same_obligation_confirmed:true},key)
}
test('same-obligation invoice reissue carries cash once; old receipt and number remain, changing amount or parallel duplicate reissue is denied',async()=>{const db=await correctionSetup();try{
 const bill=await termsInvoice(db,'half_prepaid','after_delivery'),id=bill.published.packet_id;await termsReceipt(db,id,'550','SYNTH-CARRY-1');const newdoc=await document(db,'invoice'),revised=await reissue(db,id,newdoc)
 assert.deepEqual(await totals(db,revised.packet_id),{gross_jpy:'550',refund_jpy:'0',net_jpy:'550'});assert.equal((await db.query<any>('select status from client_document_packets where id=$1',[id])).rows[0].status,'superseded');assert.equal((await db.query<any>('select packet_id from client_payment_receipts')).rows[0].packet_id,id)
 await assert.rejects(reissue(db,id,await document(db,'invoice')),/Current invoice/)
 await actor(db,client);const ctx=(await db.query<any>('select client_finance_context($1,null) r',[revised.packet_id])).rows[0].r;assert.equal(ctx.confirmed_jpy,'550');assert.equal(ctx.paid_in_full,false);await actor(db,staff);await cmd(db,'advance_paid',{packet_id:revised.packet_id})
 const bad=await document(db,'invoice');await db.query("update documents set metadata=jsonb_set(metadata,'{payment_due_date}','\"2026-11-30\"') where id=$1",[bad]);await assert.rejects(reissue(db,revised.packet_id,bad),/identical invoice obligation/)
 const next=await reissue(db,revised.packet_id,await document(db,'invoice'));assert.deepEqual(await totals(db,next.packet_id),{gross_jpy:'550',refund_jpy:'0',net_jpy:'550'});assert.equal((await db.query<any>('select count(*) n from client_document_packets where document_type=\'invoice\' and status=\'active\'')).rows[0].n,1)
 }finally{await db.close()}})
test('manual refund is append-only bank evidence: gross remains, net gates progression, duplicate/over-refund/client writes fail',async()=>{const db=await correctionSetup();try{
 const bill=await termsInvoice(db,'half_prepaid','before_shipment'),id=bill.published.packet_id;await termsReceipt(db,id,'550','SYNTH-INCOMING');await cmd(db,'advance_paid',{packet_id:id})
 const input={packet_id:id,amount_jpy:'100',refunded_on:'2026-10-01',bank_reference:'SYNTH-REFUND',reason:'Synthetic manual refund executed outside app',bank_confirmed:true},key=randomUUID();await actor(db,client);await assert.rejects(cmd(db,'record_refund',input,key),/Client response/);await actor(db,staff)
 const r=await cmd(db,'record_refund',input,key);assert.equal(r.money_transfer_executed,false);assert.deepEqual(await cmd(db,'record_refund',input,key),r);assert.deepEqual(await totals(db,id),{gross_jpy:'550',refund_jpy:'100',net_jpy:'450'})
 await assert.rejects(cmd(db,'record_refund',input),/unique/);await assert.rejects(cmd(db,'record_refund',{...input,amount_jpy:'451',bank_reference:'SYNTH-OVER'}),/exceeds received/)
 await assert.rejects(db.query('insert into factory_purchase_orders(deal_id,source_quote_id) values($1,$2)',[deal,quote]),/upfront receipt/)
 await assert.rejects(cmd(db,'cancel_packet',{packet_id:id,reason:'Synthetic'}),/accounting correction/)
 await cmd(db,'record_refund',{...input,amount_jpy:'450',bank_reference:'SYNTH-REMAINING'});assert.equal((await totals(db,id)).net_jpy,'0');await cmd(db,'cancel_packet',{packet_id:id,reason:'Synthetic refund complete'});assert.equal((await db.query<any>('select sum(amount_jpy) v from client_payment_receipts')).rows[0].v,'550')
 await assert.rejects(db.exec('delete from client_finance_requests'),/immutable/)
 }finally{await db.close()}})
test('resend needs explicit recipient request and accepted predecessor; reservation/result loss and cross-actor finish never allow another send',async()=>{const db=await correctionSetup();try{
 const bill=await invoice(db),packet=bill.packet_id,payload={from:'sender@example.test',to:'customer@example.test',token:bill.token,pdf_sha256:'a'.repeat(64)},input={packet_id:packet,mail_payload:payload,reason:'Synthetic explicit recipient request',recipient_requested:true}
 await assert.rejects(cmd(db,'reserve_document_resend',input),/Previous send uncertain/)
 const original=(await db.query<any>('select claim_client_document_email($1,$2) r',[packet,JSON.stringify(payload)])).rows[0].r;await db.query("select finish_client_document_email($1,$2,'accepted','synthetic-original')",[packet,original.attempt_id]);await assert.rejects(cmd(db,'reserve_document_resend',{...input,recipient_requested:false}),/explicit recipient/)
 const key=randomUUID(),attempt=await cmd(db,'reserve_document_resend',input,key);assert.equal(attempt.claimed,true);assert.deepEqual(await cmd(db,'reserve_document_resend',input,key),{...attempt,claimed:false});await assert.rejects(cmd(db,'reserve_document_resend',input),/Previous send uncertain/)
 await actor(db,client);await assert.rejects(db.query("select finish_client_document_resend($1,'accepted','fake')",[attempt.attempt_id]),/staff/);await actor(db,staff)
 await db.query("select finish_client_document_resend($1,'accepted','synthetic-resend')",[attempt.attempt_id]);await db.query("select finish_client_document_resend($1,'accepted','synthetic-resend')",[attempt.attempt_id]);const next=await cmd(db,'reserve_document_resend',input);assert.equal(next.previous_attempt_id,attempt.attempt_id)
 await db.query("select finish_client_document_resend($1,'unknown',null)",[next.attempt_id]);await assert.rejects(cmd(db,'reserve_document_resend',input),/Previous send uncertain/);assert.equal((await db.query<any>('select count(*) n from client_finance_requests where operation=\'reserve_document_resend\'')).rows[0].n,2)
 }finally{await db.close()}})
test('expired-link renewal preserves PDF snapshot and amounts; pending bank report blocks reissue and old tokens remain invalid',async()=>{const db=await correctionSetup();try{
 const bill=await invoice(db);await assert.rejects(cmd(db,'renew_link',{packet_id:bill.packet_id}),/still valid/)
 await db.query("update client_document_links set revoked_at=now() where packet_id=$1",[bill.packet_id]);const renewed=await cmd(db,'renew_link',{packet_id:bill.packet_id});assert.notEqual(renewed.token,bill.token)
 await actor(db,client);await assert.rejects(db.query('select client_finance_context($1,$2)',[bill.packet_id,bill.token]),/expired/);assert.ok((await db.query<any>('select client_finance_context($1,$2) r',[bill.packet_id,renewed.token])).rows[0].r)
 await cmd(db,'report_payment',{packet_id:bill.packet_id,amount_jpy:'100',paid_on:'2026-10-01',reference:'Synthetic pending report'});await actor(db,staff);await assert.rejects(reissue(db,bill.packet_id,await document(db,'invoice')),/review pending/)
 assert.equal((await db.query<any>("select has_function_privilege('anon','preview_client_reissue(uuid,uuid)','execute') a,has_function_privilege('authenticated','client_payment_totals(uuid)','execute') b")).rows[0].a,false);assert.equal((await db.query<any>("select has_function_privilege('authenticated','client_payment_totals(uuid)','execute') b")).rows[0].b,false)
 }finally{await db.close()}})

test('pre-order price renegotiation requires customer approval of cash allocation, preserves old facts and refuses existing PO',async()=>{
 const db=await correctionSetup();await db.exec(await readFile('supabase/migrations/20261001190000_client_price_renegotiation_v1.sql','utf8'))
 const first=(await termsInvoice(db,'full_prepaid','before_shipment')).published;await actor(db,client);const report=await cmd(db,'report_payment',{packet_id:first.packet_id,amount_jpy:'500',paid_on:'2026-10-01',reference:'Synthetic old funds'});await actor(db,staff);await cmd(db,'confirm_receipt',{packet_id:first.packet_id,report_id:report.report_id,amount_jpy:'500',received_on:'2026-10-01',bank_reference:'SYNTH-OLD-'+randomUUID(),bank_confirmed:true})
 const olddoc=(await db.query<any>('select snapshot from client_document_packets where id=$1',[first.packet_id])).rows[0].snapshot
 await db.query('update deal_quotes set selling_price_jpy=700,total_billing_jpy=1400,total_billing_tax_jpy=1540 where id=$1',[quote])
 async function revisedDoc(type:string){const id=await document(db,type);const m=(await db.query<any>('select metadata from documents where id=$1',[id])).rows[0].metadata;m.snapshot.quotes[0]={...m.snapshot.quotes[0],selling_price_jpy:700,total_billing_jpy:1400,total_billing_tax_jpy:1540};await db.query('update documents set metadata=$2 where id=$1',[id,JSON.stringify(m)]);return id}
 const quotedoc=await revisedDoc('quotation'),expected=(await db.query<any>('select preview_client_document_with_terms($1,null) r',[quotedoc])).rows[0].r
 await assert.rejects(cmd(db,'publish_document',{document_id:quotedoc,expected}),/Explicit pre-order/)
 const approved=await cmd(db,'publish_document',{document_id:quotedoc,expected,reprice_invoice_id:first.packet_id,reprice_confirmed:true,reason:'Customer price revision'})
 await actor(db,client);await assert.rejects(cmd(db,'respond_quote',{packet_id:approved.packet_id,decision:'approved',note:''}),/carry confirmation/);await cmd(db,'respond_quote',{packet_id:approved.packet_id,decision:'approved',note:'New total and carry agreed',payment_carry_confirmed:true});await actor(db,staff)
 const newdoc=await revisedDoc('invoice'),replacement=(await db.query<any>('select preview_client_price_reissue($1,$2,$3) r',[first.packet_id,newdoc,approved.packet_id])).rows[0].r
 await db.exec('begin');await cmd(db,'record_refund',{packet_id:first.packet_id,amount_jpy:'100',refunded_on:'2026-10-01',bank_reference:'SYNTH-REPRICE-REFUND-'+randomUUID(),reason:'Synthetic bank refund after approval',bank_confirmed:true});await assert.rejects(db.query('select preview_client_price_reissue($1,$2,$3)',[first.packet_id,newdoc,approved.packet_id]),/allocation changed/);await db.exec('rollback');
 await actor(db,client);await assert.rejects(db.query('select preview_client_price_reissue($1,$2,$3)',[first.packet_id,newdoc,approved.packet_id]),/Sales or administrator/);await actor(db,staff);
 const corrected=await cmd(db,'reissue_priced_invoice',{packet_id:first.packet_id,document_id:newdoc,approval_packet_id:approved.packet_id,expected:replacement,reason:'Customer agreed replacement',payment_allocation_confirmed:true})
 await actor(db,client);const context=(await db.query<any>('select client_finance_context($1) r',[corrected.packet_id])).rows[0].r;assert.equal(context.snapshot.total,'1540');assert.equal(context.confirmed_jpy,'500');assert.equal(context.current_price,true)
 assert.deepEqual((await db.query<any>('select snapshot from client_document_packets where id=$1',[first.packet_id])).rows[0].snapshot,olddoc);assert.equal((await db.query<any>('select packet_id from client_payment_receipts')).rows[0].packet_id,first.packet_id)
 await actor(db,staff);await db.exec('alter table factory_purchase_orders disable trigger guard_financed_factory_order');await db.query('insert into factory_purchase_orders(id,deal_id,source_quote_id) values($1,$2,$3)',[randomUUID(),deal,quote]);await assert.rejects(db.query('select preview_client_price_reissue($1,$2,$3)',[corrected.packet_id,await revisedDoc('invoice'),approved.packet_id]),/Pre-order/)
 await db.close()
})

test('顧客向け一覧は訂正・回答・着金・実価格の変更を反映し、他社・トークン・振込参照を出さない',async()=>{
 const db=await correctionSetup()
 try{
  await db.exec(await readFile('supabase/migrations/20261001190000_client_price_renegotiation_v1.sql','utf8'))
  await db.exec(await readFile('supabase/migrations/20261230111500_phase1_customer_documents.sql','utf8'))
  await db.exec('grant usage on schema auth to authenticated;grant select on profiles to authenticated')
  const read=async(id:string,active=false)=>{
    await actor(db,id);await db.exec('set role authenticated')
    try{
      const result=await db.query<{id:string;stage:string;status:string;total:string}>('select * from phase1_customer_documents($1)',[active])
      assert.doesNotMatch(JSON.stringify(result.rows),/token|REFERENCE|bank_|note|created_by|factory_|snapshot|lines/)
      return result.rows
    }finally{await db.exec('reset role');await actor(db,staff)}
  }
  const stage=async(packet:string)=>(await read(client)).find(r=>r.id===packet)?.stage
  const detail=async(packet:string)=>{
    await actor(db,client)
    try{
      const raw=(await db.query<{body:Record<string,unknown>}>('select client_finance_context($1,null) body',[packet])).rows[0].body
      const parsed=documentReview(packet,raw)
      assert.ok(parsed)
      assert.doesNotMatch(JSON.stringify(parsed),/REFERENCE|bank_|created_by|factory_|internal|account_holder|quote_id/)
      for(const override of [{current_price:null},{packet_id:foreign},{reports:{}},{confirmed_jpy:undefined}])
        assert.equal(documentReview(packet,{...raw,...override}),null)
      return parsed
    }finally{await actor(db,staff)}
  }
  const quote1=(await termsPublish(db,await document(db),null,'full_prepaid','before_shipment')).published.packet_id
  assert.equal(await stage(quote1),'reply')
  const shared=await detail(quote1)
  assert.equal(shared.kind,'current')
  assert.equal(shared.snapshot.payment_conditions?.mode,'full_prepaid')
  for(const update of [{number:null},{total:null},{lines:[]},{lines:[{gross:1}]},{tax:'NaN'},
    {due_date:'2027-02-29'},{payment_conditions:{...shared.snapshot.payment_conditions,mode:'UNKNOWN'}},
    {payment_conditions:{...shared.snapshot.payment_conditions,total_jpy:'0'}}]){
    assert.equal(reviewSnapshot({...shared.snapshot,...update}),null)
  }
  assert.deepEqual(await read(foreign),[])
  await assert.rejects(read(staff),/PORTAL_DENIED/)
  await actor(db,client)
  await cmd(db,'respond_quote',{packet_id:quote1,decision:'revision_requested',note:'SYNTHETIC-REVISION'})
  assert.equal(await stage(quote1),'revision')
  const quote2=(await termsPublish(db,await document(db),null,'full_prepaid','before_shipment')).published.packet_id
  assert.equal(await stage(quote1),'history')
  assert.equal(await stage(quote2),'reply')
  assert.deepEqual((await read(client,true)).map(p=>p.id),[quote2])
  await actor(db,client)
  await cmd(db,'respond_quote',{packet_id:quote2,decision:'approved',note:'OK'})
  assert.equal(await stage(quote2),'approved')
  await cmd(db,'advance_quote',{packet_id:quote2})
  const inv=(await termsPublish(db,await document(db,'invoice'),quote2,'full_prepaid','before_shipment')).published.packet_id
  assert.equal(await stage(inv),'invoice')
  const amount=(await read(client)).find(p=>p.id===inv)!.total
  await actor(db,client)
  const sent=await cmd(db,'report_payment',{packet_id:inv,amount_jpy:amount,paid_on:'2026-10-01',reference:'REFERENCE-SYNTH'})
  assert.equal(await stage(inv),'pending')
  const pending=await detail(inv)
  assert.equal(pending.kind,'current')
  assert.equal(pending.reports[0].status,'pending')
  await cmd(db,'confirm_receipt',{packet_id:inv,report_id:sent.report_id,amount_jpy:amount,received_on:'2026-10-01',
    bank_reference:'REFERENCE-'+randomUUID(),bank_confirmed:true})
  assert.equal(await stage(inv),'settled')
  const settled=await detail(inv)
  assert.equal(settled.kind,'current')
  assert.equal(settled.confirmed,amount)
  await db.exec('update deal_quotes set selling_price_jpy=501')
  assert.equal(await stage(inv),'hold')
  await actor(db,client)
  assert.equal(documentReview(inv,(await db.query<{body:unknown}>('select client_finance_context($1,null) body',[inv])).rows[0].body)?.kind,'hold')
  await actor(db,staff)
  assert.equal(await stage(quote2),'hold')
  await db.exec('update deal_quotes set selling_price_jpy=500')
  for(const bad of [{total:'1100',lines:[]},{total:'bad',lines:[],number:'EXAMPLE'},
    {total:'1000',lines:'legacy',number:'EXAMPLE',due_date:'2027-02-29'}]){
    const older=await document(db)
    await db.query("insert into client_document_packets (id,client_id,deal_id,document_id,snapshot,document_type,status,created_by) values($1,$2,$3,$4,$5,'quotation','superseded',$6)",
      [randomUUID(),party,deal,older,JSON.stringify(bad),staff])
  }
  const mixed=await read(client)
  assert.equal(mixed.filter(x=>x.stage==='history').length,4)
  assert.equal(mixed.find(x=>x.id===inv)?.stage,'settled')
  assert.ok(mixed.some(x=>x.stage==='history'&&x.total===null))
  await actor(db,client)
  await db.exec('set role authenticated')
  const paged=async(offset:number,limit:number)=>(await db.query<{id:string;record_count:number}>(
    'select * from phase1_customer_documents(false,$1,$2)',[offset,limit])).rows
  const all=[...await paged(0,2),...await paged(2,2),...await paged(4,2)]
  assert.deepEqual(all.map(r=>r.id),mixed.map(r=>r.id))
  assert.ok(all.every(r=>Number(r.record_count)===mixed.length))
  await assert.rejects(paged(-1,1),/WINDOW_INVALID/)
  await assert.rejects(paged(0,501),/WINDOW_INVALID/)
  await actor(db,foreign)
  assert.deepEqual(await paged(0,2),[])
 }finally{await db.close()}
})
