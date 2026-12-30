-- Internal measurements, not another invoice/payment or mail ledger.
-- The original event, owner and correction history remain available.
create schema bao_operations;
revoke all on schema bao_operations from public,anon,authenticated;

create table bao_operations.entries (
  id uuid primary key,
  revision integer not null check (revision>0),
  deal_id uuid not null references public.deals(id),
  actor uuid not null references public.profiles(id),
  kind text not null check (kind in ('work','reconcile','reply')),
  replaces uuid unique references bao_operations.entries(id),
  incoming_id uuid,
  observed_on date not null,
  minutes integer check(minutes between 0 and 1440),
  evidence text not null check(char_length(evidence) between 1 and 500),
  payload jsonb not null,
  recorded_at timestamptz not null default clock_timestamp(),
  unique(deal_id,revision),
  check ((kind='work')=(minutes is not null)),
  check ((kind='reply')=(incoming_id is not null))
);
alter table bao_operations.entries enable row level security;
revoke all on bao_operations.entries from public,anon,authenticated;
create index operation_day on bao_operations.entries(kind,observed_on,actor);
create index operation_replies on bao_operations.entries(incoming_id,revision desc) where incoming_id is not null;
create index operation_case_reconciliation on bao_operations.entries(deal_id,revision desc) where kind='reconcile';
create index phase1_incoming_chronology on public.deal_communications(occurred_at,id)
  where author_role in ('client','factory') and channel<>'memo';
create function bao_operations.immutable() returns trigger language plpgsql set search_path='' as $$
begin raise exception '業務記録は削除せず、根拠を添えて修正してください'; end $$;
create trigger keep_history before update or delete on bao_operations.entries for each row execute function bao_operations.immutable();

-- Use the content and event time, not is_read. A later edit invalidates the
-- match. Never infer an email response from proximity, author or read state.
create function bao_operations.stamp(r public.deal_communications) returns text
language sql stable set search_path='' as $$
  select encode(sha256(convert_to(jsonb_build_array(r.id,r.deal_id,r.channel,r.author_role,r.author_user_id,
    r.subject,r.body,extract(epoch from r.occurred_at))::text,'UTF8')),'hex')
$$;
create function bao_operations.assessment(i public.deal_communications) returns jsonb
language sql stable set search_path='' as $$
  select case
    when e.payload->>'incomingVersion' is distinct from bao_operations.stamp(i) then jsonb_build_object('state','changed')
    when e.payload->>'state'='unneeded' then jsonb_build_object('state','unneeded')
    when e.payload->>'state'='pending' then jsonb_build_object('state','pending')
    when o.id is null or e.payload->>'outgoingVersion' is distinct from bao_operations.stamp(o)
      then jsonb_build_object('state','changed')
    else jsonb_build_object('state','matched','replyAt',o.occurred_at,'replyId',o.id)
    end
  from bao_operations.entries e
    left join public.deal_communications o on o.id=(e.payload->>'outgoing')::uuid and o.deal_id=i.deal_id
  where e.incoming_id=i.id and e.deal_id=i.deal_id and e.kind='reply' order by e.revision desc limit 1
$$;

create function public.phase1_record_operation(p_deal uuid,p_request uuid,p_revision integer,p_entry jsonb)
returns integer language plpgsql security definer set search_path='' as $$
declare
  me uuid:=auth.uid(); op text:=p_entry->>'kind'; day date;
  today date:=(statement_timestamp() at time zone 'Asia/Tokyo')::date;
  d public.deals; e bao_operations.entries; prior bao_operations.entries;
  inbound public.deal_communications; outbound public.deal_communications;
  head integer; minutes_spent integer; proof text:=btrim(p_entry->>'evidence');
  key text; allowed text[]:=array['kind','evidence']; other_spent bigint;
