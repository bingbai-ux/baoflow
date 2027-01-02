-- Disposable acceptance example only. No migration, public tables, access grants or payment service.
create schema test_enterprise;
create table test_enterprise.account (
  client_id uuid primary key,
  approver uuid not null,
  finance uuid not null check (finance <> approver),
  annual_units int not null check (annual_units >= 0),
  budget_jpy int not null check (budget_jpy >= 0),
  credit_jpy int not null check (credit_jpy >= 0),
  overdue boolean not null,
  period date not null check (extract(day from period) = 1)
);

create table test_enterprise.application (
  request_id uuid primary key,
  client_id uuid not null references test_enterprise.account,
  applicant uuid not null,
  revision int not null check (revision > 0),
  units int not null check (units > 0),
  amount_jpy int not null check (amount_jpy > 0),
  approver uuid not null,
  approved_at timestamptz not null check (isfinite(approved_at)),
  expires_at timestamptz not null check (isfinite(expires_at) and approved_at<expires_at),
  decision text not null check (length(trim(decision))>0),
  stage text not null default 'draft' check (stage in ('draft','held','confirmed','cancelled','expired')),
  unique (client_id, request_id, revision)
);

create table test_enterprise.journal (
  operation_id uuid primary key,
  client_id uuid not null references test_enterprise.account,
  actor uuid not null,
  request_id uuid,
  revision int,
  action text not null check (action in ('approve','confirm','cancel','expire','payment','return','close')),
  posted_on date not null,
  posted_at timestamptz not null,
  decision text,
  check ((action in ('approve','confirm')) = (decision is not null)),
  amount_jpy int not null,
  proof text unique,
  foreign key (client_id, request_id, revision) references test_enterprise.application(client_id, request_id, revision),
  check (case when action = 'close' then request_id is null and revision is null and amount_jpy = 0
    else request_id is not null and revision is not null and amount_jpy > 0 end),
  check ((action in ('payment','return')) = (proof is not null))
);
create table test_enterprise.closing (
  client_id uuid not null references test_enterprise.account,
  period date not null,
  operation_id uuid unique not null references test_enterprise.journal,
  opening_jpy bigint not null,
  billed_jpy bigint not null,
  paid_jpy bigint not null,
  returned_jpy bigint not null,
  outstanding_jpy bigint not null check (outstanding_jpy >= 0),
  primary key (client_id, period),
  check (outstanding_jpy = opening_jpy + billed_jpy - paid_jpy - returned_jpy)
);

-- The registered request never changes in place. Its state can only follow
-- the recorded transition. A correction must not consume a prior hold.
create function test_enterprise.protect_application() returns trigger language plpgsql as $$
begin
  if tg_op='INSERT' then
    if new.stage<>'draft' then raise exception 'invalid initial stage'; end if;
    return new;
  end if;
  if tg_op='DELETE' or (to_jsonb(old)-'stage') is distinct from (to_jsonb(new)-'stage')
  then raise exception 'registered application changed'; end if;
  if not exists (
    select 1 from test_enterprise.journal j where j.request_id=old.request_id and
      j.action=case when old.stage='draft' and new.stage='held' then 'approve'
                    when old.stage='held' and new.stage='confirmed' then 'confirm'
                    when old.stage='held' and new.stage='cancelled' then 'cancel'
                    when old.stage='held' and new.stage='expired' then 'expire' end
  ) then raise exception 'missing decision event'; end if;
  return new;
end;
$$;
create trigger immutable_application before insert or update or delete on test_enterprise.application
  for each row execute function test_enterprise.protect_application();

-- Each request consumes budget and annual units once. Partial receipts and
-- credit notes reduce outstanding debt only. A month end is not a payment.
create view test_enterprise.available as
  select a.client_id, a.annual_units - coalesce(x.units,0) as units,
    a.budget_jpy - coalesce(x.used,0) as budget_jpy,
    a.credit_jpy - coalesce(x.used,0) + j.credits as credit_jpy,
    coalesce(x.held,0) as held_jpy, coalesce(x.billed,0) - j.credits as outstanding_jpy
  from test_enterprise.account a
  cross join lateral (
    select sum(units) as units, sum(amount_jpy) as used,
      sum(amount_jpy) filter (where stage='held') as held,
      sum(amount_jpy) filter (where stage='confirmed') as billed
    from test_enterprise.application where client_id=a.client_id and stage in ('held','confirmed')
  ) x
  cross join lateral (
    select coalesce(sum(amount_jpy),0) as credits from test_enterprise.journal
      where client_id=a.client_id and action in ('payment','return')
  ) j;

create function test_enterprise.apply_event(
  p_client uuid, p_actor uuid, p_request uuid, p_revision int, p_action text,
  p_operation uuid, p_at timestamptz, p_amount int, p_proof text default null, p_decision text default null
) returns text language plpgsql as $$
declare
  p_on date:=(p_at at time zone 'Asia/Tokyo')::date;
  a test_enterprise.account;
  r test_enterprise.application;
  prev test_enterprise.journal;
  balance test_enterprise.available;
  next_stage text;
  credited bigint;
  opening bigint;
