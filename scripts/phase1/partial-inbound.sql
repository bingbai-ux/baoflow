-- Isolated #9 candidate, never a migration. Only for the assigned salesperson
-- booking one whole carton in a split PO. The public function and grants stay
-- unchanged. Missing this file leaves its explicit NULL shipment number invalid.
begin;

do $guard$
begin
  if not exists (select 1 from pg_catalog.pg_attribute
      where attrelid='public.inbound_shipments'::regclass and attname='shipment_no' and attnotnull)
    or exists (select from public.inbound_shipments where shipment_no like 'IB-P1-%')
  then raise exception 'PARTIAL_INBOUND_REVIEW_REQUIRED'; end if;
end $guard$;

-- Order matches create_inbound_shipment_atomic, then fulfillment_command_v1.
-- Keep the locks until both the header AND line have passed the deferred check.
create function bao_stock.partial_inbound_lock() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  previous_order uuid; next_order uuid; candidate uuid; parent_deal uuid; company uuid;
begin
  if tg_op<>'INSERT' then previous_order:=old.purchase_order_id; end if;
  if tg_op<>'DELETE' then next_order:=new.purchase_order_id; end if;
  if tg_op='DELETE' and old.shipment_no like 'IB-P1-%' then
    raise exception 'PARTIAL_INBOUND_IMMUTABLE';
  end if;
  if tg_op='UPDATE' then
    if old.shipment_no like 'IB-P1-%' or new.shipment_no like 'IB-P1-%' then
      if row(old.id,old.shipment_no,old.source_request_key,old.source_input_digest,
             old.created_by,old.created_at,old.purchase_order_id,old.deal_id,old.client_id)
          is distinct from row(new.id,new.shipment_no,new.source_request_key,new.source_input_digest,
             new.created_by,new.created_at,new.purchase_order_id,new.deal_id,new.client_id)
        or (old.status='cancelled' and new.status<>'cancelled')
      then raise exception 'PARTIAL_INBOUND_ORIGINAL'; end if;
      if new.status='received' and old.status='in_transit' then
        if auth.uid() is null or new.received_by is distinct from auth.uid()
            or new.received_at is distinct from transaction_timestamp()
            or not exists(select from public.inbound_shipment_items where shipment_id=old.id
              and received_quantity is not null and xmin=pg_current_xact_id()::xid)
        then raise exception 'PARTIAL_INBOUND_RECEIPT'; end if;
      elsif row(new.received_at,new.received_by) is distinct from row(old.received_at,old.received_by)
          or (old.status='received' and new.status<>'received')
      then raise exception 'PARTIAL_INBOUND_IMMUTABLE'; end if;
      return new;
    end if;
  end if;

  -- Keep the method recorded on the PO, including cancelled rows. Changes
  -- of parent must check BOTH ends in the same order. Ordinary tracking,
  -- receipt and cancellation do not change the parent and stay untouched.
  if tg_op='DELETE' or (new.shipment_no is not null and new.shipment_no not like 'IB-P1-%') then
    for candidate in select distinct k.id from unnest(array[previous_order,next_order]) k(id)
        where k.id is not null order by k.id loop
      if candidate=next_order then
        perform pg_advisory_xact_lock(hashtextextended('factory_inbound:'||candidate::text,0));
        if exists (select 1 from public.inbound_shipments
            where purchase_order_id=candidate and shipment_no like 'IB-P1-%')
        then raise exception 'PARTIAL_INBOUND_METHOD'; end if;
        if tg_op='INSERT' and exists(select from public.inbound_shipments where purchase_order_id=candidate)
        then continue; end if;
      end if;

      -- A frozen cup specification identifies the scope even if live
      -- quote or QC evidence has since expired. Only the dedicated check
      -- below can accept such a split, after revalidating those originals.
      select o.deal_id into parent_deal from public.factory_purchase_orders o
        where o.id=candidate and o.snapshot ? 'spec_revision'
          and (o.snapshot#>>'{specification,template}'='cup' or exists(
            select from public.deal_product_variants v join public.deal_products p on p.id=v.product_id
            where v.id::text=o.snapshot->>'variant_id' and p.deal_id=o.deal_id and p.category_l1='紙カップ'));
      if not found then continue; end if;
      if candidate is distinct from next_order then
        perform pg_advisory_xact_lock(hashtextextended('factory_inbound:'||candidate::text,0));
      end if;
      -- Release locks the deal then the PO before inserting its load.
      -- Read direct allocations only after these locks, including when
      -- there are no plan rows yet. Never treat a busy order as empty.
      select client_id into company from public.deals where id=parent_deal for update nowait;
      perform 1 from public.factory_purchase_orders
        where id=candidate and deal_id=parent_deal for update nowait;
      if not found then raise exception 'PARTIAL_INBOUND_ORDER'; end if;
      perform 1 from public.clients where id=company for share nowait;
      perform 1 from public.shipment_plans where order_id=candidate order by id for share nowait;
      if found then raise exception 'PARTIAL_INBOUND_METHOD'; end if;
    end loop;
    if tg_op='DELETE' then return old; end if;
    return new;
  end if;
  if new.shipment_no is not null or auth.uid() is null or new.created_by is distinct from auth.uid()
    or new.purchase_order_id is null or new.deal_id is null or new.client_id is null
    or new.source_request_key is null or new.source_request_key::uuid::text<>new.source_request_key
    or new.source_input_digest is null or new.status is distinct from 'in_transit'
    or new.received_by is not null or new.received_at is not null or new.note is not null
    or new.eta_date is not null or new.shipped_on is not null or new.carrier_name is not null
    or new.tracking_number is not null
  then raise exception 'PARTIAL_INBOUND_ORIGINAL'; end if;
  perform pg_advisory_xact_lock(hashtextextended('factory_inbound:'||new.purchase_order_id::text,0));
  perform pg_advisory_xact_lock(hashtextextended('inbound_request:'||new.source_request_key,0));
  perform 1 from public.deals where id=new.deal_id and client_id=new.client_id
    and sales_user_id=auth.uid() and archived_at is null
    and simple_status::text in ('paid','data_confirmed','in_production','shipped','delivered') for update nowait;
  if not found then raise exception 'PARTIAL_INBOUND_OWNER'; end if;
  perform 1 from public.factory_purchase_orders where id=new.purchase_order_id
    and deal_id=new.deal_id and status='ordered' for update nowait;
  if not found then raise exception 'PARTIAL_INBOUND_ORDER'; end if;
  perform 1 from public.profiles where id=auth.uid() and role::text='sales' for share nowait;
  if not found then raise exception 'PARTIAL_INBOUND_OWNER'; end if;
  perform 1 from public.clients where id=new.client_id and uses_storage_service is true
    and auth.uid()=any(assigned_sales_ids) for share nowait;
  if not found then raise exception 'PARTIAL_INBOUND_COMPANY'; end if;
  new.shipment_no:='IB-P1-'||upper(left(replace(new.id::text,'-',''),12));
  return new;
