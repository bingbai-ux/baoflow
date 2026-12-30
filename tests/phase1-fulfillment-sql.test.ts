import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { shippingOrders, shippingRows, type ShippingAudience } from '../src/lib/shipping/queue'

// In-memory only. Synthetic input for the real shipment, partial QC allocation
// and Phase 1 migrations. File metadata below is not a test of actual file bytes.
const id = Object.fromEntries([
  'staff','factory','foreign','export','international','import','domestic','replacement','client','stranger',
  'factoryOrg','clientOrg','forwarder','domesticOrg','deal','order','revision','submission','terms','variant',
  'overall','packing','video','label','food','lot','product','legacy','legacyDeal','otherOrder','agreement','quote',
].map(name => [name,randomUUID()])) as Record<string,string>
const parts = ['export','international','import','domestic']
const fixture = `
create role anon;
create role authenticated;
create schema auth;
create schema storage;
create schema bao_spec;
create table bao_spec.files(id uuid,order_id uuid,kind text,uploaded_at timestamptz default clock_timestamp());
create table bao_spec.decisions(file_id uuid,party text,verdict text);
create type simple_status as enum('data_confirmed','in_production','shipped','delivered');
create table profiles(id uuid primary key,role text,client_id uuid,factory_id uuid,logistics_partner_id uuid,display_name text);
create function auth.uid() returns uuid language sql as $$select nullif(current_setting('test.actor',true),'')::uuid$$;
grant usage on schema auth to authenticated;
create function is_staff() returns boolean language sql security definer as $$select coalesce((select role='sales' from profiles where id=auth.uid()),false)$$;
create table clients(id uuid primary key,company_name text,default_delivery_address text);
alter table clients add column email text;
create table factories(id uuid primary key);
create table logistics_partners(id uuid primary key,company_name text,address text,partner_kind text,is_active boolean);
create table system_settings(company_info_phase1 jsonb);
create table deals(id uuid primary key,client_id uuid,archived_at timestamptz,simple_status simple_status default 'in_production',master_status text,sales_user_id uuid,process_stage smallint default 8,waiting_on text,last_activity_at timestamptz);
create table deal_products(id uuid primary key,deal_id uuid,shipping_address_full text,shipping_recipient_name text,shipping_phone text);
create table deal_product_variants(id uuid primary key,product_id uuid);
create table order_agreements(deal_id uuid,status text,snapshot jsonb);
insert into order_agreements values ('${id.deal}','agreed','{"revision":"${id.agreement}","client_name":"Synthetic customer","issuer":{"name":"Approved issuer","address":"Agreed address","private_field":"secret"},"lines":[{"quote_id":"${id.quote}","quantity":100,"quantity_unit":"巻"}]}');
create table deal_shipments(deal_id uuid primary key);
create table deal_receipts(deal_id uuid);
create table deal_status_history(deal_id uuid,from_status text,to_status text,from_simple_status simple_status,to_simple_status simple_status,changed_by uuid,kind text,note text);
create table notifications(user_id uuid,deal_id uuid,type text,status text,content text);
create table factory_purchase_orders(id uuid primary key,deal_id uuid,factory_id uuid,status text,quantity int,snapshot jsonb,order_no text);
create table factory_production_starts(order_id uuid primary key);
create table factory_qc_assets(id uuid primary key,order_id uuid,kind text,object_path text,mime text,byte_size bigint,sha256 text,created_at timestamptz default now());
create table storage.objects(name text,bucket_id text,metadata jsonb,user_metadata jsonb);
create table factory_qc_submissions(id uuid primary key,order_id uuid,version int,quantity int,asset_ids uuid[]);
create table factory_qc_reviews(id uuid primary key,order_id uuid,submission_id uuid,decision text);
create table factory_qc_requests(id uuid);
create table factory_terms_agreements(order_id uuid,terms_id uuid);
create table factory_final_terms(id uuid,balance_due text,total_usd numeric);
create table factory_bank_acknowledgments(order_id uuid,amount_usd numeric);
create table inbound_shipments(id uuid,purchase_order_id uuid,status text);
create table inbound_shipment_items(id uuid,shipment_id uuid,expected_quantity int);
create function bao_spec.require_proof(po factory_purchase_orders) returns void language plpgsql as $$
  begin if current_setting('test.proof',true)='stale' then raise exception 'stale artwork'; end if; end $$;
create function keep_factory_workflow_history() returns trigger language plpgsql as $$begin raise exception 'History immutable';end$$;
create function factory_order_ship_ready(p_order_id uuid) returns boolean language sql as $$select false$$;
create function set_deal_simple_status(did uuid,next simple_status,note text,expected simple_status) returns jsonb language plpgsql as $$
  begin
    update deals set simple_status=next where id=did and simple_status=expected;
    if not found then raise exception 'stale transition'; end if;
    insert into deal_status_history(deal_id,from_simple_status,to_simple_status) values(did,expected,next);
    return '{}';
  end$$;
insert into clients values('${id.clientOrg}','Synthetic customer','Customer destination','dummy@example.test');
insert into factories values('${id.factoryOrg}');
insert into profiles values
  ('${id.staff}','sales',null,null,null,'Staff'),('${id.factory}','factory',null,'${id.factoryOrg}',null,'Factory'),
  ('${id.foreign}','factory',null,gen_random_uuid(),null,'Third party'),
  ('${id.client}','client','${id.clientOrg}',null,null,'Customer'),('${id.stranger}','client',gen_random_uuid(),null,null,'Stranger'),
  ${[...parts,'replacement'].map(s=>`('${id[s]}','logistics',null,null,'${s==='domestic'?id.domesticOrg:id.forwarder}','${s}')`).join(',')};
insert into logistics_partners values ('${id.forwarder}','Synthetic carrier CN','Origin depot','shipping',true),
  ('${id.domesticOrg}','Synthetic carrier JP','Destination depot','shipping',true);
insert into system_settings values ('{"name":"Synthetic issuer","address":"Issuer test address","private_field":"private"}');
insert into deals(id,client_id,master_status,sales_user_id) values ('${id.deal}','${id.clientOrg}','M01','${id.staff}'),
  ('${id.legacyDeal}','${id.clientOrg}','M01','${id.staff}');
insert into deal_products values ('${id.product}','${id.deal}','Customer destination','Customer recipient','000');
insert into deal_product_variants values ('${id.variant}','${id.product}');
insert into factory_purchase_orders values
  ('${id.order}','${id.deal}','${id.factoryOrg}','ordered',100,'{"spec_revision":"${id.revision}","variant_id":"${id.variant}","quantity_unit":"巻","food_inspection_required":true,"item_name":"Roll film","secret_cost":"synthetic-amount"}','Internal-PO'),
  ('${id.legacy}','${id.legacyDeal}','${id.factoryOrg}','ordered',100,'{"item_name":"Legacy"}','Legacy-PO');
alter table factory_purchase_orders add column source_quote_id uuid;
update factory_purchase_orders set source_quote_id='${id.quote}',snapshot=snapshot||'{"agreement_revision":"${id.agreement}"}' where id='${id.order}';
insert into factory_production_starts values('${id.order}');
insert into factory_final_terms values('${id.terms}','before_shipment',100);
insert into factory_terms_agreements values('${id.order}','${id.terms}');
insert into factory_bank_acknowledgments values('${id.order}',100);
alter table factory_production_starts add column expected_completion_on date default current_date+10;
alter table factory_final_terms add column order_id uuid default '${id.order}', add column upfront_usd numeric default 100;
alter table factories add column bank_info jsonb;
create table factory_transfer_reports(order_id uuid,amount_usd numeric);
insert into factory_transfer_reports values('${id.order}',100);
create table production_sample_rounds(deal_id uuid,round integer,result text);
create function my_factory_id() returns uuid language sql security definer as $$select factory_id from public.profiles where id=auth.uid() and role='factory'$$;
create function current_app_role() returns text language sql security definer as $$select role from public.profiles where id=auth.uid()$$;
create function bao_spec.customer_funded(d uuid) returns boolean language sql as $$select true$$;
create function bao_spec.in_custody(f uuid) returns boolean language sql as $$select true$$;
insert into factory_qc_assets(id,order_id,kind,object_path,mime,byte_size,sha256) values
  ${['overall','packing','video','label'].map((name,index)=>`('${id[name]}','${id.order}','${name==='label'?'packing_photo':name==='video'?'video':name+'_photo'}','${name}','${name==='video'?'video/mp4':'image/png'}',1024,repeat('${index}',64))`).join(',')};
insert into storage.objects select object_path,'factory-qc',jsonb_build_object('size',byte_size,'mimetype',mime),jsonb_build_object('sha256',sha256) from factory_qc_assets;
insert into factory_qc_submissions values('${id.submission}','${id.order}',1,100,array['${id.overall}','${id.packing}','${id.video}']::uuid[]);
insert into factory_qc_reviews values(gen_random_uuid(),'${id.order}','${id.submission}','approved');
`
async function setup(db:PGlite) {
  await db.exec(fixture)
  for (const file of ['20261001145000_shipment_workflow_v1','20261001170000_partial_factory_qc_v1','20261230091000_phase1_fulfillment','20261230124000_phase1_factory_work']) {
    await db.exec(await readFile(`supabase/migrations/${file}.sql`,'utf8'))
  }
  await db.exec(`set role authenticated; set test.actor='${id.staff}'`)
}

