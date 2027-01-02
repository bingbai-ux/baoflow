import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {randomUUID as uuid} from 'node:crypto'
import {PGlite} from '@electric-sql/pglite'
import {formEvidence,isHold,validateInput,type Evidence,type EvidenceState} from '../src/lib/leads/evidence'

const sales=uuid(),manager=uuid(),outsider=uuid(),a=uuid(),b=uuid(),one=uuid(),two=uuid(),three=uuid(),unbound=uuid()
const recipient=uuid(),shared=uuid(),alt=uuid(),brand=uuid(),address=uuid()
const evidence:Evidence={provider:'架空の確認窓口',acquired_on:'2020-03-02',basis:'合成の利用目的確認票',
  confidence:'verified',consent:'granted',purpose:'growth',restriction:null,stopped:false,resume_reason:null,
  contact_id:null,contact_tag:null,brand_id:null,address_id:null}
const scope={leadId:one,clientId:a,actorId:sales,revision:0,leadVersion:1}

test('記録の形式・停止・再開を同意や根拠と区別する',()=>{
  const check=(patch:Partial<Evidence>)=>validateInput({...scope,data:{...evidence,...patch}},'2027-01-01')
  for(const patch of [{provider:'不明'},{basis:' '},{acquired_on:'2027-02-29'},{acquired_on:'2028-01-01'},
    {provider:'a'.repeat(161)},{contact_id:recipient},{contact_tag:'a'.repeat(64)},{brand_id:'x'},{address_id:'x'},
    {stopped:true,resume_reason:'解除'}])assert.throws(()=>check(patch))
  check({acquired_on:'2024-02-29'})
  check({stopped:true,provider:null,acquired_on:null})
  for(const input of [{...evidence,consent:'denied' as const},{...evidence,purpose:'none' as const},{...evidence,stopped:true}])
    assert.equal(isHold(input),true)
  const form=new FormData()
  const state:EvidenceState={decision:'stopped',revision:1,leadVersion:1,receipt:null,
    history:[{revision:1,stopped:true,data:{...evidence,stopped:true},actor:'架空',at:'2020-03-02'}],
    contacts:[{id:recipient,name:'合成',tag:'a'.repeat(64)}],brands:[],addresses:[]}
  for(const [key,value] of Object.entries(evidence))if(typeof value==='string')form.set(key,value)
  form.set('contact_id',recipient)
  assert.throws(()=>formEvidence(form,state),/解除/)
  form.set('resume_reason','再確認済み')
  assert.deepEqual(formEvidence(form,state),{...evidence,contact_id:recipient,contact_tag:'a'.repeat(64),resume_reason:'再確認済み'})
})

