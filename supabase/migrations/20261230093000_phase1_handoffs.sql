-- Phase 1, candidate only. Forecasts and customer decisions are independent
-- events. No backfill, delivery writes, email, queue worker, or stage changes.
create schema bao_handoffs;
revoke all on schema bao_handoffs from public, anon, authenticated;
grant usage on schema bao_handoffs to authenticated;

create table bao_handoffs.dates (
  id uuid primary key default gen_random_uuid(),
  seq bigint generated always as identity unique,
  deal_id uuid not null references public.deals(id),
  client_id uuid references public.clients(id),
  kind text not null check (kind in ('forecast','propose','accept','decline','request')),
  day date,
  starts_on date,
  basis text not null check (basis in ('production','logistics','inspection','schedule','client')),
  reason text not null check (length(btrim(reason)) between 1 and 240),
  evidence text check (length(btrim(evidence)) between 1 and 500),
  next_at timestamptz,
  proposal_id uuid unique references bao_handoffs.dates(id),
  new_audience boolean not null default false,
  actor uuid references public.profiles(id),
  recorded_at timestamptz not null default clock_timestamp(),
  check (kind = 'request' or (client_id is not null and day is not null and actor is not null)),
  check ((kind in ('accept','decline')) = (proposal_id is not null)),
  check ((kind in ('forecast','propose')) = (next_at is not null and evidence is not null)),
  check (starts_on is null or (kind = 'forecast' and starts_on <= day))
);
create index date_history on bao_handoffs.dates(deal_id,client_id,seq desc);
create index date_origin on bao_handoffs.dates(deal_id,client_id,kind,seq);

-- Each hand-off closes the former assignment and appends another one in
-- the same thread. New dependencies can point only to an existing thread.
create table bao_handoffs.tasks (
  id uuid primary key,
  thread_id uuid not null references bao_handoffs.tasks(id),
  previous_id uuid unique references bao_handoffs.tasks(id),
  depends_on uuid references bao_handoffs.tasks(id),
  deal_id uuid not null references public.deals(id),
  client_id uuid references public.clients(id),
  subject text not null check (subject in ('deal','product','order','lot','plan','leg')),
  subject_id uuid not null,
  party text not null check (party in ('us','client','factory','carrier','warehouse')),
  owner_id uuid references public.profiles(id),
  action text not null check (length(btrim(action)) between 1 and 160),
  importance text not null check (importance in ('critical','approval','review','routine')),
  due_at timestamptz not null,
  opened_at timestamptz not null,
  opened_by uuid not null references public.profiles(id),
  responded_at timestamptz,
  responded_by uuid references public.profiles(id),
  response text check (length(btrim(response)) between 1 and 500),
  closed_at timestamptz,
  closed_by uuid references public.profiles(id),
  outcome text check (outcome in ('complete','transfer','return')),
  evidence text check (length(btrim(evidence)) between 1 and 500),
  check ((outcome is null and closed_at is null and closed_by is null and evidence is null)
      or (outcome is not null and closed_at is not null and closed_by is not null and evidence is not null)),
  check ((responded_at is null and responded_by is null and response is null)
      or (responded_at is not null and responded_by is not null and response is not null)),
  check (thread_id <> depends_on and due_at > opened_at)
);
create unique index one_open_assignment on bao_handoffs.tasks(thread_id) where closed_at is null;
create index current_assignments on bao_handoffs.tasks(deal_id,due_at,id) where closed_at is null;
create index past_assignments on bao_handoffs.tasks(deal_id,closed_at desc,id) where closed_at is not null;
create unique index prevent_duplicate_assignment on bao_handoffs.tasks
  (deal_id,subject,subject_id,party,owner_id,lower(action)) nulls not distinct where closed_at is null;

create index waiting_assignments on bao_handoffs.tasks(deal_id,depends_on)
  where closed_at is null and depends_on is not null;
create table bao_handoffs.requests (
  id uuid primary key,
  seq bigint generated always as identity,
  deal_id uuid not null references public.deals(id),
  client_id uuid references public.clients(id),
  actor uuid not null references public.profiles(id),
  operation jsonb not null,
  recorded_at timestamptz not null default clock_timestamp()
);
-- A priority edit is a dated, private assertion. It never updates a
-- customer promise, quote, invoice or the work/approval state.
create index priority_by_deal on bao_handoffs.requests(deal_id,seq desc)
  where operation->>'kind'='priority';
-- Domain intent only. A job provider must recheck audience, policy and
-- access before any send. No dispatch grants or vendor credentials here.
create table bao_handoffs.notices (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references bao_handoffs.requests(id),
  deal_id uuid not null references public.deals(id),
  client_id uuid references public.clients(id),
  kind text not null check (kind in ('forecast','propose','accept','decline','task','risk')),
  party text not null check (party in ('us','client','factory','carrier','warehouse')),
  status text not null default 'draft' check (status in ('draft','accepted','unknown','rejected')),
  created_at timestamptz not null default clock_timestamp(),
  confirmed_at timestamptz,
  superseded_at timestamptz,
  unique(source_id,party)
);
create index notice_history on bao_handoffs.notices(deal_id,created_at desc,id);
create index pending_notices on bao_handoffs.notices(deal_id,kind)
  where confirmed_at is null and superseded_at is null;

alter table bao_handoffs.dates enable row level security;
alter table bao_handoffs.tasks enable row level security;
alter table bao_handoffs.requests enable row level security;
alter table bao_handoffs.notices enable row level security;
revoke all on all tables in schema bao_handoffs from public, anon, authenticated;
revoke all on all sequences in schema bao_handoffs from public, anon, authenticated;

-- A later wish or account change retires a proposal, even A -> B -> A.
-- This does not edit a previous promise or write to an existing table.
create function bao_handoffs.changed_request() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if not exists (select from bao_handoffs.dates where deal_id = new.id)
    and not exists (select from bao_handoffs.tasks where deal_id = new.id and closed_at is null)
    and not exists (select from public.deal_receipts where deal_id=new.id and status in ('sent','received'))
  then return new; end if;
  insert into bao_handoffs.dates (deal_id,client_id,kind,day,basis,reason,actor,new_audience)
    values (new.id,new.client_id,'request',new.desired_delivery_date,'client',
      case when old.archived_at is distinct from new.archived_at then '案件の公開状態が変更されました。'
        else 'お届けのご希望またはお取引先の登録が更新されました。' end,auth.uid(),old.client_id is distinct from new.client_id);
  update bao_handoffs.notices set superseded_at=clock_timestamp()
    where deal_id=new.id and confirmed_at is null and superseded_at is null
      and (kind <> 'task' or old.client_id is distinct from new.client_id or new.archived_at is not null);
  return new;
