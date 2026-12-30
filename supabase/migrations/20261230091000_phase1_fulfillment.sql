-- Local candidate only. PR #9, Phase 1. A PO without a pinned spec_revision stays on
-- its existing path. No legacy backfill. All new shipments are shipment_plans, not
-- deal_shipments. Customer receipts count accepted goods only, never carrier scans.
create table public.fulfillment_food_checks (
  id uuid primary key,
  order_id uuid not null references public.factory_purchase_orders(id),
  revision integer not null check (revision > 0),
  spec_revision uuid not null,
  approved boolean not null,
  inspection_required boolean,
  filing_required boolean,
  evidence text not null,
  certificate text,
  manufacturer text,
  material_scope text,
  examiner text,
  approved_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique (order_id,revision),
  check (not approved or (inspection_required is not null and filing_required is not null
    and certificate is not null and manufacturer is not null and material_scope is not null and examiner is not null))
);

create table public.fulfillment_lots (
  id uuid primary key,
  deal_id uuid not null references public.deals(id),
  order_id uuid not null references public.factory_purchase_orders(id),
  lot_code text not null,
  quantity integer not null check (quantity > 0),
  unit text not null check (unit in ('個','巻','m','kg')),
  submission_id uuid not null references public.factory_qc_submissions(id),
  physical_check text not null,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique(order_id,lot_code)
);
create index fulfillment_lots_deal on public.fulfillment_lots(deal_id);

-- A sealed dispatch instruction extends an existing shipment plan. The ID is reserved
-- in the same transaction immediately before the existing plan's insert/guards.
create table public.fulfillment_loads (
  plan_id uuid primary key references public.shipment_plans(id) deferrable initially deferred,
  lot_id uuid not null references public.fulfillment_lots(id),
  shipping_ref text not null unique,
  pickup_on date not null check (isfinite(pickup_on)),
  carton_count integer not null check (carton_count between 1 and 99999),
  china_address text not null,
  destination_address text not null,
  recipient text not null,
  phone text not null,
  instruction_ref text not null,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now()
);
create index fulfillment_loads_lot on public.fulfillment_loads(lot_id);
create index fulfillment_plans_deal on public.shipment_plans(deal_id,order_id);
create index fulfillment_order_deal on public.factory_purchase_orders(deal_id,status);

create table public.fulfillment_clearances (
  id uuid primary key,
  plan_id uuid not null references public.shipment_plans(id),
  revision integer not null check (revision > 0),
  food_id uuid not null references public.fulfillment_food_checks(id),
  submission_id uuid not null references public.factory_qc_submissions(id),
  label_id uuid not null references public.factory_qc_assets(id),
  evidence text not null,
  approved_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique(plan_id,revision)
);

create table public.fulfillment_legs (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references public.shipment_plans(id),
  segment text not null check (segment in ('export','international','import','domestic')),
  revision integer not null check (revision > 0),
  actor_id uuid not null references public.profiles(id),
  partner_id uuid not null references public.logistics_partners(id),
  due_on date not null,
  expires_at timestamptz not null,
  assigned_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique(plan_id,segment,revision)
);
create index fulfillment_legs_actor on public.fulfillment_legs(actor_id,expires_at,plan_id);
create table public.fulfillment_revocations (
  leg_id uuid primary key references public.fulfillment_legs(id),
  reason text not null,
  revoked_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now()
);

-- Private evidence per event. Existing milestone kinds are projected with the same
-- id, without the private proof/tracking data, into the existing status timeline.
create table public.fulfillment_reports (
  id uuid primary key,
  plan_id uuid not null references public.shipment_plans(id),
  leg_id uuid references public.fulfillment_legs(id),
  kind text not null check (kind in ('factory_dispatched','china_received','export_cleared',
    'international_departed','japan_arrived','food_filed','food_cleared','import_permit','out_for_delivery','carrier_delivered')),
  occurred_at timestamptz not null,
  source text not null,
  reference text not null,
  evidence text not null,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  unique(plan_id,kind),
  check ((kind='factory_dispatched')=(leg_id is null))
);

-- One report per actual count. A recheck resolves the exact rejected quantity only
-- after the customer explicitly accepts replacement or corrected goods.
create table public.fulfillment_inspections (
  id uuid primary key,
  plan_id uuid not null references public.shipment_plans(id),
  accepted integer not null check (accepted >= 0),
  defective integer not null check (defective >= 0),
  resolves uuid unique references public.fulfillment_inspections(id),
  received_on date not null,
  evidence text not null,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now(),
  check (accepted::bigint+defective>0),
  check (resolves is null or defective=0)
);
create index fulfillment_inspections_plan on public.fulfillment_inspections(plan_id);

