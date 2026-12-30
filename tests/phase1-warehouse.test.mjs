import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID as uuid} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {PGlite} from '@electric-sql/pglite'

const migration = name => readFile(new URL('../supabase/migrations/'+name+'.sql',import.meta.url),'utf8')
const [client,other,warehouse,away,carrier,admin,sales,operator,peer,driver,customer,unassigned,product,otherProduct,request,inbound] = Array.from({length:16},uuid)
const q = (db,query,args=[]) => db.query(query,args).then(r=>r.rows)
const login = (db,user) => db.exec(`reset role; set request.jwt.claim.sub='${user}'; set role authenticated;`)
const count = async(db,table) => (await q(db,'select count(*)::int n from public.'+table))[0].n
async function baseline(db) {
  await db.exec(`create role anon; create role authenticated; create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema auth to authenticated,anon;
    create function update_updated_at_column() returns trigger language plpgsql as $$ begin NEW.updated_at=now();return NEW;end $$;
    create table clients (id uuid primary key,company_name text,short_name text,notes text);
    create table profiles (id uuid primary key,role text,display_name text,email text,client_id uuid);
    create table deals (id uuid primary key,client_id uuid);
    create table deal_products (id uuid primary key,deal_id uuid);
    create table logistics_partners (id uuid primary key,partner_kind text,company_name text,is_active boolean);
    alter table clients enable row level security;
    alter table profiles enable row level security;
    alter table logistics_partners enable row level security;
    create policy authenticated_full_access on clients for all to authenticated using(true) with check(true);
    create policy authenticated_full_access on profiles for all to authenticated using(true) with check(true);
    create policy authenticated_full_access on logistics_partners for all to authenticated using(true) with check(true);`)
  await db.exec(await migration('031_sprint10_waiting_on_and_inventory'))
  await db.exec(await migration('034_role_based_rls'))
  await db.exec((await migration('035_storage_service')).split('-- アカウント招待の受け取り')[0])
  await db.exec(await migration('038_inventory_atomic_workflows'))
  await db.exec(`grant select,insert,update,delete on all tables in schema public to authenticated;
    insert into clients(id,company_name,notes) values('${client}','青空','社内用'),('${other}','草原','別の会社');
    insert into logistics_partners values ('${warehouse}','warehouse','東京倉庫',true),('${away}','warehouse','関西倉庫',true),('${carrier}','shipping','運送会社',true);
    insert into profiles(id,role,display_name,client_id,logistics_partner_id) values
      ('${admin}','admin','管理者',null,null),('${sales}','sales','担当',null,null),
      ('${operator}','logistics','倉庫担当',null,'${warehouse}'),('${peer}','logistics','同僚',null,'${warehouse}'),
      ('${driver}','logistics','配送担当',null,'${carrier}'),('${unassigned}','logistics','未定',null,null),
      ('${customer}','client','顧客','${client}',null);
    insert into inventory_items(id,client_id,item_name,quantity_on_hand) values('${product}','${client}','紙カップ',100),('${otherProduct}','${other}','紙袋',80);
    insert into shipment_requests(id,client_id,request_no,status,destination_name) values('${request}','${client}','A','confirmed','納品先'),(gen_random_uuid(),'${other}','B','requested','別の納品先');
    insert into shipment_request_items(request_id,item_id,quantity) values('${request}','${product}',10);
    insert into inbound_shipments(id,shipment_no,client_id) values('${inbound}','IN1','${client}'),(gen_random_uuid(),'IN2','${other}');
    insert into inbound_shipment_items(shipment_id,item_id,item_name,expected_quantity) values('${inbound}','${product}','紙カップ',30);`)
}

test('warehouse · historical broad access is reproduced solely in the synthetic fixture',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await baseline(db)
  await login(db,driver)
  assert.equal(await count(db,'clients'),2)
  assert.equal(await count(db,'inventory_items'),2)
  assert.equal(await count(db,'shipment_requests'),2)
  await login(db,unassigned)
  assert.equal(await count(db,'inbound_shipments'),2)
})