end $$;
create trigger phase1_changed_request after update of desired_delivery_date,client_id,archived_at on public.deals
for each row when (old.desired_delivery_date is distinct from new.desired_delivery_date
  or old.client_id is distinct from new.client_id or old.archived_at is distinct from new.archived_at)
execute function bao_handoffs.changed_request();

-- Quantity is checked separately per PO and plan. Never add different units.
-- A carrier scan, partial receipt or unscheduled balance is not final receipt.
create function bao_handoffs.arrival(p_deal uuid, p_client uuid) returns jsonb
language plpgsql stable set search_path='' as $$
declare result jsonb;
begin
  -- Before the first order, only the original receipt ledger can establish
  -- arrival. Do not build shipment aggregates for inquiries and RFQs.
  if not exists (select from public.factory_purchase_orders o
    where o.deal_id=p_deal and o.status='ordered') then
    return jsonb_build_object('planCount',0,'receivedCount',0,'partial',false,'actualOn',(
      select max(r.arrived_on) from public.deal_receipts r
      where r.deal_id=p_deal and r.status='received' and not exists (
        select from bao_handoffs.dates e where e.deal_id=p_deal and e.new_audience and e.recorded_at>=r.created_at
      )
    ));
  end if;

  with per_plan as (
    select p.id,p.order_id,p.quantity,sum(r.quantity) as received,max(r.received_on) as arrived
    from public.shipment_plans p left join public.shipment_customer_receipts r on r.plan_id=p.id
    where p.deal_id=p_deal and p.client_id=p_client
    group by p.id
  ), per_order as (
    select o.id,(o.snapshot->>'spec_revision' is not null and count(p.id)=0) as awaiting_plan,
      count(p.id) as plans,count(p.id) filter (where p.received=p.quantity) as accepted,
      bool_or(p.received>0) as started,
      sum(p.quantity)=o.quantity and bool_and(coalesce(p.received=p.quantity,false)) as complete,
      max(p.arrived) as arrived
    from public.factory_purchase_orders o left join per_plan p on p.order_id=o.id
    where o.deal_id=p_deal and o.status='ordered'
    group by o.id
  )
  select jsonb_build_object(
    'planCount',coalesce(sum(plans),0),'receivedCount',coalesce(sum(accepted),0),
    'partial',coalesce(bool_or(started),false) and not coalesce(bool_and(coalesce(complete,false)),false),
    'actualOn',case when bool_and(coalesce(complete,false)) then max(arrived) end
  ) || case when bool_or(awaiting_plan) then jsonb_build_object('awaitingPlan',true) else '{}'::jsonb end
    into result from per_order;
  return result;
end $$;

-- Scope references are obtained from the existing order, lot and shipment
-- ledgers. Staff cannot inject a task against an unrelated UUID.
create function bao_handoffs.scopes(p_deal uuid, p_client uuid)
returns table(subject text,id uuid,name text) language sql stable set search_path='' as $$
  select 'deal',p_deal,'案件全体'
  union all select 'product',p.id,'商品 '||p.product_no||' · '||left(p.description,70)
    from public.deal_products p where p.deal_id=p_deal
  union all select 'order',o.id,'発注 '||o.order_no
    from public.factory_purchase_orders o where o.deal_id=p_deal and o.status='ordered'
  union all select 'lot',l.id,'ロット '||o.order_no||' · '||l.lot_code
    from public.fulfillment_lots l join public.factory_purchase_orders o on o.id=l.order_id
    where l.deal_id=p_deal and o.deal_id=p_deal and o.status='ordered'
  union all select 'plan',p.id,'便 '||o.order_no||' · '||left(p.id::text,8)
    from public.shipment_plans p join public.factory_purchase_orders o on o.id=p.order_id
    where p.deal_id=p_deal and p.client_id=p_client and o.deal_id=p_deal and o.status='ordered'
  union all select 'leg',l.id,case l.segment when 'export' then '中国輸出' when 'international' then '国際輸送'
      when 'import' then '輸入・通関' when 'domestic' then '国内配送' end||' · '||left(p.id::text,8)
    from public.fulfillment_legs l join public.shipment_plans p on p.id=l.plan_id
    join public.factory_purchase_orders o on o.id=p.order_id
    where p.deal_id=p_deal and p.client_id=p_client and o.deal_id=p_deal and o.status='ordered'
    and public.fulfillment_leg_live(l.id)
$$;

-- Same priority in the detail and in the multi-deal list. A dependency in
-- progress cannot be acted on and never displaces its own prerequisite.
-- Reuse the statement plan for all active rows on the page. Owners,
-- dependencies and delivery states are still read in the caller's snapshot.
create function bao_handoffs.assignment(p_task bao_handoffs.tasks)
returns jsonb language plpgsql stable set search_path='' as $$
declare result jsonb;
begin
  with flags as (
    select exists(select from bao_handoffs.tasks t where t.thread_id=p_task.depends_on and t.closed_at is null) as blocked,
      (select nullif(btrim(p.display_name),'') from public.profiles p
        where p.id=p_task.owner_id and p.role::text in ('sales','admin')) as owner
  )
  select jsonb_build_object('id',p_task.id,'party',p_task.party,'owner',owner,
    'noticeStatus',case when p_task.party<>'us' and not blocked and p_task.responded_at is null
      and p_task.closed_at is null then (
        select n.status from bao_handoffs.notices n where n.source_id=p_task.id and n.party=p_task.party
          and n.deal_id=p_task.deal_id and n.kind='task' and n.superseded_at is null and n.confirmed_at is null
      ) end,
    'ownerId',case when owner is not null then p_task.owner_id end,'dueAt',p_task.due_at,
    'action',p_task.action,'priority',case
      when blocked then 9 when p_task.importance='critical' then 0
      when p_task.due_at<=now() then 1 when p_task.importance='approval' then 2
      when p_task.party='us' and owner is null then 3 when p_task.importance='review' then 4 else 5 end,
    'blocked',blocked,'threadId',p_task.thread_id,'subject',p_task.subject,'subjectId',p_task.subject_id,
    'dependsOn',p_task.depends_on,'importance',p_task.importance,'openedAt',p_task.opened_at,
    'respondedAt',p_task.responded_at,'closedAt',p_task.closed_at,'outcome',p_task.outcome,
    'evidence',p_task.evidence,'response',p_task.response) into result from flags;
  return result;
end $$;