const day = (days=0) => new Date(Date.now() + (days*24 + 9)*3600000).toISOString().slice(0,10)
const assignment = (s:string) => ({actor_id:id[s],partner_id:s==='domestic'?id.domesticOrg:id.forwarder,due_on:day(7),expires_at:day(10)+'T00:00:00Z'})
const assignees = Object.fromEntries(parts.map(s=>[s,assignment(s)]))
const food = { expected_revision:0, approved:true, certificate:'Synthetic reference C1', examiner:'Synthetic examiner', manufacturer:'Factory certificate', material_scope:'Film and inks', inspection_required:true, filing_required:true }
const lot = { quantity:100,lot_code:'L1',expected_allocated:0,submission_id:id.submission }
const clearance = { expected_revision:0,submission_id:id.submission,label_id:id.label,food_id:id.food }
const release = (qty:number,remaining:number) => ({...clearance,lot_id:id.lot,expected_remaining:remaining,quantity:qty,shipping_ref:'S'+remaining,cartons:2,
  china_address:'CN pickup',destination_address:'JP customer location',phone:'000-1111',recipient:'Private recipient',instruction_ref:'Staff proof',
  method:'sea',pickup_on:day(),legs:assignees})
type Params=Record<string,unknown>
function helpers(db:PGlite) {
  const actor = (role:string)=>db.query("select set_config('test.actor',$1,false)",[id[role]])
  const rpc = async (op:string,input:Params,key:string=randomUUID()) => (await db.query<{v:Record<string,string>}>(
    'select fulfillment_command_v1($1,$2,$3,$4) v',[key,id.order,op,{confirmed:true,spec_revision:id.revision,unit:'巻',evidence:'Synthetic evidence',...input}])).rows[0].v
  const context = async () => (await db.query<{v:{order:{plans:Record<string,unknown>[];labels?:unknown;food?:unknown}}}>(
    'select fulfillment_context_v1(null,$1) v',[id.order])).rows[0].v.order
  const count = async (table:string)=>(await db.query<{n:number}>(`select count(*)::int n from ${table}`)).rows[0].n
  const report = async (role:string,plan:string,kind:string,overrides:Params={})=>{
    await actor(role)
    const data=await context()
    const active=data.plans.find(p=>p.id===plan)!
    const legs=active.legs as {id:string}[]
    const stamp=(await db.query<{v:string}>('select clock_timestamp()::text v')).rows[0].v
    return rpc('report',{plan_id:plan,kind,source:'Synthetic report',reference:role+'-track',occurred_at:stamp,
      clearance_id:active.clearance_id,leg_id:legs[0]?.id,...overrides})
  }
  const inspect = (plan:string,accepted:number,defective:number,prior=0,bad=0,overrides:Params={})=>rpc('inspect',{
    plan_id:plan,received_on:day(),accepted,defective,expected_accepted:prior,expected_defective:bad,...overrides})
  const queue=async (audience:ShippingAudience,orderId:string|null=null)=>{
    const data=(await db.query<{v:unknown}>('select phase1_shipping_queue($1,$2) v',[audience,orderId])).rows[0].v
    const scoped=shippingOrders(audience,data)
    assert.ok(scoped)
    return scoped
  }
  return { actor,rpc,context,count,report,inspect,queue }
}

