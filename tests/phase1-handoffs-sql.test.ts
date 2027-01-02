import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID as uuid } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import type { HandoffDetails, HandoffSummary } from '../src/lib/handoffs/types'

// The real candidate runs in memory. Roles and only the referenced columns
// of existing ledgers are synthetic. tests/local covers real Auth + browser.
const schema = `
  create role anon;
  create role authenticated;
  create schema auth;
  create table public.profiles(id uuid primary key,role text,client_id uuid,display_name text);
  create function auth.uid() returns uuid language sql as $$select nullif(current_setting('test.actor',true),'')::uuid$$;
  grant usage on schema auth to authenticated;
  create function public.is_staff() returns boolean language sql security definer
    as $$select exists(select from public.profiles where id=auth.uid() and role in ('sales','admin'))$$;
  create table public.clients(id uuid primary key);
  create table public.deals(id uuid primary key,client_id uuid,desired_delivery_date date,archived_at timestamptz,simple_status text);
  create table public.deal_products(id uuid primary key,deal_id uuid,product_no integer,description text);
  create table public.factory_purchase_orders(id uuid primary key,deal_id uuid,status text,quantity integer,order_no text,
    snapshot jsonb,factory_id uuid);
  create table public.fulfillment_lots(id uuid primary key,deal_id uuid,order_id uuid,lot_code text);
  create table public.shipment_plans(id uuid primary key,order_id uuid,deal_id uuid,client_id uuid,quantity integer,
    snapshot jsonb,factory_id uuid,created_at timestamptz default now());
  create table public.fulfillment_legs(id uuid primary key,plan_id uuid,segment text,revision integer,expires_at timestamptz,
    actor_id uuid,due_on date,created_at timestamptz default now());
  create table public.fulfillment_revocations(leg_id uuid primary key,created_at timestamptz default now());
  create table public.factory_production_starts(order_id uuid);
  create table public.factory_qc_submissions(id uuid,order_id uuid,version integer,created_at timestamptz default now());
  create table public.factory_qc_reviews(submission_id uuid,order_id uuid,decision text,rejection_scope text,created_at timestamptz default now());
  create table public.fulfillment_food_checks(id uuid,order_id uuid,spec_revision uuid,revision integer,
    approved boolean,filing_required boolean,created_at timestamptz default now());
  create table public.fulfillment_loads(plan_id uuid,shipping_ref text,pickup_on date);
  create table public.fulfillment_clearances(id uuid,plan_id uuid,food_id uuid,submission_id uuid,label_id uuid,
    revision integer,created_at timestamptz default now());
  create table public.fulfillment_inspections(id uuid,plan_id uuid,defective integer,resolves uuid,created_at timestamptz default now());
  create table public.fulfillment_reports(plan_id uuid,kind text,occurred_at timestamptz default now(),created_at timestamptz default now());
  create table public.shipment_delivery_documents(id uuid,plan_id uuid,created_at timestamptz default now());
  create table public.shipment_mail_receipts(plan_id uuid,event_key text,status text,created_at timestamptz default now(),finished_at timestamptz);
  create function public.factory_order_ship_ready(oid uuid) returns boolean language sql as $$select true$$;
  create function public.fulfillment_qc_current(oid uuid,submission uuid) returns boolean language sql as $$
    select exists(select from public.factory_qc_reviews where order_id=oid and submission_id=submission and decision='approved')
  $$;
  create function public.fulfillment_label_valid(oid uuid,submission uuid,label uuid) returns boolean language sql as $$select label is not null$$;
  create function public.fulfillment_leg_live(leg uuid) returns boolean language sql stable as $$
    select exists(select from public.fulfillment_legs where id=leg and expires_at>now()
      and not exists(select from public.fulfillment_revocations where leg_id=leg))
  $$;
  create table public.shipment_customer_receipts(plan_id uuid,quantity integer,received_on date,created_at timestamptz default now());
  create table public.deal_receipts(deal_id uuid,status text,arrived_on date,created_at timestamptz);
  create table public.chat_rooms(id uuid primary key,deal_id uuid,peer_role text);
  create table public.chat_messages(room_id uuid,created_at timestamptz,body text);
  create index on public.factory_purchase_orders(deal_id,status);
  create index on public.shipment_plans(deal_id,order_id);
  create index on public.shipment_customer_receipts(plan_id);
  create index on public.deal_receipts(deal_id);
`
const company = uuid(), customer = uuid(), staff = uuid(), other = uuid(), logistics = uuid(), outsider = uuid()
const deal = uuid(), item = uuid(), po = uuid(), po2 = uuid(), lot = uuid(), leg = uuid(), plan = uuid(), plan2 = uuid()
const instant = (n: number) => new Date(Date.now() + n * 86400000).toISOString()
const day = (n: number) => instant(n).slice(0,10)
const fixture = `
  insert into public.clients values ('${company}'),('${other}');
  insert into public.profiles values ('${customer}','client','${company}','Company'),
    ('${outsider}','client','${other}','Other'),('${staff}','sales',null,'Staff'),
    ('${logistics}','logistics','${company}','Another actor');
  insert into public.deals values ('${deal}','${company}','${day(5)}',null);
  insert into public.deal_products values ('${item}','${deal}',1,'Synthetic cup');
`
test('handoffs SQL · authorization, immutable versions, obligations, per-plan evidence', async t => {
  const db = new PGlite()
  const actor = (id: string) => db.exec(`reset role; set test.actor='${id}'; set role authenticated`)
  const setup = (sql: string) => db.exec('reset role;'+sql)
  const change = (input: object, id: string = uuid()) => db.query<{reply:{replayed:boolean}}>(
    'select public.phase1_handoff_apply($1,$2,$3) reply',[deal,id,JSON.stringify(input)])
  const details = async (audience = 'staff', before: string | null = null) =>
    (await db.query<{d:HandoffDetails}>('select public.phase1_handoff_details($1,$2,$3) d',[deal,audience,before])).rows[0].d
  const summaries = async (ids: string[] = [deal]) =>
    (await db.query<{s: Record<string,HandoffSummary>}>('select public.phase1_handoff_summaries($1) s',[ids])).rows[0].s
  const customerDates = async (ids: string[] = [deal]) =>
    (await db.query<{s: Record<string,HandoffSummary>}>('select public.phase1_customer_dates($1) s',[ids])).rows[0].s
  const a = uuid(), b = uuid(), c = uuid()
  const proposal = {kind:'propose',day:day(5),basis:'production',reason:'製造予定の確認',nextAt:instant(1),
    dateId:null,evidence:'Private note',share:true}
  const accept = {kind:'accept',dateId:a,day:day(5),confirmed:true}
  try {
    await db.exec(schema)
    const shipping = await readFile('supabase/migrations/20261230091000_phase1_fulfillment.sql','utf8')
    const steps = shipping.match(/create function public\.fulfillment_steps\(filing boolean\)[\s\S]*?\$\$;/)
    assert.ok(steps,'Canonical shipment dependencies are required')
    await db.exec(steps[0])
    await db.exec(await readFile('supabase/migrations/20261230093000_phase1_handoffs.sql','utf8'))
    await db.exec(fixture)
    await t.test('private helpers and event tables denied, even to staff. Exact customer role is required', async () => {
      await db.exec('set role anon')
      await assert.rejects(details('customer'),/permission denied/)
      await actor(staff)
      await assert.rejects(db.query('select * from bao_handoffs.dates'),/permission denied/)
      await assert.rejects(db.query('select bao_handoffs.state($1,true)',[deal]),/permission denied/)
      await assert.rejects(db.query('select * from bao_handoffs.states(array[$1]::uuid[],true)',[deal]),/permission denied/)
      await assert.rejects(change(accept),/HANDOFF_DENIED/)
      for (const id of [outsider,logistics]) {
        await actor(id)
        await assert.rejects(details('customer'),/HANDOFF_DENIED/)
        await assert.rejects(change(accept),/HANDOFF_DENIED/)
      }
      await assert.rejects(customerDates(),/HANDOFF_DENIED/)
      await actor(outsider)
      assert.deepEqual(await customerDates(),{})
      await actor(customer)
      await assert.rejects(details(),/HANDOFF_DENIED/)
      await assert.rejects(summaries(),/HANDOFF_DENIED/)
      await assert.rejects(change(proposal),/HANDOFF_DENIED/)
      const initial = await details('customer')
      assert.equal(initial.summary.originalOn,null)
      assert.equal(initial.summary.firstForecastOn,null)
      assert.equal(initial.dates.length,0)
    })
    await t.test('same request once, unknown evidence rejected, proposals need independent customer decisions', async () => {
      await actor(staff)
      await assert.rejects(change({...proposal,evidence:''}),/HANDOFF_PROOF/)
      await assert.rejects(change({...proposal,share:false}),/HANDOFF_CONSENT/)
      await assert.rejects(change({...proposal,nextAt:instant(-1)}),/HANDOFF_DUE/)
      await assert.rejects(change({...proposal,nextAt:day(1)+'T10:00'}),/HANDOFF_DUE/)
      await assert.rejects(change({...proposal,day:'2030-02-30'}),/HANDOFF_INPUT/)
      await assert.rejects(change({...proposal,kind:'forecast',from:day(10)}),/HANDOFF_DAY/)
      assert.equal((await change(proposal,a)).rows[0].reply.replayed,false)
      assert.equal((await change(proposal,a)).rows[0].reply.replayed,true)
      await assert.rejects(change({...proposal,reason:'another intent'},a),/HANDOFF_CHANGED/)
      const staffData=await details()
      assert.equal(staffData.notices.length,1)
      assert.equal(staffData.summary.next?.party,'client')
      const room=uuid(),unrelated=uuid()
      await setup(`insert into public.chat_rooms values('${room}','${deal}','client'),('${unrelated}',gen_random_uuid(),'factory');
        insert into public.chat_messages values ('${room}',now(),'PRIVATE-CHAT'),('${unrelated}',now(),'PRIVATE-OTHER')`)
      await actor(staff)
      const active=await details()
      assert.deepEqual(Object.keys(active.lastChat!),['client'])
      assert.doesNotMatch(JSON.stringify(active),/PRIVATE-CHAT|PRIVATE-OTHER/)
      await actor(customer)
      assert.equal('lastChat' in await details('customer'),false)
      await actor(staff)
      assert.equal(staffData.summary.agreedOn,null)
      await actor(customer)
      const visible=await details('customer')
      assert.deepEqual(await customerDates([deal,uuid()]),{[deal]:visible.summary})
      assert.equal(visible.dates.length,1)
      assert.doesNotMatch(JSON.stringify(visible),/Private note|evidence|Staff/)
      await assert.rejects(change({...accept,day:day(6)}),/HANDOFF_CHANGED/)
      await assert.rejects(change({...accept,confirmed:false}),/HANDOFF_CONSENT/)
      await change(accept,b)
      assert.equal((await change(accept,b)).rows[0].reply.replayed,true)
      await assert.rejects(change(accept),/HANDOFF_CHANGED/)
      assert.equal((await details('customer')).summary.agreedOn,day(5))
    })
    await t.test('change risk, no implicit re-agreement, A→B→A and superseded requests remain invalid', async () => {
      await actor(staff)
      const late = {...proposal,kind:'forecast',dateId:b,day:day(8),from:day(7)}
      await change(late,c)
      const after = await details()
      assert.equal(after.summary.risk,true)
      assert.equal(after.summary.originalOn,day(5))
      assert.equal(after.summary.agreedOn,day(5))
      assert.equal(after.summary.firstForecastOn,day(8))
      assert.equal(after.summary.etaOn,day(8))
      assert.ok(after.notices.some(n=>n.kind==='risk' && n.status==='draft'))
      const stale=uuid(), fresh=uuid()
      await change({...proposal,dateId:c},stale)
      await setup(`update public.deals set desired_delivery_date='${day(6)}';
        update public.deals set desired_delivery_date='${day(5)}';`)
      await actor(customer)
      await assert.rejects(change({...accept,dateId:stale}),/HANDOFF_CHANGED/)
      await actor(staff)
      await change({...proposal,dateId:(await details()).dateId},fresh)
      await change({...late,dateId:fresh,day:day(9)})
      await actor(customer)
      await assert.rejects(change({...accept,dateId:fresh}),/HANDOFF_CHANGED/)
      const rejected=uuid()
      await actor(staff)
      await change({...proposal,dateId:(await details()).dateId},rejected)
      await actor(customer)
      await change({...accept,dateId:rejected,kind:'decline',reason:'再調整をお願いします'})
      assert.equal((await details('customer')).summary.agreedOn,day(5))
      const revised=uuid()
      await actor(staff)
      await change({...proposal,dateId:(await details()).dateId,day:day(10)},revised)
      await actor(customer)
      await change({...accept,dateId:revised,day:day(10)})
      const current=(await details('customer')).summary
      assert.equal(current.originalOn,day(5))
      assert.equal(current.agreedOn,day(10))
      assert.equal(current.firstForecastOn,day(8))
      assert.equal(current.etaOn,day(9))
      assert.equal(current.risk,false)
    })
    await t.test('private priority terms cannot affect pricing, shared deadlines or the client view',async () => {
      const input={kind:'priority',clientId:company,previousId:null,reserveDays:3,exposureYen:12345,contracted:true,evidence:'internal contract'}
      const id=uuid()
      await actor(customer)
      await assert.rejects(change(input,id),/HANDOFF_DENIED/)
      await actor(staff)
      const before=await details()
      assert.equal(before.summary.criteriaClient,company)
      for(const wrong of [{reserveDays:-1},{reserveDays:0.2},{reserveDays:'5'},{reserveDays:10000},
          {exposureYen:-3},{exposureYen:'0'},{exposureYen:1e15},{contracted:1},{extra:true},{evidence:' \t　'},
          {previousId:undefined},{evidence:null},{contracted:undefined}]) {
        await assert.rejects(change({...input,...wrong}),/HANDOFF_INPUT/)
      }
      await assert.rejects(change({...input,clientId:other}),/HANDOFF_CHANGED/)
      assert.equal((await change(input,id)).rows[0].reply.replayed,false)
      assert.equal((await change(input,id)).rows[0].reply.replayed,true)
      await assert.rejects(change({...input,contracted:false},id),/HANDOFF_CHANGED/)
      await assert.rejects(change(input),/HANDOFF_CHANGED/)
      const after=await details()
      assert.equal(after.summary.criteria?.id,id)
      assert.equal(after.summary.criteria?.evidence,input.evidence)
      assert.equal(after.summary.criteria?.contracted,true)
      assert.equal(after.summary.criteria?.exposureYen,12345)
      assert.deepEqual(after.dates,before.dates)
      assert.deepEqual(after.notices,before.notices)
      assert.deepEqual(after.tasks,before.tasks)
      const list=(await summaries())[deal]
      assert.equal(list.criteria?.reserveDays,3)
      assert.ok(list.criteria && !('evidence' in list.criteria) && !('criteriaClient' in list))
      await actor(customer)
      for(const view of [(await customerDates())[deal],(await details('customer')).summary]){
        assert.ok(!('dependentCount' in view) && !('criteria' in view) && !('criteriaClient' in view))
      }
      await actor(staff)
      await change({...input,previousId:id,reserveDays:null,exposureYen:0,contracted:false})
      const reset=(await details()).summary.criteria
      assert.equal(reset?.reserveDays,null)
      assert.equal(reset?.exposureYen,0)
      assert.equal(reset?.contracted,false)
    })
    await t.test('parallel tasks, priority, dependencies, failed handoff rollback, first response and private evidence', async () => {
      await actor(staff)
      const task = {kind:'add',party:'us',ownerId:staff,action:'Internal review',dueAt:instant(2),
        importance:'critical',subject:'product',subjectId:item}
      const leader=uuid(),parallel=uuid(),dependent=uuid(),next=uuid()
      await assert.rejects(change({...task,subjectId:uuid()}),/HANDOFF_SCOPE/)
      await assert.rejects(change({...task,ownerId:outsider}),/HANDOFF_OWNER/)
      await change(task,leader)
      await assert.rejects(change(task),/HANDOFF_CHANGED/)
      await change({...task,ownerId:null,action:'Assign',importance:'routine',dueAt:instant(1)},parallel)
      await change({...task,dependsOn:leader,action:'Requires first task'},dependent)
      const overview=(await summaries())[deal]
      assert.equal(overview.dependentCount,1)
      assert.equal(overview.next?.id,leader)
      assert.equal(overview.next?.owner,'Staff')
      assert.equal(overview.next?.ownerId,staff)
      assert.equal(overview.openCount,3)
      const complete={kind:'complete',taskId:dependent,evidence:'report'}
      await assert.rejects(change(complete),/HANDOFF_BLOCKED/)
      await change({kind:'respond',taskId:leader,evidence:'Reply 1'})
      const move={kind:'transfer',taskId:leader,party:'factory',action:'Factory review',dueAt:instant(2),
        importance:'approval',evidence:'report v2'}
      await assert.rejects(change({...move,dueAt:instant(-1)}),/HANDOFF_DUE/)
      assert.equal((await details()).recent.length,0)
      await change(move,next)
      await assert.rejects(change(move),/HANDOFF_CHANGED/)
      const moved=await details()
      // The next approval is required for release. The unassigned routine
      // task remains open but must not hide that approval.
      assert.equal(moved.summary.next?.id,next)
      assert.equal(moved.summary.next?.priority,2)
      assert.equal(moved.tasks.find(x=>x.id===parallel)?.priority,3)
      assert.equal(moved.recent[0].response,'Reply 1')
      assert.equal(moved.recent[0].evidence,'report v2')
      assert.equal(moved.tasks.find(x=>x.id===next)?.threadId,leader)
      await assert.rejects(change(complete),/HANDOFF_BLOCKED/)
      await actor(customer)
      await assert.rejects(change(complete),/HANDOFF_DENIED/)
      assert.doesNotMatch(JSON.stringify(await details('customer')),/Internal|Factory|Reply 1|report v2/)
      const folded=(await customerDates())[deal]
      assert.equal(folded.next,null)
      assert.equal(folded.openCount,0)
      await actor(staff)
      await change({...complete,taskId:next})
      await change(complete)
      assert.equal((await details()).summary.next?.id,parallel)
      await change({...complete,taskId:parallel})
      assert.equal((await details()).summary.openCount,0)
    })
    await t.test('split and partial receipts, revoked legs and unplanned balance never count as full receipt', async () => {
      await setup(`
        insert into public.factory_purchase_orders values
          ('${po}','${deal}','ordered',10,'PO-1'),('${po2}','${deal}','ordered',3,'PO-2');
        insert into public.fulfillment_lots values ('${lot}','${deal}','${po}','L-1');
        insert into public.shipment_plans values ('${plan}','${po}','${deal}','${company}',10);
        insert into public.fulfillment_legs values ('${leg}','${plan}','export',1,now()+interval '1 day');
        insert into public.shipment_customer_receipts values ('${plan}',4,'${day(-2)}');`)
      await actor(staff)
      const partial=await details()
      assert.ok(partial.scopes.some(x=>x.id===leg))
      assert.ok(partial.scopes.some(x=>x.id===lot))
      assert.equal(partial.summary.partial,true)
      assert.equal(partial.summary.actualOn,null)
      await setup(`insert into public.shipment_customer_receipts values ('${plan}',6,'${day(-1)}');
        insert into public.fulfillment_revocations values ('${leg}');`)
      await actor(staff)
      const missing=await details()
      assert.equal(missing.summary.receivedCount,1)
      assert.equal(missing.summary.actualOn,null)
      assert.equal(missing.summary.partial,true)
      assert.ok(!missing.scopes.some(x=>x.id===leg))
      await setup(`insert into public.shipment_plans values ('${plan2}','${po2}','${deal}','${company}',3);
        insert into public.shipment_customer_receipts values ('${plan2}',3,'${day(0)}');`)
      await actor(customer)
      const received=await details('customer')
      assert.equal(received.summary.receivedCount,2)
      assert.equal(received.summary.actualOn,day(0))
      assert.equal(received.summary.partial,false)
      await actor(staff)
      await assert.rejects(change({...proposal,dateId:received.dateId}),/HANDOFF_RECEIVED/)
    })
    await t.test('archive and relinking revoke pending actions. Pagination preserves the original proposal',async () => {
      const second=uuid()
      await setup(`insert into public.deals(id,client_id) values ('${second}','${company}')`)
      await actor(staff)
      let previous:string|null=null
      const api = (id:string, input:object) => db.query('select public.phase1_handoff_apply($1,$2,$3)',[second,id,JSON.stringify(input)])
      const portal = async (cursor:string|null=null) => (await db.query<{d:HandoffDetails}>(
        "select public.phase1_handoff_details($1,'customer',$2) d",[second,cursor])).rows[0].d
      const initialForecast=uuid(), updatedForecast=uuid()
      await api(initialForecast,{...proposal,kind:'forecast',day:day(6)})
      await api(updatedForecast,{...proposal,kind:'forecast',dateId:initialForecast,day:day(8),reason:'新しい到着枠',from:day(7)})
      await setup(`update bao_handoffs.notices set status='unknown' where source_id='${updatedForecast}' and party='client'`)
      await actor(staff)
      previous=updatedForecast
      for (let i=0;i<22;i++) {
        const id=uuid()
        await api(id,{...proposal,dateId:previous,reason:'日程 '+i})
        previous=id
      }
      const admin=(await db.query<{d:HandoffDetails}>(
        "select public.phase1_handoff_details($1,'staff') d",[second])).rows[0].d
      assert.equal(admin.notices.length,20)
      assert.equal(admin.notices.some(n=>n.status==='unknown'),false)
      assert.deepEqual(admin.unresolvedParties,['client'])
      assert.equal(admin.proposalNotice,'draft')
      await actor(customer)
      const first=await portal()
      assert.equal(first.publication?.reason,'新しい到着枠')
      assert.equal(first.publication?.day,day(8))
      assert.equal(first.publication?.beforeOn,day(6))
      assert.equal(first.dates.some(e=>e.kind==='forecast'),false)
      assert.doesNotMatch(JSON.stringify(first),/unresolvedParties|proposalNotice|Private note|evidence/)
      assert.equal(first.dates.length,20)
      assert.equal(first.moreDates,true)
      const last=await portal(first.dates[19].id)
      assert.equal(last.moreDates,false)
      assert.equal(last.dates[1].reason,'日程 0')
      await assert.rejects(portal(a),/HANDOFF_CHANGED/)
      await setup(`update public.deals set archived_at=now() where id='${second}'`)
      await actor(customer)
      await assert.rejects(portal(),/HANDOFF_DENIED/)
      assert.deepEqual(await customerDates([second]),{})
      await setup(`update public.deals set archived_at=null where id='${second}'`)
      await actor(customer)
      await assert.rejects(api(uuid(),{...accept,dateId:previous}),/HANDOFF_CHANGED/)
      const reopened=await portal()
      await actor(staff)
      const pending=uuid()
      await api(pending,{...proposal,dateId:reopened.dateId})
      await setup(`update public.deals set client_id='${other}' where id='${second}'`)
      await actor(outsider)
      const relinked=await portal()
      assert.equal(relinked.dates.length,1)
      assert.equal(relinked.dates[0].kind,'request')
      await assert.rejects(api(uuid(),{...accept,dateId:pending}),/HANDOFF_CHANGED/)
      await actor(customer)
      await assert.rejects(portal(),/HANDOFF_DENIED/)
    })
    await t.test('a confirmed order takes precedence over a pre-order receipt even before any shipment is planned',async()=>{
      const legacy=uuid(),order=uuid()
      await setup(`insert into public.deals(id,client_id) values ('${legacy}','${company}');
        insert into public.deal_receipts values ('${legacy}','received','${day(-1)}',now());
        insert into public.factory_purchase_orders values ('${order}','${legacy}','draft',50,'PO-old')`)
      await actor(customer)
      const before=(await customerDates([legacy]))[legacy]
      assert.equal(before.actualOn,day(-1))
      assert.equal(before.partial,false)
      assert.equal(before.planCount,0)
      await setup(`update public.factory_purchase_orders set status='ordered',snapshot='{"spec_revision":"verified"}' where id='${order}'`)
      await actor(staff)
      assert.equal((await summaries([legacy]))[legacy].awaitingPlan,true)
      await actor(customer)
      const after=(await customerDates([legacy]))[legacy]
      assert.equal(after.actualOn,null)
      assert.equal(after.receivedCount,0)
      assert.ok(!('awaitingPlan' in after))
      assert.equal(after.partial,false)
    })
    await t.test('an unscoped legacy receipt date is not exposed to a replacement company',async()=>{
      const legacy=uuid()
      await setup(`insert into public.deals(id,client_id) values ('${legacy}','${company}');
        insert into public.deal_receipts values ('${legacy}','received','${day(-1)}',now())`)
      await actor(customer)
      assert.equal((await customerDates([legacy]))[legacy].actualOn,day(-1))
      await setup(`update public.deals set client_id='${other}' where id='${legacy}'`)
      await actor(outsider)
      assert.equal((await customerDates([legacy]))[legacy].actualOn,null)
    })
    await t.test('manual handoff and date alerts use live notices only and never create reminder sends',async()=>{
      const id=uuid(),request=uuid()
      await setup(`insert into public.deals(id,client_id) values ('${id}','${company}')`)
      await actor(staff)
      const api=(input:object,key:string=uuid())=>db.query('select public.phase1_handoff_apply($1,$2,$3)',[id,key,JSON.stringify(input)])
      await api({kind:'add',party:'carrier',subject:'deal',subjectId:id,importance:'routine',dueAt:instant(1),action:'Record arrival'},request)
      const read=async()=>{await actor(staff);return (await summaries([id]))[id]}
      assert.equal((await read()).next?.noticeStatus,'draft')
      await setup(`update bao_handoffs.tasks set opened_at=now()-interval '2 days',due_at=now()-interval '1 day' where id='${request}';
        update bao_handoffs.notices set status='unknown' where source_id='${request}'`)
      assert.equal((await read()).next?.noticeStatus,'unknown')
      await setup(`update bao_handoffs.notices set status='accepted' where source_id='${request}'`)
      assert.equal((await read()).next?.priority,1)
      assert.equal((await read()).next?.noticeStatus,'accepted')
      await api({kind:'respond',taskId:request,evidence:'Reply'})
      assert.equal((await read()).next?.noticeStatus,null)
      await setup(`insert into bao_handoffs.dates (deal_id,client_id,kind,day,basis,reason,evidence,next_at,actor)
        values ('${id}','${company}','forecast','${day(3)}','schedule','Pending update','Staff only',now()-interval '1 hour','${staff}')`)
      assert.equal((await read()).dateIssue,'stale')
      await setup(`insert into bao_handoffs.dates (deal_id,client_id,kind,day,basis,reason,evidence,next_at,actor)
        values ('${id}','${company}','propose','${day(4)}','schedule','Review','Staff only',now()-interval '1 hour','${staff}')`)
      assert.equal((await read()).dateIssue,'expired')
      await actor(customer)
      assert.doesNotMatch(JSON.stringify(await customerDates([id])),/dateIssue|noticeStatus|signals/)
      await setup('select 1')
      assert.equal((await db.query<{n:number}>('select count(*)::int n from bao_handoffs.notices where deal_id=$1',[id])).rows[0].n,1)
    })
    await t.test('staff exception queue follows evidence, filing gates, latest live legs and partial inspection',async()=>{
      const [id,order,shipment,factory,spec,qc1,qc2,food,defect,carrier] = Array.from({length:10},()=>uuid())
      const add=async(sql:string)=>{await setup(sql);await actor(staff)}
      const staffView=async()=>(await db.query<{d:HandoffDetails}>(
        "select public.phase1_handoff_details($1,'staff',null) d",[id])).rows[0].d.summary
      const work=async()=>(await staffView()).signals!
      const report=(...codes:string[])=>add(`insert into public.fulfillment_reports(plan_id,kind)
        values ${codes.map(c=>`('${shipment}','${c}')`).join(',')}`)
      await add(`insert into public.deals(id,client_id,simple_status) values ('${id}','${company}','in_production');
        insert into public.factory_purchase_orders values ('${order}','${id}','ordered',10,'Internal PO',
          '{"spec_revision":"${spec}","quantity_unit":"個"}','${factory}');
        insert into public.factory_production_starts values ('${order}');
        insert into public.factory_qc_submissions values ('${qc1}','${order}',1);
        insert into public.factory_qc_reviews values ('${qc1}','${order}','rejected','new_quantity');`)
      assert.deepEqual((await work()).map(x=>x.code),['food_missing','qc_extra'])
      const summary=(await summaries([id]))[id]
      assert.equal(summary.signalCount,2)
      assert.equal(summary.signals?.length,1)
      await add(`insert into public.factory_qc_submissions values ('${qc2}','${order}',2);
        insert into public.factory_qc_reviews values ('${qc2}','${order}','approved','all');
        insert into public.fulfillment_food_checks values ('${uuid()}','${order}','${spec}',1,false,null);`)
      assert.deepEqual((await work()).map(x=>x.code),['food_hold'])
      await add(`insert into public.fulfillment_food_checks values ('${food}','${order}','${spec}',2,true,true);
        insert into public.shipment_plans values ('${shipment}','${order}','${id}','${company}',10,'{"phase1":true}','${factory}');
        insert into public.fulfillment_loads values ('${shipment}','Internal shipment','${day(-2)}');
        insert into public.fulfillment_clearances values ('${uuid()}','${shipment}','${food}','${qc2}','${uuid()}',1);
        insert into public.fulfillment_legs values ${['export','international','import','domestic'].map((s,i)=>
          `('${i===0?carrier:uuid()}','${shipment}','${s}',1,now()+interval '5 days','${logistics}','${day(i===0?-2:3)}')`).join(',')};`)
      assert.deepEqual((await work()).map(x=>x.code),['factory_dispatched','food_filed'])
      assert.equal((await work())[0].overdue,true)
      await add(`insert into public.fulfillment_food_checks values ('${uuid()}','${order}','${spec}',3,true,true)`)
      assert.deepEqual((await work()).map(x=>x.code),['release_changed'])
      await add(`insert into public.fulfillment_clearances select '${uuid()}','${shipment}',id,'${qc2}','${uuid()}',2,now()
        from public.fulfillment_food_checks where order_id='${order}' and revision=3`)
      assert.equal((await work())[0].code,'factory_dispatched')
      await report('factory_dispatched')
      assert.equal((await work())[0].code,'china_received')
      assert.equal((await work())[0].owner,'Another actor')
      assert.ok((await work()).some(x=>x.code==='reflect_dispatch'))
      await add(`insert into public.fulfillment_revocations values ('${carrier}')`)
      assert.equal((await work())[0].code,'reassign')
      assert.equal((await work())[0].owner,null)
      assert.equal((await work()).some(x=>x.code==='china_received'),false)
      await add(`insert into public.fulfillment_legs values
        ('${uuid()}','${shipment}','export',2,now()+interval '6 days','${logistics}','${day(3)}');
        update public.deals set simple_status='shipped' where id='${id}'`)
      assert.equal((await work()).find(x=>x.code==='china_received')?.overdue,false)
      await report('china_received','export_cleared','international_departed','japan_arrived')
      assert.deepEqual((await work()).map(x=>[x.code,x.priority]),[['food_filed',0]])
      await report('food_filed')
      assert.equal((await work())[0].code,'food_cleared')
      await report('food_cleared')
      assert.equal((await work())[0].code,'import_permit')
      await report('import_permit','out_for_delivery','carrier_delivered')
      assert.equal((await work())[0].party,'client')
      assert.equal((await work())[0].code,'inspect')
      assert.equal((await staffView()).actualOn,null)
      await add(`insert into public.fulfillment_inspections values ('${defect}','${shipment}',3,null);
        insert into public.shipment_customer_receipts values ('${shipment}',7,'${day(-1)}');`)
      assert.equal((await work())[0].code,'defect')
      assert.equal((await work())[0].held,3)
      assert.equal((await work())[0].accepted,7)
      assert.equal((await staffView()).actualOn,null)
      await actor(customer)
      assert.doesNotMatch(JSON.stringify(await customerDates([id])),/Internal|Another actor|signals|shippingUpdatedAt/)
      await add(`insert into public.fulfillment_inspections values ('${uuid()}','${shipment}',0,'${defect}');
        insert into public.shipment_customer_receipts values ('${shipment}',3,'${day(0)}')`)
      assert.equal((await work())[0].code,'document')
      assert.equal((await staffView()).actualOn,day(0))
      await add(`insert into public.shipment_delivery_documents values ('${uuid()}','${shipment}')`)
      assert.equal((await work())[0].code,'mail_draft')
      await add(`insert into public.shipment_mail_receipts values ('${shipment}','${shipment}:delivery','reserved')`)
      assert.equal((await work())[0].code,'mail_reserved')
      for (const state of ['unknown','rejected','accepted']) {
        await add(`update public.shipment_mail_receipts set status='${state}' where plan_id='${shipment}'`)
        assert.equal((await work())[0].code,state==='accepted'?'reflect_receipt':'mail_'+state)
      }
      await add(`update public.deals set simple_status='delivered' where id='${id}'`)
      assert.deepEqual(await work(),[])
    })
    await t.test('100 requested summaries without per-deal application calls; oversized batch denied',async () => {
      const ids=Array.from({length:100},()=>uuid())
      await setup(`insert into public.deals(id,client_id) values ${ids.map(id=>`('${id}','${company}')`).join(',')}`)
      await actor(staff)
      const result=await summaries(ids)
      assert.equal(Object.keys(result).length,100)
      assert.ok(ids.every(id=>result[id].etaOn===null && result[id].actualOn===null))
      await assert.rejects(summaries([...ids,...ids,deal]),/HANDOFF_DENIED/)
      // Rows with different targets, dates, audiences and no activity may be
      // next to one another in any order. No values carry over to other cases.
      const [offered,planned,idle,foreign]=ids
      await setup(`update public.deals set client_id='${other}' where id='${foreign}';
        insert into bao_handoffs.dates (deal_id,client_id,kind,day,basis,reason,evidence,next_at,actor) values
          ('${offered}','${company}','propose','${day(3)}','production','offer','proof','${instant(1)}','${staff}'),
          ('${planned}','${company}','forecast','${day(6)}','production','plan','proof','${instant(2)}','${staff}'),
          ('${planned}','${company}','forecast','${day(8)}','production','later','proof','${instant(2)}','${staff}'),
          ('${planned}','${other}','forecast','${day(99)}','production','other','proof','${instant(2)}','${staff}')`)
      await actor(staff)
      const mixed=await summaries([...ids].reverse())
      assert.equal(mixed[offered].next?.party,'client')
      assert.equal(mixed[offered].proposedOn,day(3))
      assert.equal(mixed[planned].next,null)
      assert.equal(mixed[planned].firstForecastOn,day(6))
      assert.equal(mixed[planned].etaOn,day(8))
      assert.deepEqual(mixed[idle],result[idle])
      assert.deepEqual(await summaries([planned,offered,planned,idle,uuid()]),
        {[planned]:mixed[planned],[offered]:mixed[offered],[idle]:mixed[idle]})
      await actor(customer)
      const limited=await customerDates(ids)
      assert.equal(Object.keys(limited).length,99)
      assert.ok(!(foreign in limited))
      assert.equal(limited[offered].proposedOn,day(3))
      assert.equal(limited[offered].next,null)
      assert.equal(limited[planned].etaOn,day(8))
      assert.equal(limited[idle].etaOn,null)
      assert.equal(limited[idle].proposedOn,null)
    })
    await t.test('100 active shipments with 400 assigned legs share one read and retain correct IDs',async t=>{
      await setup(`create temporary table sample as
        select gen_random_uuid() did,gen_random_uuid() oid,gen_random_uuid() pid,gen_random_uuid() spec,
          gen_random_uuid() factory,gen_random_uuid() food,gen_random_uuid() submission,n
        from generate_series(1,100) n;
        insert into public.deals(id,client_id,simple_status) select did,'${company}','shipped' from sample;
        insert into public.factory_purchase_orders select oid,did,'ordered',10,'PO-'||n,
          jsonb_build_object('spec_revision',spec,'quantity_unit','個'),factory from sample;
        insert into public.factory_production_starts select oid from sample;
        insert into public.factory_qc_submissions(id,order_id,version) select submission,oid,1 from sample;
        insert into public.factory_qc_reviews(submission_id,order_id,decision,rejection_scope)
          select submission,oid,'approved','all' from sample;
        insert into public.fulfillment_food_checks(id,order_id,spec_revision,revision,approved,filing_required)
          select food,oid,spec,1,true,false from sample;
        insert into public.shipment_plans(id,order_id,deal_id,client_id,quantity,snapshot,factory_id)
          select pid,oid,did,'${company}',10,'{"phase1":true}',factory from sample;
        insert into public.fulfillment_loads select pid,'S-'||n,'${day(0)}' from sample;
        insert into public.fulfillment_clearances(id,plan_id,food_id,submission_id,label_id,revision)
          select gen_random_uuid(),pid,food,submission,gen_random_uuid(),1 from sample;
        insert into public.fulfillment_legs(id,plan_id,segment,revision,expires_at,actor_id,due_on)
          select gen_random_uuid(),pid,segment,1,now()+interval '4 days','${logistics}','${day(2)}'
          from sample cross join unnest(array['export','international','import','domestic']) segment;
        insert into public.fulfillment_reports(plan_id,kind) select pid,'factory_dispatched' from sample;`)
      const rows=(await db.query<{did:string;pid:string;oid:string}>('select did,pid,oid from sample')).rows
      await actor(staff)
      const start=performance.now()
      const summary=await summaries(rows.map(x=>x.did))
      t.diagnostic(`In-memory synthetic projection, 100 active shipments / 400 legs, one query: ${(performance.now()-start).toFixed(1)} ms`)
      assert.equal(Object.keys(summary).length,100)
      for (const row of rows) {
        const s=summary[row.did]
        assert.equal(s.signalCount,1)
        assert.equal(s.signals?.[0].code,'china_received')
        assert.equal(s.signals?.[0].planId,row.pid)
        assert.equal(s.signals?.[0].orderId,row.oid)
      }
    })
    await t.test('a confirmed conversation and its next assignee commit together with no second reply, stale version or cross-case claim',async()=>{
      const current=uuid(),foreign=uuid(),first=uuid(),next=uuid(),r=uuid(),inbound=uuid(),outbound=uuid(),elsewhere=uuid()
      await setup(`create table public.deal_communications(id uuid primary key,deal_id uuid,author_role text,
        author_user_id uuid,channel text,subject text,body text,occurred_at timestamptz default now(),created_at timestamptz default now());
        insert into public.deals(id,client_id) values ('${current}','${company}'),('${foreign}','${other}');`)
      await db.exec(await readFile('supabase/migrations/20261230101000_phase1_operations.sql','utf8'))
      const apply=(operation:object,id=uuid())=>db.query<{value:{replayed:boolean}}>(
        'select public.phase1_handoff_apply($1,$2,$3) value',[current,id,JSON.stringify(operation)])
      const state=async()=> (await db.query<{d:HandoffDetails}>(
        "select public.phase1_handoff_details($1,'staff') d",[current])).rows[0].d
      const read=async(id:string,which=current)=>(await db.query<{stamp:string;assessment:{state:string;replyId?:string}}>(
        "select stamp,assessment from public.phase1_operation_messages($1) where id=$2",[which,id])).rows[0]
      const assignment={kind:'add',subject:'deal',subjectId:current,action:'Reply to quantity check',party:'us',
        ownerId:staff,importance:'review',dueAt:instant(1)}
      await actor(staff)
      await apply(assignment,first)
      await setup(`insert into public.deal_communications(id,deal_id,author_role,channel,body) values
        ('${inbound}','${current}','client','email','PRIVATE customer question'),
        ('${outbound}','${current}','staff','phone','PRIVATE first response'),
        ('${elsewhere}','${foreign}','staff','email','PRIVATE other customer')`)
      await actor(staff)
      const source={confirmed:true,incoming:inbound,incomingVersion:(await read(inbound)).stamp,
        outgoing:outbound,outgoingVersion:(await read(outbound)).stamp,revision:0}
      const move={kind:'transfer',taskId:first,evidence:'',source,action:'Confirm the quantity',
        party:'client',importance:'review',dueAt:instant(1)}
      const cross={...source,outgoing:elsewhere,outgoingVersion:(await read(elsewhere,foreign)).stamp}
      for(const values of [cross,{...source,revision:1},{...source,confirmed:false},
        {...source,incomingVersion:'a'.repeat(64)},{...source,body:'do not copy'}]){
        await assert.rejects(apply({...move,source:values}),/HANDOFF_SOURCE/)
      }
      await assert.rejects(apply({...move,kind:'complete'}),/HANDOFF_SOURCE/)
      await actor(customer)
      await assert.rejects(apply(move),/HANDOFF_DENIED/)
      await assert.rejects(read(inbound))
      await actor(staff)
      await setup(`update public.deal_communications set body='PRIVATE edited response' where id='${outbound}'`)
      await actor(staff)
      await assert.rejects(apply(move),/HANDOFF_SOURCE/)
      source.outgoingVersion=(await read(outbound)).stamp
      // The match has already been processed inside the transaction when the new owner fails.
      await assert.rejects(apply({...move,ownerId:outsider},next),/HANDOFF_OWNER/)
      assert.equal((await read(inbound)).assessment.state,'open')
      assert.equal((await state()).tasks[0].respondedAt,null)
      assert.equal((await apply(move,next)).rows[0].value.replayed,false)
      assert.equal((await apply(move,next)).rows[0].value.replayed,true)
      assert.equal((await read(inbound)).assessment.replyId,outbound)
      const moved=await state()
      assert.deepEqual(moved.tasks.map(t=>t.id),[next])
      assert.match(moved.recent[0].evidence!,/BAOの電話/)
      assert.doesNotMatch(JSON.stringify(moved),/PRIVATE/)
      assert.equal(moved.notices.filter(n=>!n.confirmedAt).length,1)
      const respond={kind:'respond',taskId:next,evidence:'',source:{confirmed:true,incoming:inbound,incomingVersion:source.incomingVersion}}
      await assert.rejects(apply(respond),/HANDOFF_SOURCE/)
      await setup(`insert into public.deal_communications(id,deal_id,author_role,channel,body) values
        ('${r}','${current}','client','email','PRIVATE second answer')`)
      await actor(staff)
      const response={...respond,source:{...respond.source,incoming:r,incomingVersion:(await read(r)).stamp}}
      await apply(response)
      const finished=await state()
      assert.ok(finished.tasks[0].respondedAt)
      assert.equal(finished.tasks[0].id,next)
      assert.equal((await read(r)).assessment.state,'open')
      await actor(customer)
      const customerView=await customerDates([current])
      assert.doesNotMatch(JSON.stringify(customerView),/PRIVATE|BAOの電話|evidence|response|incomingVersion/)
      await setup('')
      const totals=await db.query<{n:number}>("select count(*)::int n from bao_operations.entries where deal_id=$1",[current])
      assert.equal(totals.rows[0].n,1)
    })
  } finally {
    await db.close()
  }
})
