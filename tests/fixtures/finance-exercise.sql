-- Disposable test database only. No provider, public schema, real ledger or worker.
create schema finance_exercise;
create table finance_exercise.funding (
  company text not null, source_id text not null, business_day date not null,
  revision integer not null check (revision > 0), stopped boolean not null,
  daily_left bigint not null check (daily_left >= 0), funds_left bigint not null check (funds_left >= 0),
  primary key(company,source_id)
);
create table finance_exercise.attempt (
  request_id text primary key, company text not null, supplier text not null, invoice text not null,
  original bytea not null, digest text not null, evidence jsonb not null,
  unique(company,supplier,invoice), unique(company,digest),
  check(digest = encode(sha256(original),'hex') and octet_length(original)>0)
);
create table finance_exercise.claim (
  company text not null, kind text not null, evidence_id text not null,
  request_id text not null references finance_exercise.attempt,
  primary key(company,kind,evidence_id)
);
-- This is the private storage boundary, invoked only after the TypeScript
-- approval and document checks. The initial durable state is outcome unknown.
create function finance_exercise.reserve(bundle jsonb, document bytea) returns text
language plpgsql set search_path='' as $$
declare
  i jsonb := bundle->'intent';
  r text := i->>'requestId';
  c text := i->>'companyId';
  debit bigint := (i->>'debitJpy')::bigint;
  cost bigint := (i->>'outlayJpy')::bigint;
  budget finance_exercise.funding;
  prior finance_exercise.attempt;
begin
  if bundle#>>'{order,source}' is distinct from 'synthetic'
     or bundle#>>'{order,status}' is distinct from 'agreed'
     or coalesce(jsonb_array_length(i->'payableIds'),0)=0
     or coalesce(jsonb_array_length(bundle->'approvals'),0)=0
     or coalesce(debit,0)<=0 or coalesce(cost,0)<debit
     or i->>'originalDigest' is distinct from bundle#>>'{bill,digest}'
  then raise exception 'missing exercise evidence'; end if;
  select * into budget from finance_exercise.funding
    where company=c and source_id=i->>'fundingId' for update;
  if not found or budget.stopped or budget.revision is distinct from (bundle->>'policyRevision')::integer
     or budget.business_day is distinct from (i->>'approvedOn')::date
  then raise exception 'funding stopped or changed'; end if;

  select * into prior from finance_exercise.attempt where request_id=r;
  if found then
    if prior.evidence is distinct from bundle or prior.original is distinct from document
    then raise exception 'request content changed'; end if;
    return 'existing';
  end if;
  if budget.daily_left<cost or budget.funds_left<debit then raise exception 'funding limit'; end if;
  insert into finance_exercise.attempt values (
    r,c,i->>'supplierId',i->>'invoiceId',document,i->>'originalDigest',bundle);
  insert into finance_exercise.claim
    select c,'payable',value,r from jsonb_array_elements_text(i->'payableIds')
    union all select c,'approval',value->>'approvalId',r from jsonb_array_elements(bundle->'approvals')
    order by 2,3;
  update finance_exercise.funding
    set daily_left=daily_left-cost,funds_left=funds_left-debit
    where company=c and source_id=budget.source_id;
  return 'new';
end $$;

-- No result row means read-back required. The archived attempt is never replaced.
create table finance_exercise.observation (
  seq bigint generated always as identity primary key,
  request_id text not null references finance_exercise.attempt,
  reviewer text not null, result jsonb not null
);
create index observation_request on finance_exercise.observation(request_id,seq desc);
create unique index one_receipt_per_attempt on finance_exercise.claim(request_id,kind)
  where kind in ('statement','receipt','provider','journal');

-- A projection to suppress duplicate proposals, not an inventory ledger, job
-- queue or purchase instruction. The stock ledger has one location per item.
-- A location change requires confirmation, never a second open proposal.
create table finance_exercise.suggestion (
  client_id text not null, item_id text not null, location_id text not null,
  projection jsonb, acknowledged_by text, blocked_through integer not null default 0,
  withdrawn_origin jsonb,
  primary key (client_id,item_id)
);

-- No real deal, order, outbox or payment. The fixture owns a fresh source and
-- keeps the decision and the associated sales-review draft in one row.
create table finance_exercise.repeat_source (
  client_id text not null, item_id text not null, snapshot jsonb not null,
  primary key (client_id,item_id),
  foreign key (client_id,item_id) references finance_exercise.suggestion
);
create table finance_exercise.repeat_draft (
  client_id text not null, item_id text not null, request_id text not null unique,
  approver_id text not null, approved_at timestamptz not null,
  decision jsonb not null, reviewed jsonb not null, draft jsonb not null,
  primary key (client_id,item_id),
  foreign key (client_id,item_id) references finance_exercise.repeat_source,
  check ((decision->>'kind'='approve-draft' and decision->>'requestId'=request_id
    and decision->>'reviewKey'=reviewed->>'reviewKey' and reviewed->>'itemId'=item_id
    and draft->>'next'='sales-review' and draft#>>'{intent,clientId}'=client_id
    and draft#>>'{intent,requestId}'=request_id and draft#>'{intent,dealId}'='null'::jsonb
    and draft#>'{intent,lines}'=jsonb_build_array(reviewed->'line')) is true)
);
