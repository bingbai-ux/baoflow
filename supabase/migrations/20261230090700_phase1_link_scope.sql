-- Add checks at the three existing public read entry points. Keep the function
-- names, signatures, caller grants, JSON for valid links and stored rows.
-- An invalid address, expired link or cancellation must never reveal the old
-- invoice, bank details, stamp, drawings or choices even via a direct RPC.
create function bao_spec.recipient_matches(d uuid,n text,e text) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.deals a cross join lateral
    (select bao_spec.recipient(a.id) as value) t where a.id=d and a.archived_at is null
      and n is not distinct from (t.value->>'name') and e is not distinct from (t.value->>'email'))
$$;
create function bao_spec.verify_recipient() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if old.status='sent' and new.status not in ('sent','cancelled') and
    (old.expires_at<=clock_timestamp() or not bao_spec.recipient_matches(old.deal_id,old.contact_name,old.contact_email)) then
    raise exception '有効期限または宛先が変わりました。最新のリンクを確認してください';
  end if;
  return new;
end $$;
create trigger phase1_offer_recipient before update of status on public.price_offers
 for each row execute function bao_spec.verify_recipient();
create trigger phase1_agreement_recipient before update of status on public.order_agreements
 for each row execute function bao_spec.verify_recipient();
revoke all on all functions in schema bao_spec from public,anon,authenticated;

create or replace function public.customer_confirmation_by_token(p_token text)
returns jsonb language sql stable security definer set search_path='' as $$
  select public.phase1_read_confirmation(p_token)
$$;
create or replace function public.price_offer_by_token(p_token text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare o public.price_offers;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('found',false); end if;
  select * into o from public.price_offers where token=p_token;
  if not found or not bao_spec.recipient_matches(o.deal_id,o.contact_name,o.contact_email) then return jsonb_build_object('found',false); end if;
  if o.status='cancelled' or o.expires_at<=clock_timestamp() then
    return jsonb_build_object('found',true,'status',case when o.status='cancelled' then 'cancelled' else 'expired' end);
  end if;
  return jsonb_build_object('found',true,'status',o.status,'snapshot',o.snapshot,'decidedAt',o.decided_at,
    'choices',o.choices,'createdAt',o.created_at,'expiresAt',o.expires_at);
end $$;
create or replace function public.order_agreement_by_token(p_token text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare a public.order_agreements; i public.issuer_companies;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('found',false); end if;
  select * into a from public.order_agreements where token=p_token;
  if not found or not bao_spec.recipient_matches(a.deal_id,a.contact_name,a.contact_email) then return jsonb_build_object('found',false); end if;
  if a.status='cancelled' or a.expires_at<=clock_timestamp() then
    return jsonb_build_object('found',true,'status',case when a.status='cancelled' then 'cancelled' else 'expired' end);
  end if;
  select * into i from public.issuer_companies where id=nullif(a.snapshot->'issuer'->>'id','')::uuid;
  return jsonb_build_object('found',true,'status',a.status,'snapshot',a.snapshot,'agreedAt',a.agreed_at,
    'logo',i.logo_data,'stamp',i.stamp_data);
end $$;