begin
  if me is null or not coalesce(public.is_staff(),false) then raise exception '業務記録は営業・管理者のみ利用できます'; end if;
  if p_request is null or p_revision is null or p_revision<0 or jsonb_typeof(p_entry) is distinct from 'object'
    or pg_column_size(p_entry)>16000 or op is null or op not in ('work','reconcile','reply')
    or coalesce(proof,'')!~'[^[:space:]　]' or length(proof)>500 then raise exception '記録の種類と根拠を確認してください'; end if;
  select * into d from public.deals where id=p_deal for update;
  if not found then raise exception '案件が見つかりません'; end if;
  select * into e from bao_operations.entries where id=p_request;
  if found then
    if (e.deal_id,e.actor,e.revision,e.payload) is not distinct from (p_deal,me,p_revision+1,p_entry) then return e.revision; end if;
    raise exception '記録番号の内容が一致しません。履歴を確認してください';
  end if;
  if d.archived_at is not null then raise exception 'アーカイブ後は業務記録を追加できません'; end if;
  select coalesce(max(revision),0) into head from bao_operations.entries where deal_id=d.id;
  if head<>p_revision then raise exception '業務記録が更新されました。最新の履歴を確認してください'; end if;
  if op='work' then
    allowed:=allowed||array['day','category','minutes','replaces'];
    if coalesce(p_entry->>'day','')!~'^\d{4}-\d{2}-\d{2}$' or coalesce(p_entry->>'minutes','')!~'^(0|[1-9]\d{0,3})$'
      or coalesce(p_entry->>'category','') not in ('regular','quality','documents','funds','schedule','other')
      then raise exception '対応日・作業の区分・分数を入力してください'; end if;
    day:=(p_entry->>'day')::date; minutes_spent:=(p_entry->>'minutes')::integer;
    if day>today or day<(d.created_at at time zone 'Asia/Tokyo')::date or minutes_spent>1440 then
      raise exception '案件作成から本日までの作業時間を入力してください'; end if;
    if p_entry->>'replaces' is not null then
      select * into prior from bao_operations.entries r where r.id=(p_entry->>'replaces')::uuid
        and r.deal_id=d.id and r.actor=me and r.kind='work' and r.minutes>0
        and not exists(select 1 from bao_operations.entries n where n.replaces=r.id);
      if not found then raise exception '自分が記録した最新の作業を選んでください'; end if;
    elsif minutes_spent=0 then raise exception '作業時間は1分以上で記録してください'; end if;
    -- Serialise this actor's daily total even across two concurrent cases.
    perform pg_advisory_xact_lock(hashtextextended('bao/work/'||me::text,0));
    select coalesce(sum(w.minutes),0) into other_spent from bao_operations.entries w
      where w.actor=me and w.observed_on=day and w.kind='work' and w.id is distinct from prior.id
        and not exists(select 1 from bao_operations.entries n where n.replaces=w.id);
    if other_spent+minutes_spent>1440 then raise exception '同じ日の作業が24時間を超えます。重複を確認してください'; end if;
  elsif op='reconcile' then
    allowed:=allowed||array['standard','complete','estimated','actual','additional','storage'];
    if coalesce(p_entry->>'standard','') not in ('yes','no','unknown') or coalesce(p_entry->>'complete','') not in ('yes','no')
      then raise exception '定型案件の区分と記録の確認状況を選んでください'; end if;
    foreach key in array array['estimated','actual','additional','storage'] loop
      if p_entry->>key is not null and p_entry->>key !~ '^(0|[1-9]\d{0,11})$' then
        raise exception '未確認の費用は空欄にし、確認済みの総額は円単位で入力してください'; end if;
    end loop;
    if (p_entry->>'estimated' is not null or p_entry->>'actual' is not null) and exists(
      select 1 from public.deal_actuals a where a.deal_id=d.id and a.actual_total is not null
    ) then raise exception '旧方式の実費がある案件です。原価と実費は旧記録を確認してください'; end if;
    if (p_entry->>'storage')::bigint>(p_entry->>'additional')::bigint or
      greatest((p_entry->>'additional')::bigint,(p_entry->>'storage')::bigint)>(p_entry->>'actual')::bigint then
      raise exception '保管料は追加費用の内数、追加費用は実費の内数です'; end if;
    if p_entry->>'complete'='yes' and not exists(select 1 from bao_operations.entries w
        where w.kind='work' and w.deal_id=d.id and w.minutes>0 and not exists(select from bao_operations.entries n where n.replaces=w.id))
      then raise exception '作業時間を記録してから確認してください'; end if;
    select * into prior from bao_operations.entries where deal_id=d.id and kind='reconcile' order by revision desc limit 1;
    day:=today;
  else
    allowed:=allowed||array['incoming','incomingVersion','state','outgoing','outgoingVersion'];
    if coalesce(p_entry->>'state','') not in ('matched','unneeded','pending') then raise exception '応答の区分を確認してください'; end if;
    select * into inbound from public.deal_communications where id=(p_entry->>'incoming')::uuid and deal_id=d.id
      and author_role in ('client','factory') and channel<>'memo' and occurred_at<=statement_timestamp() for share;
    if not found or p_entry->>'incomingVersion' is distinct from bao_operations.stamp(inbound) then
      raise exception '受信記録が変わりました。元の内容を確認してください'; end if;
    if p_entry->>'state'='matched' then
      select * into outbound from public.deal_communications where id=(p_entry->>'outgoing')::uuid and deal_id=d.id
        and author_role='staff' and channel<>'memo' and occurred_at between inbound.occurred_at and statement_timestamp() for share;
      if not found or p_entry->>'outgoingVersion' is distinct from bao_operations.stamp(outbound) then
        raise exception '同じ案件の受信後の応答記録を確認してください'; end if;
    elsif p_entry->>'outgoing' is not null or p_entry->>'outgoingVersion' is not null then raise exception '応答記録の選択を解除してください'; end if;
    select * into prior from bao_operations.entries where incoming_id=inbound.id and kind='reply' order by revision desc limit 1;
    day:=(inbound.occurred_at at time zone 'Asia/Tokyo')::date;
  end if;
  if exists(select 1 from jsonb_each(p_entry) v where not (v.key=any(allowed))
      or jsonb_typeof(v.value) not in ('string','null')) then raise exception '業務記録の入力形式を確認してください'; end if;
  insert into bao_operations.entries(id,revision,deal_id,actor,kind,replaces,incoming_id,observed_on,minutes,evidence,payload)
    values(p_request,head+1,d.id,me,op,prior.id,inbound.id,day,minutes_spent,proof,p_entry);
  return head+1;
