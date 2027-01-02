-- Retain v2 addressing, canonical selection, number allocation, request recovery,
-- form TTL, immutable snapshots and response validation. Extend its frozen lines.
create function bao_spec.freeze_lines(d uuid,lines jsonb) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare x jsonb; p public.deal_products; v public.deal_product_variants; a jsonb:='[]'; pub jsonb; customer text;
begin
  select client_name_text into customer from public.deals where id=d and archived_at is null;
  if not found then raise exception '案件が見つかりません'; end if;
  for x in select value from jsonb_array_elements(lines) loop
    select * into strict p from public.deal_products where id=(x->>'product_id')::uuid and deal_id=d;
    select * into strict v from public.deal_product_variants where id=(x->>'variant_id')::uuid and product_id=p.id;
    if not to_jsonb(bao_spec.candidates(v)) @> (x->'quantities') then raise exception '依頼数量が変わりました'; end if;
    pub:=x||bao_spec.attributes(v)||jsonb_build_object('category_note',p.category_note,
      'spec_revision',coalesce(v.spec_revision,v.id),'diagram',bao_spec.diagram(v.id,v.spec_revision),'pending_fields',bao_spec.check_spec(v.specification),
      'food_inspection_required',p.food_inspection_required,'sample_required',p.sample_required);
    if nullif(btrim(customer),'') is not null and length(btrim(customer))>=2 and strpos(lower(pub::text),lower(btrim(customer)))>0 then
      raise exception '工場向けの明細に顧客名があります。共有内容を確認してください'; end if;
    a:=a||jsonb_build_array(pub);
  end loop;
  return a;
