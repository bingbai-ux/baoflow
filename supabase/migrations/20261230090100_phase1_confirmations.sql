-- All customer-visible specifications, in stable order, without supplier terms.
create function bao_spec.snapshot(d uuid) returns jsonb language sql stable security definer set search_path='' as $$
  select jsonb_build_object(
    'schema_version',2,'revision',coalesce(h.revision,a.id),'deal_code',a.deal_code,'deal_name',a.deal_name,
    'client_name',a.client_name_text,'brand',a.brand_text,'desired_delivery_date',coalesce((
      select c.snapshot->'desired_delivery_date' from public.order_agreements g join public.customer_confirmations c
      on c.deal_id=g.deal_id and c.status='confirmed' and c.snapshot->>'revision'=g.snapshot->>'revision'
      where g.deal_id=a.id and g.status='agreed' and g.snapshot->>'settlement'='portal'
      order by g.seq desc,c.created_at desc limit 1),to_jsonb(a.desired_delivery_date)),
    'items',coalesce((select jsonb_agg(
      bao_spec.attributes(v)||jsonb_build_object(
         'name',p.description,'variant_id',v.id,'spec_revision',coalesce(v.spec_revision,v.id),'diagram',bao_spec.diagram(v.id,v.spec_revision),'product_no',p.product_no,'quantity_unit',coalesce(v.quantity_unit,'個'),
         'quantities',bao_spec.candidates(v),'shipping_mode',p.shipping_mode,'sample_required',p.sample_required,
         'food_inspection_required',p.food_inspection_required,'category_note',p.category_note,
         'notes',nullif(concat_ws(' / ',p.category_note,v.material_note,v.print_note,v.accessories_note,v.size_note),''),
         'memo',p.product_memo)
       order by p.sort_order nulls last,p.product_no,p.id,v.variant_order,v.created_at,v.id)
       from public.deal_products p left join public.deal_product_variants v on v.product_id=p.id where p.deal_id=a.id),'[]')
  ) from public.deals a left join bao_spec.heads h on h.deal_id=a.id where a.id=d
$$;
create function bao_spec.recipient(d uuid) returns jsonb language sql stable security definer set search_path='' as $$
 select coalesce((select jsonb_build_object('name',cc.name,'email',nullif(btrim(cc.email),''),'id',cc.id)
  from public.deals a join public.client_contacts cc on cc.client_id=a.client_id and (cc.id=a.contact_id or a.contact_id is null)
  where a.id=d order by (cc.id=a.contact_id) desc nulls last,cc.is_primary desc,cc.created_at,cc.id limit 1),'{}'::jsonb)
$$;
create table bao_spec.confirmation_evidence(
  confirmation_id uuid primary key references public.customer_confirmations(id),
  actor uuid not null, basis text not null check(length(btrim(basis)) between 1 and 600),
  recorded_at timestamptz not null default clock_timestamp()
);
alter table bao_spec.confirmation_evidence enable row level security;
revoke all on bao_spec.confirmation_evidence from public,anon,authenticated;

-- Pre-upgrade links can prove the original one-variant, piece-only shape.
-- They cannot certify an omitted variant, a changed product or an ABA edit.
create function bao_spec.legacy_shape(d uuid) returns boolean language sql stable security definer set search_path='' as $$
  select not exists(select 1 from bao_spec.heads where deal_id=d)
    and exists(select 1 from public.deals where id=d and archived_at is null)
    and not exists(select p.id from public.deal_products p left join public.deal_product_variants v on v.product_id=p.id
      where p.deal_id=d group by p.id having count(v.id)<>1 or bool_or(v.spec_revision is not null or
        v.specification is not null or v.requested_quantities is not null or v.quantity_unit is not null))
$$;
create function bao_spec.confirmation_matches(d uuid,s jsonb,live jsonb) returns boolean
language sql stable security definer set search_path='' as $$
  select coalesce(case when s?'revision' then s=live else bao_spec.legacy_shape(d)
    and s=public.customer_confirmation_snapshot(d) and jsonb_array_length(s->'items')>0 end,false)
$$;
create function bao_spec.current_confirmation(d uuid) returns boolean language sql stable security definer set search_path='' as $$
  select coalesce((select c.status='confirmed' and bao_spec.confirmation_matches(d,c.snapshot,bao_spec.snapshot(d))
    from public.customer_confirmations c where c.deal_id=d and c.status<>'cancelled'
    order by c.created_at desc,c.id desc limit 1),false)
