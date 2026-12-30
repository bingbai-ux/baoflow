-- Candidate only. The two existing bearer-link functions retain their
-- signatures, owners and grants. Neither shipment receipts nor historical
-- documents are rewritten. A note is distinct from the request to confirm.
create schema bao_receipt;
revoke all on schema bao_receipt from public,anon,authenticated;

create table bao_receipt.audience (
  receipt_id uuid primary key references public.deal_receipts(id) on delete cascade,
  company uuid,
  assigned uuid,
  person uuid,
  revoked boolean not null default false,
  check (revoked or (company is not null and person is not null))
);
create table bao_receipt.delivery (
  receipt_id uuid primary key references public.deal_receipts(id),
  attempt uuid not null default gen_random_uuid() unique,
  created_at timestamptz not null default clock_timestamp(),
  owner_at_receipt uuid,
  status text not null default 'reserved' check(status in ('reserved','attempting','accepted','unknown','rejected')),
  started_at timestamptz,
  first_unknown_at timestamptz,
  finished_at timestamptz,
  provider_id text unique,
  check ((status='accepted')=(provider_id is not null))
);
create index phase1_receipt_pending on bao_receipt.delivery(created_at,receipt_id) where status<>'accepted';
alter table bao_receipt.audience enable row level security;
alter table bao_receipt.delivery enable row level security;
revoke all on bao_receipt.audience,bao_receipt.delivery from public,anon,authenticated;

-- A new link always binds the actual company and person, including a primary
-- contact chosen when no explicit assignment was present. No name-only match
-- for pre-upgrade links: require a unique unchanged contact predating issue,
-- the same company label and the document's original shipment.
create function bao_receipt.visible(r public.deal_receipts)
returns boolean language sql stable security definer set search_path='' as $$
  select exists(
    select 1 from public.deals d
    join public.client_contacts c on c.client_id=d.client_id and c.id=(bao_spec.recipient(d.id)->>'id')::uuid
    join public.deal_shipments s on s.deal_id=d.id
    join public.issuer_companies i on i.id::text=r.snapshot#>>'{issuer,id}'
    left join bao_receipt.audience a on a.receipt_id=r.id
    where d.id=r.deal_id and d.archived_at is null and r.status in ('sent','received')
      and r.expires_at>clock_timestamp() and r.arrived_on>=s.shipped_on
      and ((r.status='sent' and r.received_at is null and r.received_via is null)
        or (r.status='received' and r.received_at is not null and r.received_via in ('link','staff')))
      and r.snapshot->>'arrived_on'=r.arrived_on::text and r.snapshot->>'shipped_on'=s.shipped_on::text
      and r.snapshot->>'delivery_note_number'=r.delivery_note_number
      and r.snapshot->>'deal_code' is not distinct from d.deal_code
      and r.snapshot->>'client_name' is not distinct from d.client_name_text
      and r.snapshot#>>'{ship_to,address}' is not distinct from s.ship_to_address
      and r.snapshot#>>'{ship_to,name}' is not distinct from s.ship_to_name
      and r.snapshot#>>'{ship_to,postal_code}' is not distinct from s.ship_to_postal_code
      and r.snapshot->>'tracking_number' is not distinct from s.tracking_number
      and r.snapshot->>'carrier' is not distinct from s.carrier
      and r.snapshot->>'carton_count' is not distinct from s.carton_count::text
      and r.snapshot#>>'{issuer,name}'=i.name
      and case when jsonb_typeof(r.snapshot->'lines')='array' then jsonb_array_length(r.snapshot->'lines')>0
        and not exists(select from jsonb_array_elements(r.snapshot->'lines') item
          where jsonb_typeof(item->'name') is distinct from 'string' or jsonb_typeof(item->'quantity') is distinct from 'number'
            or item->>'quantity' !~ '^[1-9][0-9]*$')
        else false end
      and (d.contact_id=c.id or (d.contact_id is null and (c.is_primary or not exists(
        select from public.client_contacts x where x.client_id=d.client_id and x.id<>c.id))))
      and nullif(btrim(c.name),'') is not null and c.name=r.contact_name
      and nullif(btrim(c.email),'') is not distinct from r.contact_email
      and case when a.receipt_id is not null then
        not a.revoked and a.company=d.client_id and a.assigned is not distinct from d.contact_id and a.person=c.id
      else
        nullif(btrim(d.client_name_text),'') is not null and r.contact_email is not null
        and c.created_at<=r.created_at and c.updated_at<=r.created_at
        and not exists(select from public.client_contacts x where x.id<>c.id and lower(btrim(x.email))=lower(r.contact_email))
      end
  )
