-- Only on a newly verified, empty local Supabase with a single synthetic sales identity.
-- Inputs: actor UUID and first client UUID. No existing records are used.
begin;
set local statement_timeout='30s';
do $$
declare seller uuid:='__ACTOR__'; first_customer uuid:='__CLIENT__'; buyer uuid; contact uuid;
  d uuid; v jsonb; payload jsonb; product uuid; doc uuid; seed integer;
begin
  if (select count(*) from public.deals)<>0 or (select count(*) from auth.users)<>1
    or not exists(select 1 from public.profiles where id=seller and role='sales')
    then raise exception 'Not an empty synthetic sales cohort'; end if;
  perform set_config('request.jwt.claims',jsonb_build_object('role','authenticated','sub',seller)::text,true);
  for j in 1..20 loop
    buyer:=case j when 1 then first_customer else gen_random_uuid() end;
    contact:=gen_random_uuid();
    insert into public.clients(id,company_name,email) values(buyer,'試験カフェ '||lpad(j::text,2,'0'),'sample-'||j||'@example.test');
    insert into public.client_contacts(id,client_id,name,email,is_primary)
      values(contact,buyer,'試験担当 '||j,'buyer-'||j||'@example.test',true);
    for k in 1..5 loop
      seed:=5*(j-1)+k; d:=gen_random_uuid();
      insert into public.deals(id,deal_code,deal_name,client_id,contact_id,client_name_text,sales_user_id,desired_delivery_date,waiting_on,simple_status)
        values(d,'PAPER-'||lpad(seed::text,3,'0'),(array['テイクアウト用','春限定','店内用','イベント用','定番'])[k]||' 紙カップ '||lpad(seed::text,3,'0'),
        buyer,contact,'試験カフェ '||lpad(j::text,2,'0'),seller,current_date+14+(k*3),'us','quoting');
      for size in 1..2 loop
        for variant in 1..2 loop
          payload:=jsonb_build_object('deal_id',d,'category_l1','紙カップ','size_mode','capacity',
            'capacity_text',(100*(size+1))::text||'ml','material','紙','print_color_count',variant||'色',
            'quantities',jsonb_build_array(1000,3000,5000),'quantity_unit','個','shipping_mode','sea',
            'shipping_arranger','partner','sample_required',false,'food_inspection_required',true,'accessories','[]'::jsonb,
            'specification',jsonb_build_object('schema_version',1,'template','cup','extra','[]'::jsonb,'drawing',null,
              'fields',jsonb_build_object('capacity',100*(size+1),'rim',90,'base',55,'height',80+size*10,
                'thickness',0.35,'basisWeight',320,'coating','片面PE','lid','90 mm','printing',variant||'色',
                'foodContact','あり','packing','100個箱入り')));
          if variant=2 then payload:=payload||jsonb_build_object('product_id',product,'alternative',true,'variant_label','2色刷り'); end if;
          v:=public.phase1_save_product(gen_random_uuid(),payload);
          product:=(v->>'productId')::uuid;
          if product is null then raise exception 'Product not saved'; end if;
        end loop;
      end loop;
      if k<5 then
        perform public.phase1_handoff_apply(d,gen_random_uuid(),jsonb_build_object(
          'kind','forecast','dateId',null,'day',current_date+18+k,'from',current_date+17+k,'basis','logistics',
          'reason','定期便の到着見込みを確認','nextAt',clock_timestamp()+interval '2 days','evidence','INTERNAL-TEST-SHIP','share',true));
      end if;
      if k<4 then
        perform public.phase1_handoff_apply(d,gen_random_uuid(),jsonb_build_object(
          'kind','add','subject','product','subjectId',product,'party','us','ownerId',seller,
          'importance',case k when 1 then 'critical' else 'review' end,
          'action',case k when 1 then '食品検査の書類を照合' when 2 then '図面の差分を確認' else '納品先の連絡先を確認' end,
          'dueAt',clock_timestamp()+k*interval '1 day','dependsOn',null));
      end if;
      -- One active, historical document to re-check per customer (intentionally
      -- not identical to current prices); do not fabricate signed approvals.
      if k=5 then
        insert into public.documents(deal_id,document_type,document_number,version)
          values(d,'quotation','TEST-Q-'||seed,1) returning id into doc;
        insert into public.client_document_packets(document_id,deal_id,client_id,document_type,snapshot,created_by)
          values(doc,d,buyer,'quotation','{"total":"1100","lines":[]}'::jsonb,seller);
      end if;
    end loop;
  end loop;
end $$;
commit;
analyze public.deals;
analyze public.deal_products;
analyze public.deal_product_variants;
analyze public.deal_quotes;
analyze public.client_document_packets;
analyze bao_handoffs.tasks;
analyze bao_handoffs.dates;
select (select count(*) from public.deals),(select count(*) from public.deal_products),
  (select count(*) from public.deal_product_variants),(select count(*) from public.deal_quotes),
  (select count(*) from bao_handoffs.tasks),(select count(*) from bao_handoffs.dates),
  (select count(*) from public.client_document_packets);
