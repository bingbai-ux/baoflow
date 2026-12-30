-- A signed, versioned agreement pins its facts. Never invalidate a formal PO
-- by editing a variant, its visible product fields or an approved price in place.
-- New delivery requests and separate date proposals remain available.
create function bao_spec.after_signature(d uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.order_agreements a where a.deal_id=d and a.status='agreed'
     and a.snapshot->>'settlement'='portal') or exists(select 1 from public.factory_purchase_orders o
       where o.deal_id=d and o.status='ordered' and o.snapshot?'spec_revision')
$$;
create function bao_spec.keep_signed_version() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if bao_spec.after_signature(new.deal_id) then
    raise exception '契約時の版は変更できません。変更依頼を引き継ぎに記録し、新しい案件で条件を再確認してください';
  end if;
  return new;
end $$;
create trigger phase1_signed_head before insert or update on bao_spec.heads for each row execute function bao_spec.keep_signed_version();
create trigger phase1_signed_confirmation before insert on public.customer_confirmations for each row execute function bao_spec.keep_signed_version();
create trigger phase1_signed_offer before insert on public.price_offers for each row execute function bao_spec.keep_signed_version();

-- Guard against changing the chosen supplier or deleting a line while keeping
-- the old customer signature. A different, unselected line retains its history.
create function bao_spec.keep_chosen_line() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op<>'INSERT' and old.status::text='approved' and bao_spec.after_signature(old.deal_id) and
    (tg_op='DELETE' or (new.id,new.deal_id,new.factory_id,new.variant_id,new.status,new.factory_response,
      new.quantity,new.moq,new.factory_unit_price_usd,new.selling_price_jpy,new.total_billing_jpy,new.total_billing_tax_jpy)
      is distinct from (old.id,old.deal_id,old.factory_id,old.variant_id,old.status,old.factory_response,
      old.quantity,old.moq,old.factory_unit_price_usd,old.selling_price_jpy,old.total_billing_jpy,old.total_billing_tax_jpy)) then
    raise exception '契約済みの採用明細を変更できません';
  end if;
  if tg_op='DELETE' then return old; end if;
  if new.status::text='approved' and (tg_op='INSERT' or old.status::text is distinct from 'approved') and
     bao_spec.after_signature(new.deal_id) then raise exception '契約後に採用行は追加できません'; end if;
  return new;
end $$;
create trigger phase1_protect_line before insert or update or delete on public.deal_quotes
 for each row execute function bao_spec.keep_chosen_line();

-- The advance is a production gate only. The closing gate compares the agreed
-- gross amount to actual net receipts. A carrier scan, client report or mail
-- receipt cannot settle an invoice. Preserve cancellation reasons and old deals.
create function bao_spec.close_guard() returns trigger
language plpgsql security definer set search_path='' as $$
declare p public.client_document_packets; a public.order_agreements;
begin
  select * into a from public.order_agreements where deal_id=old.id and status='agreed'
    and snapshot->>'settlement'='portal' order by seq desc limit 1;
  if not found then return new; end if;
  if old.simple_status::text<>'delivered' or new.simple_status::text<>'delivered' then
     raise exception 'すべての便を検収してから完了してください'; end if;
  select * into p from public.client_document_packets where deal_id=old.id and document_type='invoice'
    and status='active' and snapshot->>'agreement_id'=a.id::text for update;
  if not found or not bao_spec.customer_funded(old.id,true) or
      (public.client_payment_totals(p.id)->>'net_jpy')::bigint is distinct from (a.snapshot->>'total_jpy')::bigint then
    raise exception '納品後の残額・返金を照合し、請求総額の実着金を確認してください';
  end if;
  return new;
end $$;
create trigger phase1_close before update of archived_at,archive_reason on public.deals for each row
  when (new.archived_at is not null and new.archive_reason='completed' and
    (old.archived_at is null or old.archive_reason is distinct from new.archive_reason))
  execute function bao_spec.close_guard();
revoke all on all functions in schema bao_spec from public,anon,authenticated;
