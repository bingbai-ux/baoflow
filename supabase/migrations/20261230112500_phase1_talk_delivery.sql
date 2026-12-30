-- Mail from the staff conversation. One claim per form and one open attempt
-- per case and destination. This table never grants the ability to send.
create schema bao_talk;
revoke all on schema bao_talk from public,anon,authenticated;
create table public.phase1_talk_receipts (
  id uuid primary key default gen_random_uuid(),
  revision bigint generated always as identity unique,
  deal_id uuid not null references public.deals(id),
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default clock_timestamp(),
  party text not null check(party in ('client','factory')),
  factory_id uuid references public.factories(id),
  status text not null default 'attempting' check(status in ('attempting','accepted','unknown','rejected')),
  finished_at timestamptz,
  first_unknown_at timestamptz,
  check(first_unknown_at is null or status in ('accepted','unknown')),
  communication_id uuid unique references public.deal_communications(id),
  handoff_source uuid unique,
  check(handoff_source is null or status='accepted'),
  check((party='factory')=(factory_id is not null)),
  check((status='accepted')=(communication_id is not null)),
  check((status='attempting')=(finished_at is null))
);
create unique index phase1_talk_open on public.phase1_talk_receipts(deal_id,party,factory_id) nulls not distinct
  where status in ('attempting','unknown');
create index phase1_talk_recent on public.phase1_talk_receipts(deal_id,party,factory_id,revision desc);
create index phase1_talk_review on public.phase1_talk_receipts(created_at,id) where status<>'accepted';
alter table public.phase1_talk_receipts enable row level security;
revoke all on public.phase1_talk_receipts from public,anon,authenticated;
revoke all on sequence public.phase1_talk_receipts_revision_seq from public,anon,authenticated;
grant select on public.phase1_talk_receipts to authenticated;
create policy phase1_staff_talk_status on public.phase1_talk_receipts for select to authenticated using ((select public.is_staff()));

-- An accepted message is also its receipt's durable content. The ordinary
-- read/follow-up flags are editable. Imported and manual records keep their
-- previous behavior. The foreign key already prevents deletion.
create function bao_talk.guard_accepted_content() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if row(old.id,old.deal_id,old.author_user_id,old.author_role,old.channel,old.subject,old.body,old.occurred_at,old.created_at)
    is distinct from row(new.id,new.deal_id,new.author_user_id,new.author_role,new.channel,new.subject,new.body,new.occurred_at,new.created_at)
    and exists(select from public.phase1_talk_receipts where communication_id=old.id)
  then raise exception 'TALK_RECEIPT_LOCKED'; end if;
  return new;
end $$;
revoke all on function bao_talk.guard_accepted_content() from public,anon,authenticated;
create trigger phase1_protect_talk_record
  before update of id,deal_id,author_user_id,author_role,channel,subject,body,occurred_at,created_at on public.deal_communications
  for each row execute function bao_talk.guard_accepted_content();

-- These two shared flags are independent of the delivery and response
-- ledgers. Compare the entire row the operator saw, including any revised
-- content on older imports and any new follow-up date. Preserve the date.
create function public.phase1_review_talk_flag(p_deal uuid,p_previous jsonb,p_action text)
returns uuid language plpgsql security invoker set search_path='' as $$
declare expected public.deal_communications; changed uuid;
begin
  if auth.uid() is null or public.is_staff() is not true then raise exception 'TALK_DENIED'; end if;
  perform 1 from public.deals where id=p_deal and archived_at is null for share;
  if not found then raise exception 'TALK_CHANGED'; end if;
  expected:=jsonb_populate_record(null::public.deal_communications,p_previous);
  update public.deal_communications as m
    set needs_followup=case when p_action='clear' then false else m.needs_followup end,
      is_read=case when p_action='read' then true else m.is_read end,
      updated_at=greatest(clock_timestamp(),m.updated_at+interval '1 microsecond')
    where m.id=expected.id and m.deal_id=p_deal and m is not distinct from expected
      and ((p_action='clear' and m.needs_followup)
        or (p_action='read' and not m.is_read and m.author_role in ('client','factory') and m.channel<>'memo'))
    returning m.id into changed;
  if changed is null then raise exception 'TALK_CHANGED'; end if;
  return changed;
end $$;
revoke all on function public.phase1_review_talk_flag(uuid,jsonb,text) from public,anon,authenticated;
grant execute on function public.phase1_review_talk_flag(uuid,jsonb,text) to authenticated;

