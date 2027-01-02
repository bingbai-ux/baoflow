import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { deliverReceiptNote } from '../src/lib/process/receipt-delivery'
import type { MailResult } from '../src/lib/process/mail-transport'

const migration = (name:string)=>readFile(new URL('../supabase/migrations/'+name+'.sql',import.meta.url),'utf8')
type Result = Record<string,unknown>
type Receipt = { deal:string; person:string; company:string; id:string; token:string; email:string }
type Driver = Parameters<typeof deliverReceiptNote>[0]
const actor=uuid(), outsider=uuid()

test('receipt link · synthetic old receipts and the new private delivery record',async t=>{
  const db=new PGlite()
  const sql=(text:string)=>db.exec(text)
  const one=async <T=Result>(text:string,args:unknown[]=[]) => (await db.query<{v:T}>('select '+text+' as v',args)).rows[0].v
  const as=(role:'anon'|'service_role'|'authenticated'|'owner',id='')=>sql(`reset role; set test.actor='${id}'; set test.role='${role}';${role==='owner'?'':'set role '+role+';'}`)
  const view=(token:string)=>one('public.deal_receipt_by_token($1)',[token])
  const accept=(token:string)=>one('public.confirm_deal_receipt($1)',[token])
  const serviceNote=(token:string,proof:unknown=null)=>one('public.phase1_receipt_note($1,null,null,$2)',[token,proof])
  const review=()=>one<Result[]>('coalesce((select jsonb_agg(r) from public.phase1_receipt_delivery_review() r),\'[]\')')
  const finish=(id:string,attempt:unknown,status:string,proof:string|null)=>one<boolean>('public.phase1_finish_receipt_note($1,$2,$3,$4)',[id,attempt,status,proof])
  const make=async():Promise<Receipt>=>{
    const deal=uuid(),company=uuid(),person=uuid(),email='buyer-'+deal+'@example.test'
    await as('owner',actor)
    await sql(`insert into client_contacts(id,client_id,name,email,is_primary) values('${person}','${company}','Buyer','${email}',true);
      insert into deals(id,deal_code,client_id,contact_id,sales_user_id,client_name_text,deal_name)
        values('${deal}','D-${deal}','${company}','${person}','${actor}','Synthetic store','Synthetic receipt');
      insert into deal_shipments(deal_id,shipped_on,ship_to_address,tracking_number)
        values('${deal}',current_date-2,'PRIVATE-ADDRESS','TRACKING');
      insert into deal_quotes(deal_id,status,quantity) values('${deal}','approved',500);`)
    const result=await one<{id:string;token:string}>('public.create_deal_receipt($1,current_date-1)',[deal])
    return {deal,person,company,email,id:result.id,token:result.token}
  }
  const checkDenied=async(r:Receipt)=>{
    await as('anon')
    assert.deepEqual(await view(r.token),{found:false})
    await assert.rejects(accept(r.token),/確認|連絡|受領/)
    await as('authenticated',actor)
    await assert.rejects(one("public.staff_decide_deal_receipt($1,'received')",[r.deal]),/期限|受領|現在の発行先を確認できません/)
    await as('owner')
    assert.equal(await one<string>('(select status from public.deal_receipts where id=$1)',[r.id]),'sent')
  }
  try {
    await sql(`create role anon; create role authenticated; create role service_role;
      create schema auth; create schema bao_spec;
      create function auth.uid() returns uuid language sql as $$ select nullif(current_setting('test.actor',true),'')::uuid $$;
      create function auth.role() returns text language sql as $$ select current_setting('test.role',true) $$;
      create table profiles(id uuid primary key,role text,email text);
      insert into profiles values ('${actor}','sales','internal@example.test'),('${outsider}','client','other@example.test');
      create function public.is_staff() returns boolean language sql as $$ select role in ('admin','sales') from public.profiles where id=auth.uid() $$;
      create table deals(id uuid primary key,deal_code text,client_id uuid,contact_id uuid,sales_user_id uuid,
        archived_at timestamptz,client_name_text text,deal_name text,brand_text text,master_status text,simple_status text,
        process_stage int,waiting_on text,last_activity_at timestamptz);
      create table deal_shipments(deal_id uuid primary key,shipped_on date,ship_to_name text,ship_to_address text,ship_to_postal_code text,
        carton_count int,carrier text,tracking_number text);
      create table client_contacts(id uuid primary key,client_id uuid,name text,email text,is_primary boolean,created_at timestamptz default now(),
        updated_at timestamptz default now());
      create table issuer_companies(id uuid primary key,is_default boolean,archived_at timestamptz,name text,postal_code text,address text,
        phone text,email text,registration_number text,logo_data text,stamp_data text);
      insert into issuer_companies(id,is_default,name,stamp_data) values(gen_random_uuid(),true,'Issuer','PRIVATE-STAMP');
      create table order_agreements(deal_id uuid,status text,snapshot jsonb);
      create table deal_quotes(deal_id uuid,variant_id uuid,status text,quantity int);
      create table deal_product_variants(id uuid,product_id uuid);
      create table deal_products(id uuid,description text,sort_order int,product_no int);
      create table deal_status_history(deal_id uuid,from_status text,to_status text,from_simple_status text,to_simple_status text,
        changed_by uuid,kind text,note text);
      create table notifications(user_id uuid,deal_id uuid,type text,status text,content text);
      create function bao_spec.require_staff(d uuid) returns void language plpgsql as $$
        begin if not coalesce(public.is_staff(),false) then raise exception 'DENIED'; end if; end $$;`)
    const spec=await migration('20261230090100_phase1_confirmations')
    await sql(spec.slice(spec.indexOf('create function bao_spec.recipient('),spec.indexOf('create table bao_spec.confirmation_evidence')))
    await sql(await migration('20261122900000_process_redesign_stage9'))
    await sql(await migration('20261230112800_phase1_link_delivery'))
    const legacy=await make()
    await accept(legacy.token)
    const oldPending=await make(), ambiguous=await make()
    await sql(`insert into client_contacts(id,client_id,name,email,is_primary)
      values(gen_random_uuid(),gen_random_uuid(),'Buyer','${ambiguous.email}',true);`)
    const acl=()=>one(`(select jsonb_agg(jsonb_build_array(oid,proowner,proacl) order by oid) from pg_proc
      where proname in ('deal_receipt_by_token','confirm_deal_receipt'))`)
    const before=await acl()
    await sql(await migration('20261231093000_phase1_receipt_scope'))

    await t.test('existing signatures, grants and legitimate completed records survive, ambiguous legacy owners stay private',async()=>{
      assert.deepEqual(await acl(),before)
      await as('anon')
      assert.equal((await view(legacy.token)).status,'received')
      assert.deepEqual(await accept(legacy.token),{success:true,already:true})
      assert.equal((await view(oldPending.token)).status,'sent')
      await as('authenticated',actor)
      assert.deepEqual(await review(),[])
      await checkDenied(ambiguous)
    })
    await t.test('cancelled and expired links expose no content or stamp and cannot record receipt',async()=>{
      for (const status of ['cancelled','expired']) {
        const r=await make()
        await sql(`update deal_receipts set ${status==='expired'?"expires_at=now()-interval '1 day'":"status='cancelled'"} where id='${r.id}'`)
        await as('anon')
        assert.deepEqual(await view(r.token),{found:true,status})
        await assert.rejects(accept(r.token),/取り消|期限/)
        await as('authenticated',actor)
        await assert.rejects(one("public.staff_decide_deal_receipt($1,'received')",[r.deal]),/期限|返事待ち/)
      }
      assert.deepEqual(await view('invalid'),{found:false})
    })
    await t.test('same-label assignment, company, archive, contact or shipment changes prevent viewing and confirmation',async()=>{
      for (const change of ['contact','client','archive','email','shipment','document']) {
        const r=await make(), other=uuid()
        if (change==='contact') await sql(`insert into client_contacts(id,client_id,email,name,is_primary)
          values('${other}','${r.company}','${r.email}','Buyer',false);update deals set contact_id='${other}' where id='${r.deal}';`)
        if (change==='client') await sql(`update deals set client_id='${other}' where id='${r.deal}'`)
        if (change==='archive') await sql(`update deals set archived_at=now() where id='${r.deal}'`)
        if (change==='email') await sql(`update client_contacts set email='changed@example.test' where id='${r.person}'`)
        if (change==='shipment') await sql(`update deal_shipments set tracking_number='CHANGED' where deal_id='${r.deal}'`)
        if (change==='document') await sql(`update deal_receipts set snapshot=jsonb_set(snapshot,'{lines}','[{"quantity":0}]') where id='${r.id}'`)
        await checkDenied(r)
        if (change==='contact') {
          await as('authenticated',actor)
          await assert.rejects(one("phase1_claim_link_delivery($1,'receipt',$2,$3)",[r.deal,r.id,r.email]),/宛先/)
          await as('owner')
          await sql(`update deals set contact_id='${r.person}' where id='${r.deal}'`)
          await checkDenied(r)
        }
      }
    })
    await t.test('a rolled-back transaction leaves no receipt, notification, history increment or reservation',async()=>{
      const r=await make()
      await as('anon')
      await sql('begin')
      assert.deepEqual(await accept(r.token),{success:true,already:false})
      await sql('rollback')
      assert.equal((await view(r.token)).status,'sent')
      await as('owner')
      assert.equal(await one<number>('(select count(*)::int from notifications where deal_id=$1)',[r.deal]),0)
      assert.equal(await one<number>('(select count(*)::int from deal_status_history where deal_id=$1)',[r.deal]),1)
      assert.equal(await one<number>('(select count(*)::int from bao_receipt.delivery where receipt_id=$1)',[r.id]),0)
    })
    await t.test('caller sees only receipt success. One acceptance, notification and reservation. Staff review has five safe fields',async()=>{
      const r=await make()
      await as('anon')
      assert.equal((await view(r.token)).stamp,null)
      assert.deepEqual(await accept(r.token),{success:true,already:false})
      assert.deepEqual(await accept(r.token),{success:true,already:true})
      assert.equal((await view(r.token)).stamp,'PRIVATE-STAMP')
      await assert.rejects(review(),/permission denied/)
      await assert.rejects(serviceNote(r.token),/permission denied/)
      await as('authenticated',outsider)
      await assert.rejects(review(),/DENIED/)
      await assert.rejects(serviceNote(r.token),/permission denied/)
      await assert.rejects(finish(r.id,uuid(),'accepted','invented'),/permission denied/)
      await as('authenticated',actor)
      const rows=await review()
      assert.equal(rows.length,1)
      assert.deepEqual(Object.keys(rows[0]).sort(),['created_at','created_by','deal_id','receipt_id','status'])
      assert.equal(rows[0].status,'reserved')
      await assert.rejects(serviceNote(r.token),/permission denied/)
      await as('owner')
      assert.equal(await one<number>('(select count(*)::int from notifications where deal_id=$1)',[r.deal]),1)
      await as('service_role')
      const draft=await serviceNote(r.token)
      assert.equal(draft.to,r.email)
      await assert.rejects(serviceNote(r.token,'wrong'),/CHANGED/)
      const attempt=await serviceNote(r.token,draft.proof)
      assert.equal(attempt.claimed,true)
      assert.deepEqual(await serviceNote(r.token,draft.proof),{claimed:false})
      await finish(r.id,attempt.attempt,'unknown',null)
      assert.deepEqual(await serviceNote(r.token),{claimed:false})
      await assert.rejects(finish(r.id,attempt.attempt,'rejected',null),/CHANGED/)
      await assert.rejects(finish(r.id,attempt.attempt,'accepted',null),/RESULT/)
      await assert.rejects(finish(r.id,uuid(),'accepted','verified'),/UNKNOWN/)
      assert.equal(await finish(r.id,attempt.attempt,'accepted','verified'),true)
      assert.equal(await finish(r.id,attempt.attempt,'accepted','verified'),true)
      await assert.rejects(finish(r.id,attempt.attempt,'accepted','other-proof'),/CHANGED/)
      await as('owner')
      assert.equal(await one<boolean>('(select first_unknown_at is not null from bao_receipt.delivery where receipt_id=$1)',[r.id]),true)
    })
    await t.test('a primary contact change cannot revive an old fallback link after the new person is removed',async()=>{
      const r=await make(),person=uuid()
      await sql(`update deals set contact_id=null where id='${r.deal}';
        update client_contacts set is_primary=false where id='${r.person}'`)
      const next=await one<{token:string}>('public.create_deal_receipt($1,current_date-1)',[r.deal])
      assert.equal((await view(next.token)).status,'sent')
      await sql(`insert into client_contacts(id,client_id,name,email,is_primary)
        values('${person}','${r.company}','Other','new@example.test',true);
        delete from client_contacts where id='${person}'`)
      await checkDenied({...r,token:next.token,id:await one<string>('(select id from deal_receipts where token=$1)',[next.token])})
    })
    await t.test('claim rechecks authority, owner and destination after rendering and never trusts an anonymous staff ID',async()=>{
      for (const reason of ['address','owner','role']) {
        const r=await make()
        await as('authenticated',actor)
        await one("public.staff_decide_deal_receipt($1,'received')",[r.deal])
        await as('service_role')
        const prepare=(user:string,proof:unknown=null)=>one('public.phase1_receipt_note(null,$1,$2,$3)',[r.id,user,proof])
        await assert.rejects(prepare(outsider),/DENIED/)
        await assert.rejects(serviceNote(r.token),/DENIED/)
        const draft=await prepare(actor)
        await as('owner')
        if (reason==='address') await sql(`update client_contacts set email='changed@example.test' where id='${r.person}'`)
        if (reason==='owner') await sql(`update deals set sales_user_id='${outsider}' where id='${r.deal}'`)
        if (reason==='role') await sql(`update profiles set role='client' where id='${actor}'`)
        await as('service_role')
        await assert.rejects(prepare(actor,draft.proof),/CHANGED|DENIED/)
        await as('owner')
        if (reason==='role') await sql(`update profiles set role='sales' where id='${actor}'`)
      }
    })
  } finally { await db.close() }
})