end $$;

-- Optional evidence for a handoff. Calls come from record_task after the
-- current actor, case and open assignment are locked. No message is sent or
-- marked read. Both the first-response match and the assignment commit or
-- roll back together, including a failure while opening the next assignment.
create function bao_operations.handoff_response(p_deal uuid,p_request uuid,p_opened timestamptz,
  p_party text,p_source jsonb,out evidence text,out answered timestamptz)
language plpgsql set search_path='' as $$
declare
  incoming public.deal_communications; outgoing public.deal_communications;
  revision integer; assessment jsonb;
  fields text[]:=array['confirmed','incoming','incomingVersion'];
  media jsonb:='{"email":"メール","phone":"電話","wechat":"WeChat","meeting":"打合せ","link":"返信ページ"}';
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false)
    or p_party not in ('us','client','factory') or jsonb_typeof(p_source) is distinct from 'object'
    or p_source->'confirmed' is distinct from 'true'::jsonb then raise exception 'HANDOFF_SOURCE'; end if;
  if p_party='us' then fields:=fields||array['revision','outgoing','outgoingVersion']; end if;
  if not (p_source ?& fields) or p_source-fields<>'{}'::jsonb then raise exception 'HANDOFF_SOURCE'; end if;
  select * into incoming from public.deal_communications c where c.id=(p_source->>'incoming')::uuid
    and c.deal_id=p_deal and c.author_role in ('client','factory') and media ? c.channel
    and (p_party='us' or c.author_role=p_party and c.occurred_at>=p_opened)
    and c.occurred_at<=statement_timestamp() and c.body ~ '[^[:space:]　]' for share;
  if not found or p_source->>'incomingVersion' is distinct from bao_operations.stamp(incoming)
    or exists(select from bao_handoffs.dates e where e.deal_id=p_deal and e.new_audience
      and e.recorded_at>=least(incoming.created_at,incoming.occurred_at,p_opened))
    then raise exception 'HANDOFF_SOURCE'; end if;
  evidence:=format('%sの%s %s（%s）',case when incoming.author_role='client' then '顧客' else '工場' end,
    media->>incoming.channel,to_char(incoming.occurred_at at time zone 'Asia/Tokyo','YYYY/MM/DD HH24:MI'),left(incoming.id::text,8));
  answered:=incoming.occurred_at;
  if p_party<>'us' then return; end if;
  select coalesce(max(e.revision),0) into revision from bao_operations.entries e where e.deal_id=p_deal;
  if p_source->'revision' is distinct from to_jsonb(revision) then raise exception 'HANDOFF_SOURCE'; end if;
  select * into outgoing from public.deal_communications c where c.id=(p_source->>'outgoing')::uuid
    and c.deal_id=p_deal and c.author_role='staff' and media ? c.channel and c.channel<>'link'
    and c.occurred_at between greatest(incoming.occurred_at,p_opened) and statement_timestamp()
    and c.body ~ '[^[:space:]　]' for share;
  if not found or p_source->>'outgoingVersion' is distinct from bao_operations.stamp(outgoing)
    then raise exception 'HANDOFF_SOURCE'; end if;
  evidence:=evidence||format(' へのBAOの%s %s（%s・日本時間）',media->>outgoing.channel,
    to_char(outgoing.occurred_at at time zone 'Asia/Tokyo','YYYY/MM/DD HH24:MI'),left(outgoing.id::text,8));
  answered:=outgoing.occurred_at;
  assessment:=bao_operations.assessment(incoming);
  if assessment->>'state'='matched' and assessment->>'replyId'=outgoing.id::text then return; end if;
  if assessment is not null and assessment->>'state' is distinct from 'pending'
    then raise exception 'HANDOFF_SOURCE'; end if;
  perform public.phase1_record_operation(p_deal,p_request,revision,jsonb_build_object(
    'kind','reply','incoming',incoming.id,'incomingVersion',p_source->>'incomingVersion',
    'state','matched','outgoing',outgoing.id,'outgoingVersion',p_source->>'outgoingVersion','evidence',evidence));