begin
  -- One client lock for limits, request state, correction and month end.
  select * into strict a from test_enterprise.account where client_id=p_client for update;
  if p_action is null or p_action not in ('approve','confirm','cancel','expire','payment','return','close')
    or p_operation is null or p_at is null or not isfinite(p_at) or p_amount is null or
    p_actor is distinct from (case when p_action in ('payment','return','close') then a.finance else a.approver end)
  then raise exception 'missing authority or command'; end if;

  select * into prev from test_enterprise.journal where operation_id=p_operation;
  if found then
    if (prev.client_id,prev.actor,prev.request_id,prev.revision,prev.action,prev.posted_at,prev.amount_jpy,prev.proof,prev.decision)
      is distinct from (p_client,p_actor,p_request,p_revision,p_action,p_at,p_amount,p_proof,p_decision)
    then raise exception 'operation changed'; end if;
    return prev.action;
  end if;
  if date_trunc('month', p_on)::date <> a.period then raise exception 'closed or unopened period'; end if;
  if p_action = 'close' then
    if p_on <> (a.period + interval '1 month' - interval '1 day')::date
      or p_request is not null or p_revision is not null or p_amount <> 0 or p_proof is not null
    then raise exception 'invalid closing'; end if;
  else
    select * into r from test_enterprise.application
      where client_id=p_client and request_id=p_request and revision=p_revision for update;
    if not found or r.applicant=p_actor then raise exception 'request, revision or actor mismatch'; end if;
    if exists (select 1 from test_enterprise.journal where request_id=p_request and posted_at>p_at)
    then raise exception 'date precedes prior operation'; end if;

    if p_action in ('payment','return') then
      if r.stage <> 'confirmed' or p_amount<=0 or p_proof is null or p_proof !~ '^[a-z0-9][a-z0-9-]{1,63}$'
      then raise exception 'missing invoice or proof'; end if;
      select coalesce(sum(amount_jpy),0) into credited from test_enterprise.journal
        where request_id=p_request and action in ('payment','return');
      if credited+p_amount > r.amount_jpy then raise exception 'exceeds open invoice'; end if;
    else
      if p_amount<>r.amount_jpy or p_proof is not null then raise exception 'amount or proof changed'; end if;
      if p_action in ('approve','confirm') then
        if p_decision is distinct from r.decision or p_actor<>r.approver or p_at<r.approved_at
        then raise exception 'approval evidence changed'; end if;
        if a.overdue or p_at>=r.expires_at then raise exception 'credit stop or expired'; end if;
        select * into strict balance from test_enterprise.available where client_id=p_client;
        if p_action='approve' and r.stage='draft' then
          if r.units>balance.units or p_amount>balance.budget_jpy or p_amount>balance.credit_jpy
          then raise exception 'insufficient capacity'; end if;
          next_stage:='held';
        elsif p_action='confirm' and r.stage='held' then
          if least(balance.units,balance.credit_jpy,balance.budget_jpy)<0
          then raise exception 'insufficient capacity'; end if;
          next_stage:='confirmed';
        end if;
      elsif p_action='cancel' and r.stage='held' then next_stage:='cancelled';
      elsif p_action='expire' and r.stage='held' and p_at>=r.expires_at then next_stage:='expired';
      end if;
      if next_stage is null then raise exception 'invalid stage'; end if;
    end if;
  end if;

  insert into test_enterprise.journal values
    (p_operation,p_client,p_actor,p_request,p_revision,p_action,p_on,p_at,p_decision,p_amount,p_proof);
  if next_stage is not null then
    update test_enterprise.application set stage=next_stage where request_id=r.request_id;
  end if;
  if p_action='close' then
    select * into strict balance from test_enterprise.available where client_id=p_client;
    select coalesce(sum(case when action='confirm' then amount_jpy else -amount_jpy end),0)
      into opening from test_enterprise.journal
      where client_id=p_client and posted_on<a.period and action in ('confirm','payment','return');
    insert into test_enterprise.closing
      select p_client,a.period,p_operation,opening,
        coalesce(sum(amount_jpy) filter (where action='confirm'),0),
        coalesce(sum(amount_jpy) filter (where action='payment'),0),
        coalesce(sum(amount_jpy) filter (where action='return'),0), balance.outstanding_jpy
        from test_enterprise.journal where client_id=p_client and posted_on>=a.period and posted_on<=p_on;
    update test_enterprise.account set period=(a.period + interval '1 month')::date where client_id=p_client;
  end if;
  return p_action;
end;
$$;

-- Separate small-number example. Two applicants need eight units and 80 yen each.
insert into test_enterprise.account values
  ('50000000-0000-4000-8000-000000000001','50000000-0000-4000-8000-000000000002',
   '50000000-0000-4000-8000-000000000003',10,100,100,false,'2027-01-01');
insert into test_enterprise.application (request_id,client_id,applicant,revision,units,amount_jpy,approver,approved_at,expires_at,decision) values
  ('50000000-0000-4000-8000-000000000004','50000000-0000-4000-8000-000000000001',
   '50000000-0000-4000-8000-000000000006',1,8,80,'50000000-0000-4000-8000-000000000002',
   '2027-01-05T00:00:00+09:00','2027-01-28T00:00:00+09:00','limits-4-v1'),
  ('50000000-0000-4000-8000-000000000005','50000000-0000-4000-8000-000000000001',
   '50000000-0000-4000-8000-000000000007',1,8,80,'50000000-0000-4000-8000-000000000002',
   '2027-01-05T00:00:00+09:00','2027-01-28T00:00:00+09:00','limits-5-v1');
