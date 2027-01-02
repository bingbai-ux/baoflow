import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {PGlite} from '@electric-sql/pglite'

const read=path=>readFile(new URL('../'+path,import.meta.url),'utf8')
async function part(filename,start,end='$$;'){
  const sql=await read('supabase/migrations/'+filename+'.sql')
  const from=sql.indexOf(start),to=sql.indexOf(end,from)
  assert.ok(from>=0 && to>from)
  return sql.slice(from,to+end.length)
}

const [actor,other,company,origin,target,second,po,factory,agreement,issuer,quote,revision,spec,price,
  quotation,invoice,a,b,c,checkId,requestId,review]=Array.from({length:22},()=>randomUUID())
const line={sku:'SAMPLE',specRevision:spec,packingRevision:po,priceRevision:price,unit:'個',quantity:100,
  design:{sku:'SAMPLE',specRevision:spec,clientId:company,id:randomUUID(),revision:'D1',rights:'cleared'},
  delivery:{kind:'bulk',addressId:randomUUID()}}
const draft={state:'checked',actorId:actor,clientId:company,dealId:target,requestId,historyReview:review,
  target:null,lines:[line],payment:'transfer',selectionKey:JSON.stringify([JSON.stringify(line)]),fingerprint:'b'.repeat(64)}
const issued={actorId:actor,clientId:company,sourceId:origin,dealId:target,requestId,status:'accepted',proof:'a'.repeat(64)}

// The original command and inspection definitions and selected #9 functions
// run in memory. The remaining fixture contains only the projected columns.
async function prepare(db,receiver=actor){
  const fulfillment='20261230091000_phase1_fulfillment'
  const correction='20261001180000_client_document_corrections_v1'
  await db.exec(`
    create role anon; create role authenticated;
    create schema auth;create schema bao_spec;
    create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('test.actor',true),'')::uuid$$;
    set test.actor='${actor}';
    create table profiles(id uuid primary key,role text,client_id uuid,factory_id uuid);
    create table deals(id uuid primary key,client_id uuid,simple_status text,archived_at timestamptz);
    create table factory_purchase_orders(id uuid primary key,deal_id uuid,factory_id uuid,quantity int,
      source_quote_id uuid,snapshot jsonb,status text);
    create table order_agreements(id uuid primary key,deal_id uuid,status text,seq integer,snapshot jsonb,expires_at timestamptz);
    create table price_offers(id uuid primary key,deal_id uuid,status text,round int,choices jsonb,snapshot jsonb,expires_at timestamptz);
    create table client_document_packets(id uuid primary key,deal_id uuid,client_id uuid,document_type text,
      status text,approval_packet_id uuid,snapshot jsonb);
    create table client_document_responses(packet_id uuid primary key,decision text,created_by uuid);
    create table client_payment_receipts(packet_id uuid,amount_jpy bigint);
    create table client_finance_requests(operation text,payload jsonb,result jsonb);
    create table shipment_plans(id uuid primary key,order_id uuid references factory_purchase_orders,
      deal_id uuid,client_id uuid,factory_id uuid,quantity integer);
    create table shipment_customer_receipts(id uuid primary key,plan_id uuid references shipment_plans,
      quantity integer,received_on date,created_by uuid);
    create table fulfillment_reports(plan_id uuid,kind text);
    create table fulfillment_legs(id uuid,plan_id uuid,actor_id uuid);
    create function fulfillment_leg_live(uuid) returns boolean language sql as $$select false$$;
    create function is_staff() returns boolean language sql as $$select false$$;
    create function finance_packet_matches_live(uuid) returns boolean language sql as $$select $1='${invoice}'::uuid$$;
    create function client_invoice_threshold(uuid,boolean) returns bigint language sql as $$select 1394$$;
    ${await part('20261230090000_phase1_specifications','create table bao_spec.commands(',');')}
    alter table bao_spec.commands enable row level security;
    ${await part(fulfillment,'create table public.fulfillment_inspections (',');')}
    ${await part(fulfillment,'create function public.fulfillment_scope(')}
    ${await part('20261230122000_phase1_active_organization','create or replace function public.my_client_id()')}
    ${await part(correction,'create function public.client_payment_family(')}
    ${await part(correction,'create function public.client_payment_totals(')}
    ${await part('20261230090500_phase1_contract_and_release','create function bao_spec.customer_funded(')}
    insert into profiles values('${actor}','client','${company}',null),('${other}','client','${company}',null);
    insert into deals values('${origin}','${company}','delivered',null),('${target}','${company}','quoting',null),
      ('${second}','${company}','quoting',null);
    insert into factory_purchase_orders values('${po}','${origin}','${factory}',100,'${quote}',
      '{"quantity_unit":"個","spec_revision":"${spec}","agreement_revision":"${revision}"}','ordered');
    insert into order_agreements values('${agreement}','${origin}','agreed',1,
      '{"settlement":"portal","revision":"${revision}","issuer":{"id":"${issuer}"},"total_jpy":2787,
        "payment_conditions":{"mode":"half_prepaid"},
        "lines":[{"quote_id":"${quote}","price_revision":"${price}","quantity":100,"quantity_unit":"個"}]}',
      now()+interval '1 day');
    insert into price_offers values(gen_random_uuid(),'${origin}','approved',1,'["${quote}"]',
      '{"revision":"${revision}"}',now()+interval '1 day');
    insert into client_document_packets select *,'{"total":"2787","agreement_id":"${agreement}",
      "company":{"id":"${issuer}"},"revision":"${revision}","payment_conditions":{"mode":"half_prepaid"}}'::jsonb
      from (values('${quotation}'::uuid,'${origin}'::uuid,'${company}'::uuid,'quotation','active',null::uuid),
        ('${invoice}','${origin}','${company}','invoice','active','${quotation}')) t;
    insert into client_document_responses values('${quotation}','approved','${actor}');
    insert into client_payment_receipts values('${invoice}',1394),('${invoice}',1393);
    insert into shipment_plans values('${a}','${po}','${origin}','${company}','${factory}',20),
      ('${b}','${po}','${origin}','${company}','${factory}',40),('${c}','${po}','${origin}','${company}','${factory}',40);
    insert into fulfillment_reports select id,'carrier_delivered' from shipment_plans;
    insert into fulfillment_inspections(id,plan_id,accepted,defective,resolves,received_on,evidence,created_by)
      values('${checkId}','${a}',9,1,null,current_date,'Synthetic','${actor}'),
        (gen_random_uuid(),'${a}',10,0,null,current_date,'Synthetic','${actor}'),
        (gen_random_uuid(),'${a}',1,0,'${checkId}',current_date,'Synthetic','${actor}'),
        (gen_random_uuid(),'${b}',40,0,null,current_date,'Synthetic','${actor}'),
        (gen_random_uuid(),'${c}',40,0,null,current_date,'Synthetic','${receiver}');
    insert into shipment_customer_receipts select id,plan_id,accepted,received_on,created_by from fulfillment_inspections;
    insert into bao_spec.commands(id,actor,action,deal_id,payload,result)
      values(gen_random_uuid(),'${other}','save','${origin}','{}','{"existing":true}');
  `)
  await db.exec(await read('scripts/phase1/purchase-confirmation.sql'))
}