end $$;

-- Do not infer a dispatch or arrival from a booking. Verify the preceding
-- warehouse posting, not just the sum of the two scheduled quantities.
create function bao_stock.partial_inbound_previous(s public.inbound_shipments,
    item_name_on_order text,units integer) returns public.inbound_shipment_items
language plpgsql security definer set search_path='' as $$
declare earlier public.inbound_shipments; origin public.inbound_shipment_items;
begin
  if not exists(select 1 from public.inbound_shipments
       where purchase_order_id=s.purchase_order_id and id<>s.id) then return null; end if;
  select * into strict earlier from public.inbound_shipments
    where purchase_order_id=s.purchase_order_id and id<>s.id for share nowait;
  if earlier.status is distinct from 'received' or earlier.received_by is null or earlier.received_at is null
    or earlier.deal_id is distinct from s.deal_id or earlier.client_id is distinct from s.client_id
    or earlier.created_by is distinct from s.created_by or earlier.source_input_digest is null
    or earlier.source_request_key is null or earlier.source_request_key=s.source_request_key
    or earlier.shipment_no is distinct from 'IB-P1-'||upper(left(replace(earlier.id::text,'-',''),12))
  then raise exception 'PARTIAL_INBOUND_WAIT'; end if;
  select * into strict origin from public.inbound_shipment_items
    where shipment_id=earlier.id for share nowait;
  if row(origin.quantity_unit,origin.item_name,origin.expected_quantity,origin.received_quantity,
         origin.expected_cartons,origin.received_cartons)
      is distinct from row('個'::text,item_name_on_order,units,units,1,1)
    or origin.item_id is null
  then raise exception 'PARTIAL_INBOUND_WAIT'; end if;
  perform 1 from public.inventory_items where id=origin.item_id and deal_id=s.deal_id and client_id=s.client_id
      and item_name=item_name_on_order and unit='個' and cartons_verified is true for update nowait;
  if not found then raise exception 'PARTIAL_INBOUND_ITEM'; end if;
  perform 1 from public.inventory_transactions where item_id=origin.item_id for share nowait;
  if (select count(*)<>1 or count(*) filter(where quantity_unit='個' and quantity_delta=units and cartons_delta=1
        and deal_id=s.deal_id and created_by=earlier.received_by and created_at=earlier.received_at
        and note='入庫予定 '||earlier.shipment_no||' 検収')<>1
      from public.inventory_transactions where item_id=origin.item_id and tx_type='inbound')
    or exists(select 1 from public.inventory_transactions where item_id=origin.item_id and tx_type not in ('inbound','outbound'))
    or exists (select from public.inbound_shipment_items where item_id=origin.item_id
      and shipment_id not in (earlier.id,s.id))
  then raise exception 'PARTIAL_INBOUND_POSTING'; end if;
  return origin;