const record=uuid(),deal=uuid(),attempt=uuid(),token='1'.repeat(64)
function simulation(status:MailResult|Error,problem?:'render'|'claim'|'lost'|'accepted-db-loss') {
  let submissions=0, claims=0, callbacks=0, notices=0
  const db={rpc:async(name:string,args:Result)=>{
    if(name==='phase1_receipt_note') {
      if(args.p_proof===null)return {data:{id:record,dealId:deal,to:'customer@example.test',name:'Buyer',notify:'staff@example.test',
        proof:'f'.repeat(64),snapshot:{issuer:{name:'Synthetic'},delivery_note_number:'D-1'}}}
      if (++claims>1 || problem==='claim') return {data:{claimed:false}}
      return {data:{claimed:true,attempt,id:record}}
    }
    assert.equal(name,'phase1_finish_receipt_note')
    callbacks++
    if (problem==='lost'||(problem==='accepted-db-loss'&&callbacks===1)) throw new TypeError('ack lost')
    return {data:true}
  }} as unknown as Driver
  return {
    run:()=>deliverReceiptNote(db,{token},{
      render:async()=>{if(problem==='render')throw Error('no PDF');return new Uint8Array([1])},
      submit:async(_data,_pdf,key)=>{
        submissions++
        assert.equal(key,'delivery-note/'+record)
        assert.ok(!key.includes(token.slice(0,16)))
        if(status instanceof Error)throw status
        return status
      },
      notify:async()=>{notices++;return true},
    }),
    counts:()=>({submissions,claims,callbacks,notices}),
  }
}
test('receipt delivery · a double click does not duplicate the provider request or staff notification',async()=>{
  const run=simulation({status:'accepted',providerId:'provider-1'})
  const results=await Promise.all([run.run(),run.run()])
  assert.equal(results.filter(v=>v===null).length,1)
  assert.deepEqual(run.counts(),{submissions:1,claims:2,callbacks:1,notices:1})
})
test('receipt delivery · uncertain transport remains uncertain. A lost database acknowledgement only replays finalization',async()=>{
  for(const result of [new TypeError('response lost'),{status:'unknown'} as const]){
    const run=simulation(result)
    assert.match((await run.run())!,/再送せず/)
    assert.equal(run.counts().submissions,1)
    assert.equal(run.counts().callbacks,1)
  }
  const rejected=simulation({status:'rejected'})
  assert.match((await rejected.run())!,/拒否/)
  const accepted={status:'accepted',providerId:'provider-2'} as const
  for(const problem of ['lost','accepted-db-loss'] as const){
    const run=simulation(accepted,problem)
    assert.equal((await run.run())===null,problem==='accepted-db-loss')
    assert.deepEqual(run.counts(),{submissions:1,claims:1,callbacks:2,notices:1})
  }
})
test('receipt delivery · missing PDF or reservation cannot result in an outbound call',async()=>{
  for(const problem of ['render','claim'] as const) {
    const run=simulation({status:'accepted',providerId:'provider-3'},problem)
    assert.ok(await run.run())
    assert.equal(run.counts().submissions,0)
    assert.equal(run.counts().notices,0)
  }
})