const call=async(db,action='read',version=null,d=null,i=null,caseId=target)=>
  (await db.query('select bao_spec.purchase_confirmation($1,$2,$3,$4,$5,$6) as r',
    [origin,caseId,action,version,d,i])).rows[0].r
const held=async operation=>assert.rejects(operation,/PURCHASE_CONFIRMATION_HELD/)
const count=async db=>(await db.query("select count(*)::int as n from bao_spec.commands where action='purchase_confirmation'")).rows[0].n

test('非公開の同一受付。3便の検収と再検収、本人の再照会、取消・訂正、原本の保護',async t=>{
  const db=new PGlite()
  try{
    await prepare(db)
    const initial=await call(db)
    const {edition}=initial
    assert.match(edition,/^[0-9a-f]{64}$/)
    assert.deepEqual(initial,{sourceId:origin,dealId:target,actorId:actor,clientId:company,orderId:po,
      agreementId:agreement,edition,draft:null,issued:null})
    const save=(tx,body=draft,receipt=issued)=>call(tx,'save',edition,body,receipt)
    const original=()=>db.query(`select (select jsonb_agg(o) from factory_purchase_orders o) orders,
      (select jsonb_agg(a) from order_agreements a) agreements,(select jsonb_agg(i) from fulfillment_inspections i) inspections,
      (select jsonb_agg(r) from shipment_customer_receipts r) receipts,
      (select jsonb_agg(c) from bao_spec.commands c where action='save') other`)
    const before=(await original()).rows
    await t.test('既存の顧客・匿名への実行権付与なし。別本人・法人・担当、未達・未解決・返金・期限は保留',async()=>{
      const rights=await db.query(`select count(*)::int as n from pg_proc p join pg_namespace n on p.pronamespace=n.oid
        where n.nspname='bao_spec' and (p.proname like 'purchase_%' or p.proname='withdraw_purchase_inspection')
          and (has_function_privilege('anon',p.oid,'EXECUTE') or has_function_privilege('authenticated',p.oid,'EXECUTE'))`)
      assert.equal(rights.rows[0].n,0)
      for(const change of [
        `set local test.actor='${other}'`,`set local test.actor=''`,`update profiles set role='sales'`,
        `update deals set client_id=gen_random_uuid() where id='${target}'`,
        `update deals set archived_at=now() where id='${origin}'`,
        `update client_document_responses set decision='revision_requested'`,
        `update client_document_packets set status='cancelled' where document_type='invoice'`,
        `update order_agreements set expires_at=now()`,`update price_offers set expires_at=now()`,
        `update shipment_plans set client_id=gen_random_uuid() where id='${a}'`,
        `delete from fulfillment_reports where plan_id='${b}'`,
        `update fulfillment_inspections set resolves=null where resolves is not null`,
        `delete from shipment_customer_receipts where id='${checkId}'`,
        `insert into client_finance_requests values('record_refund','{"packet_id":"${invoice}"}','{"refund_jpy":1}')`,
        `update client_document_packets set snapshot=jsonb_set(snapshot,'{company,id}',to_jsonb(gen_random_uuid()))`,
      ])await held(db.transaction(async tx=>{await tx.exec(change);await save(tx)}))
      assert.equal(await count(db),0)
    })
    await t.test('別版・不一致・余分な項目を止め、両方の保存後に中断しても0件に戻る',async()=>{
      await held(call(db,'save','old',draft,issued))
      for(const [d,i] of [[draft,null],[null,issued],[{...draft,target:target},issued],
        [{...draft,clientId:other},issued],[{...draft,historyReview:requestId},issued],
        [{...draft,lines:[{...line,quantity:99}]},issued],[{...draft,extra:1},issued],
        [draft,{...issued,sourceId:target}],[draft,{...issued,status:'cancelled'}],
        [draft,{...issued,requestId:other}],[draft,{...issued,proof:'missing'}]])await held(save(db,d,i))
      await assert.rejects(db.transaction(async tx=>{
        await save(tx)
        assert.equal(await count(tx),1)
        throw new Error('synthetic rollback')
      }),/synthetic rollback/)
      assert.deepEqual(await call(db),initial)
    })
    const accepted=await db.transaction(async tx=>{
      assert.deepEqual(await call(tx),initial)
      const stored=await save(tx)
      assert.deepEqual(await call(tx),stored)
      return stored
    })
    await t.test('応答喪失後に新しい取引で同じ組だけ返す。別番号・別案件も再受付不可',async()=>{
      assert.deepEqual(accepted,{...initial,draft,issued})
      assert.deepEqual(await db.transaction(tx=>call(tx)),accepted)
      await held(save(db))
      const next=randomUUID()
      await held(save(db,{...draft,requestId:next,historyReview:randomUUID()},{...issued,requestId:next}))
      await held(call(db,'read',null,null,null,second))
      await held(db.transaction(async tx=>{await tx.exec(`set local test.actor='${other}'`);await call(tx)}))
      assert.equal(await count(db),1)
    })
    await t.test('検収変更の通知後は見かけの数量が同じに戻っても復活しない',async()=>{
      // Here only the fixture permits direct corrections. #9's immutable
      // records are never unlocked or edited by the candidate.
      await assert.rejects(db.transaction(async tx=>{
        await tx.exec(`update fulfillment_inspections set accepted=8 where id='${checkId}';
          update fulfillment_inspections set accepted=9 where id='${checkId}'`)
        assert.deepEqual((await call(tx)).issued,{...issued,status:'cancelled'})
        throw new Error('undo fixture')
      }),/undo fixture/)
      assert.deepEqual(await call(db),accepted)
    })
    await t.test('取消は発行時の組を比較。誤取消、二重取消、取消後の再受付を止める',async()=>{
      await held(call(db,'cancel',edition,null,{...issued,proof:'d'.repeat(64)}))
      const after=await call(db,'cancel',edition,null,issued)
      assert.deepEqual(after,{...accepted,issued:{...issued,status:'cancelled'}})
      assert.deepEqual(await call(db),after)
      await held(call(db,'cancel',edition,null,issued))
      await held(save(db))
      assert.equal(await count(db),1)
      assert.deepEqual((await original()).rows,before)
    })
  }finally{await db.close()}
})

