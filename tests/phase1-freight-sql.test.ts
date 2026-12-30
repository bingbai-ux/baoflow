import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { validFreight, type FreightLine } from '../src/lib/freight/model'

// Synthetic only. Use the actual price-saving procedure, revision trigger and
// freight migration. Offer approval and shipment completion are fixture inputs.
const id=Object.fromEntries([
  'sales','admin','factory','client','logistics','warehouse','supplier','deal','other','item','variant','spec','quote','alt','carrier','inactive','offer','order',
].map(k=>[k,randomUUID()])) as Record<string,string>
const init=`
create role anon;
create role authenticated;
create schema auth;
create schema bao_spec;
create table profiles(id uuid primary key,role text,display_name text);
create function auth.uid() returns uuid language sql stable as $$select current_setting('test.actor')::uuid$$;
create table deals(id uuid primary key,client_id uuid,archived_at timestamptz,process_stage integer,last_activity_at timestamptz);
create table deal_products(id uuid primary key,deal_id uuid,shipping_mode text,description text,product_no integer,production_days integer);
create table deal_product_variants(id uuid primary key,product_id uuid,variant_label text,variant_order integer,spec_revision uuid,quantity_unit text);
create table factories(id uuid primary key,factory_name text);
create table deal_quotes(id uuid primary key,deal_id uuid,factory_id uuid,variant_id uuid,version int,status text,
  spec_revision uuid,quantity integer,quantity_unit text,pricing_snapshot jsonb,moq integer,
  factory_unit_price_usd numeric,exchange_rate numeric,plate_fee_usd numeric,other_fees_usd numeric,pantone_color_fee_usd numeric,
  china_freight_usd numeric,domestic_china_freight_usd numeric,factory_calculated_freight_usd numeric,total_cost_usd numeric,unit_cost_usd numeric,
  selling_price_jpy numeric,selling_price_usd numeric,cost_ratio numeric,total_billing_jpy numeric,total_billing_tax_jpy numeric);
create table price_offers(id uuid primary key,deal_id uuid,round integer,status text,snapshot jsonb,choices jsonb);
create table logistics_partners(id uuid primary key,company_name text,is_active boolean,partner_kind text);
create table deal_actuals(deal_id uuid primary key,actual_shipping_cost numeric);
create table factory_purchase_orders(id uuid primary key,deal_id uuid,quantity integer,snapshot jsonb,status text,source_quote_id uuid);
create table shipment_plans(id uuid primary key,deal_id uuid,client_id uuid,order_id uuid,quantity integer);
create table shipment_customer_receipts(plan_id uuid,quantity integer);
create table fulfillment_loads(plan_id uuid,shipping_ref text);
create table fulfillment_reports(plan_id uuid,kind text);
insert into profiles values ${['sales','admin','factory','client','logistics','warehouse'].map(role=>`('${id[role]}','${role}','Synthetic ${role}')`).join(',')};
insert into deals(id,client_id) values ('${id.deal}','${id.client}'),('${id.other}',gen_random_uuid());
insert into factories values ('${id.supplier}','Synthetic factory');
insert into logistics_partners values ('${id.carrier}','Synthetic carrier',true,'shipping'),('${id.inactive}','Inactive',false,'shipping');
insert into deal_products values ('${id.item}','${id.deal}','sea','Roll',1,14);
insert into deal_product_variants values ('${id.variant}','${id.item}','A',1,'${id.spec}','巻');
`
const contract={
  classification:'contract',provider_id:id.carrier,provider_name:'Synthetic carrier',method:'sea',service:'Confirmed route',
  origin:'origin',destination:'destination',applies_on:'2030-02-01',valid_from:'2025-01-01',valid_to:'2099-12-31',
  chargeable_kg:'25.5',currency:'USD',total:'21.25',formula:'Per ticket, supplier agreed amount',
  rounding:'Ticket',included:'Confirmed by provider',extras:'Private surcharge terms',source:'Private documentary reference V1',
}
const invoice={provider_id:id.carrier,provider_name:'Synthetic carrier',currency:'USD',invoice:'A-1',line:'Row 1',total:'20.70',extra:'1'}
type Body=Record<string,unknown>
async function setup(db:PGlite){
  await db.exec(init)
  const sql=(file:string)=>readFile(`supabase/migrations/${file}.sql`,'utf8')
  const roles=await sql('034_role_based_rls')
  await db.exec(roles.slice(roles.indexOf('create or replace function public.is_staff()'),roles.indexOf('create or replace function public.is_logistics()')))
  const prices=await sql('20261122300000_process_redesign_stage4')
  const guards=await sql('20261230090300_phase1_order_guards')
  await db.exec(prices.slice(prices.indexOf('create or replace function public.save_offer_prices_v1'),prices.indexOf('create or replace function public.price_offer_snapshot')))
  await db.exec(guards.slice(0,guards.indexOf('create function bao_spec.managed')))
  await db.exec(await sql('20261230094000_phase1_freight'))
  await db.exec(`insert into deal_quotes(id,deal_id,factory_id,variant_id,version,status,spec_revision,quantity,quantity_unit)
    values ('${id.quote}','${id.deal}','${id.supplier}','${id.variant}',1,'drafting','${id.spec}',100,'巻'),
           ('${id.alt}','${id.deal}','${id.supplier}','${id.variant}',2,'drafting','${id.spec}',200,'巻');
    set role authenticated; set test.actor='${id.sales}'`)
  const asOwner=(query:string)=>db.exec('reset role;'+query+';set role authenticated')
  const actor=(name:string)=>db.query("select set_config('test.actor',$1,false)",[id[name]])
  const price=async (freight:string,quote=id.quote)=>db.query('select save_offer_prices_v1($1,$2)',[id.deal,{
    exchange_rate:145,tax_rate:10,lines:[{quote_id:quote,factory_unit_price_usd:1,freight_usd:freight,fees_usd:3,selling_price_jpy:300}],
  }])
  const read=async()=>{
    const data=(await db.query<{x:unknown}>('select phase1_freight($1) x',[id.deal])).rows[0].x
    assert.ok(validFreight(data))
    return data
  }
  async function line(quote=id.quote) {
    const row=(await read()).rows.find(r=>r.id===quote)
    assert.ok(row)
    return row
  }
  const save=async (row:FreightLine,input:Body,kind='rate',key:string=randomUUID(),deal=id.deal)=>
    (await db.query<{x:{id:string;version:number}}>('select phase1_freight_save($1,$2,$3,$4,$5,$6) x',
      [key,deal,row.id,kind,row.expected,{confirmed:true,...input}])).rows[0].x
  const offer=()=>asOwner(`insert into price_offers select '${id.offer}','${id.deal}',1,'sent',
    jsonb_build_object('revision',gen_random_uuid(),'items',jsonb_build_array(jsonb_build_object('options',
      jsonb_agg(jsonb_build_object('quote_id',id,'price_revision',price_revision,'quantity',quantity))))),null from deal_quotes`)
  const approve=()=>asOwner(`update deal_quotes set status=case when id='${id.quote}' then 'approved' else 'rejected' end;
    update price_offers set status='approved',choices='["${id.quote}"]'`)
  const dispatch=()=>asOwner(`insert into factory_purchase_orders values
      ('${id.order}','${id.deal}',100,'{"quantity_unit":"巻","spec_revision":"${id.spec}"}','ordered','${id.quote}');
    insert into shipment_plans select gen_random_uuid(),'${id.deal}','${id.client}','${id.order}',n from unnest(array[20,20,60]) n;
    insert into fulfillment_loads select id,'Shipment '||id from shipment_plans;
    insert into fulfillment_reports select id,'carrier_delivered' from shipment_plans;
    insert into shipment_customer_receipts select id,quantity from shipment_plans where quantity=20`)
  const finish=()=>asOwner('insert into shipment_customer_receipts select id,60 from shipment_plans where quantity=60')
  return {asOwner,actor,price,read,line,save,offer,approve,dispatch,finish}
}