const command={decision:'allow',operatorId:operator,partnerId:warehouse,clientId:client,
  reason:'保管委託書の担当欄を確認',through:'2099-01-10',confirmed:true,previous:null,
  operator:['倉庫担当','operator@example.test'],partner:'東京倉庫',client:'青空'}
const grant=async(db,input=command,key=uuid())=>(await q(db,'select public.phase1_warehouse_access($1,$2) id',[key,JSON.stringify(input)]))[0].id
async function secured(t) {
  const db=new PGlite()
  t.after(()=>db.close())
  await baseline(db)
  await db.exec(`update profiles set email='operator@example.test' where id='${operator}';`)
  await db.exec(await migration('20261230110000_phase1_warehouse_scope'))
  return db
}

test('warehouse · only named individuals, current partner and explicit clients; no leaked client table or carrier access',async t=>{
  const db=await secured(t)
  const directory=async()=> (await q(db,'select phase1_warehouse_directory() d'))[0].d
  for(const user of [driver,operator,unassigned,peer,customer,sales]){
    await login(db,user)
    await assert.rejects(grant(db),/WAREHOUSE_DENIED/)
    await assert.rejects(q(db,'select phase1_warehouse_roster($1)',[warehouse]),/WAREHOUSE_DENIED/)
  }
  await login(db,admin)
  const key=uuid()
  for(const bad of [{confirmed:false},{reason:'　 '},{through:'2000-01-01'},{through:'infinity'},
      {operatorId:driver},{partnerId:carrier},{operatorId:peer},{client:'別名'},{actor:admin},{previous:uuid()}]){
    await assert.rejects(grant(db,{...command,...bad}),/WAREHOUSE_/)
  }
  assert.equal(await grant(db,command,key),key)
  assert.equal(await grant(db,command,key),key)
  await assert.rejects(grant(db,{...command,reason:'書換'},key),/WAREHOUSE_CHANGED/)
  await assert.rejects(grant(db),/WAREHOUSE_CHANGED/)
  const roster=(await q(db,'select phase1_warehouse_roster($1) snapshot',[warehouse]))[0].snapshot
  assert.equal(roster.people.length,2)
  assert.equal(roster.latest.length,1)
  assert.equal(roster.latest[0].id,key)
  for(const user of [unassigned,peer,driver]){
    await login(db,user)
    for(const table of ['inventory_items','inventory_transactions','inbound_shipments','inbound_shipment_items','shipment_requests','shipment_request_items','clients']){
      assert.equal(await count(db,table),0)
    }
    assert.deepEqual((await directory()).clients,[])
    await assert.rejects(q(db,'select ship_shipment_request_atomic($1)',[request]))
    await assert.rejects(q(db,'select * from bao_warehouse.access_events'))
  }
  await login(db,operator)
  assert.equal(await count(db,'clients'),0)
  assert.deepEqual(await directory(),{kind:'warehouse',clients:[{id:client,company_name:'青空',short_name:null}]})
  for(const table of ['inventory_items','inbound_shipments','inbound_shipment_items','shipment_requests','shipment_request_items'])assert.equal(await count(db,table),1)
  await login(db,customer)
  assert.equal(await count(db,'inventory_items'),1)
  assert.equal(await count(db,'clients'),1)
  await assert.rejects(directory(),/WAREHOUSE_DENIED/)
  await login(db,sales)
  assert.equal(await count(db,'inventory_items'),2)
  assert.equal(await count(db,'clients'),2)
  await login(db,admin)
  const revoked=await grant(db,{...command,previous:key,decision:'revoke',through:null})
  assert.equal(await grant(db,command,key),key)
  await login(db,operator)
  assert.deepEqual((await directory()).clients,[])
  await login(db,admin)
  await grant(db,{...command,previous:revoked})
  await db.exec(`reset role;update profiles set logistics_partner_id='${away}' where id='${operator}';
    update profiles set logistics_partner_id='${warehouse}' where id='${operator}';`)
  await login(db,operator)
  assert.equal(await count(db,'inventory_items'),0)
})

