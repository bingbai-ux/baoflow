-- #9. Internal evidence only. Do not expose an assessment in a factory's PO,
-- RFQ, client document, signed link or customer-facing notes.
create schema bao_supplier;
revoke all on schema bao_supplier from public,anon,authenticated;

create table bao_supplier.reviews (
  id uuid primary key,
  factory_id uuid not null references public.factories(id),
  revision integer not null check (revision>0),
  kind text not null check (kind in ('all','cup','bag','box','film','custom')),
  decision text not null check (decision in ('approved','checking','hold','cleared')),
  reviewed_on date not null,
  valid_through date,
  equipment text,
  checks text,
  capacity integer check(capacity>0),
  unit text check(unit in ('個','巻','m','kg')),
  evidence text not null check(char_length(evidence) between 1 and 500),
  action text not null check(char_length(action) between 1 and 500),
  created_at timestamptz not null default clock_timestamp(),
  created_by uuid not null references public.profiles(id),
  unique(factory_id,revision),
  check ((kind='all' and decision in ('hold','cleared')) or (kind<>'all' and decision<>'cleared')),
  check ((capacity is null)=(unit is null)),
  check (valid_through is null or valid_through>=reviewed_on),
  check (decision<>'approved' or (valid_through is not null and equipment is not null
    and checks is not null and capacity is not null))
);
create index factory_reviews_by_kind on bao_supplier.reviews(factory_id,kind,revision desc);
create table bao_supplier.allocations (
  order_id uuid primary key references public.factory_purchase_orders(id),
  review_id uuid not null references bao_supplier.reviews(id),
  checked_at timestamptz not null default clock_timestamp()
);
alter table bao_supplier.reviews enable row level security;
alter table bao_supplier.allocations enable row level security;
revoke all on all tables in schema bao_supplier from public,anon,authenticated;
create function bao_supplier.keep_history() returns trigger language plpgsql set search_path='' as $$
begin raise exception '工場の評価と発注時の判断は履歴に残してください'; end $$;
create trigger immutable_review before update or delete on bao_supplier.reviews for each row execute function bao_supplier.keep_history();
create trigger immutable_allocation before update or delete on bao_supplier.allocations for each row execute function bao_supplier.keep_history();

