-- Reserve an external attempt only after the PDF is ready and mail is
-- configured. A link issued for manual sharing is never a send attempt.
-- The outcome remains on its original document. An interrupted write after
-- acceptance leaves a visible, non-retryable reservation.
create table public.phase1_link_attempts (
  kind text not null check(kind in ('confirmation','offer','agreement','receipt')),
  record_id uuid not null,
  started_at timestamptz not null default clock_timestamp(),
  created_by uuid not null default auth.uid(),
  primary key(kind,record_id)
);
alter table public.phase1_link_attempts enable row level security;
revoke all on public.phase1_link_attempts from public,anon,authenticated;
grant select on public.phase1_link_attempts to authenticated;
create policy staff_link_attempts on public.phase1_link_attempts for select to authenticated
  using ((select public.is_staff()));

create function public.phase1_claim_link_delivery(p_deal_id uuid,p_kind text,p_record_id uuid,p_email text)
returns boolean language plpgsql security definer set search_path='' as $$
declare receiver jsonb; email text; person text;
begin
  perform bao_spec.require_staff(p_deal_id);
  if p_record_id is null or nullif(btrim(p_email),'') is null then return false; end if;
  receiver:=bao_spec.recipient(p_deal_id);
  if p_email is distinct from receiver->>'email' then return false; end if;
  if p_kind='confirmation' then
    select contact_email,contact_name into email,person from public.customer_confirmations
      where id=p_record_id and deal_id=p_deal_id and created_by=auth.uid() and status='pending'
        and send_status is null and expires_at>clock_timestamp() for update;
  elsif p_kind='offer' then
    select contact_email,contact_name into email,person from public.price_offers
      where id=p_record_id and deal_id=p_deal_id and created_by=auth.uid() and status='sent'
        and send_status is null and expires_at>clock_timestamp() for update;
  elsif p_kind='agreement' then
    select contact_email,contact_name into email,person from public.order_agreements
      where id=p_record_id and deal_id=p_deal_id and created_by=auth.uid() and status='sent'
        and send_status is null and expires_at>clock_timestamp() for update;
  elsif p_kind='receipt' then
    select contact_email,contact_name into email,person from public.deal_receipts
      where id=p_record_id and deal_id=p_deal_id and created_by=auth.uid() and status='sent'
        and send_status is null and expires_at>clock_timestamp() for update;
  else return false;
  end if;
  if email is distinct from p_email or person is distinct from receiver->>'name' then return false; end if;
  insert into public.phase1_link_attempts(kind,record_id) values(p_kind,p_record_id)
    on conflict do nothing;
  return found;
end $$;
revoke all on function public.phase1_claim_link_delivery(uuid,text,uuid,text) from public,anon;
grant execute on function public.phase1_claim_link_delivery(uuid,text,uuid,text) to authenticated;