create table public.fulfillment_requests (
  id uuid primary key,
  order_id uuid not null references public.factory_purchase_orders(id),
  operation text not null,
  payload jsonb not null,
  result jsonb not null,
  created_by uuid not null references public.profiles(id),
  created_at timestamptz not null default now()
);
create index fulfillment_requests_order on public.fulfillment_requests(order_id,created_at);
do $$
declare t text;
begin
  foreach t in array array['fulfillment_food_checks','fulfillment_lots','fulfillment_loads',
    'fulfillment_clearances','fulfillment_legs','fulfillment_revocations','fulfillment_reports',
    'fulfillment_inspections','fulfillment_requests'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated',t);
    execute format('grant select on public.%I to authenticated',t);
    execute format('create policy staff_read on public.%I for select to authenticated using ((select public.is_staff())%s)',
      t,case when t='fulfillment_requests' then ' and created_by=(select auth.uid())' else '' end);
    execute format('create trigger immutable_fulfillment before update or delete on public.%I for each row execute function public.keep_factory_workflow_history()',t);
  end loop;
end$$;

-- Keep the previous fulfillment paths usable for existing orders, but a PO with a
-- pinned revision cannot be dispatched or accepted through an older, weaker RPC.
create function public.guard_fulfillment_ledger() returns trigger
language plpgsql security definer set search_path=public,pg_temp as $$
declare po factory_purchase_orders; load fulfillment_loads; agreement jsonb; leg_plan shipment_plans;
begin
  if tg_table_name='factory_purchase_orders' then
    if new.status='ordered' and new.snapshot ? 'spec_revision' then
      perform 1 from deals where id=new.deal_id for update;
      if exists(select 1 from deal_shipments where deal_id=new.deal_id)
        or exists(select 1 from deal_receipts where deal_id=new.deal_id) then
        raise exception '既に案件単位の発送・検収があります。重複発注を停止しました。';
      end if;
    end if;
    return new;
  elsif tg_table_name in ('deal_shipments','deal_receipts') then
    perform 1 from deals where id=new.deal_id for update;
    if exists(select 1 from factory_purchase_orders where deal_id=new.deal_id and status='ordered' and snapshot ? 'spec_revision') then
      raise exception '版付き発注は便別の発送・検収を使ってください。';
    end if;
    return new;
  elsif tg_table_name='shipment_plans' then
    select * into po from factory_purchase_orders where id=new.order_id;
    if po.snapshot ? 'spec_revision' and not exists (
      select 1 from fulfillment_loads a join fulfillment_lots l on l.id=a.lot_id
      where a.plan_id=new.id and l.order_id=po.id and l.deal_id=new.deal_id and a.created_by=auth.uid()
    ) then raise exception '版付き発注はロットと出荷承認が必要です。'; end if;
    return new;
  end if;
  select o.* into po from shipment_plans p join factory_purchase_orders o on o.id=p.order_id where p.id=new.plan_id;
  if not (po.snapshot ? 'spec_revision') then return new; end if;
  if tg_table_name='shipment_milestones' then
    if not exists(select 1 from fulfillment_reports r where r.id=new.id and r.plan_id=new.plan_id and r.kind=new.kind
      and r.occurred_at=new.occurred_at and r.created_by=auth.uid()) then
      raise exception '担当区間の実績と根拠が必要です。';
    end if;
  elsif tg_table_name='shipment_customer_receipts' then
    if not exists(select 1 from fulfillment_inspections i where i.id=new.id and i.plan_id=new.plan_id and i.accepted=new.quantity
      and i.received_on=new.received_on and i.created_by=auth.uid()) then
      raise exception '検収した数量と残数を照合してください。';
    end if;
  elsif tg_table_name='shipment_mail_receipts' then
    -- Scope the existing manual send reservation to the current client and this
    -- plan's actual delivery note. Legacy event notices have no leg-specific
    -- privacy contract and cannot be used for these plans.
    if tg_op='INSERT' and (not is_staff() or new.created_by<>auth.uid()
      or new.event_key<>new.plan_id::text||':delivery' or not exists(
        select 1 from shipment_plans sp join deals d on d.id=sp.deal_id and d.client_id=sp.client_id
        join clients c on c.id=d.client_id join shipment_delivery_documents doc on doc.plan_id=sp.id
        where sp.id=new.plan_id and d.archived_at is null and po.status='ordered'
          and c.email=new.payload->>'to' and c.email ~ '^[^@,;[:space:]]+@[^@,;[:space:]]+$'
          and doc.document_number||'.pdf'=new.payload->>'attachment'
          and new.payload->>'pdf_sha256' ~ '^[0-9a-f]{64}$'
      )) then raise exception '納品書と現在の宛先を確認してください。'; end if;
    if tg_op='UPDATE' and new.status='accepted' and nullif(btrim(new.provider_id),'') is null then
      raise exception '送信受付の記録を確認してください。';
    end if;
  elsif tg_table_name='shipment_delivery_documents' then
    select * into strict load from fulfillment_loads where plan_id=new.plan_id;
    if not is_staff() or (select coalesce(sum(accepted),0) from fulfillment_inspections where plan_id=new.plan_id)
         <> (select quantity from shipment_plans where id=new.plan_id) then
      raise exception '便の全数検収後に納品書を発行してください。';
    end if;
    select * into strict leg_plan from shipment_plans where id=new.plan_id;
    select a.snapshot into agreement from order_agreements a
      where a.deal_id=po.deal_id and a.status='agreed' and a.snapshot->>'revision'=po.snapshot->>'agreement_revision'
        and exists(select 1 from jsonb_array_elements(a.snapshot->'lines') ln where ln->>'quote_id'=po.source_quote_id::text
          and ln->>'quantity_unit'=po.snapshot->>'quantity_unit' and ln->>'quantity'=po.quantity::text);
    if nullif(btrim(agreement#>>'{issuer,name}'),'') is null or nullif(btrim(agreement->>'client_name'),'') is null then
      raise exception '合意済み請求書の発行元・顧客・採用行を確認してください。';
    end if;
    -- Only the issuer and addressee fixed by this agreement can appear here.
    -- No default system issuer, PO numbers, bank, prices or supplier data.
    new.snapshot:=jsonb_build_object('plan_id',new.plan_id,'client_id',leg_plan.client_id,
      'item_name',po.snapshot->>'item_name','quantity',leg_plan.quantity,'quantity_unit',po.snapshot->>'quantity_unit',
      'order_no',load.shipping_ref,'shipping_ref',load.shipping_ref,'recipient',load.recipient,
      'received_on',(select max(received_on) from shipment_customer_receipts where plan_id=new.plan_id),'issued_at',now(),
      'destination_address',load.destination_address,'customer_name',agreement->>'client_name',
      'issuer',jsonb_build_object('name',agreement#>>'{issuer,name}','address',agreement#>>'{issuer,address}'));
  end if;
  return new;
end$$;
create trigger guard_fulfillment_po after insert on public.factory_purchase_orders for each row execute function public.guard_fulfillment_ledger();
create trigger guard_fulfillment_old_shipping before insert or update on public.deal_shipments for each row execute function public.guard_fulfillment_ledger();
create trigger guard_fulfillment_old_receipt before insert or update on public.deal_receipts for each row execute function public.guard_fulfillment_ledger();
create trigger guard_fulfillment_plan before insert on public.shipment_plans for each row execute function public.guard_fulfillment_ledger();
create trigger guard_fulfillment_event before insert on public.shipment_milestones for each row execute function public.guard_fulfillment_ledger();
create trigger guard_fulfillment_receipt before insert on public.shipment_customer_receipts for each row execute function public.guard_fulfillment_ledger();
create trigger guard_fulfillment_mail before insert or update on public.shipment_mail_receipts for each row execute function public.guard_fulfillment_ledger();
create trigger guard_fulfillment_document before insert on public.shipment_delivery_documents for each row execute function public.guard_fulfillment_ledger();
revoke all on function public.guard_fulfillment_ledger() from public,anon,authenticated;

create function public.fulfillment_text(i jsonb,k text,n integer default 512) returns text
language plpgsql immutable set search_path=public,pg_temp as $$
declare v text:=btrim(i->>k);
begin
  if jsonb_typeof(i->k) is distinct from 'string' or v !~ '[^[:space:]　]' or length(v)>n or v ~ '[[:cntrl:]]'
  then raise exception '必須の根拠・番号・入力内容を確認してください。'; end if;
  return v;
end$$;
create function public.fulfillment_count(i jsonb,k text,allow_zero boolean default false) returns integer
language plpgsql immutable set search_path=public,pg_temp as $$
declare v text:=i->>k;
begin
  if coalesce(v,'') !~ '^(0|[1-9][0-9]{0,9})$' or v::numeric>2147483647 or (v='0' and not allow_zero) then
    raise exception '数量は換算せず、単位に合う整数で確認してください。';
  end if;
  return v::integer;
end$$;
create function public.fulfillment_steps(filing boolean)
returns table(kind text,segment text,prerequisites text[],position_no integer)
language sql immutable set search_path=public,pg_temp as $$
  select * from (values
    ('factory_dispatched','factory',array[]::text[],1),
    ('china_received','export',array['factory_dispatched'],2),
    ('export_cleared','export',array['china_received'],3),
    ('international_departed','international',array['export_cleared'],4),
    ('japan_arrived','international',array['international_departed'],5),
    ('food_filed','import',array[]::text[],6),
    ('food_cleared','import',array['food_filed'],7),
    ('import_permit','import',case when filing then array['japan_arrived','food_cleared'] else array['japan_arrived'] end,8),
    ('out_for_delivery','domestic',array['import_permit'],9),
    ('carrier_delivered','domestic',array['out_for_delivery'],10)
  ) s(kind,segment,prerequisites,position_no)
  where filing or kind not in ('food_filed','food_cleared')
$$;
create function public.fulfillment_leg_live(leg uuid) returns boolean
language sql stable security definer set search_path=public,pg_temp as $$
  select exists (
    select 1 from fulfillment_legs l join profiles a on a.id=l.actor_id
    join logistics_partners p on p.id=l.partner_id and p.is_active and p.partner_kind='shipping'
    where l.id=leg and l.expires_at>statement_timestamp()
      and a.role::text='logistics' and a.logistics_partner_id=l.partner_id
      and not exists(select 1 from fulfillment_revocations r where r.leg_id=l.id)
  )
$$;

-- The parent order is visible to the current staff/factory only, or for a client
-- or carrier via at least one plan that belongs to them. A plan filter narrows this
-- authorization further. No role, client, factory or partner id comes from the UI.
create function public.fulfillment_scope(oid uuid,pid uuid default null) returns text
language sql stable security definer set search_path=public,pg_temp as $$
  select case when is_staff() then 'staff'
    when a.role::text='factory' and a.factory_id=o.factory_id then 'factory'
    when a.role::text='client' and a.client_id=d.client_id and exists(
      select 1 from shipment_plans p where p.order_id=o.id and p.client_id=a.client_id and (pid is null or p.id=pid)
    ) then 'client'
    when a.role::text='logistics' and exists (
      select 1 from shipment_plans p join fulfillment_legs l on l.plan_id=p.id where p.order_id=o.id
        and (pid is null or p.id=pid) and l.actor_id=a.id and fulfillment_leg_live(l.id)
    ) then 'logistics' end
  from factory_purchase_orders o join deals d on d.id=o.deal_id join profiles a on a.id=auth.uid()
  where o.id=oid and o.status='ordered' and d.archived_at is null and o.snapshot ? 'spec_revision'
    and (pid is null or exists(
      select 1 from shipment_plans p where p.id=pid and p.order_id=o.id and p.deal_id=d.id and p.factory_id=o.factory_id
    ))
$$;

create function public.fulfillment_qc_current(oid uuid,submission uuid) returns boolean
language sql stable security definer set search_path=public,pg_temp as $$
  select exists(
    select 1 from factory_qc_submissions s join factory_qc_reviews q on q.submission_id=s.id and q.order_id=s.order_id
    where s.id=submission and s.order_id=oid and q.decision='approved'
      and not exists(
        select 1 from factory_qc_submissions later left join factory_qc_reviews r on r.submission_id=later.id
        where later.order_id=oid and later.version>s.version and
          (r.id is null or r.decision='approved' or r.rejection_scope='all'))
      and (select count(distinct a.kind) from factory_qc_assets a where a.id=any(s.asset_ids) and a.order_id=oid)=3
      and (select count(distinct a.sha256) from factory_qc_assets a where a.id=any(s.asset_ids) and a.order_id=oid)>=3
      and not exists(
        select 1 from unnest(s.asset_ids) proof where not exists(
          select 1 from factory_qc_assets a join storage.objects obj on obj.bucket_id='factory-qc' and obj.name=a.object_path
          where a.order_id=oid and a.id=proof and obj.user_metadata->>'sha256'=a.sha256
            and obj.metadata->>'size'=a.byte_size::text and obj.metadata->>'mimetype'=a.mime))
  )
$$;

create function public.fulfillment_label_valid(oid uuid,submission uuid,label uuid) returns boolean
language sql stable security definer set search_path=public,pg_temp as $$
  select exists(
    select 1 from factory_qc_assets a join storage.objects obj on obj.bucket_id='factory-qc' and obj.name=a.object_path
    join factory_qc_submissions s on s.order_id=a.order_id and s.id=submission
    where a.order_id=oid and a.id=label and a.kind='packing_photo' and obj.user_metadata->>'sha256'=a.sha256
      and obj.metadata->>'size'=a.byte_size::text and obj.metadata->>'mimetype'=a.mime
      and exists(select 1 from factory_qc_assets pack where pack.order_id=oid and pack.kind='packing_photo'
        and pack.id=any(s.asset_ids) and pack.sha256<>a.sha256)
      and not exists(select 1 from factory_qc_assets ov where ov.order_id=oid and ov.kind='overall_photo'
        and ov.id=any(s.asset_ids) and ov.sha256=a.sha256)
  )
$$;

create function public.fulfillment_assign(pid uuid,part text,v jsonb,rev integer) returns uuid
language plpgsql security definer set search_path=public,pg_temp as $$
declare aid uuid:=(v->>'actor_id')::uuid; partner uuid:=(v->>'partner_id')::uuid;
  until_at timestamptz:=(v->>'expires_at')::timestamptz; due date:=(v->>'due_on')::date; rid uuid;
begin
  if not is_staff() or until_at is null or until_at<=clock_timestamp() or not isfinite(until_at)
    or due is null or not isfinite(due) or due<(now() at time zone 'Asia/Tokyo')::date or (until_at at time zone 'Asia/Tokyo')::date<due
  then raise exception '各区間の期限と有効期限を確認してください。'; end if;
  perform 1 from profiles a join logistics_partners p on p.id=a.logistics_partner_id
    where a.id=aid and a.role::text='logistics' and p.id=partner and p.is_active and p.partner_kind='shipping'
    for share of a,p;
  if not found then raise exception '担当者の所属会社と配送権限を確認してください。'; end if;
  insert into fulfillment_legs(plan_id,segment,revision,actor_id,partner_id,due_on,expires_at,assigned_by)
    values(pid,part,rev,aid,partner,due,until_at,auth.uid()) returning id into rid;
  return rid;
end$$;

revoke all on function public.fulfillment_text(jsonb,text,integer),public.fulfillment_count(jsonb,text,boolean),
  public.fulfillment_steps(boolean),public.fulfillment_leg_live(uuid),public.fulfillment_scope(uuid,uuid),
  public.fulfillment_qc_current(uuid,uuid),public.fulfillment_label_valid(uuid,uuid,uuid),public.fulfillment_assign(uuid,text,jsonb,integer)
from public,anon,authenticated;


-- A new plan takes a fresh, explicit release decision. The same physical plan can
-- be reviewed again before dispatch after a hold or replacement QC/food record.
create function public.fulfillment_clear(pid uuid,oid uuid,rid uuid,i jsonb) returns void
language plpgsql security definer set search_path=public,pg_temp as $$
declare food fulfillment_food_checks; rev integer; sub uuid:=(i->>'submission_id')::uuid;
  label uuid:=(i->>'label_id')::uuid;
begin
  if not is_staff() or not exists(select 1 from shipment_plans where id=pid and order_id=oid)
    or exists(select 1 from fulfillment_reports where plan_id=pid and kind='factory_dispatched') then
    raise exception '出荷前の便を確認してください。';
  end if;
  select coalesce(max(revision),0) into rev from fulfillment_clearances where plan_id=pid;
  if fulfillment_count(i,'expected_revision',true)<>rev then raise exception '出荷承認の版が更新されました。再読込してください。'; end if;
  select * into food from fulfillment_food_checks where order_id=oid order by revision desc limit 1;
  if food.approved is distinct from true or food.id::text is distinct from i->>'food_id'
    or (not food.filing_required and exists(select 1 from fulfillment_reports where plan_id=pid and kind='food_filed')) then
    raise exception '最新の食品適合・届出要否の証明を確認してください。';
  end if;
  if not factory_order_ship_ready(oid) or not fulfillment_qc_current(oid,sub) then
    raise exception '最新の検品承認・証跡と着金条件を確認してください。';
  end if;
  if not fulfillment_label_valid(oid,sub,label) then
    raise exception '梱包写真とは別に、この発注のラベル貼付写真を確認してください。';
  end if;
  insert into fulfillment_clearances(id,plan_id,revision,food_id,submission_id,label_id,evidence,approved_by)
  values(rid,pid,rev+1,food.id,sub,label,fulfillment_text(i,'evidence'),auth.uid());
end$$;
revoke all on function public.fulfillment_clear(uuid,uuid,uuid,jsonb) from public,anon,authenticated;

create function public.fulfillment_command_v1(p_request_id uuid,p_order_id uuid,p_operation text,p_input jsonb)
returns jsonb language plpgsql security definer set search_path=public,pg_temp as $$
declare
  i jsonb:=p_input; op text:=p_operation; uid uuid:=auth.uid(); rid uuid:=p_request_id;
  oid uuid:=p_order_id; pid uuid; v_role text; u text; n integer; prev integer; title text;
  o factory_purchase_orders; d deals; p shipment_plans; req fulfillment_requests;
  food fulfillment_food_checks; lot fulfillment_lots; leg fulfillment_legs; clearance fulfillment_clearances;
  proof text; event_name text; part text; event_time timestamptz; lower_bound timestamptz; deps text[];
  ref text; sub uuid; old_check fulfillment_inspections; ack date; bad integer; open_count integer;
  approved boolean; decision boolean; filing boolean; result jsonb:='{}'::jsonb; rev integer;
begin
  if uid is null or rid is null or oid is null or op is null or jsonb_typeof(i) is distinct from 'object'
     or length(i::text)>24000 or i->'confirmed' is distinct from 'true'::jsonb then
    raise exception '対象と確認内容を指定してください。';
  end if;
  if op in ('assign','revoke','reconfirm','report','inspect','document','advance_shipped','advance_delivered') then
    pid:=(i->>'plan_id')::uuid;
    if pid is null then raise exception '便を選んでください。'; end if;
  end if;
  if fulfillment_scope(oid,pid) is null then raise exception '担当する発注・便を確認できません。'; end if;
  -- Match shipment_command lock order, then serialize QC/payment/legacy writes at deal scope.
  perform pg_advisory_xact_lock(hashtextextended('shipment-order:'||oid::text,0));
  perform pg_advisory_xact_lock(hashtextextended('shipment-request:'||rid::text,0));
  select deals.* into d from deals join factory_purchase_orders x on x.deal_id=deals.id where x.id=oid for update of deals;
  select * into o from factory_purchase_orders where id=oid for update;
  perform 1 from profiles where id=uid for share;
  v_role:=fulfillment_scope(oid,pid);
  if v_role is null or (op not in ('report','inspect') and v_role<>'staff')
    or (op='inspect' and v_role<>'client') or (op='report' and v_role not in ('factory','logistics')) then
    raise exception '担当する発注・便を確認できません。';
  end if;
  if pid is not null then
    select * into strict p from shipment_plans where id=pid and order_id=oid;
    if op='report' and v_role='logistics' then
      select * into leg from fulfillment_legs where id=(i->>'leg_id')::uuid and actor_id=uid and plan_id=pid;
      if not found or not fulfillment_leg_live(leg.id) then raise exception '担当区間の期限または所属を確認してください。'; end if;
    end if;
  end if;
  select * into req from fulfillment_requests where id=rid;
  if found then
    if req.order_id<>oid or req.operation<>op or req.created_by<>uid or req.payload<>i then
      raise exception '同じ操作番号に異なる内容は保存できません。';
    end if;
    return req.result;
  end if;
  if o.snapshot->>'spec_revision' is null or d.client_id is null or d.archived_at is not null
     or o.status<>'ordered' or (pid is not null and p.client_id<>d.client_id) then
    raise exception '有効な仕様版・発注・納品先を確認してください。';
  end if;
  u:=o.snapshot->>'quantity_unit';
  if u is null or u not in ('個','巻','m','kg') or i->>'unit' is distinct from u then
    raise exception '発注の単位と一致しません。換算せず確認してください。';
  end if;
  if v_role='staff' and i->>'spec_revision' is distinct from o.snapshot->>'spec_revision' then
    raise exception '表示中の仕様版を再確認してください。';
  end if;
  if op in ('lot','release','reconfirm') or (op='report' and i->>'kind'='factory_dispatched') then
    perform bao_spec.require_proof(o);
  end if;
  if op='food' then
    select coalesce(max(revision),0) into prev from fulfillment_food_checks where order_id=oid;
    if fulfillment_count(i,'expected_revision',true)<>prev then raise exception '食品確認の最新版に更新してください。'; end if;
    if jsonb_typeof(i->'approved') is distinct from 'boolean' then raise exception '確認結果を指定してください。'; end if;
    approved:=(i->>'approved')::boolean;
    if approved then
      if jsonb_typeof(i->'inspection_required') is distinct from 'boolean'
        or jsonb_typeof(i->'filing_required') is distinct from 'boolean' then
        raise exception '検査と届出の要否を個別に確認してください。';
      end if;
      decision:=(i->>'inspection_required')::boolean;
      filing:=(i->>'filing_required')::boolean;
      if not decision and o.snapshot->'food_inspection_required' is distinct from 'false'::jsonb then
        raise exception '発注で検査不要が確定していません。検査結果を確認してください。';
      end if;
    end if;
    insert into fulfillment_food_checks(id,order_id,revision,spec_revision,approved,inspection_required,filing_required,
      evidence,certificate,manufacturer,material_scope,examiner,approved_by)
    values (rid,oid,prev+1,(o.snapshot->>'spec_revision')::uuid,approved,decision,filing,
      fulfillment_text(i,'evidence'),case when approved then fulfillment_text(i,'certificate') end,
      case when approved then fulfillment_text(i,'manufacturer') end,case when approved then fulfillment_text(i,'material_scope') end,
      case when approved then fulfillment_text(i,'examiner') end,uid);
    title:=case when approved then '食品適合の確認を記録' else '食品適合を保留' end;
  elsif op='lot' then
    sub:=(i->>'submission_id')::uuid;
    if not exists(select 1 from factory_production_starts where order_id=oid)
      or not fulfillment_qc_current(oid,sub) then raise exception '当該発注の最新の承認済み検品証跡が必要です。'; end if;
    n:=fulfillment_count(i,'quantity');
    select coalesce(sum(quantity),0) into prev from fulfillment_lots where order_id=oid;
    if fulfillment_count(i,'expected_allocated',true)<>prev
      or n::bigint+prev>least(o.quantity,factory_qc_approved_quantity(oid)) then
      raise exception '既に割当済みか、検品承認済みの数量を超えています。';
    end if;
    insert into fulfillment_lots(id,deal_id,order_id,lot_code,quantity,unit,submission_id,physical_check,created_by)
    values(rid,d.id,oid,fulfillment_text(i,'lot_code',80),n,u,sub,fulfillment_text(i,'evidence'),uid);
    title:='製造ロットを確認';
  elsif op='release' then
    if d.simple_status::text<>'in_production' or coalesce(i->>'method','') not in ('sea','air') then
      raise exception '製造開始の反映と輸送方法を確認してください。';
    end if;
    select * into lot from fulfillment_lots where id=(i->>'lot_id')::uuid and order_id=oid and deal_id=d.id;
    if not found or lot.unit<>u then raise exception '自社発注のロットと単位を確認してください。'; end if;
    select lot.quantity-coalesce(sum(sp.quantity),0) into prev from fulfillment_loads a join shipment_plans sp on sp.id=a.plan_id
      where a.lot_id=lot.id;
    n:=fulfillment_count(i,'quantity');
    if fulfillment_count(i,'expected_remaining',true)<>prev or n>prev
      or n::bigint+factory_qc_reserved_quantity(oid)>least(o.quantity,factory_qc_approved_quantity(oid)) then
      raise exception '未割当のロット数量と出荷可能数を確認してください。';
    end if;
    pid:=gen_random_uuid();
    ref:=fulfillment_text(i,'shipping_ref',80);
    insert into fulfillment_loads(plan_id,lot_id,shipping_ref,pickup_on,carton_count,china_address,destination_address,recipient,phone,instruction_ref,created_by)
    values(pid,lot.id,ref,(i->>'pickup_on')::date,fulfillment_count(i,'cartons'),fulfillment_text(i,'china_address'),fulfillment_text(i,'destination_address'),
      fulfillment_text(i,'recipient',160),fulfillment_text(i,'phone',48),fulfillment_text(i,'instruction_ref'),uid);
    -- BAO coordinates the plan. External access is scoped by fulfillment_legs only.
    -- The old generic role uses logistics_actor_id, so do not put a leg actor there.
    -- No private fields are put in the shared legacy projection.
    insert into shipment_plans(id,order_id,deal_id,client_id,factory_id,quantity,logistics_actor_id,partner_id,snapshot,created_by)
    values(pid,oid,d.id,d.client_id,o.factory_id,n,uid,(i#>>'{legs,export,partner_id}')::uuid,
      jsonb_build_object('phase1',true,'method',i->>'method','item_name',o.snapshot->>'item_name','quantity_unit',u,'tracking_integration',false),uid);
    foreach part in array array['export','international','import','domestic'] loop
      perform fulfillment_assign(pid,part,i#>array['legs',part],1);
    end loop;
    perform fulfillment_clear(pid,oid,rid,i);
    result:=jsonb_build_object('plan_id',pid);
    title:='検品・食品・梱包と配送先を確認し出荷を承認';
  elsif op='reconfirm' then
    perform fulfillment_clear(pid,oid,rid,i);
    title:='当該便の出荷を再承認';
  elsif op in ('revoke','assign') then
    select * into leg from fulfillment_legs where id=(i->>'leg_id')::uuid and plan_id=pid;
    if not found or exists(select 1 from fulfillment_legs where plan_id=pid and segment=leg.segment and revision>leg.revision) then
      raise exception '最新の担当区間を選択してください。';
    end if;
    if not exists(select 1 from fulfillment_revocations where leg_id=leg.id) then
      insert into fulfillment_revocations(leg_id,reason,revoked_by) values(leg.id,fulfillment_text(i,'evidence'),uid);
    elsif op='revoke' then raise exception 'この担当は既に解除されています。'; end if;
    if op='assign' then
      result:=jsonb_build_object('leg_id',fulfillment_assign(pid,leg.segment,i,leg.revision+1));
    end if;
    title:=case when op='assign' then '担当区間の引継ぎ' else '担当区間の権限を解除' end;
  elsif op='report' then
    select * into strict clearance from fulfillment_clearances where plan_id=pid order by revision desc limit 1;
    select * into strict food from fulfillment_food_checks where id=clearance.food_id and order_id=oid;
    event_name:=fulfillment_text(i,'kind',32);
    select s.segment,s.prerequisites into part,deps from fulfillment_steps(food.filing_required) s where s.kind=event_name;
    if not found or (part='factory' and v_role<>'factory')
      or (part<>'factory' and (v_role<>'logistics' or leg.id is null or leg.segment<>part)) then
      raise exception 'この区間の担当者だけが記録できます。';
    end if;
    if exists(select 1 from fulfillment_reports where plan_id=pid and kind=event_name) then
      raise exception '既に記録済みです。最新の状況を確認してください。';
    end if;
    if not factory_order_ship_ready(oid) then raise exception '検品と着金条件を確認してください。'; end if;
    if event_name='factory_dispatched' then
      if i->>'clearance_id' is distinct from clearance.id::text
        or exists(select 1 from fulfillment_food_checks where order_id=oid and revision>food.revision)
        or not fulfillment_qc_current(oid,clearance.submission_id)
        or not fulfillment_label_valid(oid,clearance.submission_id,clearance.label_id)
        or (select count(distinct segment) from fulfillment_legs where plan_id=pid and fulfillment_leg_live(id))<>4 then
        raise exception '食品・検品・写真の最新版と有効な担当者を確認し、出荷を再承認してください。';
      end if;
    end if;
    if exists(select 1 from unnest(deps) step where not exists(
      select 1 from fulfillment_reports where plan_id=pid and kind=step)) then
      raise exception '先に必要な実績と許可がそろっていません。';
    end if;
    event_time:=(i->>'occurred_at')::timestamptz;
    select greatest(p.created_at,max(occurred_at),
      case when event_name='factory_dispatched' then clearance.created_at end)
    into lower_bound from fulfillment_reports where plan_id=pid and kind=any(deps);
    if event_time is null or not isfinite(event_time) or event_time<lower_bound or event_time>clock_timestamp() then
      raise exception '承認・前工程より後で未来でない実績日時を入力してください。';
    end if;
    insert into fulfillment_reports(id,plan_id,leg_id,kind,occurred_at,source,reference,evidence,created_by)
    values(rid,pid,leg.id,event_name,event_time,fulfillment_text(i,'source',160),
      fulfillment_text(i,'reference',160),fulfillment_text(i,'evidence'),uid);
    if event_name in ('factory_dispatched','china_received','international_departed','japan_arrived','out_for_delivery','carrier_delivered') then
      insert into shipment_milestones(id,plan_id,kind,source,note,tracking_number,occurred_at,created_by)
      values(rid,pid,event_name,'確認済みの区間報告','根拠は担当区間で確認','区間別',event_time,uid);
    end if;
    title:=case event_name when 'factory_dispatched' then '工場から出荷' when 'china_received' then '中国物流が受領'
      when 'export_cleared' then '輸出許可を確認' when 'international_departed' then '国際輸送が出発'
      when 'japan_arrived' then '日本に到着' when 'food_filed' then '食品届出を提出' when 'food_cleared' then '食品届出の審査結果を確認'
      when 'import_permit' then '輸入許可を確認' when 'out_for_delivery' then '国内配送を開始'
      when 'carrier_delivered' then '配送会社が配達を報告・検収待ち' end;
  elsif op='inspect' then
    select occurred_at into event_time from fulfillment_reports where plan_id=pid and kind='carrier_delivered';
    if v_role<>'client' or event_time is null then raise exception '配達後に該当する顧客が検収してください。'; end if;
    ack:=(i->>'received_on')::date;
    if ack is null or ack>(now() at time zone 'Asia/Tokyo')::date or ack<(event_time at time zone 'Asia/Tokyo')::date then
      raise exception '配達日から本日までの受領日を入力してください。';
    end if;
    n:=fulfillment_count(i,'accepted',true);
    bad:=fulfillment_count(i,'defective',true);
    select coalesce(sum(quantity),0) into prev from shipment_customer_receipts where plan_id=pid;
    select coalesce(sum(q.defective),0) into open_count from fulfillment_inspections q where q.plan_id=pid
      and not exists(select 1 from fulfillment_inspections r where r.resolves=q.id);
    if prev<>fulfillment_count(i,'expected_accepted',true) or open_count<>fulfillment_count(i,'expected_defective',true)
      or n::bigint+bad<=0 then raise exception '検収済み数と保留数を再確認してください。'; end if;
    if i->>'resolves' is not null then
      select * into old_check from fulfillment_inspections where id=(i->>'resolves')::uuid and plan_id=pid
        and defective>0 and defective=n and received_on<=ack and not exists(select 1 from fulfillment_inspections where resolves=(i->>'resolves')::uuid);
      if not found or bad<>0 then raise exception '同じ便の不良品の再検収数と根拠を確認してください。'; end if;
    elsif n::bigint+bad+prev+open_count>p.quantity then
      raise exception '検収済み・不良保留を含めると便の数量を超えます。';
    end if;
    proof:=fulfillment_text(i,'evidence');
    insert into fulfillment_inspections(id,plan_id,accepted,defective,resolves,received_on,evidence,created_by)
    values(rid,pid,n,bad,old_check.id,ack,proof,uid);
    if n>0 then
      insert into shipment_customer_receipts(id,plan_id,quantity,received_on,note,created_by)
      values(rid,pid,n,ack,proof,uid);
    end if;
    result:=jsonb_build_object('accepted',prev+n,'fully_received',prev+n=p.quantity);
    title:=case when bad>0 then '顧客から不良の報告・再検収待ち' when prev+n=p.quantity then '顧客がこの便の全数を検収' else '顧客が一部を検収' end;
  elsif op='document' then
    if exists(select 1 from shipment_delivery_documents where plan_id=pid) then
      raise exception '既に発行済みです。保存した納品書を確認してください。';
    end if;
    if (select coalesce(sum(quantity),0) from shipment_customer_receipts where plan_id=pid)<>p.quantity then
      raise exception '全数を検収するまで納品書を発行できません。';
    end if;
    -- The existing document table, token-free PDF route and message ledger remain
    -- authoritative. Its insert guard builds the customer-safe immutable snapshot.
    insert into shipment_delivery_documents(id,plan_id,document_number,snapshot,created_by)
      values(rid,pid,'DLV-'||to_char(now() at time zone 'Asia/Tokyo','YYYYMMDD')||'-'||upper(left(rid::text,8)),'{}',uid);
    result:=jsonb_build_object('document_id',rid);
    title:='全数検収済みの便の納品書を発行';
  elsif op in ('advance_shipped','advance_delivered') then
    -- Keep the existing transition and its all-orders, full receipt, document
    -- and delivery-mail guards. Only reflect the confirmed step on the 9-stage view.
    result:=shipment_command(rid,oid,op,jsonb_build_object('plan_id',pid));
    update deals set process_stage=greatest(process_stage,9),
      waiting_on=case when op='advance_delivered' then 'none' else 'client' end,
      last_activity_at=now() where id=d.id;
    title:=case when op='advance_delivered' then '全便検収・納品書の送付受付を確認' else '全便の実出荷を案件に反映' end;
  else raise exception '操作を確認してください。';
  end if;
  result:=result||jsonb_build_object('id',rid);
  insert into fulfillment_requests(id,order_id,operation,payload,result,created_by)
    values(rid,oid,op,i,result,uid);
  if op not in ('advance_shipped','advance_delivered') then
    insert into deal_status_history(deal_id,from_status,to_status,from_simple_status,to_simple_status,changed_by,kind,note)
      values(d.id,d.master_status,d.master_status,d.simple_status,d.simple_status,uid,'status',title);
  end if;
  if v_role<>'staff' and d.sales_user_id is not null then
    insert into notifications(user_id,deal_id,type,status,content) values(d.sales_user_id,d.id,'dashboard','pending',title);
  end if;
  return result;
end$$;
revoke all on function public.fulfillment_command_v1(uuid,uuid,text,jsonb) from public,anon;
grant execute on function public.fulfillment_command_v1(uuid,uuid,text,jsonb) to authenticated;


-- One allowlist per audience. Never return an order snapshot or a raw profile.
-- Current-role checks apply again on each read, including expired/replaced legs.
create function public.fulfillment_plan_view(pid uuid) returns jsonb
language plpgsql stable security definer set search_path=public,pg_temp as $$
declare
  p shipment_plans; a fulfillment_loads; r fulfillment_clearances; f fulfillment_food_checks;
  actor text; me uuid:=auth.uid(); shared jsonb; actions jsonb; reports jsonb; legs jsonb;
  segments text[]; open_rows jsonb; received integer; official jsonb;
begin
  select * into p from shipment_plans where id=pid;
  actor:=fulfillment_scope(p.order_id,pid);
  if actor is null then return null; end if;
  select * into strict a from fulfillment_loads where plan_id=pid;
  select * into strict r from fulfillment_clearances where plan_id=pid order by revision desc limit 1;
  select * into strict f from fulfillment_food_checks where id=r.food_id;
  select coalesce(array_agg(segment),'{}') into segments from fulfillment_legs l
    where l.plan_id=pid and l.actor_id=me and fulfillment_leg_live(l.id);
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',l.id,'segment',l.segment,'due_on',l.due_on,'expires_at',l.expires_at,
    'live',fulfillment_leg_live(l.id),'revoked',exists(select 1 from fulfillment_revocations v where v.leg_id=l.id),
    'actor',coalesce(pr.display_name,'担当者')||' / '||lp.company_name
  ) order by l.segment),'[]') into legs
  from fulfillment_legs l join profiles pr on pr.id=l.actor_id join logistics_partners lp on lp.id=l.partner_id
  where l.plan_id=pid and not exists(select 1 from fulfillment_legs s where s.plan_id=pid and s.segment=l.segment and s.revision>l.revision)
    and (actor='staff' or (actor='logistics' and l.actor_id=me and fulfillment_leg_live(l.id)));
  select coalesce(jsonb_agg(
    jsonb_build_object('kind',e.kind,'occurred_at',e.occurred_at)
    ||case when actor='staff' or (actor='logistics' and e.created_by=me and fulfillment_leg_live(e.leg_id))
      or (actor='factory' and e.kind='factory_dispatched') then
      jsonb_build_object('reference',e.reference,'source',e.source,'evidence',e.evidence)
      when actor='client' and e.kind in ('out_for_delivery','carrier_delivered') then jsonb_build_object('reference',e.reference)
      else '{}'::jsonb end order by e.occurred_at,e.created_at),'[]')
    into reports from fulfillment_reports e where e.plan_id=pid;
  select coalesce(jsonb_agg(jsonb_build_object(
    'kind',s.kind,'segment',s.segment,
    'mine',(actor='factory' and s.segment='factory') or (actor='logistics' and s.segment=any(segments))
  ) order by s.position_no),'[]') into actions
  from fulfillment_steps(f.filing_required) s
  where not exists (select 1 from fulfillment_reports e where e.plan_id=pid and e.kind=s.kind)
    and not exists(select 1 from unnest(s.prerequisites) dep where not exists(
      select 1 from fulfillment_reports prior where prior.plan_id=pid and prior.kind=dep));
  shared:=jsonb_build_object('id',pid,'shipping_ref',a.shipping_ref,'quantity',p.quantity,'cartons',a.carton_count,
    'method',p.snapshot->>'method','actions',actions,'reports',reports,'legs',legs);
  if actor in ('staff','client') then
    select coalesce(sum(quantity),0) into received from shipment_customer_receipts where plan_id=pid;
    select coalesce(jsonb_agg(jsonb_build_object(
      'id',i.id,'defective',i.defective,'evidence',i.evidence,'received_on',i.received_on
    ) order by i.created_at),'[]') into open_rows
    from fulfillment_inspections i where i.plan_id=pid and i.defective>0 and not exists(
      select 1 from fulfillment_inspections re where re.resolves=i.id);
    select jsonb_build_object('id',doc.id,'number',doc.document_number,'status',(
      select status from shipment_mail_receipts where event_key=pid::text||':delivery'
    )) into official from shipment_delivery_documents doc where doc.plan_id=pid;
    shared:=shared||jsonb_build_object('accepted',received,'open',open_rows,'document',official,
      'inspections',(select coalesce(jsonb_agg(jsonb_build_object('accepted',i.accepted,'defective',i.defective,
        'received_on',i.received_on,'recheck',i.resolves is not null,'evidence',i.evidence) order by i.created_at),'[]')
        from fulfillment_inspections i where i.plan_id=pid));
  end if;
  if actor in ('staff','factory') then
    shared:=shared||jsonb_build_object('clearance_id',r.id,'revision',r.revision,'lot_id',a.lot_id,
      'lot_code',(select lot_code from fulfillment_lots where id=a.lot_id),
      'dispatch_ready',factory_order_ship_ready(p.order_id)
        and fulfillment_qc_current(p.order_id,r.submission_id)
        and fulfillment_label_valid(p.order_id,r.submission_id,r.label_id)
        and not exists(select 1 from fulfillment_food_checks where order_id=p.order_id and revision>f.revision)
        and (select count(distinct segment) from fulfillment_legs where plan_id=pid and fulfillment_leg_live(id))=4);
  end if;
  if actor in ('staff','factory') or 'export'=any(segments) then
    shared:=shared||jsonb_build_object('china_address',a.china_address,'pickup_on',a.pickup_on);
  end if;
  if actor in ('staff','client') or 'domestic'=any(segments) then
    shared:=shared||jsonb_build_object('destination_address',a.destination_address,'recipient',a.recipient,'phone',a.phone);
  end if;
  if actor='staff' or 'import'=any(segments) then
    shared:=shared||jsonb_build_object('food',jsonb_build_object('manufacturer',f.manufacturer,'material_scope',f.material_scope,
      'certificate',f.certificate,'filing_required',f.filing_required,'inspection_required',f.inspection_required));
  end if;
  if actor='staff' then
    shared:=shared||jsonb_build_object('instruction_ref',a.instruction_ref,'label_id',r.label_id,'evidence',r.evidence);
  end if;
  return shared;
end$$;
revoke all on function public.fulfillment_plan_view(uuid) from public,anon,authenticated;

create function public.fulfillment_context_v1(p_deal_id uuid default null,p_order_id uuid default null,p_cursor uuid default null)
returns jsonb language plpgsql stable security definer set search_path=public,pg_temp as $$
declare
  actor text; oid uuid; ids uuid[]; orders jsonb; current_order jsonb; plans jsonb;
  f fulfillment_food_checks; qc factory_qc_submissions; o factory_purchase_orders;
  lots jsonb; labels jsonb; agents jsonb; destination jsonb; cursor_id uuid;
begin
  if auth.uid() is null then raise exception 'ログインが必要です。'; end if;
  select case when is_staff() then 'staff' else role::text end into actor from profiles where id=auth.uid();
  if actor is null or actor not in ('staff','client','factory','logistics')
    or (actor='staff' and p_deal_id is null and p_order_id is null) then raise exception '担当する案件を確認してください。'; end if;
  select array_agg(x.id order by x.id) into ids from (
    select po.id from factory_purchase_orders po where po.status='ordered' and po.snapshot ? 'spec_revision'
      and (p_deal_id is null or po.deal_id=p_deal_id) and (p_cursor is null or po.id>p_cursor)
      and fulfillment_scope(po.id)=actor
      order by po.id limit 31
  ) x;
  if array_length(ids,1)>30 then cursor_id:=ids[30]; ids:=ids[1:30]; end if;
  oid:=coalesce(p_order_id,ids[1]);
  if p_order_id is not null and (fulfillment_scope(p_order_id) is distinct from actor or not (p_order_id=any(coalesce(ids,'{}'::uuid[])))) then
    -- Explicit links may point to an order outside the current result window.
    if fulfillment_scope(p_order_id) is distinct from actor or not exists(
      select 1 from factory_purchase_orders where id=p_order_id and (p_deal_id is null or deal_id=p_deal_id)
    ) then raise exception '担当する発注・便を確認できません。'; end if;
    ids:=array_prepend(p_order_id,ids);
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',po.id,'item_name',po.snapshot->>'item_name',
    'number',case when actor in ('staff','factory') then po.order_no end) order by array_position(ids,po.id)),'[]')
    into orders from factory_purchase_orders po where po.id=any(ids);
  if oid is null then return jsonb_build_object('actor',actor,'orders',orders,'order',null,'next',null); end if;
  select * into strict o from factory_purchase_orders where id=oid;
  select coalesce(jsonb_agg(fulfillment_plan_view(p.id) order by p.created_at,p.id),'[]')
    into plans from shipment_plans p where p.order_id=oid and fulfillment_scope(oid,p.id)=actor;
  current_order:=jsonb_build_object('id',oid,'item_name',o.snapshot->>'item_name','unit',o.snapshot->>'quantity_unit','plans',plans);
  if actor in ('staff','factory') then
    current_order:=current_order||jsonb_build_object('quantity',o.quantity,'number',o.order_no,
      'production',exists(select 1 from factory_production_starts where order_id=oid),
      'labels',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'created_at',created_at) order by created_at desc),'[]')
        from factory_qc_assets where order_id=oid and kind='packing_photo'));
  end if;
  if actor='staff' then
    select * into f from fulfillment_food_checks where order_id=oid order by revision desc limit 1;
    select s.* into qc from factory_qc_submissions s join factory_qc_reviews r on r.submission_id=s.id and r.decision='approved'
      where s.order_id=oid order by s.version desc limit 1;
    select coalesce(jsonb_agg(jsonb_build_object('id',l.id,'code',l.lot_code,'quantity',l.quantity,
      'remaining',l.quantity-(select coalesce(sum(sp.quantity),0) from shipment_plans sp join fulfillment_loads a on a.plan_id=sp.id
        where a.lot_id=l.id),'physical_check',l.physical_check) order by l.created_at),'[]') into lots from fulfillment_lots l where l.order_id=oid;
    select coalesce(jsonb_agg(jsonb_build_object('id',a.id,'partner_id',lp.id,
      'name',coalesce(a.display_name,'配送担当')||' / '||lp.company_name||' ('||left(a.id::text,8)||')')
      order by lp.company_name,a.display_name,a.id),'[]') into agents
    from profiles a join logistics_partners lp on lp.id=a.logistics_partner_id
    where a.role::text='logistics' and lp.is_active and lp.partner_kind='shipping';
    select jsonb_build_object('destination_address',dp.shipping_address_full,'recipient',dp.shipping_recipient_name,'phone',dp.shipping_phone)
      into destination from deal_products dp join deal_product_variants v on v.product_id=dp.id
      where v.id::text=o.snapshot->>'variant_id' and dp.deal_id=o.deal_id;
    select coalesce(jsonb_agg(id),'[]') into labels from factory_qc_assets
      where order_id=oid and kind='packing_photo' and fulfillment_label_valid(oid,qc.id,id);
    current_order:=current_order||jsonb_build_object('deal_id',o.deal_id,'spec_revision',o.snapshot->>'spec_revision',
      'deal_status',(select simple_status from deals where id=o.deal_id),'inspection_required',o.snapshot->'food_inspection_required',
      'food',to_jsonb(f),'lots',lots,'submission_id',qc.id,'qc_version',qc.version,'qc_current',fulfillment_qc_current(oid,qc.id),
      'approved',factory_qc_approved_quantity(oid),'reserved',factory_qc_reserved_quantity(oid),
      'ship_ready',factory_order_ship_ready(oid),'actors',agents,'destination',destination,'valid_labels',labels);
  end if;
  return jsonb_build_object('actor',actor,'orders',orders,'order',current_order,'next',cursor_id);