test('warehouse · receive and ship keep verified ledger quantities; no cross-client changes, relinking, deletion or stale authority',async t=>{
  const db=await secured(t)
  await login(db,admin)
  await grant(db)
  await login(db,operator)
  const balance=async()=> (await q(db,'select quantity_on_hand n from inventory_items where id=$1',[product]))[0].n
  await assert.rejects(q(db,'update inventory_items set quantity_on_hand=999 where id=$1',[product]),/WAREHOUSE_ITEM/)
  await assert.rejects(q(db,"update inventory_items set thumbnail_url='https://example.test/image' where id=$1",[product]),/WAREHOUSE_ITEM/)
  await assert.rejects(q(db,'update inventory_items set client_id=$1 where id=$2',[other,product]),/WAREHOUSE_ITEM/)
  await assert.rejects(q(db,'update shipment_requests set destination_name=$1 where id=$2',['変更',request]),/WAREHOUSE_REQUEST/)
  await assert.rejects(q(db,"select record_inventory_transaction_atomic(jsonb_build_object('item_id',$1::uuid,'tx_type','adjust','quantity_delta',8))",[otherProduct]))
  await assert.rejects(q(db,"select create_inventory_item_atomic(jsonb_build_object('client_id',$1::uuid,'item_name','未許可','first_quantity',2))",[other]))
  assert.deepEqual(await q(db,'delete from inventory_items returning id'),[])
  assert.equal(await balance(),100)
  const line=(await q(db,'select id from inbound_shipment_items'))[0].id
  const intake=()=>q(db,'select receive_inbound_shipment_atomic($1,$2)',[inbound,JSON.stringify([{line_id:line,received_quantity:30}])])
  await assert.rejects(q(db,"update inbound_shipments set status='received',received_at=now(),received_by=auth.uid() where id=$1",[inbound]),/WAREHOUSE_INBOUND/)
  assert.deepEqual(await intake(),await intake())
  assert.equal(await balance(),130)
  await assert.rejects(q(db,"update shipment_requests set status='shipped',shipped_at=now(),shipped_by=auth.uid() where id=$1",[request]),/WAREHOUSE_REQUEST/)
  const ship=()=>q(db,'select ship_shipment_request_atomic($1)',[request])
  assert.deepEqual(await ship(),await ship())
  assert.equal(await balance(),120)
  assert.equal(await count(db,'inventory_transactions'),2)
  await q(db,"update shipment_requests set status='delivered' where id=$1",[request])
  assert.deepEqual(await q(db,'update inventory_transactions set quantity_delta=-1 returning id'),[])
  await q(db,"select create_inventory_item_atomic(jsonb_build_object('client_id',$1::uuid,'item_name','箱','first_quantity',2))",[client])
  assert.equal(await count(db,'inventory_items'),2)
  await db.exec(`reset role;update logistics_partners set is_active=false where id='${warehouse}';
    update logistics_partners set is_active=true where id='${warehouse}';`)
  await login(db,operator)
  assert.equal(await count(db,'inventory_items'),0)
  assert.equal(await count(db,'inventory_transactions'),0)
  await login(db,customer)
  const created=await q(db,"insert into shipment_requests(request_no,client_id,requested_by) values('S',$1,auth.uid()) returning id",[client])
  await assert.rejects(q(db,'insert into shipment_request_items(request_id,item_id,quantity) values($1,$2,2)',[created[0].id,otherProduct]))
  await q(db,'insert into shipment_request_items(request_id,item_id,quantity) values($1,$2,2)',[created[0].id,product])
})