for(const issueFirst of [false,true]){
  test(issueFirst?'購入控え発行後の検収根拠の撤回は同じ控えを取消済みで残す':'検収根拠の撤回が先なら購入受付は0件',async t=>{
    const db=new PGlite()
    t.after(()=>db.close())
    await prepare(db,other)
    const [foreignActor,foreignSource,foreignPo,foreignPlan,foreignCheck,request]=Array.from({length:6},()=>randomUUID())
    // Use the same immutable inspection guard as #9. The other order has a
    // genuine inspection by this buyer but is unrelated to the selected PO.
    await db.exec(`
      ${await part('20261001130755_factory_production_v1','create function public.keep_factory_workflow_history()')}
      create trigger immutable_fulfillment before update or delete on public.fulfillment_inspections
        for each row execute function public.keep_factory_workflow_history();
      insert into profiles values('${foreignActor}','client',gen_random_uuid(),null);
      insert into deals values('${foreignSource}','${company}','delivered',null);
      insert into factory_purchase_orders values('${foreignPo}','${foreignSource}','${factory}',9,gen_random_uuid(),'{}','ordered');
      insert into shipment_plans values('${foreignPlan}','${foreignPo}','${foreignSource}','${company}','${factory}',9);
      insert into fulfillment_inspections(id,plan_id,accepted,defective,received_on,evidence,created_by)
        values('${foreignCheck}','${foreignPlan}',9,0,current_date,'Synthetic','${actor}');
      insert into shipment_customer_receipts values('${foreignCheck}','${foreignPlan}',9,current_date,'${actor}');
    `)
    const original=async()=>(await db.query(`select
      (select jsonb_agg(i order by id) from fulfillment_inspections i) inspections,
      (select jsonb_agg(r order by id) from shipment_customer_receipts r) receipts,
      (select jsonb_agg(r order by id) from factory_purchase_orders r) orders`)).rows[0]
    const before=await original()
    const theirs=before.inspections.find(row=>row.created_by===other).id
    const {edition}=await call(db)
    const withdraw=async(tx,{version=edition,inspection=checkId,id=request,forCase=target}={})=>
      (await tx.query('select bao_spec.withdraw_purchase_inspection($1,$2,$3,$4,$5) as ok',
        [origin,forCase,version,inspection,id])).rows[0].ok
    const records=async()=>(await db.query(`select id,actor,deal_id,payload,result
      from bao_spec.commands where action='withdraw_purchase_inspection'`)).rows
    const save=()=>call(db,'save',edition,draft,issued)
    const accepted=issueFirst?await save():null
    for(const inspection of [foreignCheck,theirs,null])await held(withdraw(db,{inspection}))
    for(const version of ['old',null])await held(withdraw(db,{version}))
    await held(withdraw(db,{forCase:second}))
    for(const login of [other,foreignActor,''])await held(db.transaction(async tx=>{
      await tx.exec(`set local test.actor='${login}'`)
      await withdraw(tx)
    }))
    await assert.rejects(db.transaction(async tx=>{
      assert.equal(await withdraw(tx),true)
      throw Error('withdrawal interrupted')
    }),/withdrawal interrupted/)
    assert.deepEqual(await records(),[])
    assert.equal((await call(db)).issued?.status??null,issueFirst?'accepted':null)
    assert.equal(await db.transaction(tx=>withdraw(tx)),true)
    const rows=await records()
    assert.equal(rows.length,1)
    const [cancel]=rows
    assert.deepEqual(cancel,{id:request,actor,deal_id:origin,payload:{actorId:actor,clientId:company,
      sourceId:origin,dealId:target,orderId:po,agreementId:agreement,edition,planId:a,inspectionId:checkId},
      result:{reason:'inspection',issuedRequestId:issueFirst?requestId:null,cancelledAt:cancel.result.cancelledAt}})
    assert.ok(Number.isFinite(Date.parse(cancel.result.cancelledAt)))
    if(issueFirst){
      assert.deepEqual(await call(db),{...accepted,issued:{...issued,status:'cancelled'}})
      const result=(await db.query('select result from bao_spec.commands where id=$1',[requestId])).rows[0].result
      assert.deepEqual(result,{issued:{...issued,status:'cancelled'},reason:'inspection',inspectionId:checkId,
        withdrawalId:request,cancelledAt:cancel.result.cancelledAt})
    }else await held(call(db))
    await held(withdraw(db))
    await held(withdraw(db,{id:randomUUID()}))
    await held(save())
    await held(call(db,'read',null,null,null,second))
    assert.equal(await count(db),issueFirst?1:0)
    assert.deepEqual(await records(),rows)
    assert.deepEqual(await original(),before)
  })
}