$$;
create function bao_spec.guard_confirmation() returns trigger language plpgsql security definer set search_path='' as $$
declare now_spec jsonb; target jsonb;
begin
  if tg_op='UPDATE' then
    if (old.id,old.snapshot,old.deal_id,old.token,old.contact_name,old.contact_email,old.expires_at)
      is distinct from (new.id,new.snapshot,new.deal_id,new.token,new.contact_name,new.contact_email,new.expires_at)
      then raise exception '発行時の内容は変更できません'; end if;
    if new.status=old.status then return new; end if;
    if old.status<>'pending' then raise exception '確認済みの履歴は変更できません'; end if;
    if new.status='cancelled' then return new; end if;
  end if;
  perform 1 from public.deals where id=new.deal_id and archived_at is null for update;
  if not found then raise exception '案件が終了しています'; end if;
  now_spec:=bao_spec.snapshot(new.deal_id);
  target:=bao_spec.recipient(new.deal_id);
  if tg_op='INSERT' then
    if jsonb_array_length(now_spec->'items')=0 or exists(select 1 from jsonb_array_elements(now_spec->'items') x
      where jsonb_array_length(x->'quantities')=0) then raise exception 'すべての仕様に見積数量が必要です'; end if;
    new.snapshot:=now_spec;
    new.contact_name:=target->>'name';new.contact_email:=target->>'email';
    return new;
  end if;
  if old.expires_at<=clock_timestamp() then raise exception '確認リンクは期限切れです'; end if;
  if not bao_spec.confirmation_matches(old.deal_id,old.snapshot,now_spec) or old.contact_name is distinct from target->>'name' or old.contact_email is distinct from target->>'email'
    then raise exception '確認内容が変わりました。最新の仕様で再確認してください'; end if;
  if new.confirmed_via='staff' and not exists(select 1 from bao_spec.confirmation_evidence e where e.confirmation_id=new.id and e.actor=auth.uid())
    then raise exception '確認した版と確認方法を記録してください'; end if;
  return new;
end $$;
create trigger phase1_confirmation before insert or update on public.customer_confirmations for each row execute function bao_spec.guard_confirmation();

-- Pair the review with the revision, target and last request actually displayed.
create function bao_spec.review_key(s jsonb,t jsonb,last_id uuid) returns text language sql immutable set search_path='' as $$
 select encode(sha256(convert_to(jsonb_build_array(s,t,last_id)::text,'utf8')),'hex')