-- Per-factory optimistic version as well as idempotent submission. An explicit
-- site-wide hold can only be released by recording a new corrective decision.
create function public.phase1_record_factory_review(p_id uuid,p_factory uuid,p_revision integer,p_review jsonb)
returns integer language plpgsql security definer set search_path='' as $$
declare
  prior bao_supplier.reviews; r bao_supplier.reviews;
  head integer; other text; previous_day date; today date:=(statement_timestamp() at time zone 'Asia/Tokyo')::date;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '工場評価は営業・管理者のみ利用できます'; end if;
  if p_id is null or p_revision is null or p_revision<0 or jsonb_typeof(p_review) is distinct from 'object'
    or octet_length(p_review::text)>12000 then raise exception '工場評価の入力を確認してください'; end if;
  if exists(select 1 from jsonb_each(p_review) e where e.key not in
    ('kind','decision','reviewed_on','valid_through','equipment','checks','capacity','unit','evidence','action')
    or jsonb_typeof(e.value) not in ('string','null')) then raise exception '工場評価の入力形式を確認してください'; end if;
  perform 1 from public.factories where id=p_factory for update;
  if not found then raise exception '工場を確認してください'; end if;
  r.id:=p_id; r.factory_id:=p_factory; r.revision:=p_revision+1; r.created_by:=auth.uid();
  r.kind:=p_review->>'kind'; r.decision:=p_review->>'decision';
  r.equipment:=nullif(btrim(p_review->>'equipment'),''); r.checks:=nullif(btrim(p_review->>'checks'),'');
  r.evidence:=nullif(btrim(p_review->>'evidence'),''); r.action:=nullif(btrim(p_review->>'action'),'');
  if coalesce(p_review->>'reviewed_on','')!~'^\d{4}-\d{2}-\d{2}$'
    or coalesce(p_review->>'valid_through','')!~'^(\d{4}-\d{2}-\d{2})?$'
    or coalesce(p_review->>'capacity','')!~'^([1-9]\d{0,8})?$' then raise exception '日付と日産能力は正しい形式で入力してください'; end if;
  r.reviewed_on:=(p_review->>'reviewed_on')::date; r.valid_through:=nullif(p_review->>'valid_through','')::date;
  r.capacity:=nullif(p_review->>'capacity','')::integer; r.unit:=nullif(p_review->>'unit','');
  select * into prior from bao_supplier.reviews where id=p_id;
  if found then
    if (to_jsonb(prior)-'created_at')=(to_jsonb(r)-'created_at') then return prior.revision; end if;
    raise exception 'この記録の内容が一致しません。履歴を確認してください';
  end if;
  select coalesce(max(revision),0) into head from bao_supplier.reviews where factory_id=p_factory;
  if head<>p_revision then raise exception '工場評価が更新されました。再読込して判断を確認してください'; end if;
  if r.kind is null or r.decision is null or r.kind not in ('all','cup','bag','box','film','custom')
    or (case when r.kind='all' then r.decision not in ('hold','cleared') else r.decision not in ('approved','checking','hold') end)
    then raise exception '対象製品と工場の判断を選んでください'; end if;
  if r.reviewed_on>today or r.valid_through<r.reviewed_on or r.evidence is null or r.action is null
    or greatest(length(r.equipment),length(r.checks),length(r.evidence),length(r.action))>500
    or r.evidence!~'[^[:space:]　]' or r.action!~'[^[:space:]　]' then
    raise exception '確認日・根拠・是正内容または判断理由を確認してください'; end if;
  select decision,reviewed_on into other,previous_day from bao_supplier.reviews where factory_id=p_factory and kind=r.kind order by revision desc limit 1;
  if r.reviewed_on<previous_day then raise exception '確認日が同じ対象の前回より過去です。最新の確認日を入力してください'; end if;
  if r.decision<>'approved' and coalesce(r.equipment,r.checks,r.capacity::text,r.unit,r.valid_through::text) is not null then
    raise exception '生産能力と期限は製品を承認する時に指定してください'; end if;
  if r.decision='cleared' and other is distinct from 'hold' then raise exception '解除できる工場全体の停止記録がありません'; end if;
  if (r.capacity is null)<>(r.unit is null) or r.unit not in ('個','巻','m','kg')
    or (r.decision='approved' and (r.valid_through is null or r.valid_through<today or r.capacity is null
      or coalesce(r.equipment,'')!~'[^[:space:]　]' or coalesce(r.checks,'')!~'[^[:space:]　]')) then
      raise exception '製品の承認には有効期限、設備、検査と適合の範囲、日産能力と単位が必要です'; end if;
  r.created_at:=clock_timestamp();
  insert into bao_supplier.reviews select r.*;
  return r.revision;
end $$;

create function bao_supplier.marks(p_id uuid) returns jsonb stable language sql set search_path='' as $$
  select coalesce(jsonb_object_agg(x.kind,jsonb_build_object(
    'revision',x.revision,'decision',case when x.decision='approved' and x.valid_through<(statement_timestamp() at time zone 'Asia/Tokyo')::date
      then 'expired' else x.decision end, 'through',x.valid_through,'unit',x.unit,'capacity',x.capacity
  )),'{}'::jsonb) from (
    select distinct on (kind) * from bao_supplier.reviews where factory_id=p_id order by kind,revision desc
  ) x
$$;

-- A projection for the internal chooser, one paged query instead of a read per
-- factory. No evidence, names of reviewers or commercial notes in this result.
create function public.phase1_factory_choices()
returns table(id uuid,factory_name text,name_cn text,basic_info_completed boolean,contact_email text,marks jsonb)
language plpgsql stable security definer set search_path='' as $$
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '工場評価は営業・管理者のみ利用できます'; end if;
  return query select f.id,f.factory_name::text,f.name_cn::text,f.basic_info_completed,f.contact_email::text,bao_supplier.marks(f.id)
    from public.factories f;
end $$;

