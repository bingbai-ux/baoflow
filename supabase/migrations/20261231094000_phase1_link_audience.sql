-- Isolated candidate. Do not backfill guessed owners or touch issued documents.
-- An address can belong to several companies. Name/email alone do not identify
-- the company or a particular person, even when both match the current record.
create table bao_spec.link_audience (
  kind text not null check (kind in ('confirmation','offer','agreement')),
  document_id uuid not null,
  company uuid,
  assigned uuid,
  person uuid,
  revoked boolean not null default false,
  primary key(kind,document_id),
  check(revoked or company is not null)
);
alter table bao_spec.link_audience enable row level security;
create view bao_spec.link_documents as
  select 'confirmation'::text kind,id,deal_id,contact_name,contact_email,created_at,
    snapshot->>'client_name' client_label,status,expires_at,confirmed_via via from public.customer_confirmations
  union all
  select 'offer',id,deal_id,contact_name,contact_email,created_at,
    snapshot->>'client_name',status,expires_at,decided_via from public.price_offers
  union all
  select 'agreement',id,deal_id,contact_name,contact_email,created_at,
    snapshot->>'client_name',status,expires_at,agreed_via from public.order_agreements;
revoke all on bao_spec.link_documents,bao_spec.link_audience from public,anon,authenticated;

-- A legacy link needs evidence from that edition and an unambiguous contact
-- already in place when it was issued. Expiry/cancellation are checked by
-- callers so an unchanged audience can still see a safe end-of-link message.
create function bao_spec.link_visible(k text,doc uuid)
returns boolean language sql stable security definer set search_path='' as $$
  select exists (
    select 1 from bao_spec.link_documents r
      join public.deals d on d.id=r.deal_id
      left join public.client_contacts c on c.client_id=d.client_id and c.id=(bao_spec.recipient(d.id)->>'id')::uuid
      left join bao_spec.link_audience a on a.document_id=r.id and a.kind=r.kind
    where r.kind=k and r.id=doc and d.archived_at is null and d.client_id is not null
      and (d.contact_id is null or d.contact_id=c.id)
      and r.contact_name is not distinct from c.name
      and r.contact_email is not distinct from nullif(btrim(c.email),'')
      and case when a.document_id is not null then
        not a.revoked and a.company=d.client_id and a.assigned is not distinct from d.contact_id
        and a.person is not distinct from c.id
      else
        nullif(btrim(d.client_name_text),'') is not null and r.client_label=d.client_name_text
        and c.created_at<=r.created_at and c.updated_at<=r.created_at
        and nullif(btrim(r.contact_email),'') is not null and nullif(btrim(c.name),'') is not null
        and not exists(select from public.client_contacts x where x.id<>c.id and lower(btrim(x.email))=lower(r.contact_email))
      end
  )
$$;

create function bao_spec.bind_link() returns trigger
language plpgsql security definer set search_path='' as $$
declare d public.deals; receiver jsonb;
begin
  perform bao_receipt.lock_audience(new.deal_id);
  select * into strict d from public.deals where id=new.deal_id;
  receiver:=bao_spec.recipient(d.id);
  if d.client_id is null or (d.contact_id is not null and (receiver->>'id')::uuid is distinct from d.contact_id)
     or new.contact_name is distinct from receiver->>'name' or new.contact_email is distinct from receiver->>'email'
     then raise exception '発行先の取引先と担当者を確認してください';end if;
  -- A manually shared link without an email must also be bound to the
  -- original company. The first assignment of a person invalidates it.
  insert into bao_spec.link_audience(kind,document_id,company,assigned,person)
    values(tg_argv[0],new.id,d.client_id,d.contact_id,(receiver->>'id')::uuid);
  return null;
end $$;
create trigger phase1_confirmation_bind after insert on public.customer_confirmations
 for each row execute function bao_spec.bind_link('confirmation');
create trigger phase1_offer_bind after insert on public.price_offers
 for each row execute function bao_spec.bind_link('offer');
create trigger phase1_agreement_bind after insert on public.order_agreements
 for each row execute function bao_spec.bind_link('agreement');

