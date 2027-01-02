-- Phase 1 / internal sales follow-up only. Additive, isolated rehearsal first.
-- Roll back by reverting the UI. Keep all leads, decisions, events and version references.
-- No writes to existing business records except the existing create_project_v1 path.
-- No payment, invoice, posting, message, or access grant to any partner.
create function public.sales_lead_key_v1(p_text text)
returns text language sql immutable strict set search_path = pg_catalog as $$
  select lower(regexp_replace(normalize(p_text, NFKC), '[[:space:]　]+', '', 'g'))
$$;
revoke all on function public.sales_lead_key_v1(text) from public, anon;
grant execute on function public.sales_lead_key_v1(text) to authenticated;

create table public.sales_leads (
  id uuid primary key default gen_random_uuid(),
  version integer not null default 1 check (version > 0),
  company_name text not null check (length(company_name) between 1 and 160),
  client_id uuid references public.clients(id),
  title text not null check (length(title) between 1 and 120),
  brand text check (length(brand) <= 120),
  contact_name text check (length(contact_name) <= 120),
  industry text check (length(industry) <= 120),
  challenge text check (length(challenge) <= 1000),
  potential_sen bigint check (potential_sen between 0 and 99999999999900 and potential_sen % 100 = 0),
  acquisition_sen bigint check (acquisition_sen between 0 and 99999999999900 and acquisition_sen % 100 = 0),
  source text not null check (source in ('sales','web','referral','agency','repeat','other','unknown')),
  partner text check (length(partner) between 1 and 160),
  introduced_on date,
  owner_id uuid not null references public.profiles(id),
  next_action text check (length(next_action) between 1 and 200),
  due_on date,
  qualified_at timestamptz,
  lost_reason text check (length(lost_reason) between 1 and 1000),
  last_term integer not null default 0 check (last_term >= 0),
  retired boolean not null default false,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((next_action is null) = (due_on is null)),
  check (case when source in ('referral','agency') then partner is not null and introduced_on is not null
              else partner is null and introduced_on is null end)
);
-- A lead can precede a master record. Never create or merge a company from a name match.
create unique index sales_leads_open_key on public.sales_leads (
  public.sales_lead_key_v1(company_name), public.sales_lead_key_v1(coalesce(brand, '')), public.sales_lead_key_v1(title)
) where lost_reason is null and client_id is null;
create unique index sales_leads_bound_key on public.sales_leads (
  client_id, public.sales_lead_key_v1(coalesce(brand, '')), public.sales_lead_key_v1(title)
) where lost_reason is null and client_id is not null;
create index sales_leads_due on public.sales_leads (due_on, updated_at desc, id);
create index sales_leads_owner on public.sales_leads (owner_id, due_on, updated_at desc, id);
create index sales_leads_company on public.sales_leads (public.sales_lead_key_v1(company_name));

-- Immutable versions. A new version never changes the basis of an already linked deal.
create table public.sales_referral_terms (
  lead_id uuid not null references public.sales_leads(id),
  revision integer not null check (revision > 0),
  partner text not null,
  coverage text not null check (coverage in ('first','including_repeats')),
  starts_on date not null,
  ends_on date not null check (ends_on >= starts_on),
  rate_bps integer not null check (rate_bps between 0 and 10000),
  tax_basis text not null check (tax_basis in ('excluding','including')),
  freight_basis text not null check (freight_basis in ('excluding','including')),
  exclusions text not null check (length(exclusions) between 1 and 500),
  earned_when text not null check (length(earned_when) between 1 and 500),
  cancelled_when text not null check (length(cancelled_when) between 1 and 500),
  payment_terms text not null check (length(payment_terms) between 1 and 500),
  evidence text not null check (length(evidence) between 1 and 500),
  created_at timestamptz not null default now(),
  created_by uuid not null references public.profiles(id),
  primary key (lead_id, revision)
);
-- One deal may have only one attribution. Binding a version is explicit and provisional.
-- A second claimant must be reviewed by BAO. Do not auto-allocate or issue commissions.
create table public.sales_lead_deals (
  deal_id uuid primary key references public.deals(id),
  lead_id uuid not null references public.sales_leads(id),
  channel text not null check (channel in ('self','assisted','unknown')),
  term_revision integer,
  linked_at timestamptz not null default now(),
  linked_by uuid not null references public.profiles(id),
  foreign key (lead_id, term_revision) references public.sales_referral_terms(lead_id, revision)
);
create index sales_lead_deals_parent on public.sales_lead_deals (lead_id, linked_at desc, deal_id);
-- Each successful command has exactly one event. Retry requires the same actor and payload.
create table public.sales_lead_events (
  request_id uuid primary key,
  lead_id uuid not null references public.sales_leads(id),
  version integer not null check (version > 0),
  action text not null,
  actor_id uuid not null references public.profiles(id),
  owner_id uuid not null references public.profiles(id),
  next_action text,
  due_on date,
  channel text,
  note text check (length(note) between 1 and 1000),
  deal_id uuid references public.deals(id),
  term_revision integer,
  request jsonb not null,
  created_at timestamptz not null default now(),
  unique (lead_id, version),
  foreign key (lead_id, term_revision) references public.sales_referral_terms(lead_id, revision)
);

