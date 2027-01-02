-- Internal acquisition evidence, append-only. Existing customer, lead and contact
-- records remain authoritative. No invitation, sending or new partner privileges.
create schema bao_evidence;
revoke all on schema bao_evidence from public,anon,authenticated;
create table bao_evidence.entries (
  ordinal bigint generated always as identity,
  lead_id uuid not null references public.sales_leads(id),
  revision integer not null check (revision>0),
  lead_version integer not null,
  client_id uuid,
  actor_id uuid not null references public.profiles(id),
  recorded_at timestamptz not null default clock_timestamp(),
  request_id uuid unique not null,
  data jsonb not null,
  stopped boolean not null,
  contact_keys text[] not null,
  primary key(lead_id,revision)
);
alter table bao_evidence.entries enable row level security;
revoke all on bao_evidence.entries from public,anon,authenticated;
revoke all on all sequences in schema bao_evidence from public,anon,authenticated;
create index evidence_stopped_company on bao_evidence.entries(client_id,lead_id) where stopped;
create index evidence_stopped_contacts on bao_evidence.entries using gin(contact_keys) where stopped;

-- Match a repeated address or telephone only for suppression. Never copy
-- permission to a different contact or company. Keep the keys private.
create function bao_evidence.contact_keys(c public.client_contacts) returns text[]
  language sql immutable set search_path='' as $$
  select array_remove(array[
    encode(sha256(convert_to('email:'||nullif(lower(btrim(c.email)),''),'UTF8')),'hex'),
    encode(sha256(convert_to('tel:'||nullif(regexp_replace(c.phone,'[^0-9]','','g'),''),'UTF8')),'hex')
  ],null)
$$;
create function bao_evidence.contact_tag(c public.client_contacts) returns text
  language sql stable set search_path='' as $$
  select encode(sha256(convert_to(jsonb_build_array(c.id,c.client_id,c.name,bao_evidence.contact_keys(c))::text,'UTF8')),'hex')
$$;
create function bao_evidence.require_lead(lid uuid,cid uuid) returns public.sales_leads
  language plpgsql stable security definer set search_path='' as $$
declare l public.sales_leads;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then
    raise exception '営業・管理者のみ利用できます' using errcode='42501'; end if;
  select * into l from public.sales_leads where id=lid and client_id is not distinct from cid;
  if not found then raise exception 'リードと取引先を確認し、画面を読み直してください'; end if;
  return l;
end $$;

-- A decision is specific to this lead, client and registered recipient.
-- Check it at time of use. An old grant cannot revive when a hold is lifted.
create function public.phase1_lead_growth(p_lead_id uuid,p_client_id uuid,p_contact_id uuid) returns text
  language plpgsql stable security definer set search_path='' as $$
declare l public.sales_leads; e bao_evidence.entries; c public.client_contacts; keys text[]:='{}';
  held boolean; last_stop bigint;
begin
  l:=bao_evidence.require_lead(p_lead_id,p_client_id);
  select * into e from bao_evidence.entries where lead_id=l.id order by revision desc limit 1;
  if p_contact_id is not null then
    select * into c from public.client_contacts where id=p_contact_id and client_id=l.client_id;
    if found then keys:=bao_evidence.contact_keys(c); end if;
  end if;
  -- Keep holds on unbound leads when the original lead is linked later.
  select bool_or(following.ordinal is null),max(following.ordinal)
    into held,last_stop from bao_evidence.entries s
    left join bao_evidence.entries following on following.lead_id=s.lead_id and following.revision=s.revision+1
    where s.stopped and (s.lead_id=l.id or s.client_id=l.client_id or s.contact_keys && keys
      or s.data->>'contact_id'=c.id::text
      or (s.client_id is null and exists(select from public.sales_leads a where a.id=s.lead_id and a.client_id=l.client_id)));
  if held then return 'stopped'; end if;
  if e.revision is null or c.id is null or cardinality(keys)=0 or l.lost_reason is not null
    or e.client_id is distinct from l.client_id or e.ordinal<last_stop
    or e.data->>'contact_id' is distinct from c.id::text or e.data->>'contact_tag' is distinct from bao_evidence.contact_tag(c)
    or e.data->>'confidence' is distinct from 'verified' or e.data->>'consent' is distinct from 'granted'
    or e.data->>'purpose' is distinct from 'growth' or e.data->>'restriction' is not null
    or e.data->>'acquired_on' is null or e.data->>'provider' is null
    or (e.data->>'brand_id' is not null and not exists(select from public.brands where id=(e.data->>'brand_id')::uuid and client_id=l.client_id))
    or (e.data->>'address_id' is not null and not exists(select from public.client_addresses where id=(e.data->>'address_id')::uuid and client_id=l.client_id))
    then return 'unknown'; end if;
  return 'allowed';