test('Phase 1 typed queue includes each pre-shipment proof state only for its owner',async()=>{
  const db=new PGlite()
  try {
    await setup(db)
    const {actor,queue}=helpers(db)
    const file=randomUUID()
    const fixtureStep=(sql:string)=>db.exec('reset role;'+sql+';set role authenticated')
    await fixtureStep('delete from factory_production_starts')
    await actor('client')
    assert.deepEqual(await queue('client',id.legacy),[])
    assert.equal((await queue('client')).length,1)
    assert.equal((await queue('client',id.order))[0].proof,'upload')
    assert.equal((await queue('client'))[0].case_id,id.deal)
    assert.equal(shippingRows('client',await queue('client'))[0].planId,null)
    await fixtureStep(`insert into bao_spec.files values('${file}','${id.order}','proof',now())`)
    assert.equal((await queue('client'))[0].proof,'review')
    await fixtureStep(`insert into bao_spec.decisions values('${file}','client','approve')`)
    assert.equal((await queue('client'))[0].proof,'factory')
    await fixtureStep(`insert into bao_spec.decisions values('${file}','factory','return')`)
    assert.equal((await queue('client'))[0].proof,'returned')
    await fixtureStep("update bao_spec.decisions set verdict='approve'")
    assert.equal((await queue('client'))[0].proof,'approved')
    await assert.rejects(queue('logistics',id.order),/担当/)
    await actor('factory')
    assert.equal((await queue('factory',id.order))[0].id,id.order)
    assert.equal((await queue('factory',id.order))[0].case_id,undefined)
    await actor('stranger')
    assert.deepEqual(await queue('client'),[])
    await assert.rejects(queue('client',id.order),/担当/)
    await actor('domestic')
    assert.deepEqual(await queue('logistics'),[])
    await actor('client')
    await fixtureStep("update deals set archived_at=now()")
    assert.deepEqual(await queue('client'),[])
    await assert.rejects(queue('client',id.order),/担当/)
    await db.exec('set role anon')
    await assert.rejects(queue('client'),/permission/)
  } finally { await db.close() }
})

