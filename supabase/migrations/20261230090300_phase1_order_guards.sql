-- Pin adjustments to selected rows. A staff edit of a different supplier's
-- answer must not change an already accepted option or mark a payment undone.
alter table public.deal_quotes add column price_revision uuid;
create function bao_spec.price_version() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_op='INSERT' or
    (new.quantity,new.quantity_unit,new.spec_revision,new.selling_price_jpy,new.total_billing_jpy,new.total_billing_tax_jpy,
     new.exchange_rate,new.factory_unit_price_usd,new.plate_fee_usd,new.china_freight_usd,new.moq)
    is distinct from
    (old.quantity,old.quantity_unit,old.spec_revision,old.selling_price_jpy,old.total_billing_jpy,old.total_billing_tax_jpy,
     old.exchange_rate,old.factory_unit_price_usd,old.plate_fee_usd,old.china_freight_usd,old.moq) then
    if tg_op='UPDATE' and old.status::text='approved' and exists(select 1 from public.price_offers o
      where o.deal_id=old.deal_id and o.status='approved' and o.choices?old.id::text) then
      raise exception '承認済みの見積を上書きできません。変更内容を別の版で確認してください'; end if;
    new.price_revision:=gen_random_uuid();
  else new.price_revision:=old.price_revision; end if;
  return new;
end $$;
create trigger phase1_quote_revision before insert or update on public.deal_quotes for each row execute function bao_spec.price_version();

create function bao_spec.managed(d uuid) returns boolean language sql stable security definer set search_path='' as $$
  select exists(select 1 from public.customer_confirmations where deal_id=d)
    or exists(select 1 from public.deal_products p join public.deal_product_variants v on v.product_id=p.id
      where p.deal_id=d and (v.specification is not null or v.quantity_unit is not null))
$$;

-- Share factual checks with the read-only work list. All original write
-- entry points still lock the deal before validating the current revision.
create function bao_spec.confirmed_revision(d uuid) returns uuid language plpgsql stable security definer set search_path='' as $$
declare revision uuid;
begin
  select coalesce(h.revision,a.id) into revision from public.deals a left join bao_spec.heads h on h.deal_id=a.id
    where a.id=d and a.archived_at is null;
  if not found or not bao_spec.current_confirmation(d) then raise exception '現在の仕様について顧客の確認が必要です'; end if;
  return revision;
end $$;
create function bao_spec.assert_confirmed(d uuid) returns uuid language plpgsql security definer set search_path='' as $$
begin
  perform 1 from public.deals where id=d and archived_at is null for update;
  if not found then raise exception '現在の仕様について顧客の確認が必要です'; end if;
  return bao_spec.confirmed_revision(d);
