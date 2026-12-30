-- Run only in the rollback-only rehearsal after the synthetic legacy upgrade.
do $$begin
  if current_database()<>'postgres' or (select count(*) from public.deals where deal_code like 'QA-%')<>10
    then raise exception 'Expected disposable cases';end if;
end $$;
insert into public.clients(id,company_name) values('92222222-2222-4222-a222-222222222222','Second customer');
set local role authenticated;
set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
do $$
declare d uuid; first_contact uuid:='88888888-8888-4888-a888-888888888888';
  org uuid:='22222222-2222-4222-a222-222222222222'; other uuid:='92222222-2222-4222-a222-222222222222';
  second uuid:=gen_random_uuid(); colleague uuid:=gen_random_uuid(); c text; o text; a text; fresh text;
  previous uuid; addr text:='synthetic-customer@example.test';
begin
  select id into strict d from public.deals where deal_code='QA-1';
  select token into strict c from public.customer_confirmations where deal_id=d;
  select token,id into strict o,previous from public.price_offers where deal_id=(select id from public.deals where deal_code='QA-2');
  select token into strict a from public.order_agreements where deal_id=(select id from public.deals where deal_code='QA-3');
  select public.create_customer_confirmation(id)->>'token' into strict fresh from public.deals where deal_code='QA-4';
  insert into public.client_contacts(id,client_id,name,email,is_primary) values (second,other,'Test client',addr,true);
  if public.customer_confirmation_by_token(fresh)->>'found' is distinct from 'true'
      or public.customer_confirmation_by_token(c)?'snapshot' or public.order_agreement_by_token(a)?'snapshot'
      or public.price_offer_by_token(o)?'snapshot' then raise exception 'Ambiguous audience or unrelated organization';end if;
  update public.deals set client_id=other,contact_id=second where deal_code in ('QA-1','QA-2','QA-3','QA-4');
  if (select count(*) from public.deals where client_id=other)<>4 then raise exception 'No synthetic reassignment';end if;
  if public.customer_confirmation_by_token(fresh)?'snapshot' or public.phase1_read_confirmation(c)?'snapshot'
    or public.price_offer_by_token(o)?'snapshot' or public.order_agreement_by_token(a)?'snapshot'
    then raise exception 'Same name and mailbox revealed original company';end if;
  begin
    perform public.phase1_claim_link_delivery((select id from public.deals where deal_code='QA-2'),'offer',previous,addr);
    raise exception 'Reassigned link can be sent';
  exception when raise_exception then if sqlerrm not like '%宛先%' then raise;end if;end;
  update public.deals set client_id=org,contact_id=first_contact where client_id=other;
  delete from public.client_contacts where id=second;
  if public.customer_confirmation_by_token(fresh)?'snapshot' or public.phase1_read_confirmation(c)?'snapshot'
    or public.price_offer_by_token(o)?'snapshot' or public.order_agreement_by_token(a)?'snapshot'
    then raise exception 'Old link revived by restoring original company';end if;
  begin
    perform public.confirm_customer_confirmation(c);raise exception 'Confirmation revived';
  exception when raise_exception then if sqlerrm !~ '宛先|確認内容が変わり' then raise;end if;end;
  begin
    perform public.decide_price_offer(o,'approve');raise exception 'Offer revived';
  exception when raise_exception then if sqlerrm !~ '宛先|再見積|最新|現在の仕様' then raise;end if;end;
  begin
    perform public.agree_order_agreement(a);raise exception 'Agreement revived';
  exception when raise_exception then if sqlerrm !~ '宛先|再見積|最新|現在の仕様' then raise;end if;end;
  fresh:=public.create_customer_confirmation(d)->>'token';
  insert into public.client_contacts(id,client_id,name,email,is_primary) values(colleague,org,'Test client',addr,false);
  if public.phase1_read_confirmation(fresh)->>'found' is distinct from 'true' then raise exception 'Bound contact invalidated by unrelated insert';end if;
  update public.deals set contact_id=colleague where id=d;
  update public.deals set contact_id=first_contact where id=d;
  if public.phase1_read_confirmation(fresh)?'snapshot' then raise exception 'Another person shared name/address';end if;
end $$;
reset role;