test('pictures · scope is the actual customer, item, current version and private bucket, including after access is withdrawn',async t=>{
  const db=await secured(t)
  const deal=uuid(),version=uuid()+'_'+'a'.repeat(64),second=uuid()+'_'+'b'.repeat(64)
  const path=[deal,'inventory',product,client,version].join('/')
  const photo='/api/item-images/inventory/'+product+'/'+version
  const thumbnail='/api/item-images/product/'+product+'/'+version
  const internal=[deal,'product',product,'_',version].join('/')
  await db.exec(`create schema storage;
    create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
    create table storage.objects(bucket_id text,name text,owner_id text,created_at timestamptz default now(),primary key(bucket_id,name));
    grant usage on schema storage to anon,authenticated;
    grant all on storage.objects to anon,authenticated;
    alter table storage.objects enable row level security;
    create policy historical on storage.objects for all using(true) with check(true);
    alter table deals add column archived_at timestamptz;
    alter table deal_products add column thumbnail_url text;
    insert into deals(id,client_id) values('${deal}','${client}');
    insert into deal_products(id,deal_id) values('${product}','${deal}');
    update inventory_items set deal_id='${deal}' where id='${product}';`)
  await db.exec(await migration('20261230111000_phase1_item_images'))
  await login(db,admin)
  const key=await grant(db)
  const objects=async()=>q(db,"select name from storage.objects where bucket_id='bao-item-images'")
  const put=(key)=>q(db,"insert into storage.objects(bucket_id,name,owner_id) values('bao-item-images',$1,auth.uid()::text)",[key])
  await login(db,sales)
  await put(path)
  await put(internal)
  assert.equal((await objects()).length,2)
  await assert.rejects(put(path.replace(client,other)))
  await login(db,customer)
  assert.deepEqual(await objects(),[])
  await login(db,sales)
  await q(db,'update inventory_items set thumbnail_url=$1 where id=$2',[photo,product])
  await q(db,'update deal_products set thumbnail_url=$1 where id=$2',[thumbnail,product])
  assert.deepEqual(await q(db,'delete from storage.objects returning name'),[])
  await db.exec('reset role; set role anon;')
  assert.deepEqual(await objects(),[])
  for(const user of [operator,customer,driver,unassigned,peer]){
    await login(db,user)
    assert.deepEqual(await objects(),[customer,operator].includes(user)?[{name:path}]:[])
    await assert.rejects(put(path.replace(version,second)))
    assert.deepEqual(await q(db,'delete from storage.objects returning name'),[])
    assert.deepEqual(await q(db,'update storage.objects set name=$1 returning name',['changed']),[])
  }
  await login(db,admin)
  await grant(db,{...command,previous:key,decision:'revoke',through:null})
  await login(db,operator)
  assert.deepEqual(await objects(),[])
  await login(db,sales)
  await put(path.replace(version,second))
  await q(db,'update inventory_items set thumbnail_url=$1 where id=$2',[photo.replace(version,second),product])
  await login(db,customer)
  assert.deepEqual(await objects(),[{name:path.replace(version,second)}])
})