$$;
create function public.phase1_confirmation_state(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare s jsonb; t jsonb; c public.customer_confirmations; changed boolean; changes jsonb;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '営業・管理者だけが確認できます'; end if;
  s:=bao_spec.snapshot(p_deal_id); t:=bao_spec.recipient(p_deal_id);
  if s is null then raise exception '案件が見つかりません'; end if;
  select * into c from public.customer_confirmations where deal_id=p_deal_id and status<>'cancelled' order by created_at desc,id desc limit 1;
  changed:=c.id is not null and (not bao_spec.confirmation_matches(p_deal_id,c.snapshot,s) or (c.status='pending' and
    (c.contact_email is distinct from t->>'email' or c.contact_name is distinct from t->>'name')));
  if changed then
    with before as (select value,ordinality from jsonb_array_elements(c.snapshot->'items') with ordinality),
       after as (select value,ordinality from jsonb_array_elements(s->'items') with ordinality)
    select coalesce(jsonb_agg(distinct case when b.value is null then '追加' when a.value is null then '削除'
      when a.value->'quantity_unit' is distinct from b.value->'quantity_unit' then '数量単位'
      when a.value->'quantities' is distinct from b.value->'quantities' then '数量'
      when a.value->'specification' is distinct from b.value->'specification' then '仕様・図面' else '商品内容' end),'[]'::jsonb)
      into changes from before b full join after a using(ordinality) where a.value is distinct from b.value;
  end if;
  return jsonb_build_object('reviewKey',bao_spec.review_key(s,t,c.id),'revision',s->>'revision',
    'latestId',c.id,'current',coalesce(c.status='confirmed' and not changed,false),'stale',changed,
    'changes',coalesce(changes,'[]'::jsonb),'items',s->'items','recipientName',t->>'name','recipientEmail',t->>'email',
    'evidence',(select e.basis from bao_spec.confirmation_evidence e where e.confirmation_id=c.id));
end $$;

create function public.phase1_customer_request(p_request_id uuid,p_deal_id uuid,p_review_key text,p_basis text default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb; state jsonb; c public.customer_confirmations; k uuid; basis text:=nullif(btrim(p_basis),'');
begin
  r:=bao_spec.begin_command(p_request_id,p_deal_id,'confirmation',jsonb_build_object('key',p_review_key,'basis',p_basis));
  if r is not null then return (r-'token'-'snapshot')||jsonb_build_object('replayed',true); end if;
  if p_basis is not null and (basis is null or length(basis)>600) then raise exception '確認方法と根拠を記録してください'; end if;
  state:=public.phase1_confirmation_state(p_deal_id);
  if state->>'reviewKey' is distinct from p_review_key then raise exception '仕様・宛先・回答状況が変わりました。画面を開き直してください'; end if;
  select * into c from public.customer_confirmations where id=(state->>'latestId')::uuid for update;
  if basis is not null and c.status='pending' then
    if (state->>'stale')::boolean or c.expires_at<=clock_timestamp() then raise exception '以前の依頼は無効です。最新の内容で依頼し直してください'; end if;
    k:=c.id;
  else
    if basis is null and c.status='pending' and c.send_status='unknown' then raise exception '前回の送信結果が不明です。履歴を照合してください'; end if;
    if basis is not null and (state->>'current')::boolean then raise exception 'この版は確認済みです'; end if;
    r:=public.create_customer_confirmation(p_deal_id);
    k:=(r->>'id')::uuid;
    select * into strict c from public.customer_confirmations where id=k;
    if c.snapshot is distinct from bao_spec.snapshot(p_deal_id) or
      bao_spec.review_key(c.snapshot,bao_spec.recipient(p_deal_id),(state->>'latestId')::uuid) is distinct from p_review_key
      then raise exception '仕様または宛先が変わりました。送り先を確認してください'; end if;
  end if;
  if basis is not null then
    insert into bao_spec.confirmation_evidence(confirmation_id,actor,basis) values(k,auth.uid(),basis);
    perform public.customer_confirmation_finish(k,'staff',auth.uid(),null,null);
    r:=jsonb_build_object('success',true,'id',k);
  else
    r:=r||jsonb_build_object('contactName',c.contact_name,'contactEmail',c.contact_email,'snapshot',c.snapshot);
  end if;
  perform bao_spec.finish_command(p_request_id,r-'token'-'snapshot'-'contactEmail'-'contactName');
  return r;
end $$;

-- Old links remain readable. A changed target cannot see somebody else's new
-- specification. The trigger above also guards calls made through the old API.
create function public.phase1_read_confirmation(p_token text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare c public.customer_confirmations; t jsonb;
begin
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('found',false); end if;
  select * into c from public.customer_confirmations where token=p_token;
  if not found then return jsonb_build_object('found',false); end if;
  t:=bao_spec.recipient(c.deal_id);
  if c.contact_name is distinct from t->>'name' or c.contact_email is distinct from t->>'email' or
    not exists(select 1 from public.deals where id=c.deal_id and archived_at is null) then return jsonb_build_object('found',false); end if;
  if c.status='cancelled' or c.expires_at<=clock_timestamp() then
    return jsonb_build_object('found',true,'status',case when c.status='cancelled' then 'cancelled' else 'expired' end);
  end if;
  return jsonb_build_object('found',true,'status',case when c.status='pending' and c.expires_at<=now() then 'expired'
    when c.status='pending' and not bao_spec.confirmation_matches(c.deal_id,c.snapshot,bao_spec.snapshot(c.deal_id)) then 'stale' else c.status end,
    'snapshot',c.snapshot,'confirmedAt',c.confirmed_at);
end $$;
revoke all on all functions in schema bao_spec from public,anon,authenticated;
revoke all on function public.phase1_confirmation_state(uuid),public.phase1_customer_request(uuid,uuid,text,text) from public,anon;
grant execute on function public.phase1_confirmation_state(uuid),public.phase1_customer_request(uuid,uuid,text,text) to authenticated;
revoke all on function public.phase1_read_confirmation(text) from public;
grant execute on function public.phase1_read_confirmation(text) to anon,authenticated;