-- Irreversible for the affected edition only. Reverting a reassignment, a
-- change to the addressee, or an archive must never restore a shared URL.
create function bao_spec.revoke_link() returns trigger
language plpgsql security definer set search_path='' as $$
declare old_org uuid; new_org uuid; old_person uuid;
begin
  if tg_table_name='deals' then
    insert into bao_spec.link_audience(kind,document_id,revoked)
      select kind,id,true from bao_spec.link_documents where deal_id=old.id
      on conflict(kind,document_id) do update set revoked=true where not link_audience.revoked;
    return null;
  end if;
  if tg_op<>'INSERT' then old_org:=old.client_id;old_person:=old.id;end if;
  if tg_op<>'DELETE' then new_org:=new.client_id;end if;
  insert into bao_spec.link_audience(kind,document_id,revoked)
    select r.kind,r.id,true from public.deals d
      join bao_spec.link_documents r on r.deal_id=d.id
      left join bao_spec.link_audience a on a.document_id=r.id and a.kind=r.kind
    where d.client_id in (old_org,new_org) and a.revoked is not true
      and ((d.contact_id is null and not bao_spec.link_visible(r.kind,r.id))
        or (d.client_id=old_org and (a.person=old_person or (a.document_id is null and d.contact_id=old_person))
          and not bao_spec.link_visible(r.kind,r.id)))
    on conflict(kind,document_id) do update set revoked=true where not link_audience.revoked;
  return null;
end $$;
create trigger phase1_link_deal_change after update of client_id,contact_id,archived_at on public.deals
  for each row when ((old.client_id,old.contact_id,old.archived_at) is distinct from (new.client_id,new.contact_id,new.archived_at))
  execute function bao_spec.revoke_link();
create trigger phase1_link_person_change after update of client_id,name,email,is_primary on public.client_contacts
  for each row when ((old.client_id,old.name,old.email,old.is_primary) is distinct from (new.client_id,new.name,new.email,new.is_primary))
  execute function bao_spec.revoke_link();
create trigger phase1_link_person_removed after delete on public.client_contacts for each row execute function bao_spec.revoke_link();
create trigger phase1_link_person_added after insert on public.client_contacts for each row execute function bao_spec.revoke_link();

create function bao_spec.check_link() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.status=old.status or new.status='cancelled' then return new;end if;
  perform bao_receipt.lock_audience(old.deal_id);
  if old.expires_at<=clock_timestamp() or not bao_spec.link_visible(tg_argv[0],old.id) then
    raise exception '有効期限または宛先が変わりました。最新のリンクを確認してください';
  end if;
  return new;
end $$;
create trigger phase1_confirmation_recipient before update of status on public.customer_confirmations
 for each row execute function bao_spec.check_link('confirmation');
create trigger phase1_offer_recipient before update of status on public.price_offers
 for each row execute function bao_spec.check_link('offer');
create trigger phase1_agreement_recipient before update of status on public.order_agreements
 for each row execute function bao_spec.check_link('agreement');

create function bao_spec.verify_claim() returns trigger
language plpgsql security definer set search_path='' as $$
declare d uuid;
begin
  select deal_id into strict d from bao_spec.link_documents where id=new.record_id and kind=new.kind;
  perform bao_receipt.lock_audience(d);
  if not bao_spec.link_visible(new.kind,new.record_id) then raise exception '発行時の宛先と一致しません';end if;
  return new;
end $$;
create trigger phase1_link_request_check before insert on public.phase1_link_attempts
 for each row when (new.kind<>'receipt') execute function bao_spec.verify_claim();

-- Keep the original four mark_* signatures. A response belongs to exactly
-- one attempt and creator, including an uncertain or rejected response.
create function bao_spec.link_result() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.send_status is not null or old.sent_at is not null or new.sent_at is null or new.send_status is null
     or not exists(select from public.phase1_link_attempts x where x.kind=tg_argv[0] and x.record_id=old.id
       and x.created_by=auth.uid() and x.created_by=old.created_by) then
    raise exception '送付履歴を確認してください。未予約または記録済みの結果は変更できません';
  end if;
  return new;
end $$;
create trigger phase1_confirmation_result before update of send_status,sent_at on public.customer_confirmations
 for each row execute function bao_spec.link_result('confirmation');
create trigger phase1_offer_result before update of send_status,sent_at on public.price_offers
 for each row execute function bao_spec.link_result('offer');
create trigger phase1_agreement_result before update of send_status,sent_at on public.order_agreements
 for each row execute function bao_spec.link_result('agreement');
create trigger phase1_receipt_result before update of send_status,sent_at on public.deal_receipts
 for each row execute function bao_spec.link_result('receipt');
revoke all on all functions in schema bao_spec from public,anon,authenticated;