test('customer workspace · live RLS and account scope, no other stock, addresses, staff notes, private or archived rows',async t=>{
  const db=await secured(t)
  const deals=(await migration('036_portal_extensions'))
  await db.exec(`alter table public.deals add column deal_code text,add column deal_name text,add column simple_status text,
    add column desired_delivery_date date,add column last_activity_at timestamptz,add column archived_at timestamptz;
    insert into deals(id,client_id,deal_code,simple_status,archived_at) values
      (gen_random_uuid(),'${client}','OWN','quoting',null),(gen_random_uuid(),'${other}','OTHER','quoting',null),
      (gen_random_uuid(),'${client}','ARCHIVED','quoting',now());
    update inventory_items set note='INTERNAL-STOCK';
    update shipment_requests set destination_address='PRIVATE-ADDRESS';
    insert into inventory_transactions(item_id,tx_type,quantity_delta,created_by) values
      ('${product}','outbound',-1,'${sales}'),('${otherProduct}','outbound',-1,'${sales}');`)
  await db.exec(deals.slice(deals.indexOf('create or replace function public.portal_my_deals()'),
    deals.indexOf('grant execute on function public.portal_my_deals() to authenticated;')+'grant execute on function public.portal_my_deals() to authenticated;'.length))
  // Isolate workspace scoping from the independently tested handoff SQL.
  await db.exec(`create function phase1_customer_dates(ids uuid[]) returns jsonb language plpgsql stable as $$
    begin
      if cardinality(ids)>200 then raise exception 'too many';end if;
      if current_setting('test.fail_calendar',true)='data' then raise data_exception; end if;
      if current_setting('test.fail_calendar',true)='role' then raise insufficient_privilege; end if;
      return (select jsonb_object_agg(id::text,jsonb_build_object('agreedOn','2027-01-20')) from unnest(ids) d(id));
    end $$`)
  // The finance RPC is covered by the separate settlement suite. Deliberately
  // grant full fixture table access to exercise explicit organization scope too.
  await db.exec(`create table client_document_packets (id uuid default gen_random_uuid(),client_id uuid,deal_id uuid,
    document_type text,status text,snapshot jsonb,created_at timestamptz default now());
    grant select on client_document_packets to authenticated;
    insert into client_document_packets(client_id,deal_id,document_type,status,snapshot)
      select d.client_id,d.id,'quotation','active',jsonb_build_object('number','TEST','total','123','internal','HIDDEN','lines',jsonb_build_array('{}'::jsonb))
      from deals d where deal_code in('OWN','OTHER');
    create function client_finance_context(x uuid,t text) returns jsonb language sql as $$
    select jsonb_build_object('packet_id',x,'current_price',true,'decision',null,'reports',jsonb_build_array('REFERENCE')) $$;`)
  await db.exec(await migration('20261230111500_phase1_customer_documents'))
  await db.exec(`create function phase1_shipping_queue(a text,o uuid) returns jsonb language plpgsql as $$
    begin
      if a<>'client' or o is not null then raise exception 'Unexpected audience';end if;
      return '[]'::jsonb;
    end $$`)
  await db.exec(await migration('20261230112000_phase1_customer_workspace'))
  const load=()=>q(db,'select * from phase1_customer_workspace() order by section,ordinal,id')
  for(const user of [driver,operator,admin,sales,unassigned]){
    await login(db,user)
    await assert.rejects(load(),/PORTAL_DENIED/)
    await assert.rejects(q(db,'select * from phase1_customer_documents(false)'),/PORTAL_DENIED/)
  }
  await db.exec('reset role;set role anon')
  await assert.rejects(load(),/permission denied/)
  await login(db,customer)
  const rows=await load()
  assert.deepEqual(rows.map(r=>r.section),['account','arrival','deal','request','sent','stock'])
  assert.ok(rows.every(r=>r.company_id===client))
  const by=section=>rows.find(r=>r.section===section).payload
  assert.equal(by('request').items[0].item.item_name,'紙カップ')
  assert.equal(by('deal').deal_code,'OWN')
  const docs=await q(db,'select * from phase1_customer_documents(false)')
  assert.equal(docs.length,1)
  assert.deepEqual(by('deal').document,{id:docs[0].id,deal:by('deal').id,stage:'reply'})
  assert.doesNotMatch(JSON.stringify([docs,rows]),/HIDDEN|REFERENCE|internal|123456789TEST/)
  const header=async()=>(await q(db,"select payload from phase1_customer_workspace(true) where section='account'"))[0].payload
  assert.deepEqual(by('account').dates,{})
  assert.deepEqual(await header(),{...by('account'),profileId:customer,role:'client',dateMode:'inline',
    dates:{[by('deal').id]:{agreedOn:'2027-01-20'}}})
  await db.exec("set test.fail_calendar='data'")
  assert.deepEqual(await header(),{...by('account'),dates:null,dateMode:'unavailable'})
  await db.exec("set test.fail_calendar='role'")
  await assert.rejects(header(),/insufficient_privilege|insufficient privilege/)
  await db.exec(`reset test.fail_calendar; reset role;
    insert into public.deals(id,client_id,deal_code,simple_status)
      select gen_random_uuid(),'${client}','more-'||n,'quoting' from generate_series(1,200) n`)
  await login(db,customer)
  assert.deepEqual(await header(),by('account'))
  assert.equal(by('stock').quantity_on_hand,99)
  assert.equal(by('sent').quantity_delta,-1)
  assert.equal(by('arrival').lines[0].expected_quantity,30)
  assert.doesNotMatch(JSON.stringify(rows),/OTHER|ARCHIVED|INTERNAL|PRIVATE|社内用|紙袋|別の会社|草原|別の納品先/)
  await db.exec(`reset role;update profiles set client_id=null where id='${customer}'`)
  await login(db,customer)
  assert.deepEqual((await load()).map(r=>[r.section,r.company_id]),[['account',null]])
})
