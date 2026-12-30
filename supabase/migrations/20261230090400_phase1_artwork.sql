-- Drawing + artwork originals live in a private bucket. Existing public links
-- and the legacy deal-images bucket are never copied or changed here.
create policy phase1_private_design_metadata on public.design_files as restrictive
  for all to public using ((select public.is_staff())) with check ((select public.is_staff()));
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
  values('bao-spec-proofs','bao-spec-proofs',false,4194304,array['image/png','image/jpeg','application/pdf']);

-- Only the server stores bytes, computes the digest and registers the immutable
-- object. User-supplied IDs never determine a bucket or an arbitrary object path.
create function bao_spec.party(actor uuid,d uuid,po uuid) returns text language sql stable security definer set search_path='' as $$
 select case when a.role::text in ('admin','sales') then 'staff'
   when a.role::text='client' and a.client_id=x.client_id then 'client'
   when a.role::text='factory' and a.factory_id=o.factory_id then 'factory' end
 from public.profiles a join public.deals x on x.id=d and x.archived_at is null
 left join public.factory_purchase_orders o on o.id=po and o.deal_id=x.id and o.status='ordered'
 where a.id=actor and (po is null or o.id is not null)
$$;

-- A staff member can audit an archived case. Writing always uses party(),
-- which still requires the original, active order and a non-archived deal.
create function bao_spec.reader(actor uuid,d uuid,po uuid) returns text language sql stable security definer set search_path='' as $$
  select case when exists(select 1 from public.profiles p where p.id=actor and p.role::text in ('admin','sales'))
    then 'staff' else bao_spec.party(actor,d,po) end
$$;

-- The files themselves and every signed decision are immutable. Record the
-- generation of the object that the server actually hashed, separately, so a
-- restore of the SAME bytes can re-establish custody without altering history.
create table bao_spec.custody (
  file_id uuid primary key references bao_spec.files(id), object_id uuid not null, generation text not null,
  verified_at timestamptz not null default clock_timestamp()
);
-- After SQL definitely rejects an upload, serialize its cleanup against any
-- concurrent retry. Never remove a registered original, even after loss of access.
create table bao_spec.rejections (
  file_id uuid primary key, rejected_at timestamptz not null default clock_timestamp()
);
alter table bao_spec.custody enable row level security;
alter table bao_spec.rejections enable row level security;
revoke all on bao_spec.custody,bao_spec.rejections from public,anon,authenticated;

create function bao_spec.object_stamp(path text) returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('object',o.id,'generation',o.version) from storage.objects o
  where o.bucket_id='bao-spec-proofs' and o.name=path and nullif(o.version,'') is not null
    and to_jsonb(o)->>'archived_at' is null and to_jsonb(o)->>'is_delete_marker' is distinct from 'true'
  order by o.updated_at desc,o.id limit 1
$$;
create function bao_spec.in_custody(f uuid) returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from bao_spec.custody c join bao_spec.files a on a.id=c.file_id
    where c.file_id=f and bao_spec.object_stamp(a.path)=jsonb_build_object('object',c.object_id,'generation',c.generation))
$$;
create function bao_spec.file_result(a bao_spec.files) returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object('path',a.path,'digest',a.sha256,'proof',a.kind='proof','stamp',bao_spec.object_stamp(a.path))
$$;
create function public.phase1_discard_rejected(p_id uuid) returns boolean language plpgsql security definer set search_path='' as $$
begin
  if auth.role() is distinct from 'service_role' or p_id is null then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended('proof:'||p_id::text,0));
  if exists(select 1 from bao_spec.files where id=p_id) then return false; end if;
  insert into bao_spec.rejections(file_id) values(p_id) on conflict do nothing;
  return true;
end $$;
revoke all on function public.phase1_discard_rejected(uuid) from public,anon,authenticated;
grant execute on function public.phase1_discard_rejected(uuid) to service_role;