end $$;

create function public.phase1_lead_evidence(p_lead_id uuid,p_client_id uuid,p_before integer default null,p_request_id uuid default null)
  returns jsonb language plpgsql stable security definer set search_path='' as $$
declare l public.sales_leads; e bao_evidence.entries; history jsonb;
begin
  l:=bao_evidence.require_lead(p_lead_id,p_client_id);
  select * into e from bao_evidence.entries where lead_id=l.id order by revision desc limit 1;
  select coalesce(jsonb_agg(jsonb_build_object('revision',x.revision,'actor',coalesce(p.display_name,'社内担当'),
      'at',x.recorded_at,'stopped',x.stopped,'data',x.data) order by x.revision desc),'[]') into history
    from (select * from bao_evidence.entries where lead_id=l.id and (p_before is null or revision<p_before)
      order by revision desc limit 10) x left join public.profiles p on p.id=x.actor_id;
  return jsonb_build_object('leadVersion',l.version,'revision',coalesce(e.revision,0),'history',history,
    'decision',public.phase1_lead_growth(l.id,l.client_id,(e.data->>'contact_id')::uuid),
    'receipt',(select revision from bao_evidence.entries where lead_id=l.id and request_id=p_request_id and actor_id=auth.uid()),
    'contacts',coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'name',c.name,'tag',bao_evidence.contact_tag(c))
      order by c.is_primary desc,c.name,c.id) from public.client_contacts c where c.client_id=l.client_id),'[]'),
    'brands',coalesce((select jsonb_agg(jsonb_build_object('id',b.id,'name',b.name) order by b.name,b.id)
      from public.brands b where b.client_id=l.client_id),'[]'),
    'addresses',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'name',a.label) order by a.label,a.id)
      from public.client_addresses a where a.client_id=l.client_id),'[]'));
end $$;

create function public.phase1_save_lead_evidence(p_lead_id uuid,p_client_id uuid,p_actor_id uuid,
  p_request_id uuid,p_lead_version integer,p_revision integer,p_data jsonb)
  returns integer language plpgsql security definer set search_path='' as $$
declare l public.sales_leads; prior bao_evidence.entries; c public.client_contacts;
  keys text[]:='{}'; hold boolean; acquired date; next_revision integer;