-- Read-only projections for assigned legs and inspected quantities. No
-- duplicate task, send, booking or transition is created by viewing a case.
-- Only staff receive these items. Recheck the actual guards at the source.
create function bao_handoffs.shipping_work(d public.deals,expanded boolean)
returns jsonb language plpgsql stable set search_path='' as $$
declare output jsonb;
begin
  if d.archived_at is not null or d.client_id is null or not exists(
    select from public.factory_purchase_orders o where o.deal_id=d.id and o.status='ordered'
      and o.snapshot->>'spec_revision' is not null
  ) then return '{}'::jsonb; end if;

  with orders as materialized (
    select o.id as oid,o.order_no,o.factory_id,o.quantity,o.snapshot->>'quantity_unit' as unit,
      qc.decision,qc.rejection_scope,qc.version,food.id as food_id,food.approved,
      greatest(food.created_at,qc.checked_at) as updated,
      exists(select from public.factory_production_starts pr where pr.order_id=o.id) as started
    from public.factory_purchase_orders o
    left join lateral (
      select s.version,v.decision,v.rejection_scope,greatest(s.created_at,v.created_at) as checked_at
      from public.factory_qc_submissions s left join public.factory_qc_reviews v
        on v.submission_id=s.id and v.order_id=o.id
      where s.order_id=o.id order by s.version desc limit 1
    ) qc on true
    left join lateral (
      select f.id,f.approved,f.created_at from public.fulfillment_food_checks f
      where f.order_id=o.id and f.spec_revision::text=o.snapshot->>'spec_revision'
      order by f.revision desc limit 1
    ) food on true
    where o.deal_id=d.id and o.status='ordered' and o.snapshot->>'spec_revision' is not null
  ), plans as materialized (
    select o.oid,p.id as pid,p.quantity,a.shipping_ref,a.pickup_on,f.filing_required,
      e.kinds,e.last_event,'factory_dispatched'=any(e.kinds) as dispatched,
      'carrier_delivered'=any(e.kinds) as delivered,
      i.held,r.received,doc.id as document,mail.status as delivery_status,
      greatest(p.created_at,c.created_at,e.updated,i.updated,r.updated,doc.created_at,mail.created_at,mail.finished_at) as updated,
      case when not ('carrier_delivered'=any(e.kinds)) then public.factory_order_ship_ready(o.oid) end as eligible,
      case when not ('factory_dispatched'=any(e.kinds)) then
        c.id is not null and f.id=o.food_id and f.approved and public.fulfillment_qc_current(o.oid,c.submission_id)
        and public.fulfillment_label_valid(o.oid,c.submission_id,c.label_id) end as released
    from orders o join public.shipment_plans p on p.order_id=o.oid and p.deal_id=d.id
      and p.client_id=d.client_id and p.factory_id=o.factory_id and p.snapshot->>'phase1'='true'
    join public.fulfillment_loads a on a.plan_id=p.id
    left join lateral (
      select id,food_id,submission_id,label_id,created_at from public.fulfillment_clearances
      where plan_id=p.id order by revision desc limit 1
    ) c on true
    left join public.fulfillment_food_checks f on f.id=c.food_id and f.order_id=o.oid
    cross join lateral (
      select coalesce(array_agg(kind),'{}') as kinds,max(occurred_at) as last_event,max(created_at) as updated
      from public.fulfillment_reports where plan_id=p.id
    ) e
    cross join lateral (
      select coalesce(sum(t.defective) filter(where t.defective>0 and not exists(
        select from public.fulfillment_inspections v where v.resolves=t.id and v.plan_id=p.id)),0) as held,
        max(t.created_at) as updated from public.fulfillment_inspections t where t.plan_id=p.id
    ) i
    cross join lateral (
      select coalesce(sum(quantity),0) as received,max(created_at) as updated
      from public.shipment_customer_receipts where plan_id=p.id
    ) r
    left join public.shipment_delivery_documents doc on doc.plan_id=p.id
    left join public.shipment_mail_receipts mail on mail.plan_id=p.id and mail.event_key=p.id::text||':delivery'
  ), legs as materialized (
    select distinct on (l.plan_id,l.segment) l.plan_id as pid,l.segment,l.due_on,
      public.fulfillment_leg_live(l.id) as live,nullif(btrim(a.display_name),'') as owner,
      greatest(l.created_at,v.created_at) as updated
    from plans p join public.fulfillment_legs l on l.plan_id=p.pid
    left join public.fulfillment_revocations v on v.leg_id=l.id
    left join public.profiles a on a.id=l.actor_id
    order by l.plan_id,l.segment,l.revision desc
  ), pending as materialized (
    select p.*,s.kind,s.segment,s.prerequisites <@ p.kinds as ready,l.live,l.owner,
      case when s.segment='factory' then p.pickup_on else l.due_on end as due_on
    from plans p cross join lateral public.fulfillment_steps(p.filing_required) s
    left join legs l on l.pid=p.pid and l.segment=s.segment
    where not p.delivered and not (s.kind=any(p.kinds))
  ), candidates(oid,pid,code,party,priority,segment,owner,due_on) as (
    select o.oid,null::uuid,case when o.rejection_scope='new_quantity' then 'qc_extra' else 'qc_return' end,
      'factory',0,null::text,null::text,null::date
    from orders o where o.decision='rejected'
    union all
    select o.oid,null::uuid,case when o.food_id is null then 'food_missing' else 'food_hold' end,'us',0,null,null,null::date
    from orders o where o.approved is not true and (o.started or o.food_id is not null)
      and (o.quantity>coalesce((select sum(quantity) from plans p where p.oid=o.oid),0)
        or exists(select from plans p where p.oid=o.oid and p.received<p.quantity))
    union all
    select distinct oid,pid,'reassign','us',0,segment,null,null::date
    from pending where segment<>'factory' and live is not true
    union all
    select p.oid,p.pid,case when p.eligible is not true then 'release_hold' else 'release_changed' end,
      'us',0,null,null,null::date
    from plans p join orders o on o.oid=p.oid
    where not p.delivered and (p.eligible is not true or (not p.dispatched and p.released is not true))
      and o.approved and o.decision is distinct from 'rejected'
    union all
    select s.oid,s.pid,s.kind,case when s.segment='factory' then 'factory' else 'carrier' end,
      case when s.kind in ('food_filed','food_cleared') and 'japan_arrived'=any(s.kinds) then 0
        when s.kind in ('food_filed','food_cleared','import_permit') then 2 else 5 end,
      s.segment,s.owner,s.due_on
    from pending s
    where s.ready and s.eligible and (s.dispatched or s.released) and (
      (s.segment='factory' and s.released and not exists(
        select from pending x where x.pid=s.pid and x.segment<>'factory' and x.live is not true))
      or (s.segment<>'factory' and s.live)
    )
    union all
    select p.oid,p.pid,
      case when p.held>0 then 'defect' when p.received<p.quantity then 'inspect'
        when p.document is null then 'document' else 'mail_'||coalesce(p.delivery_status,'draft') end,
      case when p.held=0 and p.received<p.quantity then 'client' else 'us' end,
      case when p.held>0 then 0 when p.delivery_status in ('unknown','rejected') then 2 else 4 end,
      null,null,null::date
    from plans p where p.delivered and (p.held>0 or p.received<p.quantity or p.document is null
      or p.delivery_status is distinct from 'accepted')
    union all
    (select p.oid,p.pid,case when d.simple_status::text='shipped' then 'reflect_receipt' else 'reflect_dispatch' end,
      'us',2,null,null,null::date
    from plans p where d.simple_status::text in ('in_production','shipped') and not exists(
      select from public.factory_purchase_orders o where o.deal_id=d.id and o.status='ordered'
        and o.quantity is distinct from (select sum(x.quantity) from plans x where x.oid=o.id and x.dispatched)
    ) and (d.simple_status::text='in_production' or not exists(
      select from public.shipment_plans sp left join plans x on x.pid=sp.id where sp.deal_id=d.id
        and (x.pid is null or x.held>0 or x.received<>x.quantity or x.document is null or x.delivery_status is distinct from 'accepted')
    )) order by p.oid,p.pid limit 1)
  ), dated as (
    select q.*,coalesce(q.due_on < (now() at time zone
      (case when q.segment='factory' then 'Asia/Shanghai' else 'Asia/Tokyo' end))::date,false) as past
    from candidates q
  ), ranked as (
    select x.*,row_number() over(order by rank_no,due_on nulls last,code,oid,pid,segment) as pos
    from (select dated.*,case when past then least(priority,1) else priority end as rank_no from dated) x
  )
  select jsonb_build_object('signalCount',count(*),'signals',coalesce(jsonb_agg(jsonb_build_object(
    'code',r.code,'priority',r.rank_no,'party',r.party,'owner',r.owner,'segment',r.segment,
    'dueOn',r.due_on,'overdue',r.past,'orderId',o.oid,'orderNo',o.order_no,'planId',p.pid,
    'reference',p.shipping_ref,'lastReportAt',p.last_event,'version',o.version,
    'quantity',p.quantity,'accepted',p.received,'held',p.held,'unit',o.unit
  ) order by pos) filter(where expanded or pos=1),'[]'),
    'shippingUpdatedAt',greatest((select max(updated) from orders),(select max(updated) from plans),(select max(updated) from legs)))
  into output from ranked r join orders o on r.oid=o.oid left join plans p on p.pid=r.pid;
  return output;