test('private evidence, source and contract validation, real pricing revisions, no mutation or stale writes',async()=>{
  const db=new PGlite()
  try {
    const {asOwner,actor,price,line,save,read,offer}=await setup(db)
    assert.equal((await line()).expected.basis.saved_usd,null)
    assert.equal((await line()).expected.state,'price')
    await price('21.25')
    await price('0',id.alt)
    const first=await line()
    assert.equal(first.expected.basis.saved_usd,'21.25')
    assert.equal(first.classification,'unconfirmed')
    assert.equal((await line(id.alt)).expected.basis.saved_usd,'0')
    assert.deepEqual((await read()).partners,[{id:id.carrier,name:'Synthetic carrier'}])
    for (const who of ['factory','client','logistics','warehouse']){
      await actor(who)
      await assert.rejects(read(),/営業/)
      await assert.rejects(save(first,contract),/営業/)
      await assert.rejects(db.query('select * from bao_freight.records'),/permission denied/)
    }
    await db.exec('set role anon')
    await assert.rejects(read(),/permission denied/)
    await db.exec('set role authenticated')
    await actor('sales')
    await assert.rejects(save(first,contract,'rate',randomUUID(),id.other),/見積行/)
    for(const bad of [{source:''},{classification:''},{confirmed:false},{provider_name:'Unverified'},{method:'air'},
      {provider_id:id.inactive,provider_name:'Inactive'},{total:'20'},{currency:'JPY'},{valid_to:'2001-01-01'},
      {applies_on:'2010-01-01'},{chargeable_kg:'0'},{currency:'BTC'},{rounding:''},{formula:''},{extras:''},{unknown:'x'}]){
      await assert.rejects(save(first,{...contract,...bad}))
    }
    const key=randomUUID()
    const result=await save(first,contract,'rate',key)
    assert.equal(result.version,1)
    assert.deepEqual(await save(first,contract,'rate',key),result)
    await assert.rejects(save(first,{...contract,source:'Different'},'rate',key),/保存番号/)
    await assert.rejects(save(first,contract),/再読込/)
    assert.equal((await line()).classification,'contract')
    await actor('admin')
    await assert.rejects(save(await line(),contract),/改訂理由/)
    await save(await line(),{classification:'reference',source:'Draft estimate',reason:'Updated estimate'})
    assert.equal((await line()).classification,'reference')
    await db.exec('reset role')
    const saved=await db.query('select china_freight_usd,total_cost_usd,total_billing_jpy from deal_quotes where id=$1',[id.quote])
    assert.deepEqual(saved.rows[0],{china_freight_usd:'21.25',total_cost_usd:'124.25',total_billing_jpy:'30000'})
    await assert.rejects(db.query('delete from bao_freight.records'),/上書き/)
    await db.exec('set role authenticated')
    const old=await line()
    await price('29.75')
    const fresh=await line()
    assert.notEqual(old.expected.basis.price_revision,fresh.expected.basis.price_revision)
    assert.equal(fresh.classification,'unconfirmed')
    assert.equal(fresh.rate,null)
    await assert.rejects(save(old,contract),/再読込/)
    await offer()
    assert.equal((await line()).classification,'unconfirmed')
    assert.equal((await line()).expected.state,'sent')
    await asOwner('update deals set archived_at=now()')
    assert.equal((await read()).archived,true)
    await assert.rejects(save(fresh,contract),/アーカイブ/)
  } finally { await db.close() }
})