$$;

create function bao_receipt.lock_audience(d uuid)
returns void language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.deals where id=d and archived_at is null for update;
  if not found then raise exception '現在の受領依頼を確認できません。担当者にご連絡ください'; end if;
  perform 1 from public.client_contacts c join public.deals a on a.client_id=c.client_id
    where a.id=d order by c.id for share of c;
end $$;

create function bao_receipt.bind() returns trigger
language plpgsql security definer set search_path='' as $$
declare d public.deals; person uuid;
begin
  perform bao_receipt.lock_audience(new.deal_id);
  select * into strict d from public.deals where id=new.deal_id;
  person:=(bao_spec.recipient(new.deal_id)->>'id')::uuid;
  if d.client_id is null or person is null then raise exception '受領を確認する取引先と担当者を指定してください'; end if;
  insert into bao_receipt.audience(receipt_id,company,assigned,person) values(new.id,d.client_id,d.contact_id,person);
  if not bao_receipt.visible(new) then raise exception '取引先の担当者と納品書の発行条件を再確認してください'; end if;
  return new;
end $$;
create trigger phase1_receipt_bind after insert on public.deal_receipts
  for each row execute function bao_receipt.bind();

-- Changing the assignment back does not revive a link. A tombstone also
-- protects older receipts without mutating the original snapshot.
create function bao_receipt.invalidate() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_table_name='deals' then
    insert into bao_receipt.audience(receipt_id,revoked)
      select id,true from public.deal_receipts where deal_id=old.id and status in ('sent','received')
      on conflict(receipt_id) do update set revoked=true;
  elsif tg_op='INSERT' then
    -- The first explicit primary can displace a previously unique fallback.
    insert into bao_receipt.audience(receipt_id,revoked)
      select r.id,true from public.deal_receipts r join public.deals d on d.id=r.deal_id
      where r.status in ('sent','received') and d.client_id=new.client_id and d.contact_id is null
      on conflict(receipt_id) do update set revoked=true;
  else
    insert into bao_receipt.audience(receipt_id,revoked)
      select r.id,true from public.deal_receipts r join public.deals d on d.id=r.deal_id
        left join bao_receipt.audience a on a.receipt_id=r.id
      where r.status in ('sent','received') and d.client_id=old.client_id
        and (a.person=old.id or (a.receipt_id is null and (d.contact_id=old.id or
          (d.contact_id is null and r.contact_name=old.name and r.contact_email is not distinct from nullif(btrim(old.email),'')))))
      on conflict(receipt_id) do update set revoked=true;
  end if;
  return null;
end $$;
create trigger phase1_receipt_deal_change after update of client_id,contact_id,archived_at on public.deals
  for each row when ((old.client_id,old.contact_id,old.archived_at) is distinct from (new.client_id,new.contact_id,new.archived_at))
  execute function bao_receipt.invalidate();
create trigger phase1_receipt_person_change after update of client_id,name,email,is_primary on public.client_contacts
  for each row when ((old.client_id,old.name,old.email,old.is_primary) is distinct from (new.client_id,new.name,new.email,new.is_primary))
  execute function bao_receipt.invalidate();
create trigger phase1_receipt_person_removed after delete on public.client_contacts
  for each row execute function bao_receipt.invalidate();
create trigger phase1_receipt_primary_added after insert on public.client_contacts
  for each row when (new.is_primary) execute function bao_receipt.invalidate();

-- Both staff and customer confirmation take the existing case/receipt
-- locks. Queue exactly one note atomically with a successful transition.
create function bao_receipt.reserve() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  perform bao_receipt.lock_audience(new.deal_id);
  if old.status is distinct from 'sent' or not bao_receipt.visible(new) or new.received_at is null
    or new.received_via is null or (new.received_via='staff' and
      (new.received_by is distinct from auth.uid() or auth.uid() is null or not coalesce(public.is_staff(),false))) then
    raise exception '受領依頼の期限・宛先・状態を確認してください';
  end if;
  insert into bao_receipt.delivery(receipt_id,owner_at_receipt)
    select new.id,sales_user_id from public.deals where id=new.deal_id;
  return new;