alter table public.sales_leads enable row level security;
alter table public.sales_referral_terms enable row level security;
alter table public.sales_lead_deals enable row level security;
alter table public.sales_lead_events enable row level security;
create policy sales_leads_read on public.sales_leads for select to authenticated using (public.is_staff());
create policy sales_terms_read on public.sales_referral_terms for select to authenticated using (public.is_staff());
create policy sales_links_read on public.sales_lead_deals for select to authenticated using (public.is_staff());
create policy sales_events_read on public.sales_lead_events for select to authenticated using (public.is_staff());
revoke all on public.sales_leads, public.sales_referral_terms, public.sales_lead_deals,
  public.sales_lead_events from public, anon, authenticated;
grant select on public.sales_leads, public.sales_referral_terms, public.sales_lead_deals to authenticated;
grant select(request_id,lead_id,version,action,actor_id,owner_id,note,deal_id,term_revision,created_at,next_action,due_on,channel)
  on public.sales_lead_events to authenticated;

-- The original quote and agreement ledgers are authoritative, including for repeat orders.
-- If an existing deal changes company later, do not show its data under the previous company.
create view public.sales_lead_cases with (security_invoker = true) as
select ld.lead_id, ld.deal_id, ld.channel, ld.term_revision, ld.linked_at,
       d.deal_code, d.deal_name, d.id is null as mismatched, d.archived_at is not null as archived,
       coalesce((select o.status in ('sent','approved') from public.price_offers o
                 where o.deal_id=d.id order by o.round desc limit 1),false) as quoted,
       signed.n<>signed.dated or signed.n>1 as missing_evidence,
       signed.dated>0 as agreed,
       -- Recheck provisional attributions after the agreement arrives. This
       -- is never an authorization to post a fee, and never switches revisions.
       case
         when ld.term_revision is null then null
         when d.id is null or d.archived_at is not null or l.lost_reason is not null or terms.lead_id is null
           or signed.n<>signed.dated or signed.n>1 then 'conflict'
         when terms.coverage='first' and exists(
           select 1 from public.order_agreements a join public.deals original on original.id=a.deal_id
           where original.client_id=l.client_id and a.deal_id<>ld.deal_id and a.status='agreed'
             and (signed.sold_on is null or a.agreed_at is null or (a.agreed_at at time zone 'Asia/Tokyo')::date<=signed.sold_on)
         ) then 'first'
         when coalesce(signed.sold_on,(statement_timestamp() at time zone 'Asia/Tokyo')::date)
              not between terms.starts_on and terms.ends_on then 'outside'
         when signed.n=0 then 'waiting'
         else 'verify'
       end as referral_check