-- Group by the unit frozen on the PO. Only original inspections contribute to
-- the received quantity. Replacement/reinspection verifies a previous hold,
-- it is not a second delivery; do not attribute customer reports to a root cause.
create function public.phase1_factory_review_history(p_factory uuid,p_before integer,p_from date,p_through date)
returns jsonb stable language plpgsql security definer set search_path='' as $$
declare reviews jsonb; head integer; units jsonb; qc jsonb;
begin
  if auth.uid() is null or not coalesce(public.is_staff(),false) then raise exception '工場評価は営業・管理者のみ利用できます'; end if;
  if p_from is null or p_through is null or p_from>p_through or p_through-p_from>365 or p_before<1
    or not exists(select 1 from public.factories where id=p_factory) then raise exception '工場と集計期間を確認してください'; end if;
  select coalesce(max(revision),0) into head from bao_supplier.reviews where factory_id=p_factory;
  select coalesce(jsonb_agg(to_jsonb(h) order by h.revision desc),'[]'::jsonb) into reviews from (
    select r.revision,r.kind,r.decision,r.reviewed_on,r.valid_through,r.equipment,r.checks,r.capacity,r.unit,
      r.evidence,r.action,r.created_at,p.display_name as reviewer,
      (select count(*) from bao_supplier.allocations a where a.review_id=r.id) as orders
      from bao_supplier.reviews r left join public.profiles p on p.id=r.created_by
      where r.factory_id=p_factory and (p_before is null or r.revision<p_before)
      order by r.revision desc limit 10
  ) h;
  select coalesce(jsonb_agg(to_jsonb(g) order by g.unit),'[]'::jsonb) into units from (
    select case when o.snapshot->>'quantity_unit' in ('個','巻','m','kg') then o.snapshot->>'quantity_unit'
      when not(o.snapshot?'quantity_unit') then '個' else '不明' end as unit,
      count(distinct i.plan_id) as shipments, sum(i.accepted::bigint+i.defective) as inspected,
      sum(i.defective) as defective
    from public.factory_purchase_orders o join public.shipment_plans s on s.order_id=o.id
      join public.fulfillment_inspections i on i.plan_id=s.id
    where o.factory_id=p_factory and i.resolves is null and i.received_on between p_from and p_through
    group by 1
  ) g;
  select jsonb_build_object('approved',count(*) filter (where q.decision='approved'),
    'rejected',count(*) filter (where q.decision='rejected')) into qc
    from public.factory_purchase_orders o join public.factory_qc_reviews q on q.order_id=o.id
    where o.factory_id=p_factory and q.created_at >= (p_from::timestamp at time zone 'Asia/Tokyo')
      and q.created_at < ((p_through+1)::timestamp at time zone 'Asia/Tokyo');
  return jsonb_build_object('revision',head,'current',bao_supplier.marks(p_factory),'history',reviews,
    'units',units,'qc',qc,'from',p_from,'through',p_through);
end $$;
create index supplier_allocations_review on bao_supplier.allocations(review_id);

-- A new Phase 1 specification must have a current product assessment. Never
-- infer approval from historic stars, RFQ submission or other product lines.
-- Preserve old orders on retries. A deliberate plant hold covers every new PO,
-- including the earlier format. Do not change any amount, rate or lead time.
create function bao_supplier.verify_allocation() returns trigger language plpgsql security definer set search_path='' as $$
declare category text; site text; r bao_supplier.reviews;
begin
  perform 1 from public.factories where id=new.factory_id for share;
  select decision into site from bao_supplier.reviews where factory_id=new.factory_id and kind='all' order by revision desc limit 1;
  if site='hold' then raise exception '工場全体の新規発注を停止中です。工場の是正記録を確認してください'; end if;
  select v.specification->>'template' into category
    from public.deal_quotes q join public.deal_product_variants v on v.id=q.variant_id
    where q.id=new.source_quote_id and q.deal_id=new.deal_id;
  if category is null then return new; end if;
  select * into r from bao_supplier.reviews where factory_id=new.factory_id and kind=category order by revision desc limit 1;
  if r.decision is distinct from 'approved' then raise exception 'この製品の工場評価が未承認です。設備・適合と是正記録を確認してください'; end if;
  if r.valid_through<(statement_timestamp() at time zone 'Asia/Tokyo')::date then raise exception '工場評価の有効期限が過ぎています。再確認してください'; end if;
  if r.unit is distinct from new.snapshot->>'quantity_unit' then raise exception '工場評価の数量単位が発注内容と一致しません。能力を再確認してください'; end if;
  insert into bao_supplier.allocations(order_id,review_id) values(new.id,r.id);
  return new;
end $$;
create trigger check_supplier_allocation after insert on public.factory_purchase_orders
  for each row execute function bao_supplier.verify_allocation();
revoke all on all functions in schema bao_supplier from public,anon,authenticated;
revoke all on function public.phase1_record_factory_review(uuid,uuid,integer,jsonb),
  public.phase1_factory_review_history(uuid,integer,date,date),public.phase1_factory_choices() from public,anon,authenticated;
grant execute on function public.phase1_record_factory_review(uuid,uuid,integer,jsonb),
  public.phase1_factory_review_history(uuid,integer,date,date),public.phase1_factory_choices() to authenticated;
