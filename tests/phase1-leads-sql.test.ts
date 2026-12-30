import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { PGlite } from '@electric-sql/pglite'
import { readFile } from 'node:fs/promises'

const sales=randomUUID(),manager=randomUUID(),outsider=randomUUID(),a=randomUUID(),b=randomUUID()
const migration=(name:string)=>readFile(new URL(`../supabase/migrations/${name}.sql`,import.meta.url),'utf8')
async function setup(db:PGlite) {
  await db.exec(`create role anon; create role authenticated; create schema auth;
    grant usage on schema auth to authenticated;
    create function auth.uid() returns uuid language sql stable as $$ select current_setting('test.actor',true)::uuid $$;
    create table profiles(id uuid primary key, role text, display_name text);
    insert into profiles values ('${sales}','sales','営業'),('${manager}','admin','管理'),('${outsider}','client','外部');
    create function public.is_staff() returns boolean language sql stable security definer set search_path=pg_catalog as $$
      select exists(select 1 from public.profiles where id=auth.uid() and role in ('sales','admin'))
    $$;
    create table clients(id uuid primary key,company_name text not null,address text,short_name text,brand_name text,
      contact_name text,contact_role text,email text,phone text,contact_phone text);
    insert into clients(id,company_name,contact_name) values ('${a}','架空 Ａ','甲'),('${b}','架空 Ｂ','乙');
    create table deals(id uuid primary key default gen_random_uuid(),deal_code text unique not null,deal_name text,client_id uuid,
      client_name_text text,brand_text text,desired_delivery_date date,sales_user_id uuid,master_status text default 'M01',
      simple_status text,visibility text,waiting_on text,last_activity_at timestamptz,archived_at timestamptz,created_at timestamptz default now());
    create table deal_status_history(deal_id uuid,from_status text,to_status text,from_simple_status text,to_simple_status text,changed_by uuid,note text,kind text);
    create table wizard_requests(request_id uuid primary key,user_id uuid not null,operation text not null,payload jsonb not null,result jsonb);
    create table order_agreements(deal_id uuid,status text,agreed_at timestamptz);
    create table price_offers(deal_id uuid,status text,round integer);
    grant select on profiles,clients,deals,price_offers,order_agreements,deal_status_history,wizard_requests to authenticated;
    set test.actor='${sales}';`)
  await db.exec(await migration('20261122000000_process_redesign_stage1'))
  await db.exec(await migration('20261230092000_phase1_leads'))
  await db.exec('set role authenticated')
}