end $$;

-- The same approved quote, carton, packing reply and current proof used
-- by the signed PO. The selected case must also retain its active packets.
create function bao_stock.partial_inbound_packing(o public.factory_purchase_orders,company uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  q public.deal_quotes; v public.deal_product_variants; product public.deal_products;
  a public.order_agreements; packet public.client_document_packets;
  s jsonb:=o.snapshot; reply jsonb; revision uuid; units integer;
  measure record; ready jsonb;
begin
  select * into strict q from public.deal_quotes where id=o.source_quote_id and deal_id=o.deal_id
    and status='approved' and factory_id=o.factory_id and price_revision is not null
    and source_type in ('rfq_response','pricing_revision') for share nowait;
  select * into strict v from public.deal_product_variants where id=q.variant_id
    and spec_revision=q.spec_revision and quantity_unit='個' for share nowait;
  select * into strict product from public.deal_products where id=v.product_id
    and deal_id=o.deal_id and category_l1='紙カップ' for share nowait;
  select * into strict a from public.order_agreements where deal_id=o.deal_id
    and status='agreed' and seq>0 and snapshot->>'settlement'='portal' for share nowait;
  perform 1 from public.price_offers where deal_id=o.deal_id and status='approved' for share nowait;
  -- agreed() rechecks the live confirmation, accepted offer, price revisions,
  -- quoted quantities and frozen signed lines under the same deal lock.
  revision:=bao_spec.agreed(o.deal_id);
  perform bao_spec.proof_at(o,true,revision);
  select * into strict packet from public.client_document_packets where deal_id=o.deal_id
    and document_type='quotation' and status='active' and client_id=company
    and approval_packet_id is null and snapshot->>'agreement_id'=a.id::text
    and snapshot->>'revision'=revision::text for share nowait;
  perform 1 from public.client_document_responses r join public.client_document_packets i
      on i.approval_packet_id=r.packet_id and i.deal_id=o.deal_id
    where r.packet_id=packet.id and r.decision='approved' and i.client_id=company
      and i.document_type='invoice' and i.status='active' and i.snapshot->>'agreement_id'=a.id::text
      and i.snapshot->>'revision'=revision::text for share of r,i nowait;
  if not found or (select count(*) from jsonb_array_elements(packet.snapshot->'lines') x
      where x->>'quote_id'=q.id::text and x->>'quantity_unit'='個' and x->>'quantity'=o.quantity::text)<>1
  then raise exception 'PARTIAL_INBOUND_APPROVAL'; end if;
  select value into strict ready from jsonb_array_elements(public.phase1_order_readiness(o.deal_id))
    where value->>'id'=o.id::text;
  if (ready @> '{"customerReady":true,"terms":true,"proof":"approved","funded":true}') is not true
      or ready->>'started' is null then raise exception 'PARTIAL_INBOUND_RELEASE'; end if;

  reply:=q.factory_response->'line';
  if (q.quantity=o.quantity and q.quantity=any(v.requested_quantities)
      and q.quantity_unit='個' and q.moq>0 and q.moq<=o.quantity
      and nullif(q.factory_response->>'invitation_id','') is not null
      and reply @> jsonb_build_object('product_id',product.id,'variant_id',v.id,'spec_revision',v.spec_revision,
        'quantity_unit','個','quantity',q.quantity,'moq',q.moq)
      and s @> jsonb_build_object('variant_id',v.id,'agreement_revision',revision,'spec_revision',v.spec_revision,
        'quantity_unit','個','quantity',q.quantity)
      and nullif(btrim(s->>'item_name'),'')=s->>'item_name'
      and s->'specification'=v.specification and v.specification->>'template'='cup'
      and v.specification->'extra'='[]'::jsonb
      and cardinality(bao_spec.check_spec(v.specification))=0
      and jsonb_typeof(reply->'supply_terms')='object' and s->'supply_terms'=reply->'supply_terms'
      and jsonb_typeof(s->'pcs_per_carton')='number' and s->'pcs_per_carton'=reply->'pcs_per_carton'
      and s->>'pcs_per_carton' ~ '^[1-9][0-9]*$') is not true
  then raise exception 'PARTIAL_INBOUND_PACKING'; end if;
  units:=(s->>'pcs_per_carton')::integer;
  if v.specification#>>'{fields,packing}' is distinct from units::text||'個箱入り'
    then raise exception 'PARTIAL_INBOUND_PACKING'; end if;
  for measure in select * from (values ('carton_width_cm','carton_w_cm'),('carton_depth_cm','carton_d_cm'),
       ('carton_height_cm','carton_h_cm'),('gross_weight_kg','gross_weight_kg')) f(frozen,quoted)
  loop
    if jsonb_typeof(s->measure.frozen) is distinct from 'number' or (s->>measure.frozen)::numeric<=0
        or s->measure.frozen is distinct from reply->measure.quoted
    then raise exception 'PARTIAL_INBOUND_PACKING'; end if;
  end loop;
  return jsonb_build_object('agreement_id',a.id,'price_revision',q.price_revision);
end $$;

-- Deferred until the line has been written by the existing RPC. Any failure
-- rolls back that RPC, including its header and reservation. Never approve
-- just because an inbound record has a recognized number.
create function bao_stock.partial_inbound_check() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  s public.inbound_shipments; line public.inbound_shipment_items; origin public.inbound_shipment_items;
  po public.factory_purchase_orders; qc public.factory_qc_submissions;
  partial jsonb; approved integer; reserved bigint; direct bigint; units integer;
  evidence text; expected jsonb;
begin
  select * into strict s from public.inbound_shipments where id=new.id for update;
  if to_jsonb(s) is distinct from to_jsonb(new) or s.created_by is distinct from auth.uid() or not exists(
      select from public.deals d join public.profiles p on p.id=d.sales_user_id
      where d.id=s.deal_id and p.id=auth.uid() and d.client_id=s.client_id
        and d.archived_at is null and p.role::text='sales')
  then raise exception 'PARTIAL_INBOUND_CHANGED'; end if;
  select * into strict po from public.factory_purchase_orders where id=s.purchase_order_id
    and deal_id=s.deal_id and status='ordered';
  select * into strict line from public.inbound_shipment_items where shipment_id=s.id for update;
  partial:=bao_stock.partial_inbound_packing(po,s.client_id);
  units:=(po.snapshot->>'pcs_per_carton')::integer;
  origin:=bao_stock.partial_inbound_previous(s,po.snapshot->>'item_name',units);
  if line.quantity_unit is distinct from '個' or line.item_name is distinct from po.snapshot->>'item_name'
      or line.expected_quantity is distinct from units or line.expected_cartons is distinct from 1
      or line.item_id is distinct from origin.item_id or line.received_quantity is not null
      or line.received_cartons is not null or line.note is not null
  then raise exception 'PARTIAL_INBOUND_LINE'; end if;

  -- Check the latest submission itself, even if an older approval had
  -- exactly the same quantity. Pin all three evidence kinds through commit.
  select * into strict qc from public.factory_qc_submissions where order_id=po.id
      order by version desc limit 1 for share nowait;
  perform 1 from public.factory_qc_assets f join storage.objects obj
    on obj.bucket_id='factory-qc' and obj.name=f.object_path
    where f.order_id=po.id and f.id=any(qc.asset_ids) for share of f,obj nowait;
  if public.fulfillment_qc_current(po.id,qc.id) is not true
      or public.factory_order_ship_ready(po.id) is not true
  then raise exception 'PARTIAL_INBOUND_QC'; end if;
  perform 1 from public.shipment_plans where order_id=po.id order by id for share nowait;
  select sum(quantity) into direct from public.shipment_plans where order_id=po.id;
  approved:=public.factory_qc_approved_quantity(po.id);
  reserved:=public.factory_qc_reserved_quantity(po.id,line.id);
  if exists(select from public.shipment_plans p where p.order_id=po.id and
       (p.deal_id is distinct from s.deal_id or p.client_id is distinct from s.client_id
        or p.factory_id is distinct from po.factory_id or p.snapshot->>'quantity_unit' is distinct from '個'
        or not exists(select from public.fulfillment_loads a
          join public.fulfillment_lots l on l.id=a.lot_id
          join public.fulfillment_clearances c on c.plan_id=a.plan_id
          where a.plan_id=p.id and l.order_id=po.id and l.deal_id=s.deal_id
            and l.unit='個' and a.created_by=p.created_by)))
    or (direct>0 and reserved=direct+coalesce(origin.received_quantity,0)
        and approved=qc.quantity and approved<=po.quantity
        and reserved+units<=approved and reserved+units<=po.quantity) is not true
  then raise exception 'PARTIAL_INBOUND_BALANCE'; end if;

  -- #17 readInboundQuality hashes a compact array of UUIDs and one integer.
  -- No untrusted strings, timestamps, or reviewer IDs are interpolated.
  evidence:=replace(jsonb_build_array(s.deal_id,s.client_id,s.created_by,po.source_quote_id,po.id,
      (po.snapshot->>'spec_revision')::uuid,(po.snapshot->>'variant_id')::uuid,
      (po.snapshot->>'agreement_revision')::uuid,qc.id,qc.version)::text,', ',',');
  partial:=partial||jsonb_build_object('version',1,'quality',encode(sha256(convert_to(evidence,'UTF8')),'hex'),
    'direct',direct,'booked',reserved-direct,'approved',approved,'origin_line',origin.id);
  expected:=jsonb_build_object('request_key',s.source_request_key,'client_id',s.client_id,'deal_id',s.deal_id,
    'purchase_order_id',po.id,'lines',jsonb_build_array(jsonb_build_object('item_id',origin.item_id,
    'item_name',line.item_name,'quantity_unit',line.quantity_unit,'expected_quantity',units,'expected_cartons',1)),
    'partial',partial);
  if s.source_input_digest is distinct from sha256(convert_to(jsonb_strip_nulls(expected)::text,'UTF8'))
  then raise exception 'PARTIAL_INBOUND_CHANGED'; end if;
  return null;
end $$;

-- Preserve the reviewed line while allowing the warehouse to enter the actual
-- count (including a shortage or zero). The original RPC posts the movement,
-- then completes the line, then the header, all in the same transaction.
create function bao_stock.partial_inbound_line() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  s public.inbound_shipments;
  ref uuid;
begin
  if tg_op='INSERT' then ref:=new.shipment_id; else ref:=old.shipment_id; end if;
  if tg_op='UPDATE' and new.shipment_id is distinct from old.shipment_id then
    if exists(select from public.inbound_shipments
        where id in (old.shipment_id,new.shipment_id) and shipment_no like 'IB-P1-%')
    then raise exception 'PARTIAL_INBOUND_IMMUTABLE'; end if;
    return new;
  end if;

  select * into s from public.inbound_shipments
    where id=ref and shipment_no like 'IB-P1-%' for share nowait;
  if not found then
    if tg_op='DELETE' then return old; end if;
    return new;
  end if;
  if tg_op='DELETE' then raise exception 'PARTIAL_INBOUND_IMMUTABLE'; end if;
  if tg_op='INSERT' then
    -- The deferred header check also requires this one exact line.
    if s.status<>'in_transit' or s.created_by is distinct from auth.uid()
        or exists(select from public.inbound_shipment_items where shipment_id=s.id)
    then raise exception 'PARTIAL_INBOUND_IMMUTABLE'; end if;
    return new;
  end if;

  if tg_when='BEFORE' then
    if s.status<>'in_transit' or old.received_quantity is not null or new.received_quantity is null
        or new.received_quantity not between 0 and old.expected_quantity
        or (to_jsonb(new)-array['item_id','received_quantity','received_cartons'])
           is distinct from (to_jsonb(old)-array['item_id','received_quantity','received_cartons'])
        or ((old.item_id is not null or new.received_quantity=0) and new.item_id is distinct from old.item_id)
        or (new.received_quantity>0 and new.item_id is null)
    then raise exception 'PARTIAL_INBOUND_IMMUTABLE'; end if;
    return new;
  end if;

  -- A changed line alone must not imply receipt. Do not derive actual box
  -- counts from the booking, and never create stock for zero received.
  if s.status<>'received' or s.received_at is distinct from transaction_timestamp()
      or auth.uid() is null or s.received_by is distinct from auth.uid()
  then raise exception 'PARTIAL_INBOUND_RECEIPT'; end if;
  if new.received_quantity>0 then
    perform 1 from public.inventory_items i where i.id=new.item_id and i.client_id=s.client_id
      and i.deal_id=s.deal_id and i.item_name=new.item_name and i.unit=new.quantity_unit
      and (old.item_id is not null or (i.created_at=transaction_timestamp() and i.created_by=auth.uid()))
      for share nowait;
    if not found then raise exception 'PARTIAL_INBOUND_ITEM'; end if;
  end if;
  if (select count(*)<>(case when new.received_quantity>0 then 1 else 0 end)
          or count(*) filter(where t.item_id=new.item_id and t.quantity_delta=new.received_quantity
              and t.quantity_unit=new.quantity_unit and t.cartons_delta is not distinct from new.received_cartons
              and t.deal_id=s.deal_id and t.created_by=s.received_by and t.created_at=s.received_at)<>count(*)
        from public.inventory_transactions t where t.tx_type='inbound'
          and t.note='入庫予定 '||s.shipment_no||' 検収' and t.xmin=pg_current_xact_id()::xid)
  then raise exception 'PARTIAL_INBOUND_POSTING'; end if;
  return null;
end $$;

revoke all on function bao_stock.partial_inbound_lock(),
  bao_stock.partial_inbound_line(),
  bao_stock.partial_inbound_previous(public.inbound_shipments,text,integer),
  bao_stock.partial_inbound_packing(public.factory_purchase_orders,uuid),
  bao_stock.partial_inbound_check() from public,anon,authenticated;

create trigger a_partial_inbound_header before insert on public.inbound_shipments
  for each row when (new.purchase_order_id is not null or new.shipment_no is null or new.shipment_no like 'IB-P1-%')
  execute function bao_stock.partial_inbound_lock();
create trigger a_partial_inbound_original before update on public.inbound_shipments
  for each row when (old.shipment_no like 'IB-P1-%' or new.shipment_no like 'IB-P1-%'
    or old.purchase_order_id is distinct from new.purchase_order_id)
  execute function bao_stock.partial_inbound_lock();
create trigger a_partial_inbound_keep before delete on public.inbound_shipments
  for each row when (old.purchase_order_id is not null or old.shipment_no like 'IB-P1-%')
  execute function bao_stock.partial_inbound_lock();
create trigger a_partial_inbound_line before insert or update or delete on public.inbound_shipment_items
  for each row execute function bao_stock.partial_inbound_line();
create constraint trigger partial_inbound_received after update on public.inbound_shipment_items
  deferrable initially deferred for each row when (old.received_quantity is null and new.received_quantity is not null)
  execute function bao_stock.partial_inbound_line();
create constraint trigger partial_inbound_complete after insert on public.inbound_shipments
  deferrable initially deferred for each row when (new.shipment_no like 'IB-P1-%')
  execute function bao_stock.partial_inbound_check();

commit;
