-- Extend the reviewed RFQ line in place. No backfill, new public RPC, permissions,
-- or additional copy in a customer, contract, or accounting document.
create function bao_spec.supply_day() returns date language sql volatile set search_path='' as $$
  select (clock_timestamp() at time zone 'Asia/Tokyo')::date
$$;

create function bao_spec.supply_until(t jsonb) returns date language plpgsql immutable set search_path='' as $$
declare expiry date; place text:=t->>'named_place';
begin
  if jsonb_typeof(t) is distinct from 'object' then
    raise exception '供給条件が必要です。Delivery terms required / 请填写交货条件';
  end if;
  if t-array['incoterm','named_place','valid_until']<>'{}'::jsonb
    or coalesce(t->>'incoterm','') not in ('FCA','EXW') or jsonb_typeof(t->'named_place') is distinct from 'string'
    or length(place)>200 or place !~ '[^[:space:]　]' or place ~ '[[:cntrl:]<>]'
    or jsonb_typeof(t->'valid_until') is distinct from 'string' or t->>'valid_until' !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    then raise exception '供給条件を確認してください。FCA / EXW, named place and date required / 请填写交货条件、指定地点和有效期'; end if;
  begin
    expiry:=make_date(substr(t->>'valid_until',1,4)::int,substr(t->>'valid_until',6,2)::int,substr(t->>'valid_until',9,2)::int);
  exception when datetime_field_overflow or invalid_datetime_format then
    raise exception '見積の有効期限を確認してください。Invalid date / 有效日期不正确';
  end;
  return expiry;
end $$;

-- Executed after phase1_external_guard. Only a newly issued, typed, reviewed
-- request receives this marker. Never infer the requirement from mutable specs.
create function bao_spec.supply_form() returns trigger language plpgsql security definer set search_path='' as $$
declare lines jsonb; answer jsonb; today date;
begin
  if new.form_type<>'rfq_response' then return new; end if;
  if tg_op='INSERT' then
    if new.context->>'spec_schema'='1' then
      select jsonb_agg(case when x#>>'{specification,template}' in ('cup','bag','box','film')
        then x||jsonb_build_object('supply_terms_required',true) else x end order by pos)
        into lines from jsonb_array_elements(new.context->'requested_lines') with ordinality l(x,pos);
      new.context:=jsonb_set(new.context,'{requested_lines}',lines);
    end if;
    return new;
  end if;
  if not coalesce(old.context->'requested_lines' @> '[{"supply_terms_required":true}]'::jsonb,false) then return new; end if;
  if old.status<>'pending' and (new.submission_data is distinct from old.submission_data or new.status='pending') then
    raise exception '送信済みの供給条件は変更できません。新しい依頼が必要です';
  end if;
  if new.status='submitted' and old.status='pending' then
    today:=bao_spec.supply_day();
    -- ext_submit_rfq separately checks product, version, unit, quantity, uniqueness and completeness.
    for answer in select a from jsonb_array_elements(new.submission_data->'products') a
      join jsonb_array_elements(old.context->'requested_lines') x on x->>'variant_id'=a->>'variant_id'
      where x->>'supply_terms_required'='true' loop
      if bao_spec.supply_until(answer->'supply_terms')<today then
        raise exception '見積の有効期限が過ぎています。Expired (Japan time) / 报价已过期（日本时间）';
      end if;
    end loop;
  end if;
  return new;
end $$;
create trigger z_phase1_supply_form before insert or update of status,submission_data on public.external_forms
  for each row execute function bao_spec.supply_form();

-- The RPC inserts quotes BEFORE it marks the form submitted, and pending
-- supplier import links the factory AFTER inserting the rows. Check the final
-- state within their transaction, including the exact original line, not a
-- subset match. A new price revision may reuse that line but cannot rewrite it.
create function bao_spec.supply_origin() returns trigger language plpgsql security definer set search_path='' as $$
declare line jsonb:=new.factory_response->'line'; terms jsonb:=nullif(line->'supply_terms','null'::jsonb);
  answer jsonb; required boolean; source public.deal_quotes;