end $$;

-- The list and an individual case use the same projection. Resolve the
-- visible date revisions, open work and latest priority evidence once per
-- requested page, not once per scalar field per case. Never materialize a
-- shared result across callers. The two authorized callers filter IDs first.
create function bao_handoffs.states(p_ids uuid[],p_staff boolean,p_expanded boolean default false)
returns table(case_id uuid,value jsonb) language plpgsql stable set search_path='' as $$
declare
  entry record;
  d public.deals;
  recent bao_handoffs.dates;
  forecast bao_handoffs.dates;
  original_on date; agreed_on date; first_on date;
  arrival jsonb; pending boolean; completed boolean; risk boolean;
  next_task jsonb; active integer; task_time timestamptz; overdue boolean;
  alerts jsonb; issue text; rules bao_handoffs.requests; dependents integer;
begin
  for entry in
    with targets as materialized (
      select h.id,h.client_id,h as entity from public.deals h where h.id=any(p_ids)
    ), revisions as (
      select e.deal_id,max(e.seq) as latest,
        max(e.seq) filter(where e.kind='forecast') as current_eta,
        min(e.seq) filter(where e.kind='forecast') as first_eta,
        min(e.seq) filter(where e.kind='accept') as first_promise,
        max(e.seq) filter(where e.kind='accept') as last_promise
      from targets h join bao_handoffs.dates e on e.deal_id=h.id and e.client_id=h.client_id
      group by e.deal_id
    ), calendar as materialized (
      select h.id,h.entity,z as last_date,f as eta,i.day as first_eta,
        a.day as original_day,b.day as agreed_day,bao_handoffs.arrival(h.id,h.client_id) as progress
      from targets h left join revisions r on r.deal_id=h.id
      left join bao_handoffs.dates z on z.seq=r.latest
      left join bao_handoffs.dates f on f.seq=r.current_eta
      left join bao_handoffs.dates i on i.seq=r.first_eta
      left join bao_handoffs.dates a on a.seq=r.first_promise
      left join bao_handoffs.dates b on b.seq=r.last_promise
    ), dated as materialized (
      select c.*,
        c.progress->>'actualOn' is null and (c.last_date).kind='propose'
          and (c.last_date).next_at>now() and (c.entity).archived_at is null as awaiting
      from calendar c
    ), open_rows as materialized (
      select t.deal_id,t.due_at,coalesce(t.responded_at,t.opened_at) as activity,bao_handoffs.assignment(t) as item
      from targets h join bao_handoffs.tasks t on t.deal_id=h.id where p_staff and t.closed_at is null
      union all
      select c.id,(c.last_date).next_at,(c.last_date).recorded_at,
        jsonb_build_object('id',(c.last_date).id,'party','client','owner',null,
          'action','納品日の提案を確認','dueAt',(c.last_date).next_at,'priority',2,
          'noticeStatus',(select n.status from bao_handoffs.notices n
            where n.source_id=(c.last_date).id and n.party='client' and n.kind='propose'
              and n.superseded_at is null and n.confirmed_at is null))
      from dated c where p_staff and c.awaiting
    ), totals as (
      select o.deal_id,count(*)::int as live,max(o.activity) as activity,bool_or(o.due_at<=now()) as late
      from open_rows o group by o.deal_id
    ), first_task as (
      select distinct on (o.deal_id) o.deal_id,o.item from open_rows o
      order by o.deal_id,(o.item->>'priority')::int,o.due_at,o.item->>'id'
    ), closed as (
      select t.deal_id,max(t.closed_at) as ended from targets h join bao_handoffs.tasks t on t.deal_id=h.id
      where p_staff and t.closed_at is not null group by t.deal_id
    ), settings as (
      select distinct on (r.deal_id) r.deal_id,r as selected_rule
      from targets h join bao_handoffs.requests r on r.deal_id=h.id
      where p_staff and r.operation->>'kind'='priority' order by r.deal_id,r.seq desc
    )
    select c.*,coalesce(o.live,0) as live,o.late,greatest(o.activity,l.ended) as activity,
      case when x.item is not null then jsonb_build_object(
        'id',x.item->'id','party',x.item->'party','owner',x.item->'owner','ownerId',x.item->'ownerId',
        'action',x.item->'action','dueAt',x.item->'dueAt','priority',x.item->'priority','noticeStatus',x.item->'noticeStatus'
      ) end as first_work,k.selected_rule
    from dated c left join totals o on c.id=o.deal_id left join first_task x on c.id=x.deal_id
      left join closed l on c.id=l.deal_id left join settings k on c.id=k.deal_id
  loop
    d:=entry.entity; recent:=entry.last_date; forecast:=entry.eta;
    first_on:=entry.first_eta; original_on:=entry.original_day; agreed_on:=entry.agreed_day;
    arrival:=entry.progress; pending:=entry.awaiting; rules:=entry.selected_rule;
    active:=entry.live; overdue:=entry.late; task_time:=entry.activity; next_task:=entry.first_work;
    alerts:='{}'; dependents:=0;
    if not p_staff then arrival:=arrival-'awaitingPlan'; end if;
    completed:=arrival->>'actualOn' is not null;
    risk:=not completed and (
      coalesce(forecast.day>coalesce(agreed_on,d.desired_delivery_date),false)
      or coalesce(forecast.day<(now() at time zone 'Asia/Tokyo')::date,false)
      or coalesce(forecast.next_at<=now(),false)
      or coalesce(recent.kind='propose' and recent.next_at<=now(),false)
      or coalesce(coalesce(agreed_on,d.desired_delivery_date)<(now() at time zone 'Asia/Tokyo')::date,false)
    );
    if p_staff then
      risk:=risk or coalesce(overdue,false);
      alerts:=bao_handoffs.shipping_work(d,p_expanded);
      if active>1 then
        -- Follow the thread through transfers. One live assignment per thread.
        -- UNION prevents duplicate counts even if old data contains a cycle.
        with recursive waiting(thread_id) as (
          select t.thread_id from bao_handoffs.tasks t
            where t.id=(next_task->>'id')::uuid and t.deal_id=d.id and t.closed_at is null
          union
          select t.thread_id from waiting w join bao_handoffs.tasks t on t.depends_on=w.thread_id
            where t.deal_id=d.id and t.closed_at is null
        )
        select greatest(0,count(*)-1) into dependents from waiting;
      end if;
      alerts:=alerts||jsonb_build_object('dependentCount',dependents);
      if rules.id is not null and rules.client_id is not distinct from d.client_id then
        alerts:=alerts||jsonb_build_object('criteria',jsonb_build_object(
          'id',rules.id,'at',rules.recorded_at,'reserveDays',rules.operation->'reserveDays',
          'exposureYen',rules.operation->'exposureYen','contracted',rules.operation->'contracted'
        )||case when p_expanded then jsonb_build_object('evidence',rules.operation->'evidence') else '{}'::jsonb end);
        task_time:=greatest(task_time,rules.recorded_at);
      end if;
      if p_expanded then
        alerts:=alerts||jsonb_build_object('criteriaClient',d.client_id);
      end if;
      if not completed and d.archived_at is null then
        issue:=case when recent.kind='propose' and recent.next_at<=now() then 'expired'
          when recent.kind='decline' then 'declined'
          when forecast.next_at<=now() or forecast.day<(now() at time zone 'Asia/Tokyo')::date then 'stale' end;
        if issue is not null then
          alerts:=alerts||jsonb_build_object('dateIssue',issue);
        end if;
      end if;
    end if;
    case_id:=d.id;
    value:=jsonb_build_object('dateId',recent.id,'summary',arrival||alerts||jsonb_build_object(
      'desiredOn',d.desired_delivery_date,'firstForecastOn',first_on,'originalOn',original_on,
      'agreedOn',agreed_on,'etaOn',forecast.day,'etaFrom',forecast.starts_on,
      'proposedOn',case when pending then recent.day end,
      'updatedAt',greatest(recent.recorded_at,task_time,(alerts->>'shippingUpdatedAt')::timestamptz),
      'nextUpdateAt',forecast.next_at,'risk',risk,'openCount',active,'next',next_task));
    return next;
  end loop;
