-- Add checks at the three existing public read entry points. Keep the function
-- names, signatures, caller grants, JSON for valid links and stored rows.
-- An invalid address, expired link or cancellation must never reveal the old
-- invoice, bank details, stamp, drawings or choices even via a direct RPC.
-- The shared company/contact binding and write checks are installed with
-- 20261231094000. Calls stay closed if the candidate set is incomplete.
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
  if not found or not bao_spec.link_visible('offer',o.id) then return jsonb_build_object('found',false); end if;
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
  if not found or not bao_spec.link_visible('agreement',a.id) then return jsonb_build_object('found',false); end if;
  if a.status='cancelled' or a.expires_at<=clock_timestamp() then
    return jsonb_build_object('found',true,'status',case when a.status='cancelled' then 'cancelled' else 'expired' end);
  end if;
  select * into i from public.issuer_companies where id=nullif(a.snapshot->'issuer'->>'id','')::uuid;
  return jsonb_build_object('found',true,'status',a.status,'snapshot',a.snapshot,'agreedAt',a.agreed_at,
    'logo',i.logo_data,'stamp',i.stamp_data);
end $$;