test('初回の控えを同一発行元・検収版に固定し、再ログインも元票だけで照合する',async t=>{
  const db=new PGlite()
  t.after(()=>db.close())
  await prepare(db)
  // Synthetic issuer original. The private host independently holds this
  // record, the current review or lookup permit, and the same connection.
  const key={issuerId:'test issuer',inspectionEdition:'I-01',actorId:actor,clientId:company,dealId:target}
  const pair=(k,request=randomUUID())=>{
    const {issuerId,inspectionEdition,actorId,clientId,dealId}=k
    const body={...draft,actorId,clientId,dealId,target:dealId,requestId:request}
    delete body.historyReview
    return {issuerId,inspectionEdition,approval:'c'.repeat(64),draft:body,
      issued:{actorId,clientId,dealId,sourceId:dealId,requestId:request,status:'accepted',proof:body.fingerprint}}
  }
  const accepted=pair(key),cancelled={...accepted,issued:{...accepted.issued,status:'cancelled'}}
  const ticket={...key,requestId:accepted.issued.requestId,approval:accepted.approval,proof:accepted.issued.proof}
  const first=async(conn,k=key,op='read',prior=null,next=null)=>
    (await conn.query('select bao_spec.initial_purchase_confirmation($1::jsonb,$2::text,$3::jsonb,$4::jsonb) as record',
      [k,op,prior,next])).rows[0].record
  const save=(conn,k=key,next=accepted)=>first(conn,k,'save',null,next)
  const lookup=(origin=ticket)=>first(db,key,'receipt',origin)
  const empty={...key,confirmation:null}
  const rights=await db.query(`select p.prosecdef as elevated,
    has_function_privilege('anon',p.oid,'EXECUTE') as anon,
    has_function_privilege('authenticated',p.oid,'EXECUTE') as customer
    from pg_proc p where p.oid='bao_spec.initial_purchase_confirmation(jsonb,text,jsonb,jsonb)'::regprocedure`)
  assert.deepEqual(rights.rows,[{elevated:false,anon:false,customer:false}])
  const reorder=await call(db)
  assert.deepEqual(await first(db),empty)
  await held(lookup())
  for(const changed of [{clientId:other},{actorId:other},{dealId:origin},{issuerId:''},{inspectionEdition:' I-01'}]){
    await held(first(db,{...key,...changed}))
  }
  for(const next of [
    cancelled,{...accepted,draft},{...accepted,approval:''},{...accepted,inspectionEdition:'I-02'},
    {...accepted,draft:{...accepted.draft,target:null}},{...accepted,issued:{...accepted.issued,sourceId:origin}},
    {...accepted,issued:{...accepted.issued,proof:'d'.repeat(64)}},
  ])await held(save(db,key,next))

  await assert.rejects(db.transaction(async tx=>{
    await save(tx)
    assert.deepEqual((await first(tx)).confirmation,accepted)
    throw Error('synthetic withdrawal before commit')
  }),/synthetic withdrawal/)
  assert.deepEqual(await first(db),empty)
  await db.transaction(async tx=>{
    assert.deepEqual(await first(tx),empty)
    assert.deepEqual((await save(tx)).confirmation,accepted)
    assert.deepEqual((await first(tx)).confirmation,accepted)
  })
  assert.deepEqual((await lookup()).confirmation,accepted)
  for(const change of [{approval:'f'.repeat(64)},{requestId:randomUUID()},{proof:'e'.repeat(64)},
    {issuerId:'other issuer'},{inspectionEdition:'I-02'}])await held(lookup({...ticket,...change}))
  await held(save(db,key,pair(key)))
  const otherCase={...key,dealId:second}
  await held(save(db,otherCase,pair(otherCase)))
  const coworker={...key,actorId:other}
  await db.exec(`set test.actor='${other}'`)
  await held(first(db,coworker))
  await held(save(db,coworker,pair(coworker)))
  await held(lookup())
  await db.exec(`set test.actor='${actor}'`)
  const different={...key,inspectionEdition:'I-02'}
  assert.deepEqual(await first(db,different),{...different,confirmation:null})
  await held(save(db,different,pair(different,ticket.requestId)))
  await held(first(db,key,'cancel',{...accepted,approval:'e'.repeat(64)},cancelled))
  await held(first(db,key,'cancel',accepted,{...cancelled,draft}))
  assert.deepEqual((await lookup()).confirmation,accepted)
  assert.deepEqual((await first(db,key,'cancel',accepted,cancelled)).confirmation,cancelled)
  await held(first(db,key,'cancel',accepted,cancelled))
  await held(save(db,key,pair(key)))
  assert.deepEqual((await lookup()).confirmation,cancelled)
  assert.deepEqual((await first(db)).confirmation,cancelled)
  assert.deepEqual(await call(db),reorder)
  assert.equal((await db.query("select count(*)::int as n from bao_spec.commands where action='initial_purchase_confirmation'")).rows[0].n,1)
})
