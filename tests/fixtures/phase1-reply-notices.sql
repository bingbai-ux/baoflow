-- Transaction-scoped, synthetic upgrade rehearsal. No mail provider or external API.
do $$
declare owner_id uuid:='11111111-1111-4111-a111-111111111111'; c text; o text; a text;
  v jsonb; acknowledgement uuid; reply jsonb; summary jsonb;
begin
  if current_database()<>'postgres' or (select count(*) from public.deals where deal_code like 'QA-%')<>10
    then raise exception 'Expected disposable cases';end if;
  update public.deals set sales_user_id=owner_id where deal_code in ('QA-1','QA-2','QA-3');
  update public.profiles set email='test-sales@example.test' where id=owner_id;
  select token into strict c from public.customer_confirmations where deal_id=(select id from public.deals where deal_code='QA-1');
  select token into strict o from public.price_offers where deal_id=(select id from public.deals where deal_code='QA-2');
  select token into strict a from public.order_agreements where deal_id=(select id from public.deals where deal_code='QA-3');
  if exists(select from pg_proc p where p.pronamespace='public'::regnamespace
      and proname in ('phase1_claim_reply_notice','phase1_finish_reply_notice')
      and (has_function_privilege('authenticated',p.oid,'execute') or has_function_privilege('anon',p.oid,'execute'))) then
    raise exception 'Mail receipt function visible to a browser';end if;

  set local role anon;
  foreach v in array array[public.confirm_customer_confirmation(c),public.decide_price_offer(o,'approve'),public.agree_order_agreement(a)] loop
    if v->>'success' is distinct from 'true' or v->>'already' is distinct from 'false'
       or v- 'success'-'already'-'round'-'invoiceNumber'-'totalJpy'<>'{}'::jsonb or v::text like '%@%'
       then raise exception 'A public customer reply returned private fields or failed';end if;
  end loop;
  if public.agree_order_agreement(a)->>'already' is distinct from 'true' then raise exception 'Lost reply was repeated';end if;

  reset role;
  set local role authenticated;
  perform set_config('request.jwt.claim.sub',owner_id::text,true);
  summary:=public.phase1_delivery_review('pending',0);
  if (select count(*) from jsonb_array_elements(summary->'rows') x where x->>'kind' in
    ('confirmation_reply','offer_reply','agreement_reply','agreement_buyer'))<>4 or summary::text like '%@%'
    then raise exception 'Business notices not visible to the team or exposed an address';end if;

  reset role;
  set local role service_role;
  perform set_config('request.jwt.claim.role','service_role',true);
  reply:=public.phase1_claim_reply_notice('agreement',a,'buyer');
  if reply->>'to' is distinct from 'synthetic-customer@example.test' or (reply->>'totalJpy')::int is distinct from 27863
     or public.phase1_claim_reply_notice('agreement',a,'buyer')->>'claimed' is distinct from 'false'
     then raise exception 'Invalid buyer claim';end if;
  acknowledgement:=(reply->>'attempt')::uuid;
  if not public.phase1_finish_reply_notice(acknowledgement,'unknown',null) or
     public.phase1_finish_reply_notice(acknowledgement,'accepted',null) or
     not public.phase1_finish_reply_notice(acknowledgement,'accepted','test-confirmed') or
     not public.phase1_finish_reply_notice(acknowledgement,'accepted','test-confirmed') or
     public.phase1_finish_reply_notice(acknowledgement,'accepted','test-other') or
     public.phase1_finish_reply_notice(acknowledgement,'rejected',null)
     then raise exception 'Outcome or proof mismatch';end if;
  reply:=public.phase1_claim_reply_notice('offer',o,'team');
  if reply->>'to' is distinct from 'test-sales@example.test' or reply->>'status' is distinct from 'approved'
    then raise exception 'Offer notice not available to the active owner';end if;
  if not public.phase1_finish_reply_notice((reply->>'attempt')::uuid,'unknown',null) or
     public.phase1_claim_reply_notice('offer',o,'team')->>'claimed' is distinct from 'false'
     then raise exception 'Unknown result was retried';end if;
  reset role;
  update public.deals set sales_user_id=null where deal_code='QA-1';
  update public.client_contacts set email='other@example.test' where email='synthetic-customer@example.test';
  set local role service_role;
  if public.phase1_claim_reply_notice('confirmation',c,'team')->>'claimed' is distinct from 'false'
     or public.phase1_claim_reply_notice('agreement',a,'team')->>'claimed' is distinct from 'false'
     then raise exception 'Sent after owner or contact change';end if;
  reset role;
end $$;
