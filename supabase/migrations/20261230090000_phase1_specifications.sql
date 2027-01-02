-- Phase 1 candidate. Additions only. Validate in a disposable database first.
-- These tables were introduced after the general staff-only policy list in 034.
-- External readers use the existing purpose-specific RPCs, never the raw tables.
do $$
declare relation text;
begin
  foreach relation in array array['client_addresses','deal_communications','deal_fees','deal_products',
    'deal_product_variants','external_forms','factory_rfq_responses','rfq_factory_invitations','rfq_requests'] loop
    execute format('alter table public.%I enable row level security', relation);
    execute format('create policy phase1_staff_scope on public.%I as restrictive for all to public using ((select public.is_staff())) with check ((select public.is_staff()))', relation);
    execute format('create policy phase1_internal_access on public.%I for all to authenticated using ((select public.is_staff())) with check ((select public.is_staff()))', relation);
  end loop;
end $$;

create schema bao_spec;
revoke all on schema bao_spec from public,anon,authenticated;
alter table public.deal_product_variants
  add column specification jsonb,
  add column requested_quantities integer[],
  add column quantity_unit text check (quantity_unit in ('個','巻','m','kg')),
  add column spec_revision uuid;
alter table public.deal_quotes
  add column quantity_unit text check (quantity_unit in ('個','巻','m','kg')),
  add column spec_revision uuid;
create index phase1_variant_candidates on public.deal_quotes(variant_id,quantity);
create index phase1_product_variants on public.deal_product_variants(product_id,variant_order,created_at,id);
create index phase1_confirmations_by_deal on public.customer_confirmations(deal_id,created_at desc,id);
create table bao_spec.heads(
  deal_id uuid primary key references public.deals(id) on delete cascade,
  revision uuid not null, generation bigint not null
);
create table bao_spec.commands(
  id uuid primary key, actor uuid not null, action text not null, deal_id uuid not null,
  payload jsonb not null, result jsonb, created_at timestamptz not null default clock_timestamp()
);
alter table bao_spec.heads enable row level security;
alter table bao_spec.commands enable row level security;
revoke all on all tables in schema bao_spec from public,anon,authenticated;

-- Serialize edits, confirmations, submissions and orders on the same deal row.
-- An opaque new revision prevents A -> B -> A from re-enabling a pending signature.
create function bao_spec.bump(d uuid) returns void language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.deals where id=d for update;
  if not found then return; end if;
  insert into bao_spec.heads as h(deal_id,revision,generation) values(d,gen_random_uuid(),1)
    on conflict(deal_id) do update set generation=h.generation+1,revision=excluded.revision;
end $$;

create function bao_spec.require_staff(d uuid) returns void language plpgsql security definer set search_path='' as $$
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '営業・管理者だけが操作できます'; end if;
  perform 1 from public.deals where id=d and archived_at is null for update;
  if not found then raise exception '案件が見つからないか、終了しています'; end if;
end $$;