from public.sales_lead_deals ld
join public.sales_leads l on l.id=ld.lead_id
left join public.deals d on d.id=ld.deal_id and d.client_id=l.client_id
left join public.sales_referral_terms terms on terms.lead_id=l.id and terms.revision=ld.term_revision
cross join lateral (
  select count(*) as n,count(a.agreed_at) as dated,min((a.agreed_at at time zone 'Asia/Tokyo')::date) as sold_on
  from public.order_agreements a where a.deal_id=d.id and a.status='agreed'
) signed
where public.is_staff();

create view public.sales_lead_queue with (security_invoker = true) as
select l.id, l.version, l.company_name, l.title, l.client_id, l.brand, l.owner_id,
       case when p.role::text in ('admin','sales') then p.display_name end as owner_name,
       l.source, l.partner, l.next_action, l.due_on, l.updated_at, agg.case_count, agg.won,
       public.sales_lead_key_v1(l.company_name) as company_key,
       l.company_name || ' ' || l.title || ' ' || coalesce(l.brand,'') || ' ' || coalesce(l.partner,'') as search_text,
       case when agg.mismatch or (agg.won>0 and l.lost_reason is not null)
              or p.role::text not in ('admin','sales') then 'review'
            when l.lost_reason is not null then 'lost'
            when agg.won>1 then 'repeat'
            when agg.won=1 then 'contract'
            when agg.quoted then 'quote'
            when agg.case_count>0 then 'deal'
            when l.qualified_at is not null then 'opportunity'
            else 'new' end as phase
from public.sales_leads l
join public.profiles p on p.id=l.owner_id
cross join lateral (
  select count(*) as case_count, count(*) filter (where c.agreed) as won, bool_or(c.quoted) as quoted,
         bool_or(c.mismatched or c.missing_evidence or c.referral_check in ('outside','first','conflict')) as mismatch
  from public.sales_lead_cases c where c.lead_id=l.id
) agg
where public.is_staff();
create view public.sales_lead_options with (security_invoker = true) as
select d.id,d.client_id,d.deal_name,d.deal_code,d.created_at
  from public.deals d where public.is_staff() and d.archived_at is null and d.client_id is not null
    and not exists(select 1 from public.sales_lead_deals ld where ld.deal_id=d.id);
revoke all on public.sales_lead_cases, public.sales_lead_queue, public.sales_lead_options from public, anon, authenticated;
grant select on public.sales_lead_cases, public.sales_lead_queue, public.sales_lead_options to authenticated;

-- Exact normalized lookup only. Staff must still select a particular client ID.
create function public.sales_lead_companies_v1(p_name text)
returns table (id uuid, company_name text, address text)
language sql stable security invoker set search_path = pg_catalog as $$
  select c.id, c.company_name, c.address from public.clients c
   where public.is_staff() and length(p_name) between 1 and 160
     and public.sales_lead_key_v1(c.company_name)=public.sales_lead_key_v1(p_name)
   order by c.id limit 21
$$;
revoke all on function public.sales_lead_companies_v1(text) from public, anon;
grant execute on function public.sales_lead_companies_v1(text) to authenticated;

create function public.save_sales_lead_v1(p_request_id uuid, p_input jsonb)
returns jsonb language plpgsql security definer set search_path = pg_catalog as $$
declare
  actor uuid := auth.uid();
  cmd text := p_input->>'action';
  l public.sales_leads;
  ev public.sales_lead_events;
  incoming public.sales_leads;
  d public.deals;
  ld public.sales_lead_deals;
  terms public.sales_referral_terms;
  owner uuid;
  client uuid;
  company text;
  linked uuid;
  term_no integer;
  note_text text;
  followup text;
  due date;
  today date := (statement_timestamp() at time zone 'Asia/Tokyo')::date;
  allowed text[];
  project jsonb;
  earned_on date;