end $$;
create trigger phase1_receipt_reserve after update of status on public.deal_receipts
  for each row when (new.status='received' and old.status is distinct from new.status)
  execute function bao_receipt.reserve();

-- Bind the original invitation's final send check to the same audience
-- without creating a second log for the invitation.
create function bao_receipt.check_request() returns trigger
language plpgsql security definer set search_path='' as $$
declare r public.deal_receipts;
begin
  select * into strict r from public.deal_receipts where id=new.record_id;
  perform bao_receipt.lock_audience(r.deal_id);
  if r.status<>'sent' or not bao_receipt.visible(r) then raise exception '受領依頼の宛先が変わりました'; end if;
  return new;
end $$;
create trigger phase1_receipt_request_check before insert on public.phase1_link_attempts
  for each row when (new.kind='receipt') execute function bao_receipt.check_request();

create or replace function public.deal_receipt_by_token(p_token text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare r public.deal_receipts; i public.issuer_companies;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('found',false); end if;
  select * into r from public.deal_receipts where token=p_token;
  if not found then return jsonb_build_object('found',false); end if;
  if r.status='cancelled' or r.expires_at<=clock_timestamp() then
    return jsonb_build_object('found',true,'status',case when r.status='cancelled' then 'cancelled' else 'expired' end);
  end if;
  if not bao_receipt.visible(r) then return jsonb_build_object('found',false); end if;
  if r.status='received' then
    select * into i from public.issuer_companies where id::text=r.snapshot#>>'{issuer,id}';
  end if;
  return jsonb_build_object('found',true,'status',r.status,'snapshot',r.snapshot,
    'receivedAt',r.received_at,'logo',i.logo_data,'stamp',i.stamp_data);
end $$;

create or replace function public.confirm_deal_receipt(p_token text,p_ip text default null,p_ua text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r public.deal_receipts;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then raise exception 'このページは見つかりません'; end if;
  select * into r from public.deal_receipts where token=p_token;
  if not found then raise exception 'このページは見つかりません'; end if;
  perform bao_receipt.lock_audience(r.deal_id);
  select * into r from public.deal_receipts where id=r.id and token=p_token for update;
  if not found or r.status='cancelled' then raise exception 'この確認依頼は取り消されました'; end if;
  if r.expires_at<=clock_timestamp() then raise exception 'このページは期限が切れました。担当者へご連絡ください'; end if;
  if not bao_receipt.visible(r) then raise exception '現在の受領依頼を確認できません。担当者にご連絡ください'; end if;
  if r.status='received' then return jsonb_build_object('success',true,'already',true); end if;
  perform public.deal_receipt_finish(r.id,'link',null,p_ip,p_ua);
  -- Customer RPCs do not disclose personnel addresses or authorize mail.
  return jsonb_build_object('success',true,'already',false);
end $$;

-- Only server code handling the confirmed receipt can prepare a note. Render
-- the attachment before claiming, then recheck exactly the same content,
-- identity, role and address. No service credential travels with a link.
create function public.phase1_receipt_note(p_token text,p_receipt uuid,p_actor uuid,p_proof text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  r public.deal_receipts; d public.deals; l bao_receipt.delivery; i public.issuer_companies;
  message jsonb; proof text; notify text;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'RECEIPT_DENIED'; end if;
  if p_token is not null and p_token ~ '^[0-9a-f]{64}$' and p_receipt is null and p_actor is null then
    select * into r from public.deal_receipts where token=p_token and received_via='link';
  elsif p_token is null and p_receipt is not null and p_actor is not null then
    select * into r from public.deal_receipts where id=p_receipt and received_via='staff' and received_by=p_actor;
  else raise exception 'RECEIPT_DENIED';
  end if;
  if r.id is null then raise exception 'RECEIPT_DENIED'; end if;
  perform bao_receipt.lock_audience(r.deal_id);
  select * into strict d from public.deals where id=r.deal_id;
  select * into strict r from public.deal_receipts where id=r.id and deal_id=d.id for update;
  select * into l from bao_receipt.delivery where receipt_id=r.id for update;
  if not found or l.status<>'reserved' then return jsonb_build_object('claimed',false); end if;
  if r.status<>'received' or not bao_receipt.visible(r) or d.sales_user_id is distinct from l.owner_at_receipt
    or (p_token is not null and (r.token<>p_token or r.received_via is distinct from 'link'))
    or (p_receipt is not null and (r.received_by is distinct from p_actor or r.received_via is distinct from 'staff'))
    then raise exception 'RECEIPT_CHANGED'; end if;
  if p_actor is not null then
    perform 1 from public.profiles where id=p_actor and role::text in ('admin','sales') for share;
    if not found then raise exception 'RECEIPT_DENIED'; end if;
  elsif d.sales_user_id is not null then
    select email into notify from public.profiles where id=d.sales_user_id and role::text in ('admin','sales') for share;
  end if;
  select * into strict i from public.issuer_companies where id::text=r.snapshot#>>'{issuer,id}' for share;
  message:=jsonb_build_object('id',r.id,'to',r.contact_email,'name',r.contact_name,'snapshot',r.snapshot,
    'logo',i.logo_data,'stamp',i.stamp_data,'notify',notify,'dealId',d.id);
  proof:=encode(sha256(convert_to(message::text,'UTF8')),'hex');
  if p_proof is null then return message||jsonb_build_object('proof',proof); end if;
  if p_proof is distinct from proof or r.contact_email is null or
     r.contact_email !~ '^[^@,;<>[:space:][:cntrl:]]+@[^@,;<>[:space:][:cntrl:]]+$' then raise exception 'RECEIPT_CHANGED'; end if;
  update bao_receipt.delivery set status='attempting',started_at=clock_timestamp() where receipt_id=r.id;
  return jsonb_build_object('claimed',true,'attempt',l.attempt,'id',r.id);
end $$;

-- A lost acknowledgement can be replayed without another provider call.
-- Delayed acceptance must carry unique evidence and preserve first_unknown_at.
create function public.phase1_finish_receipt_note(p_receipt uuid,p_attempt uuid,p_status text,p_provider text)
returns boolean language plpgsql security definer set search_path='' as $$
declare l bao_receipt.delivery;
begin
  if auth.role() is distinct from 'service_role' then raise exception 'RECEIPT_DENIED'; end if;
  if p_status is null or p_status not in ('accepted','unknown','rejected')
    or (p_status='accepted')<>(p_provider is not null)
    or p_provider !~ '^[A-Za-z0-9_.:-]{1,255}$' then raise exception 'RECEIPT_RESULT'; end if;
  select * into l from bao_receipt.delivery where receipt_id=p_receipt and attempt=p_attempt for update;
  if not found then raise exception 'RECEIPT_UNKNOWN'; end if;
  if l.status=p_status and l.provider_id is not distinct from p_provider then return true; end if;
  if l.status<>'attempting' and not (l.status='unknown' and p_status='accepted') then raise exception 'RECEIPT_CHANGED'; end if;
  update bao_receipt.delivery set status=p_status,provider_id=p_provider,finished_at=clock_timestamp(),
    first_unknown_at=case when p_status='unknown' then clock_timestamp() else first_unknown_at end
    where receipt_id=p_receipt;
  return true;
end $$;

create function public.phase1_receipt_delivery_review()
returns table(receipt_id uuid,deal_id uuid,status text,created_at timestamptz,created_by uuid)
language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception 'RECEIPT_DENIED'; end if;
  return query select l.receipt_id,r.deal_id,l.status,l.created_at,coalesce(r.received_by,r.created_by)
    from bao_receipt.delivery l join public.deal_receipts r on r.id=l.receipt_id;
end $$;
revoke all on all functions in schema bao_receipt from public,anon,authenticated;
revoke all on function public.phase1_receipt_note(text,uuid,uuid,text),
  public.phase1_finish_receipt_note(uuid,uuid,text,text) from public,anon,authenticated;
grant execute on function public.phase1_receipt_note(text,uuid,uuid,text),
  public.phase1_finish_receipt_note(uuid,uuid,text,text) to service_role;
revoke all on function public.phase1_receipt_delivery_review() from public,anon;
grant execute on function public.phase1_receipt_delivery_review() to authenticated;