test('Phase 1 release blockers, old path protection, role isolation and reassignment',async()=>{
  const db=new PGlite()
  try {
    await setup(db)
    const {actor,rpc,context,count,report,queue}=helpers(db)
    await assert.rejects(rpc('lot',{...lot,unit:'個'}),/単位/)
    await assert.rejects(rpc('lot',{...lot,quantity:'1.2'}),/整数/)
    await assert.rejects(rpc('lot',{...lot,quantity:101}),/数量/)
    await assert.rejects(rpc('lot',{...lot,submission_id:randomUUID()}),/証跡/)
    await assert.rejects(rpc('lot',{...lot,spec_revision:randomUUID()}),/仕様版/)
    await rpc('lot',lot,id.lot)
    await db.exec("set test.proof='stale'")
    await assert.rejects(rpc('release',release(20,100)),/stale artwork/)
    await db.exec("set test.proof='approved'")
    await assert.rejects(rpc('release',release(20,100)),/食品/)
    await assert.rejects(rpc('food',{...food,certificate:''}),/必須/)
    await assert.rejects(rpc('food',{...food,inspection_required:false}),/不要/)
    await rpc('food',food,id.food)
    await assert.rejects(rpc('release',{...release(20,100),label_id:id.packing}),/ラベル/)
    await assert.rejects(rpc('release',{...release(20,100),legs:{...assignees,export:assignment('factory')}}),/所属/)
    await assert.rejects(rpc('release',{...release(20,100),legs:{...assignees,domestic:{...assignment('domestic'),expires_at:day(-1)}}}),/期限/)
    await db.exec('reset role; update factory_bank_acknowledgments set amount_usd=90;set role authenticated')
    await assert.rejects(rpc('release',release(20,100)),/着金/)
    await db.exec('reset role; update factory_bank_acknowledgments set amount_usd=100;set role authenticated')
    assert.equal(await count('shipment_plans'),0)
    assert.equal(await count('fulfillment_legs'),0)
    const {plan_id}=await rpc('release',release(20,100))
    await db.exec('reset role')
    await assert.rejects(db.query('insert into deal_shipments values($1)',[id.deal]),/版付き/)
    await db.query('insert into deal_shipments values($1)',[id.legacyDeal])
    await assert.rejects(db.query("insert into factory_purchase_orders select $1,$2,factory_id,status,quantity,snapshot,order_no,source_quote_id from factory_purchase_orders where id=$3",[id.otherOrder,id.legacyDeal,id.order]),/重複/)
    await assert.rejects(db.query("insert into shipment_customer_receipts(plan_id,quantity,received_on,note,created_by) values($1,10,current_date,'old',$2)",[plan_id,id.client]),/検収/)
    await assert.rejects(db.query("insert into shipment_milestones(plan_id,kind,source,note,tracking_number,occurred_at,created_by) values($1,'factory_dispatched','old','old','old',now(),$2)",[plan_id,id.factory]),/区間/)
    await assert.rejects(db.exec('delete from fulfillment_lots'),/immutable/)
    await db.exec('set role anon')
    await assert.rejects(context(),/permission/)
    await db.exec('set role authenticated')
    const prepared={confirmed:true,quantity:1,method:'sea',food_required:'false',destination_source:'manual',partner_id:id.forwarder,
      logistics_actor_id:id.export,china_address:'source',china_source:'source',food_basis:'check',destination_address:'test',recipient:'test',phone:'000'}
    await assert.rejects(db.query("select shipment_command($1,$2,'prepare',$3)",[randomUUID(),id.order,prepared]),/ロット/)
    for(const outsider of ['stranger','foreign','replacement']){
      await actor(outsider)
      await assert.rejects(context(),/担当/)
      await assert.rejects(rpc('lot',lot),/担当/)
    }
    for(const role of ['factory','client',...parts]){
      await actor(role)
      const orders=await queue(role==='factory'||role==='client'?role:'logistics',id.order)
      assert.equal(orders[0].plans[0].id,plan_id)
      assert.doesNotMatch(JSON.stringify(orders),/Internal-PO|synthetic-amount|Staff proof|JP customer|Private recipient|CN pickup|Factory certificate/)
      const view=JSON.stringify(await context())
      assert.doesNotMatch(view,/synthetic-amount|secret_cost|Staff proof/)
      if(!['client','domestic'].includes(role)) assert.doesNotMatch(view,/Private recipient|JP customer location/)
      if(!['factory','export'].includes(role)) assert.doesNotMatch(view,/CN pickup/)
      if(role!=='import') assert.doesNotMatch(view,/Factory certificate/)
      if(role!=='factory') assert.doesNotMatch(view,/Internal-PO/)
      assert.equal(await count('fulfillment_loads'),0)
      await assert.rejects(db.exec('truncate fulfillment_loads'),/permission/)
      await assert.rejects(db.exec('insert into fulfillment_requests default values'),/permission/)
    }
    await actor('export')
    const leg=((await context()).plans[0].legs as {id:string}[])[0]
    await actor('staff')
    await rpc('assign',{plan_id,leg_id:leg.id,...assignment('replacement')})
    await actor('export')
    await assert.rejects(context(),/担当/)
    assert.deepEqual(await queue('logistics'),[])
    await assert.rejects(queue('logistics',id.order),/担当/)
    await actor('replacement')
    assert.equal((await queue('logistics',id.order))[0].plans[0].id,plan_id)
    assert.equal((await context()).plans.length,1)
    await actor('staff')
    const work=async()=>{
      await actor('factory')
      const row=await db.query<{step:string}>("select phase1_factory_work(array[$1::uuid])->($1::uuid)::text->>'step' as step",[id.order])
      return row.rows[0].step
    }
    assert.equal(await work(),'dispatch')
    await actor('staff')
    await rpc('food',{approved:false,expected_revision:1})
    assert.equal(await work(),'hold')
    await assert.rejects(report('factory',plan_id,'factory_dispatched'),/再承認/)
    await actor('staff')
    const newFood=await rpc('food',{...food,expected_revision:2})
    await rpc('reconfirm',{plan_id,...clearance,expected_revision:1,food_id:newFood.id})
    await assert.rejects(report('factory',plan_id,'factory_dispatched',{clearance_id:randomUUID()}),/再承認/)
    assert.equal(await work(),'dispatch')
    await report('factory',plan_id,'factory_dispatched')
    assert.equal(await work(),'allocate')
    await actor('replacement')
    assert.equal((await queue('logistics'))[0].plans[0].next,'china_received')
    await report('replacement',plan_id,'china_received')
    assert.equal((await queue('logistics'))[0].plans[0].next,'export_cleared')
    await actor('staff')
    await assert.rejects(rpc('reconfirm',{plan_id,...clearance,expected_revision:2,food_id:newFood.id}),/出荷前/)
    await db.exec(`reset role;update profiles set logistics_partner_id=null where id='${id.replacement}';set role authenticated`)
    await actor('replacement')
    await assert.rejects(context(),/担当/)
    assert.deepEqual(await queue('logistics'),[])
  } finally {await db.close()}
})