end$$;
revoke all on function public.fulfillment_context_v1(uuid,uuid,uuid) from public,anon;
grant execute on function public.fulfillment_context_v1(uuid,uuid,uuid) to authenticated;


-- Existing links use the PO id. Clients can reach proofing before a physical
-- shipment exists. Carriers only discover orders through their current legs.
-- This list projection never exposes PO numbers, addresses, proof files, QC,
-- other carriers' references, customer inspection evidence or supplier data.
create function public.phase1_shipping_queue(p_actor text,p_order_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path=public,pg_temp as $$
declare
  me profiles; result jsonb;
begin
  select * into me from profiles where id=auth.uid();
  if not found or p_actor is null or me.role::text is distinct from p_actor
    or p_actor not in ('factory','client','logistics') or (p_actor='factory' and p_order_id is null)
  then raise exception '担当する発注・便を確認できません。'; end if;

  with owned as materialized (
    select o.id,o.deal_id,o.snapshot->>'item_name' as item_name,o.snapshot->>'quantity_unit' as unit,
      case when p_actor='client' then o.quantity end as quantity,
      exists(select 1 from factory_production_starts s where s.order_id=o.id) as started
    from factory_purchase_orders o join deals d on d.id=o.deal_id and d.archived_at is null
    where o.status='ordered' and o.snapshot ? 'spec_revision' and (p_order_id is null or o.id=p_order_id)
      and (
        (p_actor='client' and me.client_id=d.client_id and (
          not exists(select 1 from shipment_plans p where p.order_id=o.id)
          or exists(select 1 from shipment_plans p where p.order_id=o.id and p.client_id=me.client_id)))
        or (p_actor='factory' and o.factory_id=me.factory_id)
        or (p_actor='logistics' and o.id in (
          select p.order_id from fulfillment_legs l join shipment_plans p on p.id=l.plan_id
          where l.actor_id=me.id and fulfillment_leg_live(l.id)))
      )
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id',o.id,'actor',p_actor,'item_name',o.item_name,'quantity',o.quantity,'unit',o.unit,
    'proof',case when p_actor='client' and not o.started then case
      when proof.id is null then 'upload'
      when exists(select 1 from bao_spec.decisions d where d.file_id=proof.id and d.verdict='return') then 'returned'
      when not exists(select 1 from bao_spec.decisions d where d.file_id=proof.id and d.party='client') then 'review'
      when not exists(select 1 from bao_spec.decisions d where d.file_id=proof.id and d.party='factory') then 'factory'
      else 'approved' end end,
    'plans',plans.items
  ) || case when p_actor='client' then jsonb_build_object('case_id',o.deal_id) else '{}'::jsonb end
    order by o.id),'[]'::jsonb) into result
  from owned o
  left join lateral (
    select x.id from bao_spec.files x where p_actor='client' and not o.started and x.order_id=o.id and x.kind='proof'
      order by x.uploaded_at desc,x.id desc limit 1
  ) proof on true
  cross join lateral (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id',p.id,'shipping_ref',a.shipping_ref,'quantity',p.quantity,'updated',coalesce(events.updated,p.created_at),
      'delivered',coalesce(events.delivered,false),'history',coalesce(events.history,'[]'::jsonb),
      'next',case when p_actor='logistics' then (
        select s.kind from fulfillment_steps(f.filing_required) s
        where exists(select 1 from fulfillment_legs l where l.plan_id=p.id and l.segment=s.segment
          and l.actor_id=me.id and fulfillment_leg_live(l.id))
          and not exists(select 1 from fulfillment_reports e where e.plan_id=p.id and e.kind=s.kind)
          and not exists(select 1 from unnest(s.prerequisites) dep where not exists(
            select 1 from fulfillment_reports e where e.plan_id=p.id and e.kind=dep))
        order by s.position_no limit 1
      ) end,
      'accepted',case when p_actor='client' then (select coalesce(sum(r.quantity),0) from shipment_customer_receipts r where r.plan_id=p.id) end,
      'held',case when p_actor='client' then (select coalesce(sum(i.defective),0) from fulfillment_inspections i
        where i.plan_id=p.id and i.defective>0 and not exists(select 1 from fulfillment_inspections re where re.resolves=i.id)) end,
      'document',case when p_actor='client' then exists(select 1 from shipment_delivery_documents d where d.plan_id=p.id) end
    ) order by p.created_at,p.id),'[]'::jsonb) as items
    from shipment_plans p join fulfillment_loads a on a.plan_id=p.id
    cross join lateral (
      select c.food_id from fulfillment_clearances c where c.plan_id=p.id order by c.revision desc limit 1
    ) current_clearance
    join fulfillment_food_checks f on f.id=current_clearance.food_id
    cross join lateral (
      select max(e.occurred_at) as updated,bool_or(e.kind='carrier_delivered') as delivered,
        jsonb_agg(e.reference order by e.occurred_at,e.created_at) filter(where
          (p_actor='client' and e.kind in ('out_for_delivery','carrier_delivered'))
          or (p_actor='logistics' and e.created_by=me.id and fulfillment_leg_live(e.leg_id))) as history
      from fulfillment_reports e where e.plan_id=p.id
    ) events
    where p.order_id=o.id and fulfillment_scope(o.id,p.id)=p_actor
  ) plans
  where p_actor<>'logistics' or jsonb_array_length(plans.items)>0;

  -- [] means a legacy PO only when an id was supplied. Never fall through to
  -- the old screen for an expired, archived or otherwise inaccessible typed PO.
  if p_order_id is not null and result='[]'::jsonb and exists(
    select 1 from factory_purchase_orders o where o.id=p_order_id and o.snapshot ? 'spec_revision'
  ) then raise exception '担当する発注・便を確認できません。'; end if;
  return result;
end$$;
revoke all on function public.phase1_shipping_queue(text,uuid) from public,anon;
grant execute on function public.phase1_shipping_queue(text,uuid) to authenticated;
