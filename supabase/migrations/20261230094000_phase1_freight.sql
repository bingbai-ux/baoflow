-- Internal evidence for the freight already saved by the pricing workflow.
-- Never append costs to an external snapshot or book a second payable.
create schema bao_freight;
revoke all on schema bao_freight from public,anon,authenticated;
create table bao_freight.records (
  id uuid primary key, actor uuid not null, deal_id uuid not null, quote_id uuid not null,
  kind text not null check(kind in ('rate','actual')), revision integer not null check(revision>0),
  expected jsonb not null, input jsonb not null, facts jsonb not null,
  recorded_at timestamptz not null default clock_timestamp(),
  unique(quote_id,kind,revision)
);
create table bao_freight.offer_lines (
  offer_id uuid not null, deal_id uuid not null, quote_id uuid not null,
  basis jsonb not null, rate_version uuid references bao_freight.records(id),
  classification text not null check(classification in ('contract','reference','unconfirmed','expired')),
  primary key(offer_id,quote_id)
);
-- One supplier invoice line belongs to one quote only, even after a correction.
-- Split invoices need a distinct, documented allocation reference for each share.
create table bao_freight.allocations (
  provider_id uuid not null, invoice text not null, item text not null,
  quote_id uuid not null, primary key(provider_id,invoice,item)
);
alter table bao_freight.records enable row level security;
alter table bao_freight.offer_lines enable row level security;
alter table bao_freight.allocations enable row level security;
revoke all on all tables in schema bao_freight from public,anon,authenticated;

create function bao_freight.keep() returns trigger language plpgsql set search_path='' as $$
begin
  raise exception '運賃と照合履歴は上書きできません。';
end$$;
create trigger keep_freight_history before update or delete on bao_freight.records for each row execute function bao_freight.keep();
create trigger keep_freight_offer before update or delete on bao_freight.offer_lines for each row execute function bao_freight.keep();
create trigger keep_freight_allocation before update or delete on bao_freight.allocations for each row execute function bao_freight.keep();

-- Exact stage-4 components. Empty legacy fields are not evidence of zero.
-- Human-entered rate terms remain separate from the product-price revision.
create function bao_freight.basis(q public.deal_quotes) returns jsonb
language sql stable set search_path='' as $$
  select jsonb_build_object(
    'quote_id',q.id,'price_revision',coalesce(q.price_revision,q.id),'spec_revision',q.spec_revision,
    'variant_id',q.variant_id,'factory_id',q.factory_id,'quantity',q.quantity,'unit',q.quantity_unit,
    'method',p.shipping_mode,'usd_jpy',q.exchange_rate::text,
    'domestic',q.domestic_china_freight_usd::text,'factory',q.factory_calculated_freight_usd::text,
    'freight',q.china_freight_usd::text,
    'saved_usd',case when coalesce(q.china_freight_usd,q.domestic_china_freight_usd,q.factory_calculated_freight_usd) is not null
     then (coalesce(q.china_freight_usd,0)+coalesce(q.domestic_china_freight_usd,0)+coalesce(q.factory_calculated_freight_usd,0))::text end
  )
  from public.deal_product_variants v join public.deal_products p on p.id=v.product_id
  where v.id=q.variant_id and p.deal_id=q.deal_id
$$;

create function bao_freight.classify(terms jsonb) returns text language sql stable set search_path='' as $$
  select case when terms is null then 'unconfirmed'
    when nullif(terms->>'valid_to','')::date < (statement_timestamp() at time zone 'Asia/Tokyo')::date then 'expired'
    else terms->>'classification' end
$$;

-- Capture all offered alternatives inside the existing issuance transaction.
-- The approval later chooses just one frozen line per product. The customer's
-- price_offers.snapshot, PDF and pricing arithmetic are never modified here.
create function bao_freight.freeze() returns trigger language plpgsql security definer set search_path='' as $$
declare option_row jsonb; q public.deal_quotes; b jsonb; r bao_freight.records;
begin
  if not(new.snapshot ? 'revision') then return new; end if;
  for option_row in
    select x from jsonb_array_elements(new.snapshot->'items') it
      cross join lateral jsonb_array_elements(it->'options') x
  loop
    select * into strict q from public.deal_quotes where id=(option_row->>'quote_id')::uuid and deal_id=new.deal_id for share;
    b:=bao_freight.basis(q);
    if b is null or b->>'price_revision' is distinct from option_row->>'price_revision' then
      raise exception '見積の行と価格の版を再確認してください。';
    end if;
    select * into r from bao_freight.records where quote_id=q.id and deal_id=q.deal_id and kind='rate'
      order by revision desc limit 1;
    if r.expected->'basis' is distinct from b then r:=null; end if;
    insert into bao_freight.offer_lines(offer_id,deal_id,quote_id,basis,rate_version,classification)
      values(new.id,new.deal_id,q.id,b,r.id,bao_freight.classify(r.input));
  end loop;
  return new;