end $$;
-- Preview and issue must filter the same MOQ, requested quantities, units and revisions.
create function bao_spec.offer_at(d uuid,s jsonb,revision uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare it jsonb; choices jsonb; items jsonb:='[]';
begin
  for it in select value from jsonb_array_elements(s->'items') loop
    select jsonb_agg(opt||jsonb_build_object('quantity_unit',coalesce(v.quantity_unit,'個'),'variant_label',v.variant_label,
      'spec_revision',coalesce(v.spec_revision,v.id),'price_revision',coalesce(q.price_revision,q.id)) order by v.variant_order,q.quantity,q.id)
      into choices from jsonb_array_elements(it->'options') opt
      join public.deal_quotes q on q.id=(opt->>'quote_id')::uuid and q.deal_id=d
      join public.deal_product_variants v on q.variant_id=v.id and v.product_id=(it->>'product_id')::uuid
      where q.spec_revision is not distinct from v.spec_revision and coalesce(q.quantity_unit,'個')=coalesce(v.quantity_unit,'個')
       and (v.requested_quantities is null or q.quantity=any(v.requested_quantities)) and (q.moq is null or q.quantity>=q.moq)
       and q.selling_price_jpy>0 and q.total_billing_jpy>0 and q.status::text<>'rejected';
    if choices is null then raise exception '現在の仕様・数量で見積単価と最低発注数を確認してください'; end if;
    items:=items||jsonb_build_array(it||jsonb_build_object('options',choices));
  end loop;
  return s||jsonb_build_object('revision',revision,'items',items);
end $$;
create function bao_spec.offer(d uuid,s jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
begin
  return bao_spec.offer_at(d,s,bao_spec.assert_confirmed(d));
end $$;
create function bao_spec.chosen_at(d uuid,s jsonb,ids jsonb,revision uuid) returns void language plpgsql stable security definer set search_path='' as $$
declare it jsonb; x jsonb; n integer; prior boolean:=not s?'revision';
begin
  if (prior and not bao_spec.legacy_shape(d)) or (not prior and s->>'revision' is distinct from revision::text) or jsonb_typeof(ids) is distinct from 'array' or
     jsonb_array_length(ids)<>jsonb_array_length(s->'items') or jsonb_array_length(ids)=0 then
     raise exception '見積の仕様が変わりました。顧客へ再提示してください'; end if;
  for it in select value from jsonb_array_elements(s->'items') loop
    n:=0;
    for x in select value from jsonb_array_elements(it->'options') t where ids?(t->>'quote_id') loop
      n:=n+1;
      if not exists(select 1 from public.deal_quotes q join public.deal_product_variants v on v.id=q.variant_id
        join public.deal_products p on p.id=v.product_id and p.deal_id=q.deal_id
        where q.id=(x->>'quote_id')::uuid and q.deal_id=d and q.status::text='approved'
          and p.id=(it->>'product_id')::uuid and p.production_days is not distinct from (it->>'production_days')::integer
          and q.spec_revision is not distinct from v.spec_revision
          and ((prior and q.price_revision is null and coalesce(q.quantity_unit,'個')='個')
            or (not prior and coalesce(v.spec_revision,v.id)::text=x->>'spec_revision'
              and coalesce(q.price_revision,q.id)::text=x->>'price_revision' and coalesce(q.quantity_unit,'個')=x->>'quantity_unit'))
          and p.description is not distinct from it->>'name' and p.shipping_mode::text is not distinct from it->>'shipping_mode'
          and q.quantity=(x->>'quantity')::integer and q.selling_price_jpy=(x->>'unit_jpy')::numeric
          and q.total_billing_jpy=(x->>'net_jpy')::numeric and q.total_billing_tax_jpy is not distinct from (x->>'tax_jpy')::numeric)
        then raise exception '見積単価・数量・税・仕様・日数が変わりました。再提示してください'; end if;
    end loop;
    if n<>1 then raise exception '商品ごとに1つの見積条件が必要です'; end if;
  end loop;
end $$;
create function bao_spec.assert_chosen(d uuid,s jsonb,ids jsonb) returns void language plpgsql security definer set search_path='' as $$
begin
  perform bao_spec.chosen_at(d,s,ids,bao_spec.assert_confirmed(d));
end $$;
create function bao_spec.offer_guard() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_op='INSERT' then
    if bao_spec.managed(new.deal_id) then new.snapshot:=bao_spec.offer(new.deal_id,new.snapshot); end if;
  elsif new.status='approved' and old.status='sent' and (old.snapshot?'revision' or bao_spec.managed(old.deal_id)) then
    if old.expires_at<=clock_timestamp() then raise exception '見積期限が切れています'; end if;
    perform bao_spec.assert_chosen(old.deal_id,old.snapshot,new.choices);
  end if;
  return new;
end $$;
create trigger phase1_offer before insert or update of status on public.price_offers for each row execute function bao_spec.offer_guard();

create function bao_spec.invoice_lines_at(d uuid,rev uuid) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare o public.price_offers; lines jsonb;
begin
  select * into o from public.price_offers where deal_id=d and status='approved' order by round desc limit 1;
  if not found then raise exception '承認済みの見積が必要です'; end if;
  perform bao_spec.chosen_at(d,o.snapshot,o.choices,rev);
  select jsonb_agg(jsonb_build_object('name',coalesce(p.description,'商品'),'variant_label',v.variant_label,
    'quote_id',q.id,'price_revision',coalesce(q.price_revision,q.id),'quantity',q.quantity,'quantity_unit',coalesce(v.quantity_unit,'個'),
    'unit_jpy',q.selling_price_jpy,'net_jpy',q.total_billing_jpy) order by p.sort_order nulls last,p.product_no,p.id)
    into lines from public.deal_quotes q join public.deal_product_variants v on v.id=q.variant_id
    join public.deal_products p on p.id=v.product_id where q.deal_id=d and q.status::text='approved' and o.choices?q.id::text;
  if jsonb_array_length(lines) is distinct from jsonb_array_length(o.choices) or
    exists(select 1 from public.deal_quotes q where deal_id=d and status::text='approved' and not(o.choices?q.id::text)) then
    raise exception '承認された見積と採用行が一致しません'; end if;
  return lines;
end $$;
create function bao_spec.invoice_lines(d uuid) returns jsonb language plpgsql security definer set search_path='' as $$
begin
  return bao_spec.invoice_lines_at(d,bao_spec.assert_confirmed(d));
end $$;
create function bao_spec.invoice_guard() returns trigger language plpgsql security definer set search_path='' as $$
declare lines jsonb; legacy jsonb; rev uuid;
begin
  if not bao_spec.managed(new.deal_id) then return new; end if;
  if tg_op='INSERT' or (new.status='agreed' and old.status='sent') then
    rev:=bao_spec.assert_confirmed(new.deal_id);
    lines:=bao_spec.invoice_lines(new.deal_id);
    if (select sum((x->>'net_jpy')::numeric) from jsonb_array_elements(lines) x) is distinct from (new.snapshot->>'subtotal_jpy')::numeric then
      raise exception '採用行と請求小計が異なります'; end if;
    if tg_op='INSERT' then
      new.snapshot:=new.snapshot||jsonb_build_object('revision',rev,'lines',lines);
    elsif not old.snapshot?'revision' then
      select jsonb_agg(x-array['quote_id','variant_label','price_revision','quantity_unit'] order by pos)
        into legacy from jsonb_array_elements(lines) with ordinality a(x,pos);
      if old.expires_at<=clock_timestamp() or not bao_spec.legacy_shape(new.deal_id) or old.snapshot->'lines' is distinct from legacy
        then raise exception '請求時の明細を確認できません。再発行してください'; end if;
    elsif old.expires_at<=clock_timestamp() or old.snapshot->>'revision' is distinct from rev::text or old.snapshot->'lines' is distinct from lines then
      raise exception '請求の期限、仕様版または採用行が変わりました。再発行してください';
    end if;
  end if;
  return new;
end $$;
create trigger phase1_invoice before insert or update of status on public.order_agreements for each row execute function bao_spec.invoice_guard();

-- Return exactly the persisted snapshot to the PDF builder, including selected
-- units. The previous functions still own tax, exchange rate and rounding.
create function public.phase1_create_offer(p_deal_id uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb; frozen jsonb;
begin
  perform bao_spec.require_staff(p_deal_id);
  r:=public.create_price_offer(p_deal_id);
  select snapshot into strict frozen from public.price_offers where id=(r->>'id')::uuid;
  return jsonb_set(r,'{snapshot}',frozen);
end $$;
create function public.phase1_create_agreement(p_deal_id uuid,p_issue_date date,p_due_date date,p_issuer_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare r jsonb; frozen jsonb;
begin
  perform bao_spec.require_staff(p_deal_id);
  r:=public.create_order_agreement(p_deal_id,p_issue_date,p_due_date,p_issuer_id);
  select snapshot into strict frozen from public.order_agreements where id=(r->>'id')::uuid;
  return jsonb_set(r,'{snapshot}',frozen);
end $$;
revoke all on all functions in schema bao_spec from public,anon,authenticated;
revoke all on function public.phase1_create_offer(uuid),public.phase1_create_agreement(uuid,date,date,uuid) from public,anon;
grant execute on function public.phase1_create_offer(uuid),public.phase1_create_agreement(uuid,date,date,uuid) to authenticated;