test('Phase 1 20/20/60 split, ordered import, partial receipt, defects, immutable delivery note and idempotency',async()=>{
  const db=new PGlite()
  try {
    await setup(db)
    const {actor,rpc,context,count,report,inspect,queue}=helpers(db)
    await rpc('food',food,id.food)
    await rpc('lot',{...lot,quantity:40},id.lot)
    const secondLot=await rpc('lot',{...lot,lot_code:'L2',quantity:60,expected_allocated:40})
    const key=randomUUID()
    const first=await rpc('release',release(20,40),key)
    assert.deepEqual(await rpc('release',release(20,40),key),first)
    await assert.rejects(rpc('release',release(30,40),key),/異なる/)
    await assert.rejects(rpc('release',release(20,40)),/未割当/)
    const split=[first,await rpc('release',release(20,20)),await rpc('release',{...release(60,60),lot_id:secondLot.id})]
    await assert.rejects(rpc('release',release(1,0)),/未割当/)
    assert.deepEqual((await context()).plans.map(p=>p.quantity),[20,20,60])
    for(const [index,{plan_id:pid}] of split.entries()){
      await actor('client')
      await assert.rejects(inspect(pid,10,0),/配達/)
      await assert.rejects(report('import',pid,'china_received'),/区間/)
      await assert.rejects(report('export',pid,'china_received'),/必要/)
      await report('import',pid,'food_filed') // Allowed in parallel with dispatch.
      await assert.rejects(report('factory',pid,'factory_dispatched',{occurred_at:'2099-01-01T00:00:00Z'}),/未来/)
      await report('factory',pid,'factory_dispatched')
      await assert.rejects(report('factory',pid,'factory_dispatched'),/既に/)
      await report('export',pid,'china_received')
      await assert.rejects(report('international',pid,'international_departed'),/必要/)
      await report('export',pid,'export_cleared')
      await report('international',pid,'international_departed')
      await report('international',pid,'japan_arrived')
      await assert.rejects(report('import',pid,'import_permit'),/必要/)
      await report('import',pid,'food_cleared')
      await assert.rejects(report('domestic',pid,'out_for_delivery'),/必要/)
      await report('import',pid,'import_permit')
      await report('domestic',pid,'out_for_delivery')
      await report('domestic',pid,'carrier_delivered')
      await actor('client')
      const viewed=await context()
      assert.equal(viewed.plans[index].accepted,0)
      assert.doesNotMatch(JSON.stringify(viewed),/import-track|factory-track|CN pickup/)
      assert.match(JSON.stringify(viewed),/domestic-track/)
      const qty=index===2?60:20
      const receipt=await inspect(pid,10,2)
      await assert.rejects(inspect(pid,10,0),/再確認/)
      await assert.rejects(inspect(pid,qty-10,0,10,2),/超えます/)
      await inspect(pid,qty-12,0,10,2)
      await actor('staff')
      await assert.rejects(rpc('document',{plan_id:pid}),/全数/)
      await actor('client')
      await assert.rejects(inspect(pid,2,0,qty-2,2,{resolves:randomUUID()}),/再検収/)
      await inspect(pid,2,0,qty-2,2,{resolves:receipt.id})
      assert.equal((await context()).plans[index].accepted,qty)
      await actor('staff')
      const document=await rpc('document',{plan_id:pid})
      const snapshot=(await db.query<{s:Record<string,unknown>}>('select shipment_delivery_context($1) s',[document.document_id])).rows[0].s
      assert.equal(snapshot.customer_name,'Synthetic customer')
      assert.equal(snapshot.shipping_ref,snapshot.order_no)
      assert.equal(snapshot.quantity,qty)
      assert.equal(snapshot.quantity_unit,'巻')
      assert.deepEqual(snapshot.issuer,{name:'Approved issuer',address:'Agreed address'})
      assert.equal(snapshot.destination_address,'JP customer location')
      assert.doesNotMatch(JSON.stringify(snapshot),/Internal-PO|private_field|synthetic-amount/)
    }
    await actor('client')
    const rows=shippingRows('client',await queue('client'))
    assert.deepEqual(rows.map(r=>r.quantity),[20,20,60])
    assert.ok(rows.every(r=>r.label==='納品書を確認' && r.unit==='巻' && r.tracking==='domestic-track'))
    assert.doesNotMatch(JSON.stringify(rows),/import-track|international-track|export-track|factory-track|Internal-PO/)
    await actor('export')
    const carrier=shippingRows('logistics',await queue('logistics'))
    assert.equal(carrier.length,3)
    assert.ok(carrier.every(r=>r.tracking==='export-track' && r.label==='配達済み'))
    assert.doesNotMatch(JSON.stringify(carrier),/domestic-track|import-track|international-track|factory-track|Internal-PO/)
    await actor('staff')
    assert.equal(await count('shipment_plans'),3)
    assert.equal(await count('shipment_delivery_documents'),3)
    assert.equal(await count('shipment_customer_receipts'),9)
    assert.equal((await db.query<{n:number}>('select sum(quantity)::int n from shipment_customer_receipts')).rows[0].n,100)
    await assert.rejects(db.query("select claim_shipment_email($1,'delivery',$2)",[first.plan_id,{to:'other@example.test'}]),/宛先/)
    await db.exec('reset role')
    assert.equal(await count('deal_shipments'),0)
    assert.equal(await count('deal_receipts'),0)
    assert.equal(await count('shipment_mail_receipts'),0)
    await db.exec('set role authenticated')
    await rpc('advance_shipped',{plan_id:first.plan_id})
    await assert.rejects(rpc('advance_delivered',{plan_id:first.plan_id}),/mail acceptance/)
    // No send. Model the existing provider reservation protocol entirely inside PGlite.
    for (const {plan_id} of split) {
      const docs=(await db.query<{document_number:string}>('select document_number from shipment_delivery_documents where plan_id=$1',[plan_id])).rows
      const args=[plan_id,{to:'dummy@example.test',attachment:docs[0].document_number+'.pdf',pdf_sha256:'f'.repeat(64)}]
      const reservation=(await db.query<{r:{attempt_id:string}}>("select claim_shipment_email($1,'delivery',$2) r",args)).rows[0].r
      await assert.rejects(db.query("select finish_shipment_email($1,'accepted',null)",[reservation.attempt_id]),/送信受付/)
      await db.query("select finish_shipment_email($1,'accepted','in-memory-only')",[reservation.attempt_id])
      const retry=(await db.query<{r:{claimed:boolean}}>("select claim_shipment_email($1,'delivery',$2) r",args)).rows[0].r
      assert.equal(retry.claimed,false)
    }
    await rpc('advance_delivered',{plan_id:first.plan_id})
    await db.exec('reset role')
    assert.deepEqual((await db.query('select simple_status,process_stage,waiting_on from deals where id=$1',[id.deal])).rows,
      [{simple_status:'delivered',process_stage:9,waiting_on:'none'}])
    assert.equal(await count('deal_status_history'),await count('fulfillment_requests'))
  } finally {await db.close()}
})