test('隔離メモリで実際の履歴・送付可否のSQLを実行。権限、他社、停止の横断、再試行、版と履歴を検証',async()=>{
  // The integration test separately signs in to the disposable local stack.
  const db=new PGlite()
  try {
    await db.exec(`create role anon;create role authenticated;create schema auth;
      create function auth.uid() returns uuid language sql stable as $$select current_setting('test.actor')::uuid$$;
      create table profiles(id uuid primary key,role text,display_name text);
      insert into profiles values ('${sales}','sales','社内'),('${manager}','admin','管理'),('${outsider}','client','社外');
      create function public.is_staff() returns boolean language sql stable security definer set search_path=public as $$
        select exists(select from public.profiles where id=auth.uid() and role in ('admin','sales'))$$;
      create table sales_leads(id uuid primary key,client_id uuid,version integer default 1,lost_reason text);
      insert into sales_leads(id,client_id) values ('${one}','${a}'),('${two}','${a}'),('${three}','${b}'),('${unbound}',null);
      create table client_contacts(id uuid primary key,client_id uuid,name text,email text,phone text,is_primary boolean);
      insert into client_contacts values ('${recipient}','${a}','合成A','repeat@example.test',null,true),
        ('${shared}','${b}','合成B','Repeat@Example.Test ',null,true),('${alt}','${b}','架空','other@example.test',null,false);
      create table brands(id uuid primary key,client_id uuid,name text);
      insert into brands values('${brand}','${a}','合成ブランド');
      create table client_addresses(id uuid primary key,client_id uuid,label text);
      insert into client_addresses values('${address}','${a}','合成拠点');`)
    await db.exec(await readFile(new URL('../supabase/migrations/20261231090000_phase1_lead_evidence.sql',import.meta.url),'utf8'))
    await db.exec(`set test.actor='${sales}';set role authenticated`)
    const read=async(l=one,c:string|null=a,before:number|null=null,receipt:string|null=null)=>
      (await db.query<{r:EvidenceState}>('select phase1_lead_evidence($1,$2,$3,$4) r',[l,c,before,receipt])).rows[0].r
    const write=async(v:number,d:Partial<Evidence>,l=one,c:string|null=a,k:string=uuid(),who=sales,leadVersion=1)=>
      (await db.query<{r:number}>('select phase1_save_lead_evidence($1,$2,$3,$4,$5,$6,$7) r',
        [l,c,who,k,leadVersion,v,{...evidence,...d}])).rows[0].r
    const decide=async(l=one,c:string|null=a,target:string|null=recipient)=>
      (await db.query<{r:string}>('select phase1_lead_growth($1,$2,$3) r',[l,c,target])).rows[0].r
    assert.equal(await decide(),'unknown')
    assert.equal(await decide(unbound,null,null),'unknown')
    const first=await read()
    assert.deepEqual(first.contacts.map(c=>c.id),[recipient])
    const grant={contact_id:recipient,contact_tag:first.contacts[0].tag,brand_id:brand,address_id:address}
    const cross={contact_id:shared,contact_tag:(await read(three,b)).contacts[0].tag}
    await assert.rejects(read(one,b),/取引先/)
    await assert.rejects(write(0,grant,one,b),/取引先/)
    await assert.rejects(write(0,grant,one,a,uuid(),manager),/担当者/)
    await assert.rejects(write(0,grant,one,a,uuid(),sales,2),/別の変更/)
    await assert.rejects(write(0,cross),/担当者/)
    await assert.rejects(write(0,{brand_id:brand},three,b),/ブランド/)
    await assert.rejects(write(0,{address_id:address},three,b),/納品先/)
    await assert.rejects(write(0,{acquired_on:'2099-01-01'}),/取得日/)
    await assert.rejects(write(0,{provider:null}),/取得元/)
    assert.equal((await read()).revision,0)
    const key=uuid()
    assert.equal(await write(0,grant,one,a,key),1)
    assert.equal(await write(0,grant,one,a,key),1)
    assert.equal((await read(one,a,null,key)).receipt,1)
    await assert.rejects(write(0,{...grant,basis:'別'},one,a,key),/保存要求/)
    await assert.rejects(write(0,grant),/別の変更/)
    assert.equal(await decide(),'allowed')
    assert.equal(await decide(one,a,shared),'unknown')
    await write(0,grant,two)
    await write(0,cross,three,b)
    assert.equal(await decide(three,b,shared),'allowed')
    await write(1,{...grant,stopped:true})
    assert.equal(await decide(),'stopped')
    assert.equal(await decide(two),'stopped')
    assert.equal(await decide(three,b,shared),'stopped')
    assert.equal(await decide(three,b,alt),'unknown')
    await assert.rejects(write(2,grant),/解除/)
    await assert.rejects(write(2,{...grant,resume_reason:'未確認'}),/解除/)
    await write(2,{...grant,resume_reason:'再確認の記録'})
    assert.equal(await decide(),'allowed')
    assert.equal(await decide(two),'unknown')
    assert.equal(await decide(three,b,shared),'unknown')
    await write(3,{...grant,consent:'denied'})
    assert.equal(await decide(two),'stopped')
    await write(4,{...grant,consent:'unknown',resume_reason:'拒否は解除、同意は未確認'})
    assert.equal(await decide(),'unknown')
    for(const [i,patch] of [{purpose:'internal' as const},{confidence:'unknown' as const},
      {restriction:'契約連絡のみ'},{consent:'unknown' as const},{contact_id:null,contact_tag:null}].entries()){
      await write(5+i,{...grant,...patch})
      assert.equal(await decide(),'unknown')
    }
    await write(10,grant)
    assert.equal(await decide(),'allowed')
    assert.deepEqual((await read()).history.map(r=>r.revision),[11,10,9,8,7,6,5,4,3,2])
    assert.equal((await read(one,a,2)).history[0].revision,1)
    await db.exec(`reset role;update client_contacts set email='changed@example.test' where id='${recipient}';set role authenticated`)
    assert.equal(await decide(),'unknown')
    await assert.rejects(write(11,grant),/担当者/)
    await write(0,{stopped:true},unbound,null)
    await db.exec(`reset role;update sales_leads set client_id='${a}',version=2 where id='${unbound}';set role authenticated`)
    assert.equal(await decide(two),'stopped')
    await assert.rejects(read(unbound,null),/取引先/)
    await assert.rejects(db.exec('select * from bao_evidence.entries'),/permission denied/)
    await db.exec(`set test.actor='${manager}'`)
    assert.equal((await read()).receipt,null)
    await assert.rejects(write(0,grant,one,a,key,manager),/保存要求/)
    await db.exec(`set test.actor='${outsider}'`)
    await assert.rejects(read(),/営業/)
    await assert.rejects(decide(),/営業/)
    await assert.rejects(write(11,grant),/営業/)
    await db.exec('reset role;set role anon')
    await assert.rejects(read(),/permission denied/)
    await assert.rejects(decide(),/permission denied/)
  } finally {await db.close()}
})