begin
  if actor is null or not coalesce(public.is_staff(),false) then
    raise exception 'リードは営業・管理者のみ操作できます' using errcode='42501';
  end if;
  if p_request_id is null or jsonb_typeof(p_input) is distinct from 'object'
     or pg_column_size(p_input)>24000 or cmd is null then raise exception '保存要求を確認してください'; end if;
  -- All data fields are non-empty strings; missing optional values are absent.
  if exists(select 1 from jsonb_each(p_input) x where jsonb_typeof(x.value)<>'string'
      or length(x.value#>>'{}') not between 1 and 1000
      or (x.value#>>'{}') ~ '^[[:space:]　]*$' or btrim(x.value#>>'{}')<>(x.value#>>'{}')) then
    raise exception '入力の形式を確認してください';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('sales_lead:' || p_request_id::text,0));
  select * into ev from public.sales_lead_events where request_id=p_request_id;
  if found then
    if ev.actor_id is distinct from actor or ev.request is distinct from p_input then
      raise exception '保存要求の担当者または内容が変わっています。履歴を確認してください';
    end if;
    return jsonb_build_object('lead_id',ev.lead_id,'version',ev.version,'deal_id',ev.deal_id);
  end if;

  allowed := case
    when cmd in ('open','profile') then array['company_name','title','brand','contact_name','industry','challenge','potential_yen','acquisition_yen','source','partner','introduced_on']
    when cmd in ('start','follow','reopen') then array['owner_id','next_action','due_on','note']
    when cmd in ('lose','retire') then array['note']
    when cmd='terms' then array['coverage','starts_on','ends_on','rate','tax_basis','freight_basis','exclusions','earned_when','cancelled_when','payment_terms','evidence']
    when cmd='project' then array['client_id','channel','deal_name','desired_delivery_date','contact_id','brand_id']
    when cmd='link' then array['client_id','channel','deal_id']
    when cmd='channel' then array['deal_id','channel','note']
    when cmd in ('candidate','cancel_candidate') then array['deal_id','revision','note']
    else null end;
  if allowed is null then raise exception '操作を選び直してください'; end if;
  allowed := allowed || case when cmd='open' then array['client_id','owner_id','next_action','due_on']
                              else array['lead_id','version'] end;
  if (p_input - allowed - 'action') <> '{}'::jsonb then raise exception '未対応の項目があります'; end if;

  if cmd <> 'open' then
    select * into l from public.sales_leads where id=(p_input->>'lead_id')::uuid for update;
    if not found then raise exception 'リードが見つかりません'; end if;
    if l.version::text is distinct from p_input->>'version' then
      raise exception '別の変更が保存されています。最新の履歴を確認してください';
    end if;
    if l.lost_reason is not null and cmd not in ('reopen','retire','cancel_candidate') then
      raise exception '失注したリードです。再開を記録してください';
    end if;
    l.version := l.version+1;
  end if;

  note_text := p_input->>'note';
  if cmd in ('start','follow','lose','reopen','retire','candidate','cancel_candidate','channel') and note_text is null then
    raise exception '理由・対応内容を入力してください';
  end if;
  if cmd in ('open','start','follow','reopen') then
    owner := (p_input->>'owner_id')::uuid;
    perform 1 from public.profiles where id=owner and role::text in ('admin','sales') for share;
    if not found then raise exception '社内の担当者を選び直してください'; end if;
    followup := p_input->>'next_action';
    due := (p_input->>'due_on')::date;
    if followup is null or due is null then raise exception '次にすることと期限が必要です'; end if;
  end if;
  if exists(select 1 from jsonb_each_text(p_input) x
    where x.key=any(array['due_on','introduced_on','starts_on','ends_on','desired_delivery_date'])
    and (x.value !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or to_char(x.value::date,'YYYY-MM-DD')<>x.value)) then
    raise exception '日付を確認してください';
  end if;

  if cmd in ('open','profile') then
    if coalesce(p_input->>'potential_yen','0') !~ '^(0|[1-9][0-9]{0,11})$'
       or coalesce(p_input->>'acquisition_yen','0') !~ '^(0|[1-9][0-9]{0,11})$' then
      raise exception '金額は12桁以内の円単位で入力してください';
    end if;
    incoming.company_name := p_input->>'company_name';
    incoming.title := p_input->>'title';
    incoming.brand := p_input->>'brand';
    incoming.contact_name := p_input->>'contact_name';
    incoming.industry := p_input->>'industry';
    incoming.challenge := p_input->>'challenge';
    incoming.potential_sen := (p_input->>'potential_yen')::bigint * 100;
    incoming.acquisition_sen := (p_input->>'acquisition_yen')::bigint * 100;
    incoming.source := p_input->>'source';
    incoming.partner := p_input->>'partner';
    incoming.introduced_on := (p_input->>'introduced_on')::date;
    if incoming.introduced_on>today then raise exception '紹介日に未来の日付は指定できません'; end if;
    if incoming.company_name is null or incoming.title is null or incoming.source is null then
      raise exception '会社名・相談名・流入元が必要です';
    end if;
    client := case when cmd='open' then (p_input->>'client_id')::uuid else l.client_id end;
    if client is not null then
      select c.company_name into company from public.clients c where c.id=client for share;
      if not found or (cmd='open' and public.sales_lead_key_v1(company)<>public.sales_lead_key_v1(incoming.company_name))
        or (cmd='profile' and l.company_name is distinct from incoming.company_name) then
        raise exception '会社名と登録済み取引先の対応を確認してください';
      end if;
    end if;
    if cmd='open' then
      insert into public.sales_leads
        (company_name,client_id,title,brand,contact_name,industry,challenge,potential_sen,acquisition_sen,
         source,partner,introduced_on,owner_id,next_action,due_on,created_by)
      values (incoming.company_name,client,incoming.title,incoming.brand,incoming.contact_name,
              incoming.industry,incoming.challenge,incoming.potential_sen,incoming.acquisition_sen,incoming.source,
              incoming.partner,incoming.introduced_on,owner,followup,due,actor)
      returning * into l;
    else
      if (l.source,l.partner,l.introduced_on) is distinct from (incoming.source,incoming.partner,incoming.introduced_on)
         and (l.last_term>0 or exists(select 1 from public.sales_lead_deals x where x.lead_id=l.id)) then
        raise exception '案件・報酬条件の登録後は紹介元を変更できません。履歴を確認してください';
      end if;
      update public.sales_leads set
        company_name=incoming.company_name,title=incoming.title,brand=incoming.brand,contact_name=incoming.contact_name,
        industry=incoming.industry,challenge=incoming.challenge,potential_sen=incoming.potential_sen,
        acquisition_sen=incoming.acquisition_sen,source=incoming.source,partner=incoming.partner,introduced_on=incoming.introduced_on
      where id=l.id;
    end if;
  elsif cmd in ('start','follow','reopen') then
    if cmd='start' and l.qualified_at is not null then raise exception '既に商談が始まっています'; end if;
    if cmd='reopen' and l.lost_reason is null then raise exception '失注したリードだけ再開できます'; end if;
    if cmd='start' then l.qualified_at:=clock_timestamp(); end if;
    l.owner_id:=owner;
    l.next_action:=followup;
    l.due_on:=due;
    l.lost_reason:=null;
  elsif cmd='lose' then
    perform 1 from public.deals d0 join public.sales_lead_deals x on x.deal_id=d0.id
     where x.lead_id=l.id order by d0.id for update of d0;
    if exists(select 1 from public.sales_lead_deals x join public.deals d0 on d0.id=x.deal_id
              where x.lead_id=l.id and (d0.client_id is distinct from l.client_id
                or exists(select 1 from public.order_agreements a where a.deal_id=x.deal_id and a.status in ('sent','agreed')))) then
      raise exception '請求・契約または取引先を案件で確認してください。失注として記録できません';
    end if;
    if exists(select from public.sales_lead_deals x where x.lead_id=l.id and x.term_revision is not null) then
      raise exception '案件に報酬候補が残っています。先に候補を取り消してから失注を記録してください';
    end if;
    l.lost_reason:=note_text;
    l.next_action:=null;
    l.due_on:=null;
  elsif cmd in ('project','link') then
    if l.qualified_at is null then raise exception '先に商談内容を記録してください'; end if;
    client:=(p_input->>'client_id')::uuid;
    select c.company_name into company from public.clients c where c.id=client for share;
    if not found or (l.client_id is not null and l.client_id<>client)
       or (l.client_id is null and public.sales_lead_key_v1(company)<>public.sales_lead_key_v1(l.company_name)) then
      raise exception 'リードと同じ会社の取引先を選んでください';
    end if;
    if cmd='project' then
      if coalesce(length(p_input->>'deal_name'),0) not between 1 and 160 then raise exception '案件名を確認してください'; end if;
      -- The outer event lock owns retry semantics. A fresh internal ID cannot reuse a pre-existing wizard result.
      perform 1 from public.profiles where id=l.owner_id and role::text in ('sales','admin') for share;
      if not found then raise exception '社内担当を変更してから案件を作成してください'; end if;
      project:=public.create_project_v1(gen_random_uuid(),jsonb_build_object(
        'client_id',client,'sales_user_id',l.owner_id,'deal_name',p_input->>'deal_name',
        'contact_id',p_input->>'contact_id','brand_id',p_input->>'brand_id',
        'desired_delivery_date',p_input->>'desired_delivery_date'));
      if (project->>'success') is distinct from 'true' then raise exception '案件を作成できませんでした'; end if;
      linked:=(project->>'dealId')::uuid;
    else
      linked:=(p_input->>'deal_id')::uuid;
    end if;
    select * into d from public.deals where id=linked for update;
    if not found or d.client_id is distinct from client or d.archived_at is not null then
      raise exception '同じ会社で進行中の案件を選んでください';
    end if;
    if exists(select 1 from public.sales_lead_deals x where x.deal_id=linked) then
      raise exception 'この案件には紹介記録があります。二重に登録できません';
    end if;
    insert into public.sales_lead_deals (lead_id, deal_id, channel, linked_by)
    values(l.id,linked,p_input->>'channel',actor);
    l.client_id:=client;
    l.next_action:=null;
    l.due_on:=null;
  elsif cmd='terms' then
    if l.partner is null then raise exception '紹介元を先に記録してください'; end if;
    if coalesce(p_input->>'rate','') !~ '^(0|[1-9][0-9]{0,2})(\.[0-9]{1,2})?$'
       or (p_input->>'rate')::numeric > 100 then raise exception '報酬率は0〜100%%の範囲で小数2桁までです'; end if;
    l.last_term:=l.last_term+1;
    l.retired:=false;
    term_no:=l.last_term;
    insert into public.sales_referral_terms
      (lead_id,revision,partner,coverage,starts_on,ends_on,rate_bps,tax_basis,freight_basis,
       exclusions,earned_when,cancelled_when,payment_terms,evidence,created_by)
    values(l.id,term_no,l.partner,p_input->>'coverage',(p_input->>'starts_on')::date,(p_input->>'ends_on')::date,
          ((p_input->>'rate')::numeric*100)::integer,p_input->>'tax_basis',p_input->>'freight_basis',
           p_input->>'exclusions',p_input->>'earned_when',p_input->>'cancelled_when',p_input->>'payment_terms',
           p_input->>'evidence',actor);
  elsif cmd='retire' then
    if l.last_term=0 or l.retired then raise exception '停止できる紹介条件がありません'; end if;
    l.retired:=true;
    term_no:=l.last_term;
  elsif cmd in ('channel','candidate','cancel_candidate') then
    linked:=(p_input->>'deal_id')::uuid;
    -- Distinct leads for the same client can race on first-order eligibility.
    perform pg_advisory_xact_lock(hashtextextended('sales_referral:' || l.client_id::text,0));
    select * into ld from public.sales_lead_deals x where x.lead_id=l.id and x.deal_id=linked for update;
    if not found then raise exception 'このリードの案件を確認してください'; end if;
    select * into d from public.deals where id=linked for update;
    -- A correction can release only an existing binding. Never return the
    -- reassigned customer's details, create a new candidate or change a channel.
    if not found or (cmd<>'cancel_candidate' and d.client_id is distinct from l.client_id)
    then raise exception '案件の取引先が変わっています'; end if;
    if cmd='channel' then
      if d.archived_at is not null or ld.channel=p_input->>'channel' then raise exception '変更する受注経路を確認してください'; end if;
      update public.sales_lead_deals set channel=p_input->>'channel' where deal_id=linked;
    elsif cmd='cancel_candidate' then
      if ld.term_revision is null or ld.term_revision::text is distinct from p_input->>'revision' then
        raise exception '取消対象の版が変わっています';
      end if;
      term_no:=ld.term_revision;
      update public.sales_lead_deals set term_revision=null where deal_id=linked;
    else
      if d.archived_at is not null or ld.term_revision is not null or l.retired or l.last_term=0
         or l.last_term::text is distinct from p_input->>'revision' then
        raise exception '既存の報酬候補と有効な条件の版を確認してください';
      end if;
      select * into terms from public.sales_referral_terms x where x.lead_id=l.id and x.revision=l.last_term;
      if not found then raise exception '対象の紹介条件が見つかりません'; end if;
      select (a.agreed_at at time zone 'Asia/Tokyo')::date into earned_on from public.order_agreements a
       where a.deal_id=linked and a.status='agreed';
      if found and earned_on is null then raise exception '契約日を確認してから候補に指定してください'; end if;
      -- Before agreement the check is provisional. Settlement and final eligibility remain manual.
      if coalesce(earned_on,today) not between terms.starts_on and terms.ends_on then
        raise exception '受注日または候補登録日が適用期間外です';
      end if;
      if terms.coverage='first' and (
        exists(select 1 from public.sales_lead_deals x join public.sales_leads y on y.id=x.lead_id
               where y.client_id=l.client_id and x.deal_id<>linked and x.term_revision is not null)
        or exists(select 1 from public.order_agreements a join public.deals d0 on d0.id=a.deal_id
                  where d0.client_id=l.client_id and a.deal_id<>linked and a.status='agreed'
                    and (earned_on is null or a.agreed_at is null or (a.agreed_at at time zone 'Asia/Tokyo')::date<=earned_on))) then
        raise exception '同じ取引先の受注・紹介記録があります。初回限定の候補にはできません';
      end if;
      term_no:=terms.revision;
      update public.sales_lead_deals set term_revision=term_no where deal_id=linked;
    end if;
  end if;

  if cmd <> 'open' then
    update public.sales_leads set version=l.version, owner_id=l.owner_id, client_id=l.client_id,
      next_action=l.next_action,due_on=l.due_on,qualified_at=l.qualified_at,lost_reason=l.lost_reason,
      last_term=l.last_term,retired=l.retired,updated_at=clock_timestamp() where id=l.id;
  end if;
  -- Unknown vs registered: an exact match needs review. Different verified client IDs
  -- can legitimately have the same company and project names.
  if cmd in ('open','profile','reopen','project','link') then
    select * into l from public.sales_leads where id=l.id;
    perform pg_advisory_xact_lock(hashtextextended('sales_lead_org:' || public.sales_lead_key_v1(l.company_name),0));
    if exists(select 1 from public.sales_leads x where x.id<>l.id and x.lost_reason is null
        and (l.client_id is null or x.client_id is null)
        and public.sales_lead_key_v1(x.company_name)=public.sales_lead_key_v1(l.company_name)
        and public.sales_lead_key_v1(x.title)=public.sales_lead_key_v1(l.title)
        and public.sales_lead_key_v1(coalesce(x.brand,''))=public.sales_lead_key_v1(coalesce(l.brand,''))) then
      raise exception '同じ会社名・ブランド・相談名の記録があります。先に取引先を照合してください';
    end if;
  end if;
  insert into public.sales_lead_events(request_id,lead_id,version,action,actor_id,owner_id,note,deal_id,term_revision,request,next_action,due_on,channel)
  values(p_request_id,l.id,l.version,cmd,actor,l.owner_id,note_text,linked,term_no,p_input,followup,due,p_input->>'channel');
  return jsonb_build_object('lead_id',l.id,'version',l.version,'deal_id',linked);
end $$;
revoke all on function public.save_sales_lead_v1(uuid,jsonb) from public, anon;
grant execute on function public.save_sales_lead_v1(uuid,jsonb) to authenticated;