-- A request receipt belongs to one user, operation, deal and canonical payload.
create function bao_spec.begin_command(k uuid,d uuid,op text,p jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare prior bao_spec.commands;
begin
  perform bao_spec.require_staff(d);
  if k is null or p is null then raise exception '操作の識別子が必要です'; end if;
  insert into bao_spec.commands(id,actor,action,deal_id,payload) values(k,auth.uid(),op,d,p)
    on conflict(id) do nothing;
  select * into strict prior from bao_spec.commands where id=k for update;
  if prior.actor is distinct from auth.uid() or prior.action<>op or prior.deal_id<>d or prior.payload<>p then
    raise exception '同じ操作番号で内容が変わりました。保存結果を確認してください';
  end if;
  return prior.result;
end $$;
create function bao_spec.finish_command(k uuid,r jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
begin
  update bao_spec.commands set result=r where id=k and actor=auth.uid() and result is null;
  if not found then raise exception '操作結果を記録できません'; end if;
  return r;
end $$;

-- Allowed keys, kinds and choices are checked again in PostgreSQL. Empty fields
-- are questions, not manufacturing instructions. The matching TS catalogue is tested.
create function bao_spec.catalog() returns jsonb language sql immutable set search_path='' as $$
  select $catalog$
{"cup":{"capacity":["decimal",true,null,null],"rim":["decimal",true,null,null],"base":["decimal",true,null,null],"height":["decimal",true,null,null],"thickness":["decimal",true,null,null],"basisWeight":["decimal",false,null,null],"coating":["choice",true,["片面PE","両面PE","PLA","水性","なし","その他","要確認"],null],"coatingDetail":["text",true,null,["coating","その他"]],"lid":["text",true,null,null],"printing":["text",true,null,null],"foodContact":["choice",true,["あり","なし","要確認"],null],"packing":["text",true,null,null]},
"bag":{"width":["decimal",true,null,null],"height":["decimal",true,null,null],"gusset":["decimal",true,null,null],"paper":["text",true,null,null],"basisWeight":["decimal",true,null,null],"handle":["text",true,null,null],"printing":["text",true,null,null],"load":["decimal",true,null,null],"packing":["text",true,null,null]},
"box":{"basis":["choice",true,["内寸","外寸"],null],"width":["decimal",true,null,null],"height":["decimal",true,null,null],"depth":["decimal",true,null,null],"paper":["text",true,null,null],"thickness":["decimal",true,null,null],"seal":["text",true,null,null],"printing":["text",true,null,null],"foodContact":["choice",true,["あり","なし","要確認"],null],"assembly":["choice",true,["組み立て","平納"],null],"packing":["text",true,null,null]},
"film":{"layers":["text",true,null,null],"width":["decimal",true,null,null],"thickness":["decimal",true,null,null],"pitch":["decimal",true,null,null],"length":["decimal",true,null,null],"weight":["decimal",true,null,null],"outer":["decimal",true,null,null],"core":["decimal",true,null,null],"side":["choice",true,["外巻き","内巻き","要確認"],null],"winding":["choice",true,["時計回り（基準面を指定）","反時計回り（基準面を指定）","図面で指定","要確認"],null],"view":["text",true,null,null],"seal":["text",true,null,null],"machine":["text",true,null,null],"tape":["choice",true,["左（基準面を指定）","中央","右（基準面を指定）","図面で指定","なし","要確認"],null],"tapeDetail":["text",false,null,null],"splice":["integer",true,null,null],"splicePosition":["text",false,null,null],"mark":["text",true,null,null],"diagram":["text",true,null,null],"use":["text",true,null,null]},
"custom":{}}
  $catalog$::jsonb
$$;

-- A blank, whitespace or a pending answer may travel in an RFQ, never a PO.
create function bao_spec.unresolved(v text) returns boolean language sql immutable set search_path='' as $$
  select regexp_replace(coalesce(v,''),'^[[:space:]　]+|[[:space:]　]+$','','g') in ('','要確認','未定','未確認')
$$;
create function bao_spec.check_spec(s jsonb) returns text[] language plpgsql immutable set search_path='' as $$
declare defs jsonb; k text; f jsonb; val jsonb; d jsonb; h jsonb; missing text[]:='{}'; labels text[]:='{}';
begin
  if s is null then return missing; end if;
  defs:=bao_spec.catalog()->(s->>'template');
  if jsonb_typeof(s) is distinct from 'object' or s->'schema_version' is distinct from '1'::jsonb
    or s-array['template','schema_version','fields','extra','drawing']<>'{}'::jsonb or defs is null
    or jsonb_typeof(s->'fields') is distinct from 'object' or jsonb_typeof(s->'extra') is distinct from 'array'
    or jsonb_array_length(s->'extra')>20 or octet_length(s::text)>60000
    or exists(select 1 from jsonb_object_keys(s->'fields') a where not(defs?a))
    then raise exception '仕様テンプレートと項目を確認してください'; end if;
  for k,f in select * from jsonb_each(defs) loop
    val:=s->'fields'->k;
    if f->3 <> 'null'::jsonb and (s->'fields'->>(f#>>'{3,0}')) is distinct from (f#>>'{3,1}') then
      if val is not null then raise exception '表示条件と異なる項目があります'; end if;
      continue;
    end if;
    if val is null or bao_spec.unresolved(val#>>'{}') then
      if val is not null and jsonb_typeof(val)<>'string' then raise exception '入力形式を確認してください'; end if;
      if val is not null and f->>0='choice' and not(f->2 ? (val#>>'{}')) then raise exception '選択肢を確認してください'; end if;
      if val is not null and f->>0 in ('decimal','integer') then raise exception '数値を確認してください'; end if;
      if (f->>1)::boolean then missing:=array_append(missing,k); end if;
      continue;
    end if;
    if f->>0 in ('decimal','integer') then
      if jsonb_typeof(val)<>'number' or val::numeric>1000000000 or val::numeric<0
         or (k<>'splice' and val::numeric=0) or (f->>0='integer' and trunc(val::numeric)<>val::numeric) then
         raise exception '数値の範囲または単位が不正です'; end if;
    elsif jsonb_typeof(val)<>'string' or length(btrim(val#>>'{}')) not between 1 and 1000
         or (f->>0='choice' and not(f->2 ? (val#>>'{}'))) then raise exception '選択肢または入力内容を確認してください';
    end if;
  end loop;
  for h in select value from jsonb_array_elements(s->'extra') loop
    if jsonb_typeof(h)<>'object' or h-array['label','value','unit']<>'{}'::jsonb
      or jsonb_typeof(h->'label') is distinct from 'string' or jsonb_typeof(h->'value') is distinct from 'string'
      or jsonb_typeof(h->'unit') is distinct from 'string' or length(btrim(h->>'label')) not between 1 and 64
      or length(btrim(h->>'value')) not between 1 and 500 or length(h->>'unit')>16 or btrim(h->>'label')=any(labels) then
      raise exception '追加仕様を確認してください';
    end if;
    if bao_spec.unresolved(h->>'label') or bao_spec.unresolved(h->>'value') then missing:=array_append(missing,'extra'); end if;
    labels:=array_append(labels,btrim(h->>'label'));
  end loop;
  d:=s->'drawing';
  if d is not null and d<>'null'::jsonb then
    if jsonb_typeof(d)<>'object' or d-array['number','version','position']<>'{}'::jsonb or d::text~'://|[<>]' or
       exists(select 1 from unnest(array['number','version','position']) x where jsonb_typeof(d->x) is distinct from 'string' or length(btrim(d->>x)) not between 1 and 120)
      then raise exception '図面番号・版・参照位置を確認してください'; end if;
    if exists(select 1 from unnest(array['number','version','position']) x where bao_spec.unresolved(d->>x)) then
      missing:=array_append(missing,'drawing'); end if;
  elsif s->>'template' in ('box','film') then missing:=array_append(missing,'drawing'); end if;
  if s->>'template'='film' then
    if s#>>'{fields,tape}'<>'なし' and bao_spec.unresolved(s#>>'{fields,tapeDetail}') then missing:=array_append(missing,'tapeDetail'); end if;
    if (s#>>'{fields,splice}')::numeric>0 and bao_spec.unresolved(s#>>'{fields,splicePosition}') then missing:=array_append(missing,'splicePosition'); end if;
  end if;
  return missing;
end $$;

create function bao_spec.candidates(v public.deal_product_variants) returns integer[] language sql stable set search_path='' as $$
  select coalesce(v.requested_quantities,array(select distinct q.quantity from public.deal_quotes q
    where q.variant_id=v.id and q.quantity>0 order by q.quantity))
$$;

-- Keep the factory projection explicit. Neither product_memo, other_notes, client
-- names, internal prices, addresses nor another supplier's response belong here.
create function bao_spec.attributes(v public.deal_product_variants) returns jsonb language sql immutable set search_path='' as $$
  select jsonb_build_object(
    'variant_label',v.variant_label,'size_mode',v.size_mode,'width_mm',v.width_mm,'height_mm',v.height_mm,
    'depth_mm',v.depth_mm,'diameter_mm',v.diameter_mm,'capacity_text',v.capacity_text,'size_note',v.size_note,
    'material',v.material,'material_note',v.material_note,'print_color_count',v.print_color_count,
    'print_method',v.print_method,'print_note',v.print_note,'color_description',v.color_description,
    'pantone_colors',v.pantone_colors,'processing',v.processing,'accessories',v.accessories,
    'accessories_note',v.accessories_note,'specification',v.specification,'quantity_unit',coalesce(v.quantity_unit,'個'))
$$;

create function bao_spec.variant_changed() returns trigger language plpgsql security definer set search_path='' as $$
declare d uuid; touched boolean;
begin
  if tg_op='DELETE' then
    select deal_id into d from public.deal_products where id=old.product_id;
    perform bao_spec.bump(d); return old;
  end if;
  if tg_op='UPDATE' and old.product_id<>new.product_id then raise exception '仕様を別商品へ移せません'; end if;
  if new.requested_quantities is not null and (cardinality(new.requested_quantities) not between 1 and 100
     or exists(select 1 from unnest(new.requested_quantities) x where x is null or x not between 1 and 100000000)
     or new.requested_quantities<>array(select distinct x from unnest(new.requested_quantities) x order by x))
     then raise exception '見積数量の入力を確認してください'; end if;
  if new.specification is not null then
    perform bao_spec.check_spec(new.specification);
    if new.quantity_unit is null or new.requested_quantities is null then raise exception '見積数量と単位を選択してください'; end if;
  end if;
  if tg_op='UPDATE' and old.specification is not null and (new.specification is null or
     old.specification->>'template' is distinct from new.specification->>'template') then
    raise exception '異なる仕様テンプレートは別の仕様案として登録してください';
  end if;
  if tg_op='UPDATE' and coalesce(old.quantity_unit,'個') is distinct from coalesce(new.quantity_unit,'個')
     and (old.quantity_unit is not null or exists(select 1 from public.deal_quotes q where q.variant_id=new.id and
       (q.factory_id is not null or q.status::text is distinct from 'drafting' or q.factory_unit_price_usd is not null or q.selling_price_jpy is not null or q.factory_response is not null))
       or exists(select 1 from public.customer_confirmations c join public.deal_products p on p.deal_id=c.deal_id
          where p.id=new.product_id and (c.created_at >= old.created_at or exists(
            select 1 from jsonb_array_elements(c.snapshot->'items') i where i->>'variant_id'=old.id::text))))
    then raise exception '登録済みの数量は換算できません。別の仕様案を作成してください'; end if;
  touched:=tg_op='INSERT' or bao_spec.attributes(old) is distinct from bao_spec.attributes(new) or
    (pg_trigger_depth()>1 and new.spec_revision is distinct from old.spec_revision);
  if touched or new.requested_quantities is distinct from old.requested_quantities or new.variant_order is distinct from old.variant_order then
    select deal_id into strict d from public.deal_products where id=new.product_id;
    perform bao_spec.bump(d);
  end if;
  new.spec_revision:=case when touched then gen_random_uuid() else old.spec_revision end;
  return new;
end $$;
create trigger phase1_variant before insert or update or delete on public.deal_product_variants for each row execute function bao_spec.variant_changed();

create function bao_spec.product_changed() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_op='UPDATE' then
    if old.deal_id is distinct from new.deal_id then raise exception '商品を他案件へ移せません'; end if;
    if (old.description,old.category_l1,old.category_l2,old.category_l3,old.category_note,old.shipping_mode,old.shipping_arranger,
      old.sample_required,old.food_inspection_required,old.product_memo) is distinct from
      (new.description,new.category_l1,new.category_l2,new.category_l3,new.category_note,new.shipping_mode,new.shipping_arranger,
      new.sample_required,new.food_inspection_required,new.product_memo) then
      update public.deal_product_variants set spec_revision=gen_random_uuid() where product_id=new.id;
    elsif old.sort_order is not distinct from new.sort_order and old.product_no=new.product_no then return null;
    end if;
  end if;
  perform bao_spec.bump(coalesce(new.deal_id,old.deal_id));return null;
end $$;
create trigger phase1_product after insert or update or delete on public.deal_products for each row execute function bao_spec.product_changed();

create function bao_spec.deal_changed() returns trigger language plpgsql security definer set search_path='' as $$
begin
  -- Later delivery requests have their own history. They do not revoke the
  -- specification or amend the contract. Branch only for signed portal deals.
  if (old.deal_name,old.deal_code,old.client_id,old.client_name_text,old.brand_text,old.contact_id)
     is not distinct from (new.deal_name,new.deal_code,new.client_id,new.client_name_text,new.brand_text,new.contact_id)
     and exists(select 1 from public.order_agreements a where a.deal_id=new.id and a.status='agreed'
       and a.snapshot->>'settlement'='portal') then return null; end if;
  perform bao_spec.bump(new.id);return null;
end $$;
create trigger phase1_deal after update of deal_name,deal_code,client_id,client_name_text,brand_text,contact_id,desired_delivery_date on public.deals
  for each row when ((old.deal_name,old.deal_code,old.client_id,old.client_name_text,old.brand_text,old.contact_id,old.desired_delivery_date)
    is distinct from (new.deal_name,new.deal_code,new.client_id,new.client_name_text,new.brand_text,new.contact_id,new.desired_delivery_date))
  execute function bao_spec.deal_changed();

-- Old quotes keep their price history and unit. Rebind only empty placeholders.
create function bao_spec.pin_quote() returns trigger language plpgsql security definer set search_path='' as $$
declare v public.deal_product_variants; blank boolean;
begin
  if new.variant_id is null then
    if tg_op='UPDATE' and old.spec_revision is not null and new.variant_id is distinct from old.variant_id and
       exists(select 1 from public.deal_product_variants where id=old.variant_id) then raise exception '見積の仕様を解除できません'; end if;
    return new;
  end if;
  select x.* into v from public.deal_product_variants x join public.deal_products p on p.id=x.product_id
    where x.id=new.variant_id and p.deal_id=new.deal_id;
  if not found then raise exception '別案件の見積は登録できません'; end if;
  blank:=tg_op='INSERT' or (old.status::text='drafting' and old.factory_id is null and old.factory_unit_price_usd is null
    and old.selling_price_jpy is null and old.factory_response is null and old.pricing_snapshot is null);
  if tg_op='UPDATE' and (new.variant_id,new.deal_id) is distinct from (old.variant_id,old.deal_id) then raise exception '見積を別の仕様へ移せません'; end if;
  if not blank then
    if (new.spec_revision,new.quantity_unit) is distinct from (old.spec_revision,old.quantity_unit) then raise exception '見積の版と単位は変更できません'; end if;
    if (new.status::text='approved' or new.selling_price_jpy is distinct from old.selling_price_jpy
      or new.factory_unit_price_usd is distinct from old.factory_unit_price_usd or new.quantity is distinct from old.quantity)
      and (old.spec_revision is distinct from v.spec_revision or coalesce(old.quantity_unit,'個')<>coalesce(v.quantity_unit,'個'))
      then raise exception '仕様変更前の見積です。現在の仕様で再見積してください'; end if;
  else
    if new.quantity_unit is not null and new.quantity_unit<>coalesce(v.quantity_unit,'個') then raise exception '数量単位が異なります'; end if;
    if tg_op='INSERT' and new.spec_revision is not null and new.spec_revision is distinct from v.spec_revision then raise exception '見積の版が一致しません'; end if;
    new.spec_revision:=v.spec_revision;new.quantity_unit:=coalesce(v.quantity_unit,'個');
  end if;
  if (new.factory_unit_price_usd is not null or new.selling_price_jpy is not null or new.status::text='approved')
    and v.requested_quantities is not null and not coalesce(new.quantity=any(v.requested_quantities),false)
    then raise exception '依頼にない見積数量です'; end if;
  return new;
end $$;
create trigger phase1_quote before insert or update on public.deal_quotes for each row execute function bao_spec.pin_quote();

create function bao_spec.quantity_changed() returns trigger language plpgsql security definer set search_path='' as $$
declare vid uuid; qty integer; d uuid; candidates integer[];
begin
  if tg_op='UPDATE' and (old.variant_id,old.quantity) is not distinct from (new.variant_id,new.quantity) then return null; end if;
  for vid,qty,d in select old.variant_id,old.quantity,old.deal_id where tg_op<>'INSERT'
    union all select new.variant_id,new.quantity,new.deal_id where tg_op<>'DELETE' loop
    if vid is null or qty is null then continue; end if;
    select v.requested_quantities into candidates from public.deal_product_variants v where v.id=vid;
    if not found then continue; end if;
    if candidates is null then
      if not exists(select 1 from public.deal_quotes where variant_id=vid and quantity=qty and id<>coalesce(new.id,old.id)) then perform bao_spec.bump(d); end if;
    elsif tg_op<>'DELETE' and new.quantity=qty and not(qty=any(candidates)) then
      -- Quantity added from the existing wizard remains a separate request, never an accepted order.
      update public.deal_product_variants set requested_quantities=array(select distinct x from unnest(requested_quantities||qty) x order by x) where id=vid;
    end if;
  end loop;
  return null;
end $$;
create trigger phase1_quantity after insert or delete or update of quantity,variant_id on public.deal_quotes for each row execute function bao_spec.quantity_changed();

create function public.phase1_save_product(p_request_id uuid,p_payload jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare d uuid:=(p_payload->>'deal_id')::uuid; r jsonb; v public.deal_product_variants; pid uuid;
  qty integer[]; n integer; u text:=p_payload->>'quantity_unit'; spec jsonb:=nullif(p_payload->'specification','null'::jsonb);
  alternative boolean:=coalesce((p_payload->>'alternative')::boolean,false); label text;
begin
  r:=bao_spec.begin_command(p_request_id,d,'save',p_payload);
  if r is not null then return r; end if;
  if u is null or u not in ('個','巻','m','kg') then raise exception '数量単位を選んでください'; end if;
  if jsonb_typeof(p_payload->'quantities') is distinct from 'array' or jsonb_array_length(p_payload->'quantities') not between 1 and 100
     or exists(select 1 from jsonb_array_elements(p_payload->'quantities') q where jsonb_typeof(q)<>'number' or q::text!~'^[1-9][0-9]{0,8}$' or q::numeric>100000000)
     then raise exception '見積数量は1～100,000,000の整数で入力してください'; end if;
  select array_agg(distinct value::text::integer order by value::text::integer) into qty from jsonb_array_elements(p_payload->'quantities');
  if cardinality(qty)<>jsonb_array_length(p_payload->'quantities') then raise exception '見積数量が重複しています'; end if;
  perform bao_spec.check_spec(spec);
  pid:=nullif(p_payload->>'product_id','')::uuid;
  if pid is not null then
    perform 1 from public.deal_products where id=pid and deal_id=d for update;
    if not found then raise exception '商品がこの案件に見つかりません'; end if;
    if not alternative or nullif(p_payload->>'variant_id','') is not null then
      select * into v from public.deal_product_variants where product_id=pid and
        (not alternative or id=(p_payload->>'variant_id')::uuid) order by variant_order,created_at,id limit 1 for update;
      if (p_payload->>'variant_id')::uuid is distinct from v.id or (p_payload->>'spec_revision')::uuid is distinct from v.spec_revision
        then raise exception '他の人が仕様を変更しました。最新の内容を開き直してください'; end if;
      if coalesce(v.quantity_unit,'個')<>u then raise exception '登録済みの数量は別単位に変更できません。新しい仕様案を追加してください'; end if;
    end if;
  end if;
  if alternative then
    label:=btrim(p_payload->>'variant_label');
    if pid is null or coalesce(length(label),0) not between 1 and 80 then raise exception '商品と仕様名が必要です'; end if;
    if exists(select 1 from public.deal_product_variants where product_id=pid and variant_label=label and id is distinct from v.id)
      then raise exception '同じ仕様名があります。違いがわかる名前にしてください'; end if;
    if exists(select 1 from unnest(array['width_mm','height_mm','depth_mm','diameter_mm']) k
      where nullif(p_payload->>k,'') is not null and (p_payload->>k !~ '^[0-9]+(\.[0-9]+)?$' or (p_payload->>k)::numeric not between 0.000001 and 100000))
      then raise exception '寸法を確認してください'; end if;
    if v.id is null then
      insert into public.deal_product_variants(product_id,variant_label,quantity_unit,variant_order)
        select pid,label,u,coalesce(max(variant_order),0)+1 from public.deal_product_variants where product_id=pid returning * into v;
    elsif exists(select 1 from public.deal_quotes where variant_id=v.id and not coalesce(quantity=any(qty),false)) then
      raise exception '既存の数量を変更する場合は別の仕様案を追加してください';
    end if;
    update public.deal_product_variants set variant_label=label,size_mode=p_payload->>'size_mode',
      width_mm=case when p_payload->>'size_mode'='box' then (p_payload->>'width_mm')::numeric end,
      height_mm=case when p_payload->>'size_mode' in ('round','box') then (p_payload->>'height_mm')::numeric end,
      depth_mm=case when p_payload->>'size_mode'='box' then (p_payload->>'depth_mm')::numeric end,
      diameter_mm=case when p_payload->>'size_mode'='round' then (p_payload->>'diameter_mm')::numeric end,
      capacity_text=case when p_payload->>'size_mode'='capacity' then p_payload->>'capacity_text' end,
      size_note=p_payload->>'size_note',material=p_payload->>'material',material_note=p_payload->>'material_note',
      print_color_count=p_payload->>'print_color_count',print_note=p_payload->>'print_note',
      accessories=array(select jsonb_array_elements_text(p_payload->'accessories')),accessories_note=p_payload->>'accessories_note'
      where id=v.id;
    r:=jsonb_build_object('success',true,'name',label,'productId',pid,'variantId',v.id);
  else
    -- Reuse v1's product naming, price protection, atomic operation and stage transition.
    r:=public.save_project_product_v1(p_request_id,p_payload);
    if v.id is not null and v.id<>(r->>'variantId')::uuid then raise exception '編集対象が変わりました'; end if;
  end if;
  update public.deal_product_variants set specification=spec,quantity_unit=u,requested_quantities=qty,updated_at=now()
    where id=(r->>'variantId')::uuid returning * into strict v;
  update public.deal_quotes set quantity_unit=u where variant_id=v.id and factory_id is null and status::text='drafting'
    and factory_unit_price_usd is null and selling_price_jpy is null and factory_response is null and pricing_snapshot is null;
  foreach n in array qty loop
    if not exists(select 1 from public.deal_quotes q where q.variant_id=v.id and q.quantity=n and q.spec_revision is not distinct from v.spec_revision) then
      insert into public.deal_quotes(deal_id,variant_id,quantity,status) values(d,v.id,n,'drafting');
    end if;
  end loop;
  return bao_spec.finish_command(p_request_id,r||jsonb_build_object('spec_revision',v.spec_revision));
end $$;
revoke all on all functions in schema bao_spec from public,anon,authenticated;
revoke all on function public.phase1_save_product(uuid,jsonb) from public,anon;
grant execute on function public.phase1_save_product(uuid,jsonb) to authenticated;

create table bao_spec.files (
  id uuid primary key, deal_id uuid not null references public.deals(id),
  variant_id uuid not null references public.deal_product_variants(id),
  spec_revision uuid not null, kind text not null check(kind in ('diagram','proof')),
  order_id uuid references public.factory_purchase_orders(id),
  label text not null check(length(btrim(label)) between 1 and 80),
  path text unique not null, sha256 text not null check(sha256 ~ '^[a-f0-9]{64}$'),
  uploaded_by uuid not null references public.profiles(id), uploaded_at timestamptz not null default clock_timestamp(),
  constraint scoped_file check ((order_id is null)=(kind='diagram'))
);
create index phase1_spec_files on bao_spec.files(variant_id,spec_revision,uploaded_at desc);
create index phase1_order_files on bao_spec.files(order_id,uploaded_at desc);
create table bao_spec.decisions (
  file_id uuid references bao_spec.files(id), party text not null check(party in ('client','factory')),
  actor uuid not null references public.profiles(id), organization uuid not null, verdict text not null check(verdict in ('approve','return')),
  basis text not null check(length(btrim(basis)) between 1 and 500), recorded_at timestamptz not null default clock_timestamp(),
  primary key(file_id,party), unique(file_id,actor)
);
alter table bao_spec.files enable row level security;
alter table bao_spec.decisions enable row level security;
revoke all on bao_spec.files,bao_spec.decisions from public,anon,authenticated;


create function bao_spec.diagram(vid uuid,revision uuid) returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('id',id,'version',label,'sha256',sha256)
   from bao_spec.files where variant_id=vid and spec_revision=revision and kind='diagram' order by uploaded_at desc,id desc limit 1
$$;
revoke all on function bao_spec.diagram(uuid,uuid) from public,anon,authenticated;