end $$;
create function public.phase1_preview_rfq(p_deal_id uuid,p_selection jsonb,p_factory_ids uuid[],
  p_pending_factories jsonb default '[]',p_deadline date default null,p_message text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb; customer text;
begin
  r:=public.preview_rfq_v2(p_deal_id,p_selection,p_factory_ids,p_pending_factories,p_deadline,p_message);
  if not bao_spec.current_confirmation(p_deal_id) then raise exception '顧客に最新の仕様と数量を再確認してください'; end if;
  if p_deadline is not null and p_deadline<(now() at time zone 'Asia/Tokyo')::date then raise exception '回答期限を確認してください'; end if;
  select nullif(btrim(client_name_text),'') into customer from public.deals where id=p_deal_id;
  if (length(customer)>=2 and strpos(lower(coalesce(p_message,'')),lower(customer))>0)
    or coalesce(p_message,'') ~* '(販売単価|売価|売値|利益率|粗利|selling_price|customer_price)[ 　:=：¥￥0-9]' then
    raise exception '依頼文に顧客名または販売情報が含まれています'; end if;
  return jsonb_set(r,'{requested_lines}',bao_spec.freeze_lines(p_deal_id,r->'requested_lines'));
end $$;

-- No mutable session flags. Only the reviewed v2 request in this transaction
-- can authorize creation of the external forms. An error aborts the entire RFQ.
create table bao_spec.rfq_review (
  tx bigint primary key, deal_id uuid not null, actor uuid not null, lines jsonb not null
);
alter table bao_spec.rfq_review enable row level security;
revoke all on bao_spec.rfq_review from public,anon,authenticated;

create function public.phase1_create_rfq(p_request_id uuid,p_deal_id uuid,p_selection jsonb,p_expected jsonb,p_factory_ids uuid[],
  p_pending_factories jsonb default '[]',p_deadline date default null,p_message text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb; reviewed jsonb; original jsonb;
begin
  r:=bao_spec.begin_command(p_request_id,p_deal_id,'rfq',jsonb_build_object('selection',p_selection,'expected',p_expected,
    'factories',p_factory_ids,'pending',p_pending_factories,'deadline',p_deadline,'message',p_message));
  if r is not null then
    select result into strict r from public.rfq_creation_requests where request_id=p_request_id and created_by=auth.uid();
    return r;
  end if;
  if exists(select 1 from public.rfq_creation_requests where request_id=p_request_id) then raise exception 'Request ID was already used with different input'; end if;
  reviewed:=public.phase1_preview_rfq(p_deal_id,p_selection,p_factory_ids,p_pending_factories,p_deadline,p_message);
  if reviewed is distinct from p_expected then raise exception 'Preview changed. Review again'; end if;
  original:=public.preview_rfq_v2(p_deal_id,p_selection,p_factory_ids,p_pending_factories,p_deadline,p_message);
  if jsonb_set(original,'{requested_lines}',bao_spec.freeze_lines(p_deal_id,original->'requested_lines')) is distinct from reviewed
    then raise exception 'Preview changed. Review again'; end if;
  insert into bao_spec.rfq_review values(txid_current(),p_deal_id,auth.uid(),reviewed->'requested_lines');
  r:=public.create_rfq_v2(p_request_id,p_deal_id,p_selection,original,p_factory_ids,p_pending_factories,p_deadline,p_message);
  delete from bao_spec.rfq_review where tx=txid_current();
  perform bao_spec.finish_command(p_request_id,jsonb_build_object('id',r->>'rfqId'));
  return r;
end $$;

create function bao_spec.rfq_is_current(d uuid,ctx jsonb) returns boolean language sql stable security definer set search_path='' as $$
  select case when ctx->>'spec_schema'='1' then
    jsonb_array_length(ctx->'requested_lines')>0 and not exists(
      select 1 from jsonb_array_elements(ctx->'requested_lines') l
      left join public.deal_product_variants v on v.id::text=l->>'variant_id'
      left join public.deal_products p on p.id=v.product_id and p.deal_id=d and p.id::text=l->>'product_id'
      where p.id is null or nullif(l->'diagram','null'::jsonb) is distinct from bao_spec.diagram(v.id,v.spec_revision)
         or coalesce(v.spec_revision,v.id)::text is distinct from l->>'spec_revision'
         or coalesce(v.quantity_unit,'個') is distinct from l->>'quantity_unit'
         or not to_jsonb(bao_spec.candidates(v)) @> (l->'quantities'))
    else not exists(select 1 from bao_spec.heads where deal_id=d)
      and not exists(select 1 from public.customer_confirmations where deal_id=d) end
$$;
create function bao_spec.form_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare d uuid; chosen jsonb; answer jsonb; line jsonb;
begin
  if new.form_type<>'rfq_response' then return new; end if;
  select r.deal_id into strict d from public.rfq_factory_invitations i join public.rfq_requests r on r.id=i.rfq_id where i.id=new.related_id;
  if tg_op='INSERT' then
    select lines into chosen from bao_spec.rfq_review where tx=txid_current() and actor=auth.uid() and deal_id=d;
    if not found or chosen is distinct from bao_spec.freeze_lines(d,new.context->'requested_lines') then
      raise exception '仕様を固定するため最新の依頼画面で確認してください'; end if;
    new.context:=new.context||jsonb_build_object('spec_schema',1,'requested_lines',chosen);
  elsif new.status='submitted' and old.status='pending' then
    if not coalesce(bao_spec.rfq_is_current(d,old.context),false) then raise exception '仕様が変わりました。新しい依頼をお待ちください'; end if;
    if old.context->>'spec_schema'='1' then
      if nullif(old.context->>'response_deadline','')::date<(now() at time zone 'Asia/Tokyo')::date then raise exception '回答期限が過ぎました'; end if;
      for answer in select value from jsonb_array_elements(new.submission_data->'products') loop
        select value into strict line from jsonb_array_elements(old.context->'requested_lines') l where l->>'variant_id'=answer->>'variant_id';
        if answer->>'quantity_unit' is distinct from line->>'quantity_unit' or answer->>'spec_revision' is distinct from line->>'spec_revision'
          then raise exception '回答の仕様版または数量単位が一致しません'; end if;
      end loop;
    end if;
  end if;
  return new;
end $$;
create trigger phase1_external_guard before insert or update of status on public.external_forms for each row execute function bao_spec.form_guard();

-- Gate the two other entry points (mail reservation and pending supplier import).
create function bao_spec.guard_invitation() returns trigger language plpgsql security definer set search_path='' as $$
declare d uuid; f public.external_forms;
begin
  select r.deal_id into strict d from public.rfq_factory_invitations i join public.rfq_requests r on r.id=i.rfq_id where i.id=new.invitation_id;
  perform 1 from public.deals where id=d and archived_at is null for update;
  if not found then raise exception '案件が終了しています'; end if;
  select x.* into strict f from public.external_forms x join public.rfq_factory_invitations i on i.external_form_id=x.id where i.id=new.invitation_id;
  if not coalesce(bao_spec.rfq_is_current(d,f.context),false) then raise exception '仕様が変更されました。前の依頼は利用できません'; end if;
  if tg_table_name='rfq_email_receipts' and nullif(f.context->>'response_deadline','')::date<(now() at time zone 'Asia/Tokyo')::date
    then raise exception '回答期限が過ぎました'; end if;
  return new;
end $$;
create trigger phase1_reserve_rfq before insert on public.rfq_email_receipts for each row execute function bao_spec.guard_invitation();
create trigger phase1_import_rfq before insert on public.rfq_answer_imports for each row execute function bao_spec.guard_invitation();

create function public.phase1_rfq_context(p_token text) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare r jsonb; ctx jsonb; d uuid; products jsonb;
begin
  r:=public.ext_rfq_context(p_token);
  if r?'error' then return r; end if;
  select f.context,q.deal_id into strict ctx,d from public.external_forms f join public.rfq_factory_invitations i
    on i.external_form_id=f.id and i.id=f.related_id join public.rfq_requests q on q.id=i.rfq_id where f.token=p_token;
  if ctx->>'spec_schema'='1' then
    select jsonb_agg(jsonb_build_object('id',s.pid,'description',s.description,'variants',s.variants) order by s.pos) into products
      from (select x->>'product_id' pid,min(x->>'product_description') description,min(ord) pos,
         jsonb_agg((x-array['product_id','product_description','product_no','variant_id','variant_label','quantities'])||
           jsonb_build_object('id',x->>'variant_id','label',x->>'variant_label','requested_quantities',x->'quantities') order by ord) variants
       from jsonb_array_elements(ctx->'requested_lines') with ordinality l(x,ord) group by x->>'product_id') s;
    r:=jsonb_set(r,'{products}',products);
  end if;
  return r||jsonb_build_object('stale',not coalesce(bao_spec.rfq_is_current(d,ctx),false) or
    coalesce(nullif(ctx->>'response_deadline','')::date<(now() at time zone 'Asia/Tokyo')::date,false));
end $$;
revoke all on all functions in schema bao_spec from public,anon,authenticated;
revoke all on function public.phase1_create_rfq(uuid,uuid,jsonb,jsonb,uuid[],jsonb,date,text),public.phase1_preview_rfq(uuid,jsonb,uuid[],jsonb,date,text) from public,anon;
grant execute on function public.phase1_create_rfq(uuid,uuid,jsonb,jsonb,uuid[],jsonb,date,text),public.phase1_preview_rfq(uuid,jsonb,uuid[],jsonb,date,text) to authenticated;
revoke all on function public.phase1_rfq_context(text) from public;
grant execute on function public.phase1_rfq_context(text) to anon,authenticated;