-- Check the authenticated session and exact variant before accepting any bytes.
-- Re-evaluate under the deal lock on registration to catch intervening edits.
create function public.phase1_upload_scope(p_deal_id uuid,p_variant_id uuid,p_revision uuid,p_order_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(
   select 1 from public.deal_product_variants v join public.deal_products p on p.id=v.product_id
     left join public.factory_purchase_orders o on o.id=p_order_id and o.deal_id=p.deal_id and o.status='ordered'
    where p.deal_id=p_deal_id and v.id=p_variant_id and v.spec_revision=p_revision and v.specification is not null
    and case when p_order_id is null then
      bao_spec.party(auth.uid(),p.deal_id,null)='staff' and v.specification#>>'{drawing,version}' is not null
       and not exists(select 1 from public.factory_purchase_orders a where a.deal_id=p.deal_id and a.status='ordered' and a.snapshot->>'variant_id'=v.id::text)
    else bao_spec.party(auth.uid(),p.deal_id,o.id) is not null and o.snapshot->>'variant_id'=v.id::text and
     o.snapshot->>'spec_revision'=p_revision::text and not exists(select 1 from public.factory_production_starts where order_id=o.id)
    end)
$$;
revoke all on function public.phase1_upload_scope(uuid,uuid,uuid,uuid) from public,anon;
grant execute on function public.phase1_upload_scope(uuid,uuid,uuid,uuid) to authenticated;

create function public.phase1_file_register(p_id uuid,p_actor uuid,p_deal_id uuid,p_variant_id uuid,p_revision uuid,
  p_order_id uuid,p_label text,p_extension text,p_digest text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v public.deal_product_variants; o public.factory_purchase_orders; party text; file_path text; prev uuid; former bao_spec.files; stamp jsonb;
begin
  if auth.role() is distinct from 'service_role' then raise exception '登録権限がありません'; end if;
  perform 1 from public.deals where id=p_deal_id and archived_at is null for update;
  party:=bao_spec.party(p_actor,p_deal_id,p_order_id);
  if party is null or (p_order_id is null and party<>'staff') then raise exception 'この図面を登録する権限がありません'; end if;
  select x.* into v from public.deal_product_variants x join public.deal_products p on p.id=x.product_id
    where p.deal_id=p_deal_id and x.id=p_variant_id for update of x;
  if not found or p_revision is null or v.spec_revision is distinct from p_revision or v.specification is null
    then raise exception '対象の仕様版を開き直してください'; end if;
  if p_label is null or length(btrim(p_label)) not between 1 and 80 or p_label~'://|[<>]' or p_extension not in ('pdf','jpg','png')
    then raise exception '書類番号と版を確認してください'; end if;
  file_path:=p_deal_id::text||'/'||p_variant_id::text||'/'||p_id::text||'.'||p_extension;
  perform pg_advisory_xact_lock(hashtextextended('proof:'||p_id::text,0));
  if exists(select 1 from bao_spec.rejections where file_id=p_id) then raise exception 'この登録は終了しました。再度選択してください'; end if;
  select * into former from bao_spec.files where id=p_id;
  if found then
    if (former.uploaded_by,former.sha256,former.path,former.order_id,former.label) is distinct from (p_actor,p_digest,file_path,p_order_id,btrim(p_label))
       then raise exception '書類番号が他の登録と重複しています'; end if;
    return jsonb_build_object('id',p_id,'replayed',true);
  end if;
  stamp:=bao_spec.object_stamp(file_path);
  if stamp is null then raise exception 'ファイルの保存を確認できません'; end if;
  if p_order_id is not null then
    select * into strict o from public.factory_purchase_orders where id=p_order_id and deal_id=p_deal_id and status='ordered';
    if o.snapshot->>'variant_id' is distinct from v.id::text or o.snapshot->>'spec_revision' is distinct from v.spec_revision::text or
      exists(select 1 from public.factory_production_starts where order_id=o.id) or
      exists(select 1 from public.deal_intakes where deal_id=p_deal_id and production_started_at is not null)
      then raise exception 'この発注では校正を変更できません'; end if;
    select id into prev from bao_spec.files where order_id=o.id order by uploaded_at desc,id desc limit 1;
    if prev is not null and not exists(select 1 from bao_spec.decisions where file_id=prev and verdict='return') then
      raise exception '前の校正版の確認または差し戻しを先に記録してください'; end if;
    if exists(select 1 from bao_spec.files where order_id=o.id and label=btrim(p_label)) then raise exception '別の校正版番号を入力してください'; end if;
  else
    if exists(select 1 from public.factory_purchase_orders where deal_id=p_deal_id and status='ordered' and snapshot->>'variant_id'=v.id::text) then
      raise exception '工場発注後の図面は変更できません'; end if;
    if v.specification#>>'{drawing,version}' is null then raise exception '図面番号・版・参照位置を先に入力してください'; end if;
    if (v.specification#>>'{drawing,version}')<>btrim(p_label) then raise exception '図面の版が仕様と異なります'; end if;
    if exists(select 1 from bao_spec.files where variant_id=v.id and spec_revision=v.spec_revision and kind='diagram') then
      raise exception '図面は登録済みです。差し替える場合は仕様の版を更新してください'; end if;
    perform bao_spec.bump(p_deal_id);
  end if;
  insert into bao_spec.files(id,deal_id,variant_id,spec_revision,kind,order_id,label,path,sha256,uploaded_by)
    values(p_id,p_deal_id,v.id,v.spec_revision,case when p_order_id is null then 'diagram' else 'proof' end,
      p_order_id,btrim(p_label),file_path,p_digest,p_actor);
  insert into bao_spec.custody(file_id,object_id,generation) values(p_id,(stamp->>'object')::uuid,stamp->>'generation');
  return jsonb_build_object('id',p_id,'replayed',false);
end $$;

create function public.phase1_file_path(p_id uuid,p_actor uuid,p_token text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare a bao_spec.files; scope jsonb;
begin
  if auth.role() is distinct from 'service_role' then return null; end if;
  select * into a from bao_spec.files where id=p_id;
  if not found then return null; end if;
  if p_token is not null then
    if p_token!~'^[a-f0-9]{64}$' or a.kind<>'diagram' then return null; end if;
    if exists(select 1 from public.customer_confirmations c join public.deals d on d.id=c.deal_id
        where c.token=p_token and c.deal_id=a.deal_id and c.expires_at>now() and c.status in ('pending','confirmed')
          and d.archived_at is null and c.snapshot=bao_spec.snapshot(d.id)
          and c.contact_email is not distinct from (bao_spec.recipient(d.id)->>'email')
          and exists(select 1 from jsonb_array_elements(c.snapshot->'items') i where i#>>'{diagram,id}'=a.id::text)) then return bao_spec.file_result(a); end if;
    scope:=public.phase1_rfq_context(p_token);
    if scope->>'stale'='false' and exists(select 1 from jsonb_array_elements(scope->'products') p,
      jsonb_array_elements(p->'variants') v where v#>>'{diagram,id}'=a.id::text)
      then return bao_spec.file_result(a); end if;
    return null;
  end if;
  if bao_spec.reader(p_actor,a.deal_id,a.order_id)='staff' then return bao_spec.file_result(a); end if;
  if a.order_id is not null and bao_spec.party(p_actor,a.deal_id,a.order_id) in ('client','factory') then return bao_spec.file_result(a); end if;
  if a.kind='diagram' and exists(select 1 from public.factory_purchase_orders o where o.deal_id=a.deal_id and
      o.snapshot#>>'{diagram,id}'=a.id::text and bao_spec.party(p_actor,o.deal_id,o.id) in ('client','factory')) then return bao_spec.file_result(a); end if;
  return null;
end $$;

create function bao_spec.confirm_original() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.status='confirmed' and new.snapshot?'revision' and exists(
    select 1 from jsonb_array_elements(new.snapshot->'items') i where i#>>'{diagram,id}' is not null
      and not bao_spec.in_custody((i#>>'{diagram,id}')::uuid)
  ) then raise exception '図面の原本を確認できません。管理者に保管状態の確認を依頼してください'; end if;
  return new;
end $$;
create trigger zz_phase1_original before insert or update of status on public.customer_confirmations
  for each row execute function bao_spec.confirm_original();

-- A decision requires access to these exact bytes by this user. A receipt
-- records a server-verified download, never a human review or an approval.
create table bao_spec.downloads(
  file_id uuid references bao_spec.files(id), actor uuid references public.profiles(id),
  party text not null check(party in ('client','factory')), organization uuid not null,
  fetched_at timestamptz not null default clock_timestamp(),
  primary key(file_id,actor,party,organization)
);
alter table bao_spec.downloads enable row level security;
revoke all on bao_spec.downloads from public,anon,authenticated;
create function public.phase1_fetched(p_id uuid,p_actor uuid,p_digest text,p_stamp jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
declare a bao_spec.files; org uuid; caller text;
begin
  if auth.role() is distinct from 'service_role' or p_stamp is null then return false; end if;
  select * into a from bao_spec.files where id=p_id and sha256=p_digest;
  if not found or bao_spec.object_stamp(a.path) is distinct from p_stamp then return false; end if;
  if a.kind='proof' then
    perform 1 from public.profiles where id=p_actor for share;
    caller:=bao_spec.reader(p_actor,a.deal_id,a.order_id);
    if caller is null then return false; end if;
    if caller in ('client','factory') then
      select case caller when 'client' then client_id else factory_id end into org from public.profiles where id=p_actor;
      insert into bao_spec.downloads(file_id,actor,party,organization) values(p_id,p_actor,caller,org) on conflict do nothing;
    end if;
  end if;
  insert into bao_spec.custody(file_id,object_id,generation)
    values(p_id,(p_stamp->>'object')::uuid,p_stamp->>'generation')
    on conflict(file_id) do update set object_id=excluded.object_id,generation=excluded.generation,verified_at=clock_timestamp()
    where (custody.object_id,custody.generation) is distinct from (excluded.object_id,excluded.generation);
  return true;
end $$;
revoke all on function public.phase1_fetched(uuid,uuid,text,jsonb) from public,anon,authenticated;
grant execute on function public.phase1_fetched(uuid,uuid,text,jsonb) to service_role;

create function public.phase1_review_proof(p_file_id uuid,p_digest text,p_decision text,p_basis text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare a bao_spec.files; actor_role text; organization_id uuid; prior bao_spec.decisions;
begin
  select * into a from bao_spec.files where id=p_file_id and kind='proof';
  if not found then raise exception '対象の校正がありません'; end if;
  perform 1 from public.deals where id=a.deal_id and archived_at is null for update;
  perform 1 from public.profiles where id=auth.uid() for share;
  actor_role:=bao_spec.party(auth.uid(),a.deal_id,a.order_id);
  if actor_role is null or actor_role not in ('client','factory') then raise exception 'この校正の承認者ではありません'; end if;
  select case when actor_role='client' then client_id else factory_id end into organization_id from public.profiles where id=auth.uid();
  if a.sha256 is distinct from p_digest then raise exception '表示した校正版と一致しません'; end if;
  if not bao_spec.in_custody(a.id) then raise exception '校正の原本を確認できません。保管状態を確認し、同じ原本を開き直してください'; end if;
  if not exists(select 1 from bao_spec.downloads where file_id=a.id and actor=auth.uid() and party=actor_role and organization=organization_id)
     then raise exception '先に校正ファイルを開いてください'; end if;
  if exists(select 1 from bao_spec.decisions where file_id=a.id and actor=auth.uid() and party<>actor_role)
     then raise exception '顧客と工場は別の担当者が回答してください'; end if;
  if coalesce(p_decision,'') not in ('approve','return') or coalesce(length(btrim(p_basis)),0) not between 1 and 500 then
    raise exception '回答と確認内容を入力してください'; end if;
  select * into prior from bao_spec.decisions where file_id=a.id and party=actor_role;
  if found then
    if (prior.actor,prior.organization,prior.verdict,prior.basis) is distinct from (auth.uid(),organization_id,p_decision,btrim(p_basis)) then raise exception '回答済みです'; end if;
    return jsonb_build_object('success',true,'replayed',true);
  end if;
  if exists(select 1 from bao_spec.decisions where file_id=a.id and verdict='return') or
    not exists(select 1 from public.deal_product_variants where id=a.variant_id and spec_revision=a.spec_revision) or
    (select id from bao_spec.files where order_id=a.order_id order by uploaded_at desc,id desc limit 1) is distinct from a.id
    then raise exception '差し戻し済みまたは古い校正版です'; end if;
  insert into bao_spec.decisions(file_id,party,actor,organization,verdict,basis) values(a.id,actor_role,auth.uid(),organization_id,p_decision,btrim(p_basis));
  return jsonb_build_object('success',true);
end $$;

create function public.phase1_proofs(p_deal_id uuid default null,p_order_id uuid default null)
returns jsonb language sql stable security definer set search_path='' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'orderId',o.id,'dealId',o.deal_id,'variantId',o.snapshot->>'variant_id','revision',o.snapshot->>'spec_revision',
    'label',o.snapshot->>'item_name','role',bao_spec.reader(auth.uid(),o.deal_id,o.id),
    'diagram',o.snapshot->'diagram','started',exists(select 1 from public.factory_production_starts where order_id=o.id),
    'history',coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'version',a.label,'digest',a.sha256,'at',a.uploaded_at,
      'decisions',coalesce((select jsonb_agg(jsonb_build_object('party',b.party,'verdict',b.verdict,'basis',b.basis,'at',b.recorded_at) order by b.recorded_at)
        from bao_spec.decisions b where b.file_id=a.id),'[]'::jsonb)) order by a.uploaded_at desc,a.id desc)
      from bao_spec.files a where a.order_id=o.id),'[]'::jsonb)) order by o.created_at desc,o.id),'[]'::jsonb)
  from public.factory_purchase_orders o where o.status='ordered' and o.snapshot?'spec_revision' and (p_deal_id is not null or p_order_id is not null)
    and (p_deal_id is null or o.deal_id=p_deal_id) and (p_order_id is null or o.id=p_order_id)
    and bao_spec.reader(auth.uid(),o.deal_id,o.id) is not null
$$;
revoke all on all functions in schema bao_spec from public,anon,authenticated;
revoke all on function public.phase1_file_register(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text),public.phase1_file_path(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.phase1_file_register(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text),public.phase1_file_path(uuid,uuid,text) to service_role;
revoke all on function public.phase1_review_proof(uuid,text,text,text),public.phase1_proofs(uuid,uuid) from public,anon;
grant execute on function public.phase1_review_proof(uuid,text,text,text),public.phase1_proofs(uuid,uuid) to authenticated;

-- A typed PO belongs to the invoice actually agreed to by the customer. Existing
-- finance, settlement, terms, transfer, sample and QC guards are still mandatory.
create function bao_spec.typed(d uuid) returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.deal_products p join public.deal_product_variants v on v.product_id=p.id
    where p.deal_id=d and (v.specification is not null or v.quantity_unit<>'個'))
$$;
-- This approval locks the price until contract. Unfinished specifications can
-- be quoted by factories, but must not leave an accepted, unfulfillable order.
-- Validate only the choices actually offered (after the MOQ / expiry filters).
create function bao_spec.orderable() returns trigger language plpgsql security definer set search_path='' as $$
declare selected jsonb;
begin
  if not (new.snapshot?'revision') or not bao_spec.typed(new.deal_id) then return new; end if;
  if tg_table_name='price_offers' then
    if tg_op='INSERT' then
      select jsonb_agg(option->>'quote_id') into selected from jsonb_array_elements(new.snapshot->'items') item
        cross join lateral jsonb_array_elements(item->'options') option;
    elsif new.status='approved' and old.status='sent' then selected:=new.choices;
    else return new; end if;
  else
    if tg_op='UPDATE' and (old.status<>'sent' or new.status<>'agreed') then return new; end if;
    select jsonb_agg(line->>'quote_id') into selected from jsonb_array_elements(new.snapshot->'lines') line;
  end if;
  if coalesce(jsonb_array_length(selected),0)=0 then raise exception '見積の対象がありません'; end if;
  if exists(
    select 1 from jsonb_array_elements_text(selected) s(id)
    left join public.deal_quotes q on q.id=s.id::uuid and q.deal_id=new.deal_id
    left join public.deal_product_variants v on v.id=q.variant_id
    where q.factory_id is null or q.factory_unit_price_usd is null or q.factory_unit_price_usd<=0
       or q.spec_revision is null or q.spec_revision is distinct from v.spec_revision or q.quantity_unit is null
       or q.quantity_unit is distinct from v.quantity_unit or v.specification is null
       or cardinality(bao_spec.check_spec(v.specification))>0
       or ((v.specification->>'template' in ('film','box') or v.specification#>>'{drawing,number}' is not null)
          and not bao_spec.in_custody((bao_spec.diagram(v.id,v.spec_revision)->>'id')::uuid))
  ) then raise exception '工場の見積回答・製造仕様・図面の原本を確認してから、顧客に提示してください'; end if;
  return new;
end $$;
create trigger zz_phase1_material_offer before insert or update of status on public.price_offers
 for each row execute function bao_spec.orderable();
create trigger zz_phase1_material_invoice before insert or update of status on public.order_agreements
 for each row execute function bao_spec.orderable();

create function bao_spec.agreed_at(d uuid,rev uuid) returns uuid language plpgsql stable security definer set search_path='' as $$
declare a public.order_agreements;
begin
  select * into a from public.order_agreements where deal_id=d and status='agreed' order by seq desc limit 1;
  if not found or a.snapshot->>'revision' is distinct from rev::text or a.snapshot->'lines' is distinct from bao_spec.invoice_lines_at(d,rev)
    then raise exception '現在の仕様・採用見積に対する顧客の契約が必要です'; end if;
  return rev;
end $$;
create function bao_spec.agreed(d uuid) returns uuid language plpgsql security definer set search_path='' as $$
begin
  return bao_spec.agreed_at(d,bao_spec.assert_confirmed(d));
end $$;
create function bao_spec.order_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare q public.deal_quotes; v public.deal_product_variants; p public.deal_products; rev uuid; diagram jsonb;
begin
  if not bao_spec.typed(new.deal_id) then
    if new.snapshot?'spec_revision' then raise exception '版付きの発注には保存済み仕様が必要です'; end if;
    if bao_spec.managed(new.deal_id) then perform bao_spec.assert_confirmed(new.deal_id); end if;
    return new;
  end if;
  rev:=bao_spec.agreed(new.deal_id);
  select * into strict q from public.deal_quotes where id=new.source_quote_id and deal_id=new.deal_id for update;
  select * into strict v from public.deal_product_variants where id=q.variant_id;
  select * into strict p from public.deal_products where id=v.product_id and deal_id=q.deal_id;
  if q.status::text<>'approved' or q.spec_revision is distinct from v.spec_revision or v.spec_revision is null
    or q.quantity is distinct from new.quantity or q.factory_unit_price_usd is distinct from new.unit_price_usd
    or q.factory_id is distinct from new.factory_id or q.quantity_unit is distinct from v.quantity_unit
    or new.snapshot->>'variant_id' is distinct from v.id::text or new.created_by is distinct from auth.uid()
    or exists(select 1 from public.factory_purchase_orders where deal_id=new.deal_id and status='ordered' and not(snapshot?'spec_revision'))
    then raise exception '発注先・版・採用見積の数量または単価が一致しません'; end if;
  if cardinality(bao_spec.check_spec(v.specification))>0 then raise exception '製造仕様に未確認の項目があります。商品仕様を確認してください'; end if;
  diagram:=bao_spec.diagram(v.id,v.spec_revision);
  if (v.specification->>'template' in ('film','box') or v.specification#>>'{drawing,number}' is not null) and diagram is null then
    raise exception '承認対象の図面ファイルが必要です'; end if;
  if diagram is not null and not bao_spec.in_custody((diagram->>'id')::uuid)
    then raise exception '図面の原本を確認できません。保管状態を確認してください'; end if;
  -- Rebuild from persisted data, not the caller-supplied JSON. In particular,
  -- never pass customer notes, sales prices or supplier comparison data to a PO.
  new.snapshot:=bao_spec.attributes(v)||jsonb_build_object('variant_id',v.id,'item_name',coalesce(p.description,'商品')||' ('||v.variant_label||')',
    'spec_revision',v.spec_revision,'agreement_revision',rev,'quantity',q.quantity,'quantity_unit',q.quantity_unit,'diagram',diagram,
    'food_inspection_required',p.food_inspection_required,'sample_required',p.sample_required,'unit_price_usd',q.factory_unit_price_usd,
    'pcs_per_carton',coalesce(q.factory_response#>'{line,pcs_per_carton}',to_jsonb(v.pcs_per_carton)),
    'carton_width_cm',q.factory_response#>'{line,carton_w_cm}','carton_height_cm',q.factory_response#>'{line,carton_h_cm}',
    'carton_depth_cm',q.factory_response#>'{line,carton_d_cm}','gross_weight_kg',q.factory_response#>'{line,gross_weight_kg}',
    'production_lead_days',q.factory_response#>'{line,production_lead_days}');
  return new;
end $$;
create trigger a_phase1_po before insert on public.factory_purchase_orders for each row execute function bao_spec.order_guard();

create function bao_spec.proof_at(po public.factory_purchase_orders,check_samples boolean,rev uuid) returns void language plpgsql stable security definer set search_path='' as $$
declare a bao_spec.files;
begin
  select * into a from bao_spec.files where order_id=po.id order by uploaded_at desc,id desc limit 1;
  if not found or po.status<>'ordered' or po.snapshot->>'agreement_revision' is distinct from rev::text
    or po.snapshot->>'spec_revision' is distinct from a.spec_revision::text or po.snapshot->>'variant_id' is distinct from a.variant_id::text
    or not bao_spec.in_custody(a.id)
    or (po.snapshot#>>'{diagram,id}' is not null and not bao_spec.in_custody((po.snapshot#>>'{diagram,id}')::uuid))
    or (select count(distinct b.actor) from bao_spec.decisions b where b.file_id=a.id and b.verdict='approve'
      and ((b.party='factory' and b.organization=po.factory_id) or (b.party='client' and b.organization=(select client_id from public.deals where id=po.deal_id))))<>2
    then raise exception '同じ校正版について顧客と工場の承認が必要です'; end if;
  if check_samples and (po.snapshot->>'sample_required')::boolean is true and
     (select result from public.production_sample_rounds where deal_id=po.deal_id order by round desc limit 1) is distinct from 'approved'
    then raise exception 'サンプル承認が必要です'; end if;
end $$;
create function bao_spec.require_proof(po public.factory_purchase_orders, check_samples boolean default true) returns void language plpgsql security definer set search_path='' as $$
begin
  perform bao_spec.proof_at(po,check_samples,bao_spec.agreed(po.deal_id));
end $$;
create function bao_spec.start_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare o public.factory_purchase_orders; d uuid;
begin
  if tg_table_name='factory_production_starts' then
    select * into strict o from public.factory_purchase_orders where id=new.order_id;
    if o.snapshot?'spec_revision' then
      perform bao_spec.require_proof(o);
      if not exists(select 1 from public.deals x where x.id=o.deal_id and x.simple_status='data_confirmed')
        or not bao_spec.customer_funded(o.deal_id) or not bao_spec.factory_funded(o.id)
        then raise exception '支払条件と承認版を確認し、入稿の引き継ぎを確定してください'; end if;
    elsif bao_spec.managed(o.deal_id) then perform bao_spec.assert_confirmed(o.deal_id); end if;
    return new;
  end if;
  d:=new.deal_id;
  if not bao_spec.managed(d) then return new; end if;
  if tg_table_name='deal_intakes' then
    if new.production_started_at is null or (tg_op='UPDATE' and old.production_started_at is not null) then return new; end if;
  else
    if new.started_on is null or (tg_op='UPDATE' and old.started_on is not null) then return new; end if;
  end if;
  perform bao_spec.agreed(d);
  if bao_spec.typed(d) and tg_table_name='deal_intakes' then
    perform bao_spec.assert_ready(d,false);
    return new;
  end if;
  if bao_spec.typed(d) then
    if exists(select 1 from public.deal_quotes q where q.deal_id=d and q.status::text='approved' and
       not exists(select 1 from public.factory_purchase_orders a join public.factory_production_starts b on b.order_id=a.id
         where a.deal_id=d and a.source_quote_id=q.id and a.status='ordered' and a.snapshot?'spec_revision'))
       then raise exception 'すべての採用行で工場の発注・校正・製造開始を確認してください'; end if;
    for o in select * from public.factory_purchase_orders where deal_id=d and status='ordered' loop
      perform bao_spec.require_proof(o);
    end loop;
  end if;
  return new;
end $$;
create trigger phase1_factory_start before insert on public.factory_production_starts for each row execute function bao_spec.start_guard();
create trigger phase1_intake_start before insert or update of production_started_at on public.deal_intakes for each row execute function bao_spec.start_guard();
create trigger phase1_production_start before insert or update of started_on on public.deal_productions for each row execute function bao_spec.start_guard();
revoke all on all functions in schema bao_spec from public,anon,authenticated;