-- Never project provider IDs, addresses or bodies into the review list.
-- The pending body is cleared as part of the successful communication insert.
create table bao_talk.requests (
  id uuid primary key,
  receipt_id uuid not null unique references public.phase1_talk_receipts(id),
  notice_id uuid unique references bao_handoffs.notices(id),
  source_id uuid,
  check((notice_id is null)=(source_id is null)),
  address_version bytea,
  fingerprint text not null check(fingerprint ~ '^[a-f0-9]{64}$'),
  subject text,
  body text,
  provider_id text unique,
  check((provider_id is not null)=(body is null))
);
alter table bao_talk.requests enable row level security;
revoke all on bao_talk.requests from public,anon,authenticated;

-- Bind the reviewed destination to the original request without copying
-- addresses into the list. Private versions are never returned to callers.
create function bao_talk.address_version(d public.deals,party text,recipient uuid,display_name text,address text)
returns bytea language sql stable set search_path='' as $$
  select sha256(convert_to(jsonb_build_array(d.id,d.deal_code,d.deal_name,d.client_id,
    d.client_name_text,party,recipient,display_name,btrim(address))::text,'UTF8'))
$$;
revoke all on function bao_talk.address_version(public.deals,text,uuid,text,text) from public,anon,authenticated;

-- A private conversation or other communication is evidence to check,
-- never proof that a particular request was answered. Only the exact
-- receipt-bound original can be excluded, and never a marked follow-up.
create function bao_talk.has_exchange(p_deal uuid,p_party text,p_began timestamptz,p_original uuid)
returns boolean language sql stable set search_path='' as $$
  select exists(select from public.deal_communications m where m.deal_id=p_deal and m.channel<>'memo'
      and (m.needs_followup or (m.id is distinct from p_original and (m.occurred_at>=p_began or m.created_at>=p_began))))
    or exists(select from public.chat_rooms r join public.chat_messages c on c.room_id=r.id
      where r.deal_id=p_deal and (r.peer_role is null or r.peer_role=p_party) and c.created_at>=p_began)
$$;
revoke all on function bao_talk.has_exchange(uuid,text,timestamptz,uuid) from public,anon,authenticated;

create function public.phase1_talk_status(p_deal uuid)
returns jsonb language plpgsql security invoker stable set search_path='' as $$
begin
  if not coalesce(public.is_staff(),false) or auth.uid() is null or
     not exists(select 1 from public.deals where id=p_deal) then raise exception 'TALK_DENIED'; end if;
  return (select coalesce(jsonb_agg(jsonb_build_object('party',r.party,'factoryId',r.factory_id,
     'revision',r.revision,'state',r.status,'at',r.created_at) order by r.revision desc),'[]'::jsonb)
     from (select distinct on (party,factory_id) * from public.phase1_talk_receipts
       where deal_id=p_deal order by party,factory_id,revision desc) r);
end $$;
revoke all on function public.phase1_talk_status(uuid) from public,anon,authenticated;
grant execute on function public.phase1_talk_status(uuid) to authenticated;