end $$;

create function bao_handoffs.state(p_deal uuid,p_staff boolean,p_expanded boolean default false)
returns jsonb language plpgsql stable set search_path='' as $$
declare result jsonb;
begin
  select e.value into strict result from bao_handoffs.states(array[p_deal],p_staff,p_expanded) e;
  return result;
end $$;

create function bao_handoffs.summaries(p_deal_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if auth.uid() is null or not public.is_staff() or p_deal_ids is null
    or cardinality(p_deal_ids)>200 or array_position(p_deal_ids,null) is not null
  then raise exception 'HANDOFF_DENIED'; end if;
  select coalesce(jsonb_object_agg(x.case_id,x.value->'summary'),'{}'::jsonb)
    into result from bao_handoffs.states(p_deal_ids,true) x;
  return result;
end $$;

-- Customer list: no staff tasks, internal timestamps, owners or evidence.
-- Unknown, archived and other-company IDs are indistinguishable.
create function bao_handoffs.customer_summaries(p_deal_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare company uuid; result jsonb;
begin
  select client_id into company from public.profiles where id=auth.uid() and role::text='client';
  if company is null or p_deal_ids is null or cardinality(p_deal_ids)>200
    or array_position(p_deal_ids,null) is not null then raise exception 'HANDOFF_DENIED'; end if;
  select coalesce(jsonb_object_agg(x.case_id,x.value->'summary'),'{}'::jsonb)
    into result from bao_handoffs.states(array(select d.id from public.deals d where
      d.id=any(p_deal_ids) and d.client_id=company and d.archived_at is null),false) x;
  return result;
end $$;

create function bao_handoffs.details(p_deal_id uuid,p_audience text,p_before uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  d public.deals; staff boolean; state jsonb; history jsonb; more boolean; cursor_seq bigint;
begin
  staff:=p_audience='staff' and public.is_staff();
  select * into d from public.deals where id=p_deal_id;
  if not found or auth.uid() is null or p_audience is null
    or not (staff or (p_audience='customer' and d.archived_at is null and exists (
      select from public.profiles where id=auth.uid() and role::text='client' and client_id=d.client_id
    )))
  then raise exception 'HANDOFF_DENIED'; end if;
  if p_before is not null then
    select seq into cursor_seq from bao_handoffs.dates
      where id=p_before and deal_id=d.id and client_id=d.client_id;
    if not found then raise exception 'HANDOFF_CHANGED'; end if;
  end if;
  state:=bao_handoffs.state(d.id,staff,staff and p_before is null);
  with page as (
    select * from bao_handoffs.dates where deal_id=d.id and client_id=d.client_id
      and (cursor_seq is null or seq<cursor_seq) order by seq desc limit 21
  ), numbered as (select *,row_number() over (order by seq desc) as n from page)
  select coalesce(jsonb_agg(jsonb_build_object(
      'id',id,'kind',kind,'day',day,'from',starts_on,'basis',basis,'reason',reason,
      'at',recorded_at,'nextAt',next_at)
      || case when staff then jsonb_build_object('evidence',evidence) else '{}'::jsonb end
      order by seq desc) filter (where n<=20),'[]'::jsonb),count(*)>20
    into history,more from numbered;
  state:=state||jsonb_build_object('audience',p_audience,'dates',history,'moreDates',more,
    'readonly',d.archived_at is not null,'tasks','[]'::jsonb,'recent','[]'::jsonb,
    'notices','[]'::jsonb,'scopes','[]'::jsonb,'staff','[]'::jsonb);
  -- The latest two published estimates need not be in the first page of
  -- the timeline. Never project actor, evidence or operational flags here.
  if p_before is null and state->'summary'->>'etaOn' is not null then
    with forecasts as (
      select id,day,starts_on,recorded_at,next_at,basis,reason,seq
        from bao_handoffs.dates where deal_id=d.id and client_id=d.client_id and kind='forecast'
        order by seq desc limit 2
    )
    select state||jsonb_build_object('publication',jsonb_build_object(
      'id',id,'day',day,'from',starts_on,'at',recorded_at,'nextAt',next_at,'basis',basis,'reason',reason,
      'beforeOn',lead(day) over w,'beforeFrom',lead(starts_on) over w))
      into strict state from forecasts window w as (order by seq desc) order by seq desc limit 1;
  end if;
  if not staff or p_before is not null then return state; end if;
  return state||jsonb_build_object(
    -- A same-party chat can be a reply even if nobody has opened the
    -- room. Return the time only. Do not mark anything read.
    'lastChat',coalesce((
      select jsonb_object_agg(q.audience,q.last_at) from (
        select coalesce(r.peer_role,'unknown') audience,max(c.created_at) last_at
        from public.chat_rooms r join public.chat_messages c on c.room_id=r.id
        where r.deal_id=d.id group by r.peer_role
      ) q
    ),'{}'::jsonb),
    -- History is capped, but an unresolved delivery result must never fall
    -- outside the safety check just because unrelated work was added.
    'unresolvedParties',coalesce((select jsonb_agg(distinct party order by party)
      from bao_handoffs.notices n where n.deal_id=d.id and n.client_id is not distinct from d.client_id
        and n.status='unknown' and n.confirmed_at is null and n.superseded_at is null),'[]'::jsonb),
    'proposalNotice',(select n.status from bao_handoffs.notices n where n.deal_id=d.id
      and n.source_id=(state->>'dateId')::uuid and n.kind='propose' and n.party='client'
      and n.client_id=d.client_id and n.confirmed_at is null and n.superseded_at is null),
    'tasks',coalesce((select jsonb_agg(a order by (a->>'priority')::int,due_at,a->>'id')
      from (select bao_handoffs.assignment(t) as a,t.due_at from bao_handoffs.tasks t
        where t.deal_id=d.id and t.closed_at is null) q),'[]'::jsonb),
    'recent',coalesce((select jsonb_agg(a order by closed_at desc,a->>'id')
      from (select bao_handoffs.assignment(t) as a,t.closed_at from bao_handoffs.tasks t
        where t.deal_id=d.id and t.closed_at is not null order by closed_at desc,id limit 20) q),'[]'::jsonb),
    'notices',coalesce((select jsonb_agg(jsonb_build_object(
      'id',id,'kind',kind,'party',party,'status',status,'at',created_at,
      'confirmedAt',confirmed_at,'supersededAt',superseded_at) order by created_at desc,id)
      from (select * from bao_handoffs.notices where deal_id=d.id order by created_at desc,id limit 20) n),'[]'::jsonb),
    'scopes',(select jsonb_agg(to_jsonb(s) order by subject,name,id) from bao_handoffs.scopes(d.id,d.client_id) s),
    'staff',coalesce((select jsonb_agg(jsonb_build_object('id',p.id,'name',p.display_name)
      order by p.display_name,p.id) from public.profiles p where p.role::text in ('sales','admin')
      and nullif(btrim(p.display_name),'') is not null),'[]'::jsonb)
  );
end $$;

-- Require an explicit day or offset, also for API calls bypassing the UI.
create function bao_handoffs.future(p_text text)
returns timestamptz language plpgsql volatile set search_path='' as $$
declare stamp timestamptz;
begin
  if p_text is null or p_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\.[0-9]{1,6})?)?(Z|[+-][0-9]{2}:[0-9]{2})$'
  then raise exception 'HANDOFF_DUE'; end if;
  stamp:=p_text::timestamptz;
  if stamp<=clock_timestamp() then raise exception 'HANDOFF_DUE'; end if;
  return stamp;
end $$;

create function bao_handoffs.calendar_day(p_text text)
returns date language plpgsql stable set search_path='' as $$
begin
  if p_text is null or p_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    or p_text::date < (clock_timestamp() at time zone 'Asia/Tokyo')::date
  then raise exception 'HANDOFF_DAY'; end if;
  return p_text::date;
end $$;

create function bao_handoffs.record_date(d public.deals, p_id uuid, v jsonb)
returns void language plpgsql set search_path='' as $$
declare
  op text:=v->>'kind'; previous bao_handoffs.dates;
  requested date; earliest date; next_time timestamptz; reason text;
  basis text; proof text; proposal uuid; now_at timestamptz:=clock_timestamp();
  state jsonb;
begin
  if d.client_id is null then raise exception 'HANDOFF_CLIENT'; end if;
  select * into previous from bao_handoffs.dates
    where deal_id=d.id and client_id=d.client_id order by seq desc limit 1;
  if not (v ? 'dateId') or previous.id::text is distinct from v->>'dateId'
  then raise exception 'HANDOFF_CHANGED'; end if;
  state:=bao_handoffs.state(d.id,false)->'summary';
  if state->>'actualOn' is not null then raise exception 'HANDOFF_RECEIVED'; end if;
  requested:=bao_handoffs.calendar_day(v->>'day');
  if op in ('forecast','propose') then
    if v->'share' is distinct from 'true'::jsonb then raise exception 'HANDOFF_CONSENT'; end if;
    basis:=v->>'basis';
    proof:=nullif(btrim(v->>'evidence'),'');
    reason:=nullif(btrim(v->>'reason'),'');
    if proof is null or reason is null or jsonb_typeof(v->'evidence') <> 'string'
      or jsonb_typeof(v->'reason') <> 'string' or basis is null
    then raise exception 'HANDOFF_PROOF'; end if;
    next_time:=bao_handoffs.future(v->>'nextAt');
    if op='propose' then
      if next_time >= ((requested+1)::timestamp at time zone 'Asia/Tokyo') then raise exception 'HANDOFF_DUE'; end if;
      if v->>'from' is not null then raise exception 'HANDOFF_DAY'; end if;
    elsif v->>'from' is not null then
      earliest:=bao_handoffs.calendar_day(v->>'from');
      if earliest>requested then raise exception 'HANDOFF_DAY'; end if;
    end if;
    -- A new forecast replaces a pending proposal, not the accepted date.
    update bao_handoffs.notices set superseded_at=now_at
      where deal_id=d.id and (kind='propose' or (op='forecast' and kind in ('forecast','risk')))
        and confirmed_at is null and superseded_at is null;
  elsif op in ('accept','decline') then
    if previous.kind is distinct from 'propose' or previous.day is distinct from requested
      or previous.next_at <= clock_timestamp() then raise exception 'HANDOFF_CHANGED'; end if;
    if v->'confirmed' is distinct from 'true'::jsonb then raise exception 'HANDOFF_CONSENT'; end if;
    proposal:=previous.id;
    basis:='client';
    reason:=case when op='accept' then 'この納品日に合意しました。' else nullif(btrim(v->>'reason'),'') end;
    if reason is null or (op='decline' and jsonb_typeof(v->'reason') <> 'string')
    then raise exception 'HANDOFF_PROOF'; end if;
    update bao_handoffs.notices set confirmed_at=now_at
      where deal_id=d.id and source_id=proposal and kind='propose' and superseded_at is null;
  else raise exception 'HANDOFF_INPUT';
  end if;
  insert into bao_handoffs.dates (id,deal_id,client_id,kind,day,starts_on,basis,reason,evidence,next_at,proposal_id,actor)
    values (p_id,d.id,d.client_id,op,requested,earliest,basis,reason,proof,next_time,proposal,auth.uid());
  insert into bao_handoffs.notices (source_id,deal_id,client_id,kind,party)
    values (p_id,d.id,d.client_id,op,case when op in ('accept','decline') then 'us' else 'client' end);
  if op='forecast' and (
    requested>coalesce((state->>'agreedOn')::date,d.desired_delivery_date)
    or requested>(state->>'firstForecastOn')::date
  ) then
    insert into bao_handoffs.notices (source_id,deal_id,client_id,kind,party)
      values (p_id,d.id,d.client_id,'risk','us');
  end if;
end $$;

create function bao_handoffs.record_task(d public.deals, p_id uuid, v jsonb)
returns void language plpgsql set search_path='' as $$
declare
  op text:=v->>'kind'; t bao_handoffs.tasks;
  proof text:=nullif(btrim(v->>'evidence'),''); owner uuid; assigned_to text:=v->>'party';
  request_at timestamptz:=clock_timestamp(); answered_at timestamptz:=request_at;
  scope text; scope_id uuid; dependency uuid; action_text text; due timestamptz;
begin
  if op='add' then
    scope:=v->>'subject'; scope_id:=(v->>'subjectId')::uuid;
    dependency:=(v->>'dependsOn')::uuid;
    if dependency is not null and not exists (select from bao_handoffs.tasks
      where deal_id=d.id and thread_id=dependency and closed_at is null)
    then raise exception 'HANDOFF_CHANGED'; end if;
  elsif op in ('respond','transfer','return','complete') then
    select * into t from bao_handoffs.tasks
      where id=(v->>'taskId')::uuid and deal_id=d.id and closed_at is null for update;
    if not found then raise exception 'HANDOFF_CHANGED'; end if;
    if t.depends_on is not null and exists (select from bao_handoffs.tasks
      where thread_id=t.depends_on and closed_at is null)
    then raise exception 'HANDOFF_BLOCKED'; end if;
    if op<>'complete' and t.client_id is distinct from d.client_id then raise exception 'HANDOFF_CHANGED'; end if;
    if v ? 'source' then
      -- The private helper is installed with the operations ledger. A link
      -- cannot bypass either ledger or silently become a manual response.
      if proof is not null then raise exception 'HANDOFF_SOURCE'; end if;
      select r.evidence,r.answered into strict proof,answered_at
        from bao_operations.handoff_response(d.id,p_id,t.opened_at,t.party,v->'source') r;
      if proof is null or answered_at is null then raise exception 'HANDOFF_SOURCE'; end if;
    elsif proof is null or jsonb_typeof(v->'evidence') <> 'string' then
      raise exception 'HANDOFF_PROOF';
    end if;
    if op='respond' then
      if t.responded_at is not null then raise exception 'HANDOFF_CHANGED'; end if;
      update bao_handoffs.tasks set responded_at=answered_at,responded_by=auth.uid(),response=proof where id=t.id;
    else
      update bao_handoffs.tasks set closed_at=request_at,closed_by=auth.uid(),outcome=op,evidence=proof,
        responded_at=coalesce(responded_at,answered_at),responded_by=coalesce(responded_by,auth.uid()),
        response=coalesce(response,proof) where id=t.id;
    end if;
    update bao_handoffs.notices set confirmed_at=request_at where source_id=t.id and deal_id=d.id
      and kind='task' and confirmed_at is null and superseded_at is null;
    if op in ('complete','respond') then return; end if;
    scope:=t.subject; scope_id:=t.subject_id;
  else raise exception 'HANDOFF_INPUT';
  end if;
  if not exists (select from bao_handoffs.scopes(d.id,d.client_id) s where s.subject=scope and s.id=scope_id)
  then raise exception 'HANDOFF_SCOPE'; end if;
  if assigned_to='client' and d.client_id is null then raise exception 'HANDOFF_CLIENT'; end if;
  action_text:=nullif(btrim(v->>'action'),'');
  if action_text is null or jsonb_typeof(v->'action') <> 'string' then raise exception 'HANDOFF_INPUT'; end if;
  due:=bao_handoffs.future(v->>'dueAt');
  owner:=(v->>'ownerId')::uuid;
  if owner is not null and (assigned_to is distinct from 'us' or not exists (
    select from public.profiles where id=owner and role::text in ('sales','admin')
      and nullif(btrim(display_name),'') is not null
  )) then raise exception 'HANDOFF_OWNER'; end if;
  insert into bao_handoffs.tasks (id,thread_id,previous_id,depends_on,deal_id,client_id,subject,subject_id,
    party,owner_id,action,importance,due_at,opened_at,opened_by)
  values (p_id,coalesce(t.thread_id,p_id),t.id,dependency,d.id,d.client_id,scope,scope_id,
    assigned_to,owner,action_text,v->>'importance',due,request_at,auth.uid());
  insert into bao_handoffs.notices (source_id,deal_id,client_id,kind,party)
    values (p_id,d.id,d.client_id,'task',assigned_to);
end $$;

-- One deal lock protects the version, the history, the next assignment
-- and its notice. Check role and tenant before a replay as well as a write.
create function bao_handoffs.apply(p_deal_id uuid,p_request_id uuid,p_input jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  d public.deals; actor public.profiles; prior bao_handoffs.requests;
  op text:=p_input->>'kind'; decision boolean; current_rule uuid;
begin
  if auth.uid() is null then raise exception 'HANDOFF_DENIED'; end if;
  if p_request_id is null or jsonb_typeof(p_input) is distinct from 'object'
    or op is null or octet_length(p_input::text)>8192
  then raise exception 'HANDOFF_INPUT'; end if;
  select * into actor from public.profiles where id=auth.uid() for share;
  if not found then raise exception 'HANDOFF_DENIED'; end if;
  if p_input ? 'source' and op not in ('transfer','respond') then raise exception 'HANDOFF_SOURCE'; end if;
  decision:=op in ('accept','decline');
  select * into d from public.deals where id=p_deal_id and archived_at is null and (
    (decision and actor.role::text='client' and client_id=actor.client_id)
    or (not decision and actor.role::text in ('admin','sales'))
  ) for update;
  if not found then raise exception 'HANDOFF_DENIED'; end if;
  select * into prior from bao_handoffs.requests where id=p_request_id;
  if found then
    if prior.actor is distinct from actor.id or prior.deal_id is distinct from d.id
      or prior.client_id is distinct from d.client_id or prior.operation is distinct from p_input
    then raise exception 'HANDOFF_CHANGED'; end if;
    return jsonb_build_object('ok',true,'replayed',true);
  end if;
  if op='priority' then
    if not (p_input ?& array['previousId','clientId','reserveDays','exposureYen','contracted','evidence'])
      or p_input-array['kind','previousId','clientId','reserveDays','exposureYen','contracted','evidence']<>'{}'::jsonb
      or jsonb_typeof(p_input->'contracted') not in ('boolean','null')
      or jsonb_typeof(p_input->'reserveDays') not in ('number','null')
      or jsonb_typeof(p_input->'exposureYen') not in ('number','null')
      or p_input->>'reserveDays' !~ '^[0-9]{1,4}$'
      or p_input->>'exposureYen' !~ '^[0-9]{1,15}$'
      or jsonb_typeof(p_input->'evidence')<>'string'
      or length(p_input->>'evidence')>500 or p_input->>'evidence' !~ '[^[:space:]　]'
    then raise exception 'HANDOFF_INPUT'; end if;
    select r.id into current_rule from bao_handoffs.requests r where r.deal_id=d.id
      and r.operation->>'kind'='priority' and r.client_id is not distinct from d.client_id
      and r.seq=(select max(q.seq) from bao_handoffs.requests q
        where q.deal_id=d.id and q.operation->>'kind'='priority');
    if (p_input->>'clientId') is distinct from d.client_id::text
      or (p_input->>'previousId') is distinct from current_rule::text
    then raise exception 'HANDOFF_CHANGED'; end if;
  end if;
  insert into bao_handoffs.requests (id,deal_id,client_id,actor,operation)
    values (p_request_id,d.id,d.client_id,actor.id,p_input);
  if op in ('forecast','propose','accept','decline') then
    perform bao_handoffs.record_date(d,p_request_id,p_input);
  elsif op<>'priority' then
    perform bao_handoffs.record_task(d,p_request_id,p_input);
  end if;
  return jsonb_build_object('ok',true,'replayed',false);
exception
  when unique_violation then raise exception 'HANDOFF_CHANGED';
  when invalid_text_representation or invalid_datetime_format or datetime_field_overflow or not_null_violation
    or check_violation or foreign_key_violation then raise exception 'HANDOFF_INPUT';
end $$;

-- Only the authenticated entry points. The private event log and helper
-- functions are not exposed to PostgREST or granted to authenticated users.
revoke all on all functions in schema bao_handoffs from public,anon,authenticated;
grant execute on function bao_handoffs.summaries(uuid[]),bao_handoffs.customer_summaries(uuid[]),
  bao_handoffs.details(uuid,text,uuid), bao_handoffs.apply(uuid,uuid,jsonb) to authenticated;
create function public.phase1_handoff_summaries(p_deal_ids uuid[])
returns jsonb language sql stable security invoker set search_path='' as $$
  select bao_handoffs.summaries(p_deal_ids)
$$;
create function public.phase1_customer_dates(p_deal_ids uuid[])
returns jsonb language sql stable security invoker set search_path='' as $$
  select bao_handoffs.customer_summaries(p_deal_ids)
$$;
create function public.phase1_handoff_details(p_deal_id uuid,p_audience text,p_before uuid default null)
returns jsonb language sql stable security invoker set search_path='' as $$
  select bao_handoffs.details(p_deal_id,p_audience,p_before)
$$;
create function public.phase1_handoff_apply(p_deal_id uuid,p_request_id uuid,p_input jsonb)
returns jsonb language sql security invoker set search_path='' as $$
  select bao_handoffs.apply(p_deal_id,p_request_id,p_input)
$$;
revoke all on function public.phase1_handoff_summaries(uuid[]),public.phase1_customer_dates(uuid[]),public.phase1_handoff_details(uuid,text,uuid),
  public.phase1_handoff_apply(uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.phase1_handoff_summaries(uuid[]),public.phase1_customer_dates(uuid[]),public.phase1_handoff_details(uuid,text,uuid),
  public.phase1_handoff_apply(uuid,uuid,jsonb) to authenticated;