end $$;

create function public.phase1_operation_case(p_deal uuid,p_before integer)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  total bigint; final_revision integer; rows jsonb; rec bao_operations.entries;
  head integer; d public.deals;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '業務記録は営業・管理者のみ利用できます'; end if;
  select * into d from public.deals where id=p_deal;
  if not found or p_before<1 then raise exception '案件と履歴を確認してください'; end if;
  select coalesce(max(r.revision),0),max(r.revision) filter (where r.kind='work') into head,final_revision
    from bao_operations.entries r where r.deal_id=d.id;
  select sum(w.minutes) into total from bao_operations.entries w where w.deal_id=d.id and w.kind='work' and w.minutes>0
    and not exists(select from bao_operations.entries n where n.replaces=w.id);
  select * into rec from bao_operations.entries where deal_id=d.id and kind='reconcile' order by revision desc limit 1;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.revision desc),'[]'::jsonb) into rows from (
    select e.id,e.revision,e.observed_on as day,e.recorded_at as at,e.minutes,e.evidence,e.kind,p.display_name as operator,
      e.actor=auth.uid() as own,e.payload-'evidence'-'incomingVersion'-'outgoingVersion' as fields,
      (select n.revision from bao_operations.entries n where n.replaces=e.id) as replaced,
      (select o.revision from bao_operations.entries o where o.id=e.replaces) as prior
    from bao_operations.entries e join public.profiles p on p.id=e.actor
    where e.deal_id=d.id and (p_before is null or e.revision<p_before) order by e.revision desc limit 20
  ) x;
  return jsonb_build_object('revision',head,'history',rows,'minutes',total,'readOnly',d.archived_at is not null,
    'day',(statement_timestamp() at time zone 'Asia/Tokyo')::date,'firstDay',(d.created_at at time zone 'Asia/Tokyo')::date,
    'legacy',exists(select from public.deal_actuals a where a.deal_id=d.id and a.actual_total is not null),
    'costs',rec.payload,'complete',coalesce(rec.payload->>'complete'='yes' and rec.revision>final_revision,false));
