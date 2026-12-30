-- A guard below requires the empty, generated local stack.
do $$begin
  if exists(select 1 from auth.users) or exists(select 1 from public.deals) or to_regnamespace('bao_spec') is not null
      or current_database()<>'postgres' then raise exception 'Expected a fresh pre-upgrade database';end if;
end $$;
insert into auth.users(id,email,raw_user_meta_data) values ('11111111-1111-4111-a111-111111111111','synthetic@example.test','{}');
update public.profiles set role='sales' where id='11111111-1111-4111-a111-111111111111';
insert into public.clients(id,company_name) values ('22222222-2222-4222-a222-222222222222','Synthetic customer');

-- Old custody data has only a free-text warehouse name. It never grants access.
insert into public.inventory_items(id,client_id,item_name,warehouse_name,thumbnail_url)
 values('c0000000-0000-4000-8000-000000000001','22222222-2222-4222-a222-222222222222',
   'Legacy paper cup','Synthetic warehouse','https://images.example.invalid/previous.png');
insert into public.inventory_transactions(item_id,tx_type,quantity_delta,note)
 values('c0000000-0000-4000-8000-000000000001','inbound',100,'Legacy receipt'),
       ('c0000000-0000-4000-8000-000000000001','outbound',-12,'Legacy shipment');
insert into public.factories(id,factory_name,basic_info_completed) values ('44444444-4444-4444-a444-444444444444','Synthetic supplier',true);
insert into public.client_contacts(id,client_id,name,email,is_primary) values ('88888888-8888-4888-a888-888888888888','22222222-2222-4222-a222-222222222222','Test client','synthetic-customer@example.test',true);
insert into public.deals(id,client_id,contact_id,client_name_text,deal_code,deal_name)
 select gen_random_uuid(),'22222222-2222-4222-a222-222222222222','88888888-8888-4888-a888-888888888888','Synthetic customer','QA-'||n,'Synthetic case '||n from generate_series(1,10) n;
insert into public.deal_products(description,deal_id,product_no)
 select 'Existing paper cup',id,1 from public.deals;
insert into public.deal_product_variants(product_id,variant_label,variant_order,size_note)
 select id,'First',0,'350ml' from public.deal_products;
insert into public.deal_quotes(deal_id,variant_id,quantity)
 select p.deal_id,v.id,1000 from public.deal_product_variants v join public.deal_products p on p.id=v.product_id;
set local role authenticated;
set local request.jwt.claim.sub='11111111-1111-4111-a111-111111111111';
do $$
declare d uuid; z uuid; aissuer uuid; i int;
begin
 aissuer:=(public.save_issuer_company('{"name":"Synthetic issuer","postal_code":"1111111","address":"Test address","phone":"0000000000","email":"sales@example.test","registration_number":"T0000000000000","bank_name":"TEST","branch_name":"TEST","account_type":"普通","account_number":"0000000","account_holder":"TEST"}')->>'id')::uuid;
 for i in 1..10 loop
  select id into strict d from public.deals where deal_code='QA-'||i;
  perform public.create_customer_confirmation(d);
  if i in(1,4,7,10) then continue;end if;
  perform public.staff_confirm_customer_confirmation(d);
  select id into strict z from public.deal_quotes where deal_id=d;
  perform public.save_offer_prices_v1(d,jsonb_build_object('exchange_rate',150,'tax_rate',10,'lines',jsonb_build_array(jsonb_build_object('quote_id',z,'factory_unit_price_usd',0.10,'fees_usd',20,'freight_usd',10,'selling_price_jpy',25.33))));
  perform public.create_price_offer(d);
  if i in(2,5,8) then continue;end if;
  perform public.staff_decide_price_offer(d,'approve');
  perform public.create_order_agreement(d,current_date,current_date+30,aissuer);
 end loop;
end $$;
reset role;
update public.customer_confirmations set expires_at=now()-interval '1 second' where deal_id=(select id from public.deals where deal_code='QA-7');
update public.price_offers set expires_at=now()-interval '1 second' where deal_id=(select id from public.deals where deal_code='QA-8');
update public.order_agreements set expires_at=now()-interval '1 second' where deal_id=(select id from public.deals where deal_code='QA-9');