test('LMS単体SQL：既存案件作成の原子性、版履歴、実績由来の成約・継続、失注、権限、同じ要求の再照合',async()=>{
  const db=new PGlite()
  try {
    await setup(db)
    const save=async(cmd:Record<string,string>,request:string=randomUUID())=>
      (await db.query<{result:{lead_id:string;version:number;deal_id:string}}>('select save_sales_lead_v1($1,$2::jsonb) result',[request,cmd])).rows[0].result
    const follow={next_action:'確認',due_on:'2027-01-31',owner_id:sales}
    const open={action:'open',company_name:'架空 Ａ',title:'春のカップ',source:'referral',partner:'検証会社',
      introduced_on:'2026-01-01',potential_yen:'150000',acquisition_yen:'0',...follow}
    const request=randomUUID()
    const lead=await save(open,request)
    const id=lead.lead_id
    const v=(version:number,lead_id=id)=>({lead_id,version:String(version)})
    const phase=async()=>(await db.query<{phase:string}>('select phase from sales_lead_queue where id=$1',[id])).rows[0].phase
    assert.equal(await phase(),'new')
    assert.deepEqual(await save(open,request),lead)
    await assert.rejects(save({...open,title:'別件'},request),/変わって/)
    await assert.rejects(save({...open,client_id:a,title:'春の カップ'}),/照合|duplicate key/)
    await assert.rejects(save({...open,title:'他社',client_id:b}),/会社/)
    await assert.rejects(save({...open,title:'不正',owner_id:outsider}),/担当/)
    await assert.rejects(save({...open,title:'追加',role:'admin'}),/項目/)
    assert.equal((await db.query<{id:string}>('select id from sales_lead_companies_v1($1)',['架空a'])).rows[0].id,a)
    assert.deepEqual((await db.query('select potential_sen::text,acquisition_sen::text from sales_leads')).rows[0],
      {potential_sen:'15000000',acquisition_sen:'0'})
    const start={action:'start',...follow,owner_id:manager,note:'商談'}
    const project={action:'project',client_id:a,deal_name:'カップ',channel:'self'}
    await assert.rejects(save({...project,...v(1)}),/商談/)
    await save({...start,...v(1)})
    await assert.rejects(save({...start,...v(1)}),/別の変更/)
    assert.equal(await phase(),'opportunity')
    await save({...v(2),action:'lose',note:'予算'})
    assert.equal(await phase(),'lost')
    await assert.rejects(save({...project,...v(3)}),/失注/)
    await save({...start,...v(3),action:'reopen'})
    const wrong=(await db.query<{id:string}>('select id from client_contacts where client_id=$1',[b])).rows[0].id
    await assert.rejects(save({...project,...v(4),contact_id:wrong}),/担当者/)
    await assert.rejects(save({...project,...v(4),channel:'bad'}),/check constraint/)
    for (const table of ['deals','deal_status_history','wizard_requests']) {
      assert.equal((await db.query(`select * from ${table}`)).rows.length,0)
    }
    const rid=randomUUID()
    const deal=await save({...project,...v(4)},rid)
    assert.deepEqual(await save({...project,...v(4)},rid),deal)
    assert.equal(await phase(),'deal')
    assert.deepEqual((await db.query('select sales_user_id,client_id from deals')).rows,[{sales_user_id:manager,client_id:a}])
    const terms={action:'terms',coverage:'first',starts_on:'2020-01-01',ends_on:'2099-12-31',rate:'6.85',
      tax_basis:'excluding',freight_basis:'including',exclusions:'値引き',earned_when:'入金後',cancelled_when:'返金控除',
      payment_terms:'月末',evidence:'版A'}
    await assert.rejects(save({...v(5),...terms,rate:'100.01'}),/100%/)
    await save({...v(5),...terms})
    const target={action:'candidate',revision:'1',deal_id:deal.deal_id,note:'根拠'}
    await save({...v(6),...target})
    await assert.rejects(save({...v(7),action:'lose',note:'失注'}),/報酬候補/)
    await save({...v(7),...terms,rate:'3.25',evidence:'版B'})
    await assert.rejects(save({...v(8),...target,revision:'2'}),/既存/)
    assert.deepEqual((await db.query('select term_revision from sales_lead_cases')).rows,[{term_revision:1}])
    assert.deepEqual((await db.query('select rate_bps from sales_referral_terms order by revision')).rows,[{rate_bps:685},{rate_bps:325}])
    const check=async()=>(await db.query("select referral_check from sales_lead_cases")).rows
    assert.deepEqual(await check(),[{referral_check:'waiting'}])
    await db.exec(`reset role;insert into order_agreements values('${deal.deal_id}','agreed','2100-02-01');
      set role authenticated`)
    assert.deepEqual(await check(),[{referral_check:'outside'}])
    assert.equal(await phase(),'review')
    await db.exec(`reset role;update order_agreements set agreed_at='2027-01-01' where deal_id='${deal.deal_id}';
      set role authenticated`)
    assert.deepEqual(await check(),[{referral_check:'verify'}])
    const preceding=randomUUID()
    await db.exec(`reset role;insert into deals(id,deal_code,client_id) values('${preceding}','PRECEDING','${a}');
      insert into order_agreements values('${preceding}','agreed','2026-12-31');set role authenticated`)
    assert.deepEqual(await check(),[{referral_check:'first'}])
    await db.exec(`reset role;delete from order_agreements where deal_id in ('${deal.deal_id}','${preceding}');
      delete from deals where id='${preceding}';set role authenticated`)
    await save({...v(8),...target,action:'cancel_candidate'})
    await assert.rejects(save({...v(9),...target}),/有効/)
    await save({...v(9),action:'retire',note:'契約見直し'})
    await assert.rejects(save({...v(10),...target,revision:'2'}),/有効/)
    await db.exec('reset role')
    await db.query("insert into price_offers values($1,'sent',1)",[deal.deal_id])
    await db.exec('set role authenticated')
    assert.equal(await phase(),'quote')
    await db.exec('reset role')
    await db.query("insert into price_offers values($1,'returned',2)",[deal.deal_id])
    await db.exec('set role authenticated')
    assert.equal(await phase(),'deal')
    await db.exec('reset role')
    await db.query("insert into order_agreements values($1,'agreed',null)",[deal.deal_id])
    await db.exec('set role authenticated')
    assert.equal(await phase(),'review')
    await db.exec('reset role')
    await db.query("update order_agreements set agreed_at=now() where deal_id=$1",[deal.deal_id])
    await db.exec('set role authenticated')
    assert.equal(await phase(),'contract')
    await assert.rejects(save({...v(10),action:'lose',note:'不適切'}),/契約/)
    const repeat=await save({...project,...v(10)})
    await db.exec('reset role')
    await db.query("insert into order_agreements values($1,'agreed',now())",[repeat.deal_id])
    await db.exec('set role authenticated')
    assert.equal(await phase(),'repeat')
    const second=(await save({...open,title:'別の商談',client_id:a})).lead_id
    await save({...v(1,second),...start})
    await assert.rejects(save({...v(2,second),action:'link',client_id:a,deal_id:deal.deal_id,channel:'self'}),/二重/)
    await assert.rejects(save({...v(2,second),action:'candidate',deal_id:deal.deal_id,note:'不正',revision:'1'}),/このリード/)
    assert.equal((await db.query('select id from sales_lead_options')).rows.length,0)
    const history=await db.query<{version:number;owner_id:string}>('select version,owner_id from sales_lead_events where lead_id=$1 order by version',[id])
    assert.equal(history.rows.length,11)
    assert.equal(history.rows[1].owner_id,manager)
    await assert.rejects(db.query("update sales_leads set title='改ざん'"),/permission denied/)
    await assert.rejects(db.query('select request from sales_lead_events'),/permission denied/)
    await assert.rejects(db.query('delete from sales_referral_terms'),/permission denied/)
    await db.exec(`set test.actor='${manager}'`)
    await assert.rejects(save(open,request),/担当者/)
    await db.exec(`set test.actor='${outsider}'`)
    for (const relation of ['sales_lead_cases','sales_leads','sales_referral_terms','sales_lead_queue','sales_lead_deals','sales_lead_events','sales_lead_options']) {
      assert.equal((await db.query(`select 1 from ${relation}`)).rows.length,0)
    }
    await assert.rejects(save(open,request),/営業/)
    await db.exec('reset role; set role anon')
    await assert.rejects(save(open,request),/permission denied/)
  } finally {await db.close()}
})