create function public.phase1_claim_talk_mail(p_deal uuid,p_request uuid,p_letter jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid:=auth.uid();
  d public.deals;
  x public.phase1_talk_receipts;
  prior bao_talk.requests;
  notice bao_handoffs.notices;
  source uuid:=(p_letter->>'noticeSource')::uuid;
  started timestamptz;
  contact public.client_contacts;
  factory public.factories;
  party_name text:=p_letter->>'party';
  selected uuid:=(p_letter->>'factoryId')::uuid;
  expected_address text:=p_letter->>'recipient';
  stamp text:=p_letter->>'fingerprint';
  message text:=p_letter->>'body';
  title text:=p_letter->>'subject';
  previous bigint:=(p_letter->>'revision')::bigint;
begin
  perform 1 from public.profiles where id=actor and role::text in ('admin','sales') for share;
  if not found then raise exception 'TALK_DENIED'; end if;
  if p_request is null or party_name is null or party_name not in ('client','factory')
    or (party_name='factory')<>(selected is not null)
    or message is null or length(btrim(message)) not between 1 and 4000
    or title is null or length(btrim(title)) not between 1 and 800 or title ~ '[[:cntrl:]]'
    or expected_address is null or length(expected_address)>320 or expected_address !~ '^[^@,;<>[:space:][:cntrl:]]+@[^@,;<>[:space:][:cntrl:]]+$'
    or stamp is null or stamp !~ '^[a-f0-9]{64}$' or previous is null or previous<0
    then raise exception 'TALK_INVALID'; end if;

  -- Serialize against assignment changes and a second tab using a different
  -- form ID. Check destination membership and address again under lock.
  select * into d from public.deals where id=p_deal and archived_at is null for update;
  if not found or d.deal_code is distinct from p_letter->>'dealCode'
    or d.client_id::text is distinct from p_letter->>'clientId'
    or d.deal_name is distinct from p_letter->>'dealName'
    or d.client_name_text is distinct from p_letter->>'company' then raise exception 'TALK_CHANGED'; end if;
  if party_name='client' then
    select * into contact from public.client_contacts c where c.client_id=d.client_id and
      (d.contact_id is null or c.id=d.contact_id)
      order by coalesce(c.is_primary,false) desc,c.created_at asc,c.id asc limit 1 for share;
    if not found or contact.id::text is distinct from p_letter->>'contactId'
      or contact.name is distinct from p_letter->>'name' or btrim(contact.email) is distinct from expected_address
      then raise exception 'TALK_CHANGED'; end if;
  else
    select * into factory from public.factories where id=selected for share;
    if not found or factory.factory_name is distinct from p_letter->>'name'
       or btrim(factory.contact_email) is distinct from expected_address then raise exception 'TALK_CHANGED'; end if;
    perform 1 from public.deal_quotes q where q.deal_id=d.id and q.factory_id=selected limit 1 for share;
    if not found then raise exception 'TALK_CHANGED'; end if;
  end if;
  select * into prior from bao_talk.requests where id=p_request;
  if found then
    select * into strict x from public.phase1_talk_receipts where id=prior.receipt_id;
    if x.deal_id<>d.id or x.created_by<>actor or x.party<>party_name
      or x.factory_id is distinct from selected or prior.fingerprint<>stamp or prior.source_id is distinct from source then raise exception 'TALK_CHANGED'; end if;
    return jsonb_build_object('claimed',false,'state',x.status,'messageId',x.communication_id);
  end if;
  select * into x from public.phase1_talk_receipts
    where deal_id=d.id and party=party_name and factory_id is not distinct from selected
    order by revision desc limit 1;
  if x.status in ('attempting','unknown') then raise exception 'TALK_PENDING'; end if;
  if previous<>coalesce(x.revision,0) then raise exception 'TALK_CHANGED'; end if;
  -- Linking is opt-in. Opening the template, selecting a recipient or
  -- saving a local memo is not a send, a reply, or customer agreement.
  if source is not null then
    select * into notice from bao_handoffs.notices n where
      n.deal_id=d.id and n.client_id is not distinct from d.client_id and n.source_id=source
      and n.party=party_name and n.kind in ('task','propose') and n.status='draft'
      and n.superseded_at is null and n.confirmed_at is null for update;
    if not found or (party_name='client' and d.contact_id is distinct from contact.id)
      or exists(select from bao_handoffs.notices n where n.deal_id=d.id and n.party=party_name
        and n.status='unknown' and n.confirmed_at is null and n.superseded_at is null)
      then raise exception 'TALK_NOTICE_CHANGED'; end if;
    if notice.kind='task' then
      select t.opened_at into started from bao_handoffs.tasks t
        where t.id=source and t.deal_id=d.id and t.client_id is not distinct from d.client_id
        and t.party=party_name and t.responded_at is null and t.closed_at is null
        and exists(select from bao_handoffs.scopes(d.id,d.client_id) g
          where g.subject=t.subject and g.id=t.subject_id)
        and not exists(select from bao_handoffs.tasks prior_task where prior_task.thread_id=t.depends_on and prior_task.closed_at is null)
        and (party_name='client' or (t.subject='order' and exists(
          select from public.factory_purchase_orders po where po.deal_id=d.id and po.id=t.subject_id
            and po.factory_id=selected and po.status='ordered' for share)));
    else
      select a.recorded_at into started from bao_handoffs.dates a where a.id=source and a.deal_id=d.id
        and a.client_id=d.client_id and a.kind='propose' and a.next_at>clock_timestamp() and party_name='client'
        and bao_handoffs.arrival(a.deal_id,a.client_id)->>'actualOn' is null
        and not exists(select from bao_handoffs.dates newer
          where newer.deal_id=d.id and newer.client_id=d.client_id and newer.seq>a.seq);
    end if;
    -- send_case_chat also locks its room. Check again after an in-flight
    -- exchange commits, before reserving an unsolicited first contact.
    perform 1 from public.chat_rooms r where r.deal_id=d.id and (r.peer_role is null or r.peer_role=party_name)
      order by r.id for share;
    if started is null or bao_talk.has_exchange(d.id,party_name,started,null)
      or exists(select from public.factories f where f.id is distinct from selected
        and lower(btrim(f.contact_email))=lower(expected_address)
        and exists(select from public.deal_quotes q where q.deal_id=d.id and q.factory_id=f.id))
      or (selected is not null and exists(select from public.client_contacts c where c.client_id=d.client_id
        and lower(btrim(c.email))=lower(expected_address))) then raise exception 'TALK_NOTICE_CHANGED'; end if;
    -- The claim itself removes permission to send again. Even a worker
    -- crash must not leave this source marked as an unsent draft.
    update bao_handoffs.notices set status='unknown' where id=notice.id;
  end if;
  insert into public.phase1_talk_receipts(deal_id,created_by,party,factory_id)
     values(d.id,actor,party_name,selected) returning * into x;
  insert into bao_talk.requests(id,receipt_id,notice_id,source_id,fingerprint,subject,body,address_version)
    values(p_request,x.id,notice.id,source,stamp,title,message,
      case when source is not null then bao_talk.address_version(d,party_name,coalesce(selected,contact.id),
        p_letter->>'name',expected_address) end);
  return jsonb_build_object('claimed',true,'state','attempting','receipt',x.id);
end $$;
revoke all on function public.phase1_claim_talk_mail(uuid,uuid,jsonb) from public,anon,authenticated;
grant execute on function public.phase1_claim_talk_mail(uuid,uuid,jsonb) to authenticated;

-- Callback after the provider response, server only. It may persist only
-- what the authorized staff member previously reserved. It cannot choose
-- the author, text or case and cannot create a second message.
create function public.phase1_finish_talk_mail(p_request uuid,p_receipt uuid,p_state text,p_provider text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare letter bao_talk.requests; r public.phase1_talk_receipts; message uuid; at_time timestamptz;
begin
  if p_state is null or p_state not in ('accepted','unknown','rejected')
    or (p_state='accepted')<>(p_provider is not null)
    or length(btrim(p_provider)) not between 1 and 200 or p_provider ~ '[[:cntrl:]]'
    then raise exception 'TALK_INVALID'; end if;
  select * into letter from bao_talk.requests where id=p_request and receipt_id=p_receipt for update;
  if not found then raise exception 'TALK_UNKNOWN'; end if;
  select * into strict r from public.phase1_talk_receipts where id=p_receipt for update;
  -- A trusted late positive acknowledgement can recover the original
  -- claim. A timeout, rejection or operator action can never unlock it.
  if r.status<>'attempting' and not (r.status='unknown' and p_state='accepted') then
    if r.status<>p_state or letter.provider_id is distinct from p_provider then raise exception 'TALK_CHANGED'; end if;
    return jsonb_build_object('state',r.status,'messageId',r.communication_id);
  end if;
  at_time:=clock_timestamp();
  if p_state='accepted' then
    insert into public.deal_communications(deal_id,author_user_id,author_role,channel,subject,body,occurred_at)
      values(r.deal_id,r.created_by,'staff','email',letter.subject,letter.body,at_time) returning id into message;
    insert into public.deal_status_history(deal_id,from_status,to_status,from_simple_status,to_simple_status,changed_by,note,kind)
      values(r.deal_id,null,'M01',null,null,r.created_by,letter.subject,'comm');
    update bao_talk.requests set body=null,subject=null,provider_id=p_provider where id=p_request;
  end if;
  if letter.notice_id is not null then
    -- Preserve superseded/confirmed flags if the business moved on in flight.
    update bao_handoffs.notices set status=p_state where id=letter.notice_id
      and deal_id=r.deal_id and party=r.party and source_id=letter.source_id and status='unknown';
    if not found then raise exception 'TALK_NOTICE_CHANGED'; end if;
  end if;
  update public.phase1_talk_receipts set status=p_state,finished_at=at_time,
    first_unknown_at=case when p_state='unknown' then at_time else first_unknown_at end,
    communication_id=message,handoff_source=case when p_state='accepted' then letter.source_id end
    where id=p_receipt;
  return jsonb_build_object('state',p_state,'messageId',message);
end $$;
revoke all on function public.phase1_finish_talk_mail(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.phase1_finish_talk_mail(uuid,uuid,text,text) to service_role;