begin
  if new.source_type='pricing_revision' and new.pricing_snapshot?'source_quote_id' then
    select * into source from public.deal_quotes where id=(new.pricing_snapshot->>'source_quote_id')::uuid and deal_id=new.deal_id;
    if (terms is not null or source.factory_response#>'{line,supply_terms}' is not null) and
      (source.factory_response,source.factory_id,source.variant_id,source.quantity)
        is distinct from (new.factory_response,new.factory_id,new.variant_id,new.quantity) then
      raise exception '価格改定元の供給条件と一致しません';
    end if;
  end if;
  if new.factory_response->>'invitation_id' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select f.submission_data->'products',x->>'supply_terms_required'='true' into answer,required
      from public.rfq_factory_invitations i join public.rfq_requests r on r.id=i.rfq_id and r.deal_id=new.deal_id
      join public.external_forms f on f.id=i.external_form_id and f.related_id=i.id and f.form_type='rfq_response' and f.status='submitted'
      cross join lateral jsonb_array_elements(f.context->'requested_lines') x
      where i.id=(new.factory_response->>'invitation_id')::uuid and i.factory_id=new.factory_id and x->>'variant_id'=new.variant_id::text;
  end if;
  if terms is null and required is not true then return null; end if;
  if required is not true or terms is null or new.source_type is null or new.source_type not in ('rfq_response','pricing_revision')
    or not exists(select 1 from jsonb_array_elements(answer) a where a=line)
    or new.spec_revision::text is distinct from line->>'spec_revision' or new.quantity_unit is distinct from line->>'quantity_unit'
    or new.quantity is distinct from (line->>'quantity')::numeric or new.moq is distinct from (line->>'moq')::numeric
    or new.factory_unit_price_usd is distinct from (line->>'unit_price_usd')::numeric(12,4)
    then raise exception '供給条件・数量・単価が元の回答と一致しません'; end if;
  return null;
end $$;
create constraint trigger phase1_supply_origin after insert on public.deal_quotes deferrable initially deferred
  for each row when (new.factory_response is not null or new.source_type='pricing_revision')
  execute function bao_spec.supply_origin();

create function bao_spec.supply_quote() returns trigger language plpgsql security definer set search_path='' as $$
declare t jsonb:=nullif(new.factory_response#>'{line,supply_terms}','null'::jsonb);
begin
  if tg_op='UPDATE' and (t is not null or nullif(old.factory_response#>'{line,supply_terms}','null'::jsonb) is not null)
    and (new.factory_response,new.factory_id,new.deal_id,new.variant_id,new.source_type,new.quantity,new.moq,new.factory_unit_price_usd)
      is distinct from (old.factory_response,old.factory_id,old.deal_id,old.variant_id,old.source_type,old.quantity,old.moq,old.factory_unit_price_usd)
    then raise exception '工場の回答・供給条件は変更できません。新しい見積を依頼してください'; end if;
  if t is not null and new.status::text='approved' and (tg_op='INSERT' or old.status is distinct from new.status)
    and bao_spec.supply_until(t)<bao_spec.supply_day()
    then raise exception '見積の有効期限が過ぎています。再提示を依頼してください'; end if;
  return new;
end $$;
create trigger z_phase1_supply_quote before insert or update on public.deal_quotes
  for each row execute function bao_spec.supply_quote();

-- Missing terms on a pre-upgrade quote mean unconfirmed, never an inferred
-- term or a fabricated expiry. The UI labels these historical records.
create function bao_spec.supply_active(t jsonb,today date) returns boolean language plpgsql immutable set search_path='' as $$
begin
  if t is null or t='null'::jsonb then return true; end if;
  return bao_spec.supply_until(t)>=today;
end $$;

-- Extend the existing eligibility check (revision, unit, MOQ). A stale
-- alternative must not prevent another factory's valid option being offered.
create function bao_spec.supply_offer() returns trigger language plpgsql security definer set search_path='' as $$
declare today date:=bao_spec.supply_day(); item jsonb; items jsonb:='[]'; choices jsonb;
begin
  if tg_op='INSERT' and new.snapshot?'revision' then
    for item in select value from jsonb_array_elements(new.snapshot->'items') loop
      select jsonb_agg(opt order by pos) into choices
        from jsonb_array_elements(item->'options') with ordinality a(opt,pos)
        join public.deal_quotes q on q.id=(opt->>'quote_id')::uuid and q.deal_id=new.deal_id
        where bao_spec.supply_active(q.factory_response#>'{line,supply_terms}',today);
      if choices is null then raise exception '有効期限内の見積がありません。新しい見積を依頼してください'; end if;
      items:=items||jsonb_build_array(jsonb_set(item,'{options}',choices));
    end loop;
    new.snapshot:=jsonb_set(new.snapshot,'{items}',items);
  elsif tg_op='UPDATE' and old.status='sent' and new.status='approved' and old.snapshot?'revision' then
    if exists(select 1 from public.deal_quotes q where q.deal_id=new.deal_id and new.choices?q.id::text
      and not bao_spec.supply_active(q.factory_response#>'{line,supply_terms}',today)) then
      raise exception '見積の有効期限が過ぎています。再提示を依頼してください'; end if;
  end if;
  return new;
end $$;
create trigger z_phase1_supply_offer before insert or update of status on public.price_offers
  for each row execute function bao_spec.supply_offer();

-- Check at invoice creation, agreement and authenticated approval. Contract
-- and customer records only contain the existing quote ID, never supply terms.
create function bao_spec.supply_agreement() returns trigger language plpgsql security definer set search_path='' as $$
declare d uuid; s jsonb; today date:=bao_spec.supply_day();
begin
  if tg_table_name='client_document_responses' then
    if new.decision<>'approved' then return new; end if;
    select a.deal_id,a.snapshot into d,s from public.client_document_packets p
      join public.order_agreements a on a.id::text=p.snapshot->>'agreement_id' and a.deal_id=p.deal_id
      where p.id=new.packet_id;
  elsif tg_op='INSERT' or (new.status='agreed' and old.status='sent') then
    d:=new.deal_id; s:=new.snapshot;
  end if;
  if s?'revision' and exists(
    select 1 from jsonb_array_elements(s->'lines') x join public.deal_quotes q on q.id=(x->>'quote_id')::uuid and q.deal_id=d
    where not bao_spec.supply_active(q.factory_response#>'{line,supply_terms}',today)
  ) then raise exception '見積の有効期限が過ぎています。再提示を依頼してください'; end if;
  return new;
end $$;
create trigger z_phase1_supply_agreement before insert or update of status on public.order_agreements
  for each row execute function bao_spec.supply_agreement();
create trigger z_phase1_supply_approval before insert on public.client_document_responses
  for each row execute function bao_spec.supply_agreement();

-- Runs after a_phase1_po, which reconstructs the order and locks the exact
-- adopted quote. Ignore any caller-supplied terms. Existing PO reads/retries
-- remain valid after expiry, only the creation of a new order is checked.
create function bao_spec.supply_order() returns trigger language plpgsql security definer set search_path='' as $$
declare t jsonb;
begin
  new.snapshot:=new.snapshot-'supply_terms';
  select nullif(q.factory_response#>'{line,supply_terms}','null'::jsonb) into t from public.deal_quotes q
    where q.id=new.source_quote_id and q.deal_id=new.deal_id and q.factory_id=new.factory_id;
  if t is not null then
    if bao_spec.supply_until(t)<bao_spec.supply_day() then
      raise exception '工場見積の有効期限が過ぎています。発注前に再見積を依頼してください'; end if;
    new.snapshot:=new.snapshot||jsonb_build_object('supply_terms',t);
  end if;
  return new;
end $$;
create trigger b_phase1_supply_order before insert on public.factory_purchase_orders
  for each row execute function bao_spec.supply_order();

revoke all on function bao_spec.supply_day(),bao_spec.supply_until(jsonb),bao_spec.supply_form(),
  bao_spec.supply_origin(),bao_spec.supply_quote(),bao_spec.supply_active(jsonb,date),bao_spec.supply_offer(),
  bao_spec.supply_agreement(),bao_spec.supply_order() from public,anon,authenticated;