begin
  l:=bao_evidence.require_lead(p_lead_id,p_client_id);
  if p_actor_id is distinct from auth.uid() then raise exception '担当者が変わりました' using errcode='42501'; end if;
  if p_request_id is null then raise exception '保存要求を確認してください'; end if;
  perform pg_advisory_xact_lock(hashtextextended('evidence:'||p_request_id::text,0));
  select * into prior from bao_evidence.entries where request_id=p_request_id;
  if found then
    if (prior.lead_id,prior.client_id,prior.actor_id,prior.lead_version,prior.revision-1,prior.data)
      is distinct from (l.id,l.client_id,p_actor_id,p_lead_version,p_revision,p_data)
      then raise exception '同じ保存要求で内容または担当者が変わっています'; end if;
    return prior.revision;
  end if;
  select * into strict l from public.sales_leads where id=p_lead_id for update;
  select * into prior from bao_evidence.entries where lead_id=l.id order by revision desc limit 1;
  if l.client_id is distinct from p_client_id or p_lead_version is distinct from l.version
    or p_revision is distinct from coalesce(prior.revision,0)
    then raise exception '別の変更が保存されました。最新の履歴を読み直してください'; end if;
  if jsonb_typeof(p_data) is distinct from 'object' or pg_column_size(p_data)>16000 then
    raise exception '入力内容を確認してください'; end if;
  if p_data-array['provider','acquired_on','basis','confidence','consent','purpose','restriction','stopped',
    'resume_reason','contact_id','contact_tag','brand_id','address_id']<>'{}'::jsonb
    or jsonb_typeof(p_data->'stopped') is distinct from 'boolean'
    or exists(select from jsonb_each(p_data-'stopped') x where jsonb_typeof(x.value)<>'null'
      and (jsonb_typeof(x.value)<>'string' or x.value#>>'{}' ~ '^[[:space:]　]*$'
        or x.value#>>'{}' ~ '^[[:space:]　]|[[:space:]　]$'
        or length(x.value#>>'{}')>case x.key when 'provider' then 160 when 'basis' then 600 else 300 end))
    or p_data->>'basis' is null or coalesce(p_data->>'confidence','') not in ('verified','reported','unknown')
    or coalesce(p_data->>'consent','') not in ('granted','denied','unknown')
    or coalesce(p_data->>'purpose','') not in ('growth','internal','none','unknown')
    then raise exception '取得根拠・確度・同意・利用範囲を確認してください'; end if;
  hold:=(p_data->>'stopped')::boolean or p_data->>'consent'='denied' or p_data->>'purpose'='none';
  if p_data->>'acquired_on' is not null then
    acquired:=(p_data->>'acquired_on')::date;
    if p_data->>'acquired_on' is distinct from to_char(acquired,'YYYY-MM-DD')
      or acquired>(statement_timestamp() at time zone 'Asia/Tokyo')::date then raise exception '取得日を確認してください'; end if;
  end if;
  if not hold and p_data->>'confidence'='verified' and (acquired is null or
    coalesce(p_data->>'provider','') in ('','不明','未確認') or p_data->>'basis' in ('不明','未確認')) then
    raise exception '確認済みには取得元・取得日と根拠が必要です'; end if;
  if coalesce(prior.stopped,false) and not hold and coalesce(p_data->>'resume_reason','') in ('','未確認','不明') then
    raise exception '連絡停止を解除する理由を記録してください'; end if;
  if (hold or not coalesce(prior.stopped,false)) and p_data->>'resume_reason' is not null then
    raise exception '解除対象の停止記録を確認してください'; end if;
  -- Historical IDs do not prevent existing master edits/deletion. The matching
  -- client and recipient are checked here and again before a positive decision.
  if p_data->>'contact_id' is not null then
    select * into c from public.client_contacts where id=(p_data->>'contact_id')::uuid and client_id=l.client_id for share;
    if not found or p_data->>'contact_tag' is distinct from bao_evidence.contact_tag(c)
      then raise exception '担当者と取引先を確認し、読み直してください'; end if;
    keys:=bao_evidence.contact_keys(c);
  elsif p_data->>'contact_tag' is not null then raise exception '担当者を確認してください'; end if;
  if p_data->>'brand_id' is not null then
    perform 1 from public.brands where id=(p_data->>'brand_id')::uuid and client_id=l.client_id for share;
    if not found then raise exception '同じ取引先のブランドを選んでください'; end if;
  end if;
  if p_data->>'address_id' is not null then
    perform 1 from public.client_addresses where id=(p_data->>'address_id')::uuid and client_id=l.client_id for share;
    if not found then raise exception '同じ取引先の納品先を選んでください'; end if;
  end if;
  if hold then
    select coalesce(array_agg(distinct k),'{}') into keys from (
      select unnest(bao_evidence.contact_keys(t)) k from public.client_contacts t where t.client_id=l.client_id
      union all select unnest(prior.contact_keys) where prior.stopped) all_keys;
  end if;
  next_revision:=p_revision+1;
  insert into bao_evidence.entries(lead_id,revision,lead_version,client_id,actor_id,request_id,data,stopped,contact_keys)
    values(l.id,next_revision,l.version,l.client_id,p_actor_id,p_request_id,p_data,hold,keys);
  return next_revision;
end $$;

revoke all on all functions in schema bao_evidence from public,anon,authenticated;
revoke all on function public.phase1_lead_growth(uuid,uuid,uuid),public.phase1_lead_evidence(uuid,uuid,integer,uuid),
  public.phase1_save_lead_evidence(uuid,uuid,uuid,uuid,integer,integer,jsonb) from public,anon;
grant execute on function public.phase1_lead_growth(uuid,uuid,uuid),public.phase1_lead_evidence(uuid,uuid,integer,uuid),
  public.phase1_save_lead_evidence(uuid,uuid,uuid,uuid,integer,integer,jsonb) to authenticated;