end $$;
-- Return the new ledger while the per-deal lock is still held. A replay of
-- a previous save returns its original receipt and the *current* ledger.
-- Keep the integer-returning entry point used by handoffs and old clients.
create function public.phase1_save_operation(p_deal uuid,p_request uuid,p_revision integer,p_entry jsonb)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare saved integer; ledger jsonb;
begin
  saved:=public.phase1_record_operation(p_deal,p_request,p_revision,p_entry);
  ledger:=public.phase1_operation_case(p_deal,null);
  if saved is distinct from p_revision+1 or coalesce((ledger->>'revision')::integer,-1)<saved then
    raise exception '作業記録と履歴が一致しないため保存を取り消しました。履歴を確認してください。';
  end if;
  return jsonb_build_object('saved',saved,'ledger',ledger);
end $$;
revoke all on function public.phase1_save_operation(uuid,uuid,integer,jsonb) from public,anon,authenticated;
grant execute on function public.phase1_save_operation(uuid,uuid,integer,jsonb) to authenticated;
create function public.phase1_operation_messages(p_deal uuid)
returns table(id uuid,party text,medium text,happened timestamptz,excerpt text,stamp text,assessment jsonb)
language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '業務記録は営業・管理者のみ利用できます'; end if;
  return query select m.id,m.author_role::text,m.channel::text,m.occurred_at,left(m.body,180),bao_operations.stamp(m),
    case when m.author_role<>'staff' then coalesce(bao_operations.assessment(m),jsonb_build_object('state','open')) end
    from public.deal_communications m where m.deal_id=p_deal and m.channel<>'memo'
      and m.author_role in ('client','factory','staff') and m.occurred_at<=statement_timestamp();
end $$;