end$$;
create trigger phase1_freight_freeze after insert on public.price_offers for each row execute function bao_freight.freeze();

-- The denominator is a single accepted alternative, not a sum of all quantities.
-- For split orders every ordered unit must be planned, delivered and accepted.
create function bao_freight.deliveries(d uuid,q uuid,b jsonb) returns jsonb
language sql stable set search_path='' as $$
  with orders as (
    select o.id,o.quantity from public.factory_purchase_orders o where o.deal_id=d and o.source_quote_id=q
      and o.status='ordered' and o.snapshot->>'spec_revision'=b->>'spec_revision'
      and o.snapshot->>'quantity_unit'=b->>'unit'
  ), plans as (
    select p.id,p.order_id,p.quantity,l.shipping_ref,
      (select coalesce(sum(r.quantity),0) from public.shipment_customer_receipts r where r.plan_id=p.id) as accepted,
      exists(select 1 from public.fulfillment_reports r where r.plan_id=p.id and r.kind='carrier_delivered') as delivered
    from orders o join public.shipment_plans p on p.order_id=o.id and p.deal_id=d
      join public.fulfillment_loads l on l.plan_id=p.id
      join public.deals a on a.id=d and a.client_id=p.client_id
  )
  select case when (select sum(quantity) from orders)=(b->>'quantity')::integer
    and not exists(select 1 from orders o where o.quantity<>(select coalesce(sum(p.quantity),0) from plans p where p.order_id=o.id))
    and not exists(select 1 from plans where not delivered or accepted<>quantity)
  then (select jsonb_agg(jsonb_build_object('id',id,'number',shipping_ref,'quantity',quantity) order by id) from plans) end
$$;

create function bao_freight.line(q public.deal_quotes) returns jsonb
language plpgsql stable set search_path='' as $$
declare
  b jsonb:=bao_freight.basis(q); offer public.price_offers; fixed bao_freight.offer_lines;
  rate bao_freight.records; actual bao_freight.records; head uuid; plans jsonb;
  state text; history jsonb; changed boolean:=false;
begin
  select * into offer from public.price_offers where deal_id=q.deal_id and status in ('sent','approved')
    order by round desc limit 1;
  select id into head from bao_freight.records where quote_id=q.id and kind='rate' order by revision desc limit 1;
  if offer.id is not null then
    select * into fixed from bao_freight.offer_lines where offer_id=offer.id and quote_id=q.id and deal_id=q.deal_id;
    if found then
      changed:=b is distinct from fixed.basis;
      b:=fixed.basis;
      select * into rate from bao_freight.records where id=fixed.rate_version;
    end if;
  else
    select * into rate from bao_freight.records where id=head and expected->'basis'=b;
  end if;
  select * into actual from bao_freight.records where quote_id=q.id and kind='actual'
    and expected->>'offer'=offer.id::text order by revision desc limit 1;
  if offer.status='approved' and offer.choices ? q.id::text and q.status::text='approved' and fixed.offer_id is not null then
    plans:=bao_freight.deliveries(q.deal_id,q.id,b);
  end if;
  state:=case
    when changed then 'changed'
    when offer.status='sent' then 'sent'
    when q.status::text='rejected' or (offer.status='approved' and (not coalesce(offer.choices ? q.id::text,false) or q.status::text is distinct from 'approved')) then 'excluded'
    when q.spec_revision is null or b is null or (q.status::text='approved' and fixed.offer_id is null) then 'legacy'
    when not exists(select 1 from public.deal_product_variants v where v.id=q.variant_id and v.spec_revision=q.spec_revision and v.quantity_unit=q.quantity_unit) then 'stale'
    when offer.status='approved' and exists(select 1 from public.deal_actuals a where a.deal_id=q.deal_id and a.actual_shipping_cost is not null) then 'legacy_actual'
    when offer.status='approved' and plans is not null then 'actual'
    when offer.status='approved' then 'receiving'
    when coalesce(q.selling_price_jpy,0)<=0 or coalesce(q.total_billing_jpy,0)<=0 or b->>'saved_usd' is null then 'price'
    else 'rate' end;
  select coalesce(jsonb_agg(jsonb_build_object('revision',r.revision,'kind',r.kind,'at',r.recorded_at,
    'classification',r.input->>'classification','reference',r.input->>'source','note',r.input->>'reason',
    'saved_usd',r.expected#>>'{basis,saved_usd}','actual_usd',r.facts->>'actual_usd',
    'by',coalesce(nullif(a.display_name,''),'担当者')||' / '||left(r.actor::text,8))
    order by r.recorded_at desc),'[]'::jsonb)
    into history from (select * from bao_freight.records where quote_id=q.id and deal_id=q.deal_id order by recorded_at desc limit 10) r
    left join public.profiles a on a.id=r.actor;
  return jsonb_build_object(
    'expected',jsonb_build_object('state',state,'basis',b,'head',head,'offer',offer.id,'actual',actual.id,'plans',plans),
    'round',offer.round,'classification',coalesce(fixed.classification,bao_freight.classify(rate.input)),
    'rate',case when rate.id is not null then jsonb_build_object('version',rate.revision,'data',rate.input) end,
    'actual',case when actual.id is not null then jsonb_build_object('version',actual.revision,
        'data',actual.input,'totals',actual.facts) end,
    'history',history);
