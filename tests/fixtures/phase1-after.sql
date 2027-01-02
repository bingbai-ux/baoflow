do $$
declare c text; o text; a text;
begin
  if to_regnamespace('bao_spec') is null then raise exception 'Upgrade did not run'; end if;
  if (select count(*) from public.deals)<>10 or (select count(*) from public.deal_quotes)<>10
    or (select sum(quantity) from public.deal_quotes)<>10000 or (select count(*) from public.customer_confirmations)<>10
    or (select count(*) from public.price_offers)<>6 or (select count(*) from public.order_agreements)<>3
    or (select sum((snapshot->>'total_jpy')::bigint) from public.order_agreements)<>83589
    or exists(select 1 from public.deal_product_variants where spec_revision is not null or specification is not null or quantity_unit is not null)
    or exists(select 1 from public.deal_quotes where price_revision is not null or quantity_unit is not null)
    then raise exception 'Legacy quantity, amount, approval, or unknown field changed';end if;
  select token into strict c from public.customer_confirmations where expires_at<clock_timestamp();
  select token into strict o from public.price_offers where expires_at<clock_timestamp();
  select token into strict a from public.order_agreements where expires_at<clock_timestamp();
  if exists(select 1 from unnest(array[
      public.customer_confirmation_by_token(c),public.phase1_read_confirmation(c),public.price_offer_by_token(o),public.order_agreement_by_token(a)
    ]) x where x is distinct from '{"found":true,"status":"expired"}'::jsonb)
    or public.order_agreement_by_token(c) is distinct from '{"found":false}'::jsonb
    or public.price_offer_by_token(a) is distinct from '{"found":false}'::jsonb
    or public.phase1_read_confirmation(o) is distinct from '{"found":false}'::jsonb
    then raise exception 'Old, expired or wrong-purpose link returned business data';end if;
  select token into strict c from public.customer_confirmations where deal_id=(select id from public.deals where deal_code='QA-1');
  select token into strict o from public.price_offers where deal_id=(select id from public.deals where deal_code='QA-2');
  select token into strict a from public.order_agreements where deal_id=(select id from public.deals where deal_code='QA-3');
  if public.phase1_read_confirmation(c)#>>'{snapshot,items,0,name}' is distinct from 'Existing paper cup'
      or public.price_offer_by_token(o)#>>'{snapshot,items,0,options,0,quantity}' is distinct from '1000'
      or (public.order_agreement_by_token(a)#>>'{snapshot,total_jpy}')::bigint is distinct from 27863
      then raise exception 'Unchanged legacy snapshot no longer available';end if;
  perform public.confirm_customer_confirmation(c);
  perform public.decide_price_offer(o,'approve');
  perform public.agree_order_agreement(a);
  if public.customer_confirmation_by_token(c)->>'status' is distinct from 'confirmed'
    or public.price_offer_by_token(o)->>'status' is distinct from 'approved'
    or public.order_agreement_by_token(a)->>'status' is distinct from 'agreed'
    then raise exception 'Legacy decision not recorded'; end if;
  -- An edit followed by a revert must not resurrect a previously shared link.
  update public.deal_product_variants v set size_note='420ml'
   from public.deal_products p join public.deals d1 on d1.id=p.deal_id
   where v.product_id=p.id and d1.deal_code in ('QA-4','QA-5','QA-6');
  update public.deal_product_variants set size_note='350ml' where size_note='420ml';
  select token into strict c from public.customer_confirmations where deal_id=(select id from public.deals where deal_code='QA-4');
  select token into strict o from public.price_offers where deal_id=(select id from public.deals where deal_code='QA-5');
  select token into strict a from public.order_agreements where deal_id=(select id from public.deals where deal_code='QA-6');
  if public.phase1_read_confirmation(c)->>'status' is distinct from 'stale' then raise exception 'Missing stale state';end if;
  begin
    perform public.confirm_customer_confirmation(c);raise exception 'Stale confirmation accepted';
  exception when others then if sqlerrm not like '%確認内容が変わり%' then raise;end if;end;
  begin
    perform public.decide_price_offer(o,'approve');raise exception 'Stale price accepted';
  exception when others then if sqlerrm !~ '再見積|最新|現在の仕様' then raise;end if;end;
  begin
    perform public.agree_order_agreement(a);raise exception 'Stale contract accepted';
  exception when others then if sqlerrm !~ '再見積|最新|現在の仕様' then raise;end if;end;
  if exists(select 1 from public.order_agreements where token=a and status<>'sent')
    or exists(select 1 from public.price_offers where token=o and status<>'sent')
    or exists(select 1 from public.customer_confirmations where token=c and status<>'pending')
    then raise exception 'Failed decision did not roll back';end if;
  begin
  update public.client_contacts set email='different@example.test' where email='synthetic-customer@example.test';
  if public.order_agreement_by_token(a) is distinct from '{"found":false}'::jsonb or
     public.customer_confirmation_by_token(c) is distinct from '{"found":false}'::jsonb or
     public.price_offer_by_token(o) is distinct from '{"found":false}'::jsonb then
    raise exception 'New contact can use previous link';end if;
  update public.client_contacts set email='synthetic-customer@example.test' where email='different@example.test';
  if public.phase1_read_confirmation(c)?'snapshot' or public.price_offer_by_token(o)?'snapshot'
    or public.order_agreement_by_token(a)?'snapshot' then raise exception 'Old link revived by reverting the contact';end if;
  raise exception 'EMAIL_ROLLBACK';
  exception when raise_exception then if sqlerrm<>'EMAIL_ROLLBACK' then raise;end if;end;
  select token into strict c from public.customer_confirmations where deal_id=(select id from public.deals where deal_code='QA-10');
  update public.customer_confirmations set status='cancelled' where token=c;
  update public.order_agreements set status='cancelled' where token=a;
  update public.price_offers set status='cancelled' where token=o;
  if exists(select 1 from unnest(array[public.customer_confirmation_by_token(c),public.price_offer_by_token(o),
     public.order_agreement_by_token(a)]) x where x is distinct from '{"found":true,"status":"cancelled"}'::jsonb)
     then raise exception 'Cancelled disclosure';end if;
end $$;