-- Reporting windows are Japanese business dates. A waiting handoff is never
-- counted as work time. The report is a single snapshot and intentionally
-- excludes contact details, message bodies, evidence text and prices paid by a customer.
create function public.phase1_operations_report(p_from date,p_through date)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  left_at timestamptz; right_at timestamptz; as_of timestamptz:=statement_timestamp();
  today date:=(statement_timestamp() at time zone 'Asia/Tokyo')::date;
  work jsonb; handovers jsonb; communications jsonb; leads jsonb; delivery jsonb; reconciliation jsonb;
  capacity jsonb; freight jsonb; missing_sources integer; forecast jsonb;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '運用実績は営業・管理者のみ利用できます'; end if;
  if p_from is null or p_through is null or p_from>p_through or p_through>today or p_through-p_from>92 then
    raise exception '本日までの93日以内で集計期間を選んでください'; end if;
  left_at:=p_from::timestamp at time zone 'Asia/Tokyo';
  right_at:=least(as_of,(p_through+1)::timestamp at time zone 'Asia/Tokyo');
  select coalesce(jsonb_agg(to_jsonb(v) order by v.active desc,v.owner),'[]'::jsonb) into capacity from (
    select d.sales_user_id::text as id,p.display_name as owner,count(*) as active from public.deals d
      left join public.profiles p on p.id=d.sales_user_id where d.archived_at is null and d.simple_status::text is distinct from 'delivered'
      group by d.sales_user_id,p.display_name
  ) v;
  select coalesce(jsonb_agg(to_jsonb(w) order by w.day desc,w.operator),'[]'::jsonb) into work from (
    select e.observed_on as day,e.actor::text,p.display_name as operator,count(*) as actions,count(distinct e.deal_id) as cases,
      sum(e.minutes) as minutes,count(*) filter(where e.payload->>'category'<>'regular') as exceptions
      from bao_operations.entries e join public.profiles p on p.id=e.actor
      where e.kind='work' and e.observed_on between p_from and p_through and e.minutes>0
        and not exists(select from bao_operations.entries n where n.replaces=e.id)
      group by e.observed_on,e.actor,p.display_name
  ) w;
  select coalesce(jsonb_agg(to_jsonb(a) order by a.party),'[]'::jsonb) into handovers from (
    select t.party,count(*) as started,count(*) filter(where t.closed_at is null or t.closed_at>right_at) as pending,
      count(*) filter(where t.importance='critical') as critical,
      count(*) filter(where t.due_at<least(coalesce(t.closed_at,right_at),right_at)) as overdue,
      sum(extract(epoch from (least(coalesce(t.closed_at,right_at),right_at)-t.opened_at)))::bigint as seconds
      from bao_handoffs.tasks t where t.opened_at>=left_at and t.opened_at<right_at group by t.party
  ) a;
  -- No guessed reply and no email body. The reviewer chooses a verified
  -- calendar for this report. Unmatched records are identified explicitly.
  select coalesce(jsonb_agg(jsonb_build_object('id',m.id,'deal',m.deal_id,'code',d.deal_code,
      'archived',d.archived_at is not null,'party',m.author_role,'at',m.occurred_at,
      'review',coalesce(bao_operations.assessment(m),jsonb_build_object('state','open'))) order by m.occurred_at,m.id),'[]'::jsonb)
    into communications from (
      select c.* from public.deal_communications c where c.author_role in ('client','factory') and c.channel<>'memo'
        and c.occurred_at>=left_at and c.occurred_at<right_at order by c.occurred_at,c.id limit 5001
    ) m join public.deals d on d.id=m.deal_id;
  if jsonb_array_length(communications)>5000 then raise exception '受信記録が5,000件を超えます。期間を短くしてください'; end if;
  select count(distinct e.incoming_id) into missing_sources from bao_operations.entries e
    where e.kind='reply' and e.observed_on between p_from and p_through
      and not exists(select from public.deal_communications m where m.id=e.incoming_id and m.deal_id=e.deal_id
        and m.channel<>'memo' and m.author_role in ('client','factory'));
  select jsonb_build_object('total',count(*),'unknown',count(*) filter(where l.source='unknown'),
    'referrals',count(*) filter(where l.source in ('referral','agency'))) into leads
    from public.sales_leads l where l.created_at>=left_at and l.created_at<right_at;

  -- Compare the original and latest *agreed* delivery dates separately.
  -- Outstanding promises are counted as late once their local day has ended;
  -- neither desired dates nor forecasts are counted as promises.
  with dates as materialized (
    select d.id,d.client_id,(bao_handoffs.arrival(d.id,d.client_id)->>'actualOn')::date as arrived
    from public.deals d where d.created_at<right_at and (
      exists(select from bao_handoffs.dates a where a.deal_id=d.id and a.kind='accept' and a.client_id=d.client_id)
      or exists(select from public.deal_receipts r where r.deal_id=d.id and r.arrived_on between p_from and p_through)
      or exists(select from public.shipment_plans s join public.shipment_customer_receipts r on s.id=r.plan_id
        where s.deal_id=d.id and s.client_id=d.client_id and r.received_on between p_from and p_through)
    )
  ), basis as (
    select d.id,d.client_id,d.arrived,max(a.seq) as accepted_seq,
      (array_agg(a.day order by a.seq))[1] as first_day,
      (array_agg(a.day order by a.seq desc))[1] as recent_day,
      count(distinct a.day)>1 as changed
      from dates d left join bao_handoffs.dates a on a.deal_id=d.id and a.client_id=d.client_id
        and a.kind='accept' and a.recorded_at<right_at
        and (d.arrived is null or (a.recorded_at at time zone 'Asia/Tokyo')::date<=d.arrived)
      group by d.id,d.client_id,d.arrived
  ), cohort as materialized (
    select *, (first_day between p_from and p_through) as first_due, (recent_day between p_from and p_through) as recent_due,
      (arrived between p_from and p_through) as finished from basis
  ), outcomes as (
    -- Arrival is day precision. Never use a correction from the day of
    -- receipt (or later) to improve a historical forecast. Only a forecast
    -- published *after* the final agreement can warn of breaking that promise.
    select c.arrived,f.eta,f.earliest,c.arrived>c.recent_day as missed,c.recent_day-f.warned as lead_days
    from cohort c cross join lateral (
      select (array_agg(e.day order by e.seq desc))[1] as eta,
        (array_agg(coalesce(e.starts_on,e.day) order by e.seq desc))[1] as earliest,
        min((e.recorded_at at time zone 'Asia/Tokyo')::date)
          filter(where e.seq>c.accepted_seq and e.day>c.recent_day) as warned
      from bao_handoffs.dates e
      where e.deal_id=c.id and e.client_id=c.client_id and e.kind='forecast'
        and e.recorded_at < (c.arrived::timestamp at time zone 'Asia/Tokyo')
        and e.seq>coalesce((select max(boundary.seq) from bao_handoffs.dates boundary
          where boundary.deal_id=c.id and boundary.new_audience),0)
    ) f where c.finished
  )
  select jsonb_build_object(
    'arrived',count(*) filter(where finished),'withoutPromise',count(*) filter(where finished and first_day is null),
    'changed',count(*) filter(where (recent_due or first_due) and changed),
    'original',jsonb_build_object('due',count(*) filter(where first_due),
      'pending',count(*) filter(where first_due and first_day=today and arrived is null),
      'onTime',count(*) filter(where first_due and arrived<=first_day)),
    'latest',jsonb_build_object('due',count(*) filter(where recent_due),
      'pending',count(*) filter(where recent_due and recent_day=today and arrived is null),
      'onTime',count(*) filter(where recent_due and arrived<=recent_day)))
    ,(select jsonb_build_object(
        'measured',count(eta),'within',count(*) filter(where arrived between earliest and eta),
        'absoluteDays',sum(abs(arrived-eta)),'late',count(*) filter(where missed),
        'early',count(*) filter(where missed and lead_days>0),
        'leadDays',sum(lead_days) filter(where missed and lead_days>0),
        'sameDay',count(*) filter(where missed and lead_days=0),
        'after',count(*) filter(where missed and lead_days<0))
      from outcomes)
    into delivery,forecast from cohort;

  -- Latest verified values for each received deal in this period. Finance and
  -- inventory records are not modified. A new work entry invalidates the
  -- previous "work complete" until the operator checks it again.
  with received as materialized (
    select d.id from public.deals d where d.created_at<right_at and (
      exists(select from public.deal_receipts r where r.deal_id=d.id and r.arrived_on between p_from and p_through)
      or exists(select from public.shipment_plans s join public.shipment_customer_receipts r on s.id=r.plan_id
         where s.deal_id=d.id and s.client_id=d.client_id and r.received_on between p_from and p_through))
      and (bao_handoffs.arrival(d.id,d.client_id)->>'actualOn')::date between p_from and p_through
  ), each_deal as (
    select d.id,r.payload->>'standard' as standard,
      r.payload->>'complete'='yes' and r.revision>worklog.last_work as complete,
      worklog.minutes, a.actual_total is not null as old_amount,
      (r.payload->>'estimated')::numeric as estimated,(r.payload->>'actual')::numeric as actual,
      (r.payload->>'additional')::numeric as additional,(r.payload->>'storage')::numeric as storage
    from received d left join public.deal_actuals a on a.deal_id=d.id
      left join lateral (select e.revision,e.payload from bao_operations.entries e
        where e.deal_id=d.id and e.kind='reconcile' order by e.revision desc limit 1) r on true
      left join lateral (select max(w.revision) as last_work,
        sum(w.minutes) filter(where w.minutes>0 and not exists(select from bao_operations.entries n where n.replaces=w.id)) as minutes
        from bao_operations.entries w where w.deal_id=d.id and w.kind='work') worklog on true
  )
  select jsonb_build_object('received',count(*),'standard',count(*) filter(where standard='yes'),
    'unclassified',count(*) filter(where standard='unknown' or standard is null),
    'complete',count(*) filter(where standard='yes' and complete),
    'withinTarget',count(*) filter(where standard='yes' and complete and minutes<=30),
    'standardMinutes',sum(minutes) filter(where standard='yes' and complete),
    'verifiedCosts',count(*) filter(where estimated is not null and actual is not null and not old_amount),
    'difference',sum(actual-estimated) filter(where not old_amount)::text,
    'absoluteError',sum(abs(actual-estimated)) filter(where not old_amount)::text,
    'legacy',count(*) filter(where old_amount),
    'storage',sum(storage)::text,'storageCount',count(storage),'extras',sum(additional)::text,'extrasCount',count(additional))
    into reconciliation from each_deal;

  -- All new purchase order lines, not all proposed alternatives. Historic
  -- unknown rates and invoices without a verified USD basis stay unknown.
  with orders as (
    select o.id,o.source_quote_id,q.id as quote_id, f.classification, f.offer_id from public.factory_purchase_orders o
      left join public.deal_quotes q on q.id=o.source_quote_id and q.deal_id=o.deal_id
      left join lateral (
        select l.classification,l.offer_id from bao_freight.offer_lines l
          join public.price_offers p on p.id=l.offer_id and p.deal_id=o.deal_id and p.status='approved'
          where l.deal_id=o.deal_id and l.quote_id=o.source_quote_id and p.choices ? l.quote_id::text
            and p.created_at<=o.created_at order by p.round desc limit 1
        ) f on true
      where o.status='ordered' and o.created_at>=left_at and o.created_at<right_at
  )
  select jsonb_build_object('orders',count(*),'contract',count(*) filter(where a.classification='contract'),
    'unknown',count(*) filter(where a.classification is null or a.classification='unconfirmed'),
    'compared',count(r.delta),'varianceUsd',sum(r.delta)::text)
    into freight from orders a left join lateral (
      select (z.facts->>'variance_usd')::numeric as delta from bao_freight.records z
        where z.kind='actual' and z.quote_id=a.quote_id and z.expected->>'offer'=a.offer_id::text order by revision desc limit 1
    ) r on true;
  return jsonb_build_object('from',p_from,'through',p_through,'asOf',as_of,'periodEnd',right_at,
    'missingSources',missing_sources,'work',work,'capacity',capacity,'transfers',handovers,'incoming',communications,
    'sales',leads,'delivery',delivery,'forecast',forecast,'costs',reconciliation,'freight',freight);
end $$;
revoke all on all functions in schema bao_operations from public,anon,authenticated;
revoke all on function public.phase1_record_operation(uuid,uuid,integer,jsonb),public.phase1_operation_case(uuid,integer),
  public.phase1_operation_messages(uuid),public.phase1_operations_report(date,date) from public,anon,authenticated;
grant execute on function public.phase1_record_operation(uuid,uuid,integer,jsonb),public.phase1_operation_case(uuid,integer),
  public.phase1_operation_messages(uuid),public.phase1_operations_report(date,date) to authenticated;