end$$;

create index freight_records_history on bao_freight.records(quote_id,recorded_at desc);
create function public.phase1_freight(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare archived boolean; rows jsonb; partners jsonb;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '営業・管理者のみ参照できます。'; end if;
  select archived_at is not null into archived from public.deals where id=p_deal_id;
  if not found then raise exception '案件を確認できません。'; end if;
  select coalesce(jsonb_agg(bao_freight.line(q)||jsonb_build_object(
    'id',q.id,'version',q.version,'product',p.description,'variant',v.variant_label,'factory',f.factory_name)
    order by p.product_no,v.variant_order,q.quantity,q.version desc,q.id),'[]'::jsonb)
    into rows from public.deal_quotes q join public.deal_product_variants v on v.id=q.variant_id
    join public.deal_products p on p.id=v.product_id and p.deal_id=q.deal_id
    left join public.factories f on f.id=q.factory_id
    where q.deal_id=p_deal_id and q.quantity>0;
  select coalesce(jsonb_agg(jsonb_build_object('id',id,'name',company_name) order by company_name,id),'[]'::jsonb)
    into partners from public.logistics_partners where is_active and partner_kind='shipping' and not archived;
  return jsonb_build_object('archived',archived,'rows',rows,'partners',partners);
end$$;

create function bao_freight.fields(i jsonb,allowed text[],required text[]) returns void
language plpgsql immutable set search_path='' as $$
begin
  if jsonb_typeof(i) is distinct from 'object'
    or exists(select 1 from jsonb_each(i) where not(key=any(allowed)) or jsonb_typeof(value)<>'string'
      or length(i->>key)>500 or i->>key<>btrim(i->>key))
    or exists(select 1 from unnest(required) k where coalesce(i->>k,'')!~'[^[:space:]　]')
    then raise exception '必須項目と根拠を確認してください。'; end if;
end$$;

create function bao_freight.amount(s text) returns numeric
language plpgsql immutable set search_path='' as $$
begin
  if coalesce(s,'')!~'^(0|[1-9][0-9]{0,11})(\.[0-9]{1,10})?$' then
    raise exception '金額・重量は整数部12桁、小数部10桁以内の0以上の数値で入力してください。'; end if;
  return s::numeric;
end$$;

create function bao_freight.provider(i jsonb) returns uuid
language plpgsql set search_path='' as $$
declare provider uuid;
begin
  select id into provider from public.logistics_partners where id=(i->>'provider_id')::uuid
    and partner_kind='shipping' and is_active and company_name=i->>'provider_name' for share;
  if not found then raise exception '物流会社の登録と現在の社名を確認してください。'; end if;
  return provider;
end$$;

create function bao_freight.validate_rate(i jsonb,b jsonb) returns void
language plpgsql set search_path='' as $$
declare
  required text[]:=array['provider_id','provider_name','method','service','origin','destination',
    'valid_from','valid_to','applies_on','formula','chargeable_kg','rounding','included','extras',
    'currency','total','source'];
  k text; contract boolean:=i->>'classification'='contract';
begin
  if coalesce(i->>'classification','') not in ('contract','reference','unconfirmed') then raise exception '運賃の確認区分を選択してください。'; end if;
  if i->>'classification'='unconfirmed' then
    perform bao_freight.fields(i,array['classification','reason'],array['reason']); return;
  end if;
  perform bao_freight.fields(i,required||array['classification','conversion','reason'],case when contract then required else array['source'] end);
  if coalesce(i->>'provider_id','')<>'' or coalesce(i->>'provider_name','')<>'' then perform bao_freight.provider(i); end if;
  if coalesce(i->>'method','')<>'' and (i->>'method' not in ('sea','air') or i->>'method'<>b->>'method') then
    raise exception '商品の輸送方法と一致する便種を確認してください。'; end if;
  if coalesce(i->>'currency','') not in ('','USD','JPY','CNY') or
    ((coalesce(i->>'total','')='')<>(coalesce(i->>'currency','')='')) then raise exception '元の総額と通貨を一緒に指定してください。'; end if;
  foreach k in array array['valid_from','valid_to','applies_on'] loop
    if coalesce(i->>k,'')<>'' and (i->>k !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or not isfinite((i->>k)::date))
      then raise exception '運賃の適用日を確認してください。'; end if;
  end loop;
  if nullif(i->>'valid_from','')::date>nullif(i->>'valid_to','')::date
    or nullif(i->>'applies_on','')::date<nullif(i->>'valid_from','')::date
    or nullif(i->>'applies_on','')::date>nullif(i->>'valid_to','')::date
    or (contract and bao_freight.classify(i)='expired') then raise exception '適用期間と対象日を確認してください。'; end if;
  if coalesce(i->>'chargeable_kg','')<>'' and bao_freight.amount(i->>'chargeable_kg')<=0 then raise exception '課金重量を確認してください。'; end if;
  if coalesce(i->>'total','')<>'' then
    perform bao_freight.amount(i->>'total');
    if contract and i->>'currency'='USD' and (i->>'total')::numeric is distinct from (b->>'saved_usd')::numeric then
      raise exception '契約の送料総額と保存済みの送料が異なります。価格表を確認してください。';
    end if;
    if contract and i->>'currency'<>'USD' and (coalesce(i->>'conversion','')!~'[^[:space:]　]'
      or ((i->>'total')::numeric=0)<>((b->>'saved_usd')::numeric=0)) then
      raise exception '保存済みのUSD総額と照合した換算根拠を確認してください。';
    end if;
  end if;
end$$;

create function bao_freight.compare(q uuid,i jsonb,b jsonb,classification text) returns jsonb
language plpgsql set search_path='' as $$
declare
  l jsonb; provider uuid; bill text; item_ref text; line_key text; seen text[]:='{}';
  amount numeric; paid numeric:=0; known boolean:=true; difference numeric;
begin
  if jsonb_typeof(i->'entries') is distinct from 'array' or jsonb_array_length(i->'entries') not between 1 and 100 then
    raise exception '請求明細を1〜100行で照合してください。'; end if;
  perform bao_freight.fields(i-'entries',array['reason'],'{}');
  for l in select value from jsonb_array_elements(i->'entries') loop
    perform bao_freight.fields(l,array['provider_id','provider_name','invoice','line','currency','total','extra','usd','conversion'],
      array['provider_id','provider_name','invoice','line','currency','total']);
    provider:=bao_freight.provider(l);
    if length(l->>'invoice')>120 or length(l->>'line')>120 or l->>'currency' not in ('USD','JPY','CNY') then
      raise exception '請求書番号・明細番号と請求通貨を確認してください。'; end if;
    bill:=lower(regexp_replace(l->>'invoice','[[:space:]　]+','','g'));
    item_ref:=lower(regexp_replace(l->>'line','[[:space:]　]+','','g'));
    line_key:=jsonb_build_array(provider,bill,item_ref)::text;
    if line_key=any(seen) then raise exception '同じ請求明細が重複しています。'; end if;
    seen:=array_append(seen,line_key);
    insert into bao_freight.allocations(provider_id,invoice,item,quote_id) values(provider,bill,item_ref,q)
      on conflict do nothing;
    if not exists(select 1 from bao_freight.allocations a where a.provider_id=provider and a.invoice=bill and a.item=item_ref and a.quote_id=q) then
      raise exception '他の見積行で照合済みの請求明細です。配賦の根拠を確認してください。';
    end if;
    amount:=bao_freight.amount(l->>'total');
    if coalesce(l->>'extra','')<>'' and bao_freight.amount(l->>'extra')>amount then raise exception '追加料金は総額の内数です。'; end if;
    if l->>'currency'='USD' then
      if coalesce(l->>'usd','')<>'' or coalesce(l->>'conversion','')<>'' then raise exception 'USDの請求額は換算不要です。'; end if;
      paid:=paid+amount;
    elsif coalesce(l->>'usd','')='' and coalesce(l->>'conversion','')='' then known:=false;
    else
      if coalesce(l->>'conversion','')!~'[^[:space:]　]' or (bao_freight.amount(l->>'usd')=0)<>(amount=0) then
        raise exception 'USD換算額と確認根拠をセットで入力してください。'; end if;
      paid:=paid+bao_freight.amount(l->>'usd');
    end if;
  end loop;
  if known and classification<>'unconfirmed' then difference:=paid-(b->>'saved_usd')::numeric; end if;
  return jsonb_build_object('actual_usd',case when known then paid::text end,'variance_usd',difference::text);
end$$;

create function public.phase1_freight_save(p_request_id uuid,p_deal_id uuid,p_quote_id uuid,
  p_kind text,p_expected jsonb,p_input jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  q public.deal_quotes; prior bao_freight.records; row_state jsonb; number integer;
  input_data jsonb:=p_input-'confirmed'; facts jsonb:='{}'; me uuid:=auth.uid();
begin
  if me is null or not coalesce(public.is_staff(),false) then raise exception '営業・管理者のみ記録できます。'; end if;
  if p_request_id is null or coalesce(p_kind,'') not in ('rate','actual') or jsonb_typeof(p_input) is distinct from 'object'
    or p_input->'confirmed' is distinct from 'true'::jsonb or pg_column_size(p_input)>150000 then
    raise exception '根拠と記録内容を確認してください。'; end if;
  perform 1 from public.deals where id=p_deal_id and archived_at is null for update;
  if not found then raise exception '対象の案件が見つからないか、アーカイブ済みです。'; end if;
  select * into prior from bao_freight.records where id=p_request_id;
  if found then
    if (prior.actor,prior.deal_id,prior.quote_id,prior.kind,prior.expected,prior.input) is distinct from
       (me,p_deal_id,p_quote_id,p_kind,p_expected,input_data) then raise exception '同一の保存番号で異なる内容を記録できません。'; end if;
    return jsonb_build_object('id',prior.id,'version',prior.revision);
  end if;
  select * into q from public.deal_quotes where id=p_quote_id and deal_id=p_deal_id for update;
  if not found then raise exception '対象の見積行を確認してください。'; end if;
  row_state:=bao_freight.line(q);
  if p_expected is distinct from row_state->'expected' or row_state#>>'{expected,state}' is distinct from p_kind then
    raise exception '価格・提示・納品・照合の状況が変わりました。再読込して確認してください。'; end if;
  if p_kind='rate' then
    perform bao_freight.validate_rate(input_data,p_expected->'basis');
  else
    facts:=bao_freight.compare(q.id,input_data,p_expected->'basis',row_state->>'classification');
  end if;
  select coalesce(max(revision),0)+1 into number from bao_freight.records where quote_id=q.id and kind=p_kind;
  if number>1 and coalesce(input_data->>'reason','')!~'[^[:space:]　]' then raise exception '改訂理由を入力してください。'; end if;
  insert into bao_freight.records(id,actor,deal_id,quote_id,kind,revision,expected,input,facts)
    values(p_request_id,me,p_deal_id,q.id,p_kind,number,p_expected,input_data,facts);
  return jsonb_build_object('id',p_request_id,'version',number);
end$$;

revoke all on all functions in schema bao_freight from public,anon,authenticated;
revoke all on function public.phase1_freight(uuid),public.phase1_freight_save(uuid,uuid,uuid,text,jsonb,jsonb) from public,anon;
grant execute on function public.phase1_freight(uuid),public.phase1_freight_save(uuid,uuid,uuid,text,jsonb,jsonb) to authenticated;