test('offer fixes alternatives privately, one selected row, split acceptance, invoice deduplication and exact converted variance',async()=>{
  const db=new PGlite()
  try {
    const {asOwner,price,line,save,offer,approve,dispatch,finish}=await setup(db)
    await price('21.25')
    await price('25',id.alt)
    const current=await line()
    await save(current,contract)
    await save(await line(id.alt),{classification:'reference',source:'Alternate carrier'})
    const ready=await line()
    await offer()
    assert.equal((await line()).expected.state,'sent')
    await assert.rejects(save(ready,{...contract,reason:'Changed'}),/再読込/)
    await db.exec('reset role')
    const publicOffer=(await db.query('select snapshot from price_offers')).rows[0]
    assert.doesNotMatch(JSON.stringify(publicOffer),/carrier|private|supplier|freight|chargeable|rounding|origin|USD/i)
    assert.equal((await db.query<{n:number}>('select count(*)::int n from bao_freight.offer_lines')).rows[0].n,2)
    await assert.rejects(db.query("update bao_freight.offer_lines set classification='reference'"),/上書き/)
    await db.exec('set role authenticated')
    await approve()
    await dispatch()
    assert.equal((await line(id.alt)).expected.state,'excluded')
    assert.equal((await line(id.alt)).classification,'reference')
    const partial=await line()
    assert.equal(partial.expected.state,'receiving')
    await assert.rejects(save(partial,{entries:[invoice]},'actual'),/再読込/)
    await finish()
    const complete=await line()
    assert.equal(complete.expected.state,'actual')
    assert.equal(complete.rate?.data.source,contract.source)
    assert.deepEqual(complete.expected.plans?.map(p=>p.quantity).sort(),[20,20,60])
    await assert.rejects(save(complete,{entries:[]},'actual'),/請求明細/)
    await assert.rejects(save(complete,{entries:[invoice,{...invoice,invoice:'a - 1',line:'row1'}]},'actual'),/重複/)
    for (const bad of [{extra:'20.71'},{currency:'ABC'},{total:'-1'},{total:'NaN'},{total:'1e3'},
      {line:''},{provider_name:'Wrong'},{usd:'5'},{currency:'CNY',usd:'1.25'}]){
      await assert.rejects(save(complete,{entries:[{...invoice,...bad}]},'actual'))
    }
    const cny={...invoice,line:'Row 2',total:'12.50',currency:'CNY'}
    const key=randomUUID()
    const uncertain={entries:[invoice,cny]}
    const one=await save(complete,uncertain,'actual',key)
    assert.deepEqual(await save(complete,uncertain,'actual',key),one)
    await assert.rejects(save(complete,uncertain,'actual'),/再読込/)
    const first=await line()
    assert.equal(first.actual?.totals.actual_usd,null)
    assert.equal(first.actual?.totals.variance_usd,null)
    const revision={entries:[invoice,{...cny,usd:'1.555',conversion:'Confirmed provider conversion'}]}
    await assert.rejects(save(first,revision,'actual'),/改訂理由/)
    await save(first,{...revision,reason:'Reconciled USD amount'},'actual')
    const revised=await line()
    assert.equal(revised.actual?.version,2)
    assert.deepEqual(revised.actual?.totals,{actual_usd:'22.255',variance_usd:'1.005'})
    assert.equal(revised.history.length,3)
    await db.exec('reset role')
    assert.equal((await db.query<{n:number}>('select count(*)::int n from deal_actuals')).rows[0].n,0)
    assert.equal((await db.query<{n:number}>('select count(*)::int n from bao_freight.allocations')).rows[0].n,2)
    await assert.rejects(db.query("select bao_freight.compare($1,$2,'{}','contract')",[id.alt,{entries:[invoice]}]),/他の見積行/)
    await db.exec('set role authenticated')
    await asOwner(`update logistics_partners set company_name='New name';update deal_quotes set domestic_china_freight_usd=7 where id='${id.quote}'`)
    assert.equal((await line()).expected.state,'changed')
    assert.equal((await line()).expected.basis.saved_usd,'21.25')
    assert.equal((await line()).rate?.data.provider_name,'Synthetic carrier')
    await assert.rejects(save(revised,{...revision,reason:'Late edit'},'actual'),/再読込/)
  } finally { await db.close() }
})

test('no legacy backfill, no duplicate with an existing aggregate, no implicit conversion or invented contract when no evidence exists',async()=>{
  const db=new PGlite()
  try {
    const {asOwner,price,line,save,offer,approve,dispatch,finish}=await setup(db)
    await asOwner(`insert into price_offers values(gen_random_uuid(),'${id.other}',1,'approved','{"items":[]}',null)`)
    await price('0')
    await price('0',id.alt)
    await offer()
    await approve()
    await dispatch()
    await finish()
    const free=await line()
    assert.equal(free.classification,'unconfirmed')
    await asOwner(`insert into deal_actuals values('${id.deal}',0)`)
    assert.equal((await line()).expected.state,'legacy_actual')
    await assert.rejects(save(free,{entries:[invoice]},'actual'),/再読込/)
    await asOwner('delete from deal_actuals')
    await save(await line(),{entries:[invoice]},'actual')
    assert.equal((await line()).actual?.totals.variance_usd,null)
    await asOwner('update deals set archived_at=now()')
    await assert.rejects(save(await line(),{entries:[invoice],reason:'Change'},'actual'),/アーカイブ/)
  } finally { await db.close() }
})
