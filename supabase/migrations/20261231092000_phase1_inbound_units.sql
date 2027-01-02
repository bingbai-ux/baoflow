-- Candidate only. Quantities still use 031/038's ledger and negative-stock
-- guard. Null evidence is deliberate for existing rows: no historical rewrite.
alter table public.inbound_shipments add column source_input_digest bytea;
alter table public.inbound_shipment_items
  add column quantity_unit text,
  add column received_cartons integer check(received_cartons >= 0 and (received_quantity > 0 or received_cartons = 0));
alter table public.inventory_items add column cartons_verified boolean;
alter table public.inventory_transactions
  add column quantity_unit text,
  add column cartons_delta integer;

-- Prevent re-labelling stock or movement history. Use the invoking role's
-- existing row policies and take the item lock before snapshotting a unit.
create function bao_stock.guard_units() returns trigger
language plpgsql security invoker set search_path='' as $$
declare item public.inventory_items; plan public.inbound_shipments; po jsonb; u text;
begin
  if tg_table_name='inventory_items' then
    if tg_op='INSERT' then
      if auth.uid() is not null and (new.quantity_on_hand<>0 or coalesce(new.cartons_on_hand,0)<>0) then
        raise exception '初期在庫は入出庫の記録から登録してください';
      end if;
      new.cartons_verified:=null;
    else
      if (tg_op='DELETE' or new.unit is distinct from old.unit or new.client_id is distinct from old.client_id) and
        (old.quantity_on_hand<>0 or coalesce(old.cartons_on_hand,0)<>0
          or exists(select 1 from public.inventory_transactions where item_id=old.id)
          or exists(select 1 from public.inbound_shipment_items where item_id=old.id)
          or exists(select 1 from public.shipment_request_items where item_id=old.id)) then
        raise exception '入出庫の履歴がある商品の削除、取引先・単位の変更はできません';
      end if;
      if tg_op='DELETE' then return old;end if;
      if pg_trigger_depth()<2 and (new.cartons_on_hand is distinct from old.cartons_on_hand
        or new.cartons_verified is distinct from old.cartons_verified or new.quantity_on_hand<>old.quantity_on_hand) then
        -- Only the ledger trigger may change a signed-in user's balance.
        -- Corrections are new positive/negative adjust entries, never edits.
        if auth.uid() is not null then
          raise exception '数量と箱数は入出庫から訂正し、履歴を残してください';
        end if;
        new.cartons_verified:=false;
      end if;
    end if;
    return new;
  elsif tg_table_name='inventory_transactions' then
    if tg_op='DELETE' then
      raise exception '入出庫の履歴は削除できません。訂正を追加してください';
    elsif tg_op='UPDATE' then
      if row(new.id,new.item_id,new.quantity_unit,new.cartons_delta,new.quantity_delta,new.tx_type,new.occurred_on,new.created_at) is distinct from
         row(old.id,old.item_id,old.quantity_unit,old.cartons_delta,old.quantity_delta,old.tx_type,old.occurred_on,old.created_at)
         or (pg_trigger_depth()<2 and new.created_by is distinct from old.created_by) then
        raise exception '入出庫の数量・単位と記録は書き換えられません';
      end if;
    else
      select * into item from public.inventory_items where id=new.item_id for update;
      if not found or (new.quantity_unit is not null and new.quantity_unit<>item.unit) then
        raise exception '対象の商品と単位を確認してください';
      end if;
      new.quantity_unit:=item.unit;
    end if;
    return new;
  end if;

  -- The order can be read by the staff creating the plan. The warehouse
  -- receives the stored unit only, never the private purchase order.
  if tg_op='UPDATE' then
    if old.quantity_unit is not null and new.quantity_unit is distinct from old.quantity_unit then
      raise exception '入庫予定の単位は変更できません';
    end if;
    if old.received_quantity is not null and row(new.quantity_unit,new.received_cartons,new.received_quantity)
        is distinct from row(old.quantity_unit,old.received_cartons,old.received_quantity) then
      raise exception '入庫済みの数量と単位は書き換えられません';
    end if;
  end if;
  select * into plan from public.inbound_shipments where id=new.shipment_id;
  if not found then raise exception '入庫予定が見つかりません'; end if;
  if tg_op='INSERT' and plan.purchase_order_id is not null then
    select snapshot into po from public.factory_purchase_orders
      where id=plan.purchase_order_id and deal_id=plan.deal_id and status='ordered';
    if not found then raise exception '有効な工場発注が見つかりません'; end if;
    u:=po->>'quantity_unit';
    if (po ? 'spec_revision' or u is not null) and (u is null or u not in ('個','巻','m','kg')) then
      raise exception '工場発注の数量単位を確認してください';
    end if;
    if u is not null and new.quantity_unit is not null and u<>new.quantity_unit then
      raise exception '工場発注と入庫予定の単位が一致しません';
    end if;
    new.quantity_unit:=coalesce(u,new.quantity_unit);
  end if;
  if new.item_id is not null then
    select * into item from public.inventory_items where id=new.item_id for update;
    if not found or item.client_id is distinct from plan.client_id then
      raise exception '入庫先の商品とクライアントが一致しません';
    end if;
    if new.quantity_unit is not null and new.quantity_unit<>item.unit then
      raise exception '入庫先の商品と単位が一致しません';
    end if;
    new.quantity_unit:=item.unit;
  elsif new.quantity_unit is not null and new.quantity_unit not in ('個','巻','m','kg') then
    raise exception '入庫する商品の単位を確認してください';
  end if;
  return new;
end $$;
revoke all on function bao_stock.guard_units() from public,anon,authenticated;
create trigger phase1_stock_unit_guard before insert or delete or update of client_id,unit,cartons_verified,cartons_on_hand,quantity_on_hand
  on public.inventory_items for each row execute function bao_stock.guard_units();
create trigger phase1_movement_unit_guard before insert or delete or update of id,item_id,quantity_unit,quantity_delta,cartons_delta,tx_type,occurred_on,created_at,created_by
  on public.inventory_transactions for each row execute function bao_stock.guard_units();
create trigger phase1_inbound_unit_guard before insert or update of quantity_unit,item_id,received_quantity,received_cartons
  on public.inbound_shipment_items for each row execute function bao_stock.guard_units();

-- Retain the existing numeric carton register for compatibility. If an
-- intervening movement lacks a box count, the register is no longer verified.
-- A later delta alone cannot attest an unknown opening balance.
create or replace function public.apply_inventory_delta()
returns trigger language plpgsql security invoker set search_path='' as $$
begin
  update public.inventory_items
    set quantity_on_hand=quantity_on_hand+new.quantity_delta,updated_at=now(),
        cartons_verified=new.cartons_delta is not null and
          ((cartons_verified is true and cartons_on_hand is not null)
           or (quantity_on_hand=0 and coalesce(cartons_on_hand,0)=0)),
        cartons_on_hand=case when new.cartons_delta is null then cartons_on_hand
          else coalesce(cartons_on_hand,0)+new.cartons_delta end
    where id=new.item_id and quantity_on_hand+new.quantity_delta>=0
      and (new.cartons_delta is null or coalesce(cartons_on_hand,0)::bigint+new.cartons_delta>=0);
  if not found then raise exception '在庫不足、または在庫を更新する権限がありません'; end if;
  return new;
end $$;

-- Preserve both manual entry signatures and the stock receipt handshake.
-- Carton deltas now stay on the same ledger row as the quantity.
create or replace function public.record_inventory_transaction_atomic(p_input jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare i public.inventory_items; q numeric; d integer; c numeric; kind text;
begin
  if auth.uid() is null or not (public.is_staff() or public.is_logistics()) then raise exception '在庫を変更する権限がありません'; end if;
  q:=(p_input->>'quantity')::numeric; kind:=p_input->>'tx_type'; c:=(p_input->>'cartons_delta')::numeric;
  if q is null or q=0 or q<>trunc(q) or abs(q)>2147483647 or kind is null or kind not in ('inbound','outbound','adjust') then raise exception '数量は0以外の整数で入力してください'; end if;
  if c is not null and (c<>trunc(c) or abs(c)>2147483647) then raise exception 'カートン数は整数で入力してください'; end if;
  select * into i from public.inventory_items where id=(p_input->>'item_id')::uuid for update;
  if not found then raise exception '在庫アイテムが見つかりません'; end if;
  d:=case kind when 'inbound' then abs(q)::integer when 'outbound' then -abs(q)::integer else q::integer end;
  if i.quantity_on_hand::bigint+d<0 then raise exception '在庫が足りません（現在 %）',i.quantity_on_hand; end if;
  if c is not null and coalesce(i.cartons_on_hand,0)::bigint+c<0 then raise exception 'カートン数が足りません'; end if;
  insert into public.inventory_transactions(item_id,tx_type,quantity_delta,cartons_delta,occurred_on,destination,note,created_by)
    values(i.id,kind,d,c::integer,coalesce(nullif(p_input->>'occurred_on','')::date,current_date),nullif(trim(p_input->>'destination'),''),nullif(trim(p_input->>'note'),''),auth.uid());
  return jsonb_build_object('success',true);
end $$;

create or replace function public.create_inventory_item_atomic(p_input jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare v_item uuid; q numeric; c numeric;
begin
  if auth.uid() is null or not (public.is_staff() or public.is_logistics()) then raise exception '在庫を登録する権限がありません'; end if;
  q:=(p_input->>'first_quantity')::numeric; c:=(p_input->>'first_cartons')::numeric;
  if nullif(trim(p_input->>'item_name'),'') is null or q is null or q<=0 or q<>trunc(q) or q>2147483647 then raise exception '商品名と1以上の整数数量を入力してください'; end if;
  if c is not null and (c<0 or c<>trunc(c) or c>2147483647) then raise exception 'カートン数は0以上の整数で入力してください'; end if;
  insert into public.inventory_items(client_id,deal_id,item_name,item_code,spec_note,unit,warehouse_name,location_note,first_arrived_at,note,created_by)
    values(nullif(p_input->>'client_id','')::uuid,nullif(p_input->>'deal_id','')::uuid,trim(p_input->>'item_name'),nullif(trim(p_input->>'item_code'),''),nullif(trim(p_input->>'spec_note'),''),coalesce(nullif(trim(p_input->>'unit'),''),'個'),nullif(trim(p_input->>'warehouse_name'),''),nullif(trim(p_input->>'location_note'),''),nullif(p_input->>'first_arrived_at','')::date,nullif(trim(p_input->>'note'),''),auth.uid()) returning id into v_item;
  insert into public.inventory_transactions(item_id,tx_type,quantity_delta,cartons_delta,occurred_on,note,created_by)
    values(v_item,'inbound',q::integer,c::integer,coalesce(nullif(p_input->>'first_arrived_at','')::date,current_date),'初回入庫',auth.uid());
  return jsonb_build_object('success',true,'itemId',v_item);
end $$;

-- Reuse the original request key. A retry must refer to this exact operation;
-- for old keyed factory plans compare the stored line and shipment metadata.
create or replace function public.create_inbound_shipment_atomic(p_input jsonb,p_shipment_no text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  v_shipment uuid;
  v_client uuid:=nullif(p_input->>'client_id','')::uuid;
  v_deal uuid:=nullif(p_input->>'deal_id','')::uuid;
  order_id uuid:=nullif(p_input->>'purchase_order_id','')::uuid;
  retry_key text:=nullif(p_input->>'request_key','');
  stamp bytea:=sha256(convert_to(jsonb_strip_nulls(p_input)::text,'UTF8'));
  l record; o public.factory_purchase_orders; scheduled bigint; prev public.inbound_shipments;
begin
  if auth.uid() is null or not coalesce(public.is_staff() or public.is_logistics(),false) then
    raise exception '入庫予定を作成する権限がありません';
  end if;
  if jsonb_typeof(p_input->'lines') is distinct from 'array' or jsonb_array_length(p_input->'lines')=0 then
    raise exception '商品を入力してください';
  end if;
  if order_id is not null then
    perform pg_advisory_xact_lock(hashtextextended('factory_inbound:'||order_id::text,0));
    select * into o from public.factory_purchase_orders where id=order_id;
    if not found or o.status<>'ordered' then raise exception '有効な工場発注が見つかりません'; end if;
    if v_deal is not null and v_deal<>o.deal_id then raise exception '工場発注と案件が一致しません'; end if;
    v_deal:=o.deal_id;
    if jsonb_array_length(p_input->'lines')<>1 then raise exception '工場発注は1明細ずつ入庫予定を作成してください'; end if;
  end if;
  if v_deal is not null then
    if v_client is not null and not exists(select 1 from public.deals where id=v_deal and client_id=v_client) then
      raise exception '案件と入庫のクライアントが一致しません';
    end if;
    select client_id into v_client from public.deals where id=v_deal;
    if not found then raise exception '入庫元の案件が見つかりません'; end if;
  end if;
  if retry_key is not null then
    perform pg_advisory_xact_lock(hashtextextended('inbound_request:'||retry_key,0));
    select * into prev from public.inbound_shipments where source_request_key=retry_key;
    if found then
      if prev.status<>'cancelled' and prev.purchase_order_id is not distinct from order_id
        and prev.client_id is not distinct from v_client and prev.deal_id is not distinct from v_deal
        and (prev.created_by=auth.uid() or (order_id is not null and public.is_staff()))
        and (prev.source_input_digest=stamp or (
          prev.source_input_digest is null and order_id is not null
          and prev.carrier_name is not distinct from nullif(trim(p_input->>'carrier_name'),'')
          and prev.tracking_number is not distinct from nullif(trim(p_input->>'tracking_number'),'')
          and prev.eta_date is not distinct from nullif(p_input->>'eta_date','')::date
          and prev.shipped_on is not distinct from nullif(p_input->>'shipped_on','')::date
          and prev.note is not distinct from nullif(trim(p_input->>'note'),'')
          and (select count(*) from public.inbound_shipment_items where shipment_id=prev.id)=1
          and exists(select 1 from public.inbound_shipment_items i where i.shipment_id=prev.id
            and i.expected_quantity=(p_input->'lines'->0->>'expected_quantity')::numeric
            and i.expected_cartons is not distinct from (p_input->'lines'->0->>'expected_cartons')::numeric
            and i.item_name=trim(p_input->'lines'->0->>'item_name')
            and (p_input->'lines'->0->>'quantity_unit' is null
              or i.quantity_unit=(p_input->'lines'->0->>'quantity_unit'))
            and (i.item_id is not distinct from (p_input->'lines'->0->>'item_id')::uuid
              or (prev.status='received' and p_input->'lines'->0->>'item_id' is null)))
        )) then
        return jsonb_build_object('success',true,'shipmentId',prev.id);
      end if;
      raise exception '前回の入庫予定と内容が異なります。入庫記録を確認してください';
    end if;
  end if;
  if order_id is not null then
    select coalesce(sum(i.expected_quantity),0) into scheduled
      from public.inbound_shipment_items i join public.inbound_shipments s on s.id=i.shipment_id
      where s.purchase_order_id=o.id and s.status<>'cancelled';
    if scheduled+(p_input->'lines'->0->>'expected_quantity')::numeric>o.quantity then
      raise exception '工場発注の未入庫予定数量を超えています';
    end if;
  end if;
  for l in select * from jsonb_to_recordset(p_input->'lines') as x(item_name text,expected_quantity numeric,expected_cartons numeric) loop
    if nullif(trim(l.item_name),'') is null or l.expected_quantity is null or l.expected_quantity<=0
        or l.expected_quantity<>trunc(l.expected_quantity) or l.expected_quantity>2147483647 then
      raise exception '商品名と1以上の整数数量を入力してください';
    end if;
    if l.expected_cartons is not null and (l.expected_cartons<0 or l.expected_cartons<>trunc(l.expected_cartons)
        or l.expected_cartons>2147483647) then raise exception 'カートン数は0以上の整数で入力してください'; end if;
  end loop;
  insert into public.inbound_shipments(source_request_key,source_input_digest,purchase_order_id,shipment_no,client_id,deal_id,
    carrier_name,tracking_number,eta_date,shipped_on,note,created_by)
    values(retry_key,case when retry_key is not null then stamp end,order_id,p_shipment_no,v_client,v_deal,
      nullif(trim(p_input->>'carrier_name'),''),nullif(trim(p_input->>'tracking_number'),''),nullif(p_input->>'eta_date','')::date,
      nullif(p_input->>'shipped_on','')::date,nullif(trim(p_input->>'note'),''),auth.uid()) returning id into v_shipment;
  insert into public.inbound_shipment_items(shipment_id,item_id,item_name,quantity_unit,expected_quantity,expected_cartons)
    select v_shipment,item_id,trim(item_name),quantity_unit,expected_quantity::integer,expected_cartons::integer
      from jsonb_to_recordset(p_input->'lines') as x(item_id uuid,item_name text,quantity_unit text,expected_quantity numeric,expected_cartons numeric)
      order by item_id;
  return jsonb_build_object('success',true,'shipmentId',v_shipment);
end $$;

create or replace function public.receive_inbound_shipment_atomic(p_shipment_id uuid,p_received jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  s public.inbound_shipments; l record; item public.inventory_items;
  v_item uuid; u text;
begin
  if auth.uid() is null or not coalesce(public.is_staff() or public.is_logistics(),false) then
    raise exception '検収する権限がありません';
  end if;
  select * into s from public.inbound_shipments where id=p_shipment_id for update;
  if not found then raise exception '入庫予定が見つかりません'; end if;
  if s.status not in ('in_transit','received') then raise exception 'この入庫予定は処理できません'; end if;
  perform id from public.inbound_shipment_items where shipment_id=s.id order by id for update;
  if jsonb_typeof(p_received) is distinct from 'array' or jsonb_array_length(p_received)=0 then
    raise exception 'すべての明細の受入数を入力してください';
  end if;
  if exists(select from jsonb_array_elements(p_received) x where
      (x->>'received_quantity' ~ '^(0|[1-9][0-9]*)$') is distinct from true
      or (x->>'received_cartons' is not null and x->>'received_cartons' !~ '^(0|[1-9][0-9]*)$')) then
    raise exception '受入数と実箱数は0以上の整数で入力してください';
  end if;
  if (select count(distinct (x->>'line_id')::uuid) from jsonb_array_elements(p_received) x) <> jsonb_array_length(p_received)
      or (select count(*) from public.inbound_shipment_items where shipment_id=s.id) <> jsonb_array_length(p_received)
      or exists(select from jsonb_array_elements(p_received) x where not exists(
        select from public.inbound_shipment_items where shipment_id=s.id and id=(x->>'line_id')::uuid)) then
    raise exception 'すべての明細を一度ずつ検収してください';
  end if;
  if s.status='in_transit' then
    perform id from public.inventory_items where id in (
      select item_id from public.inbound_shipment_items where shipment_id=s.id) order by id for update;
  end if;
  for l in select i.*,x.received_quantity as q,x.received_cartons as boxes,x.quantity_unit as supplied
      from public.inbound_shipment_items i join jsonb_to_recordset(p_received)
        as x(line_id uuid,received_quantity integer,received_cartons integer,quantity_unit text) on i.id=x.line_id
      where i.shipment_id=s.id order by i.id loop
    if l.supplied is not null and l.quantity_unit is not null and l.supplied<>l.quantity_unit then
      raise exception '入庫予定と受入単位が一致しません';
    end if;
    if s.status='received' then
      if l.q is distinct from l.received_quantity or l.boxes is distinct from l.received_cartons
        or (l.supplied is not null and l.supplied is distinct from l.quantity_unit) then
        raise exception '入庫済みの内容と異なります。入庫記録を確認してください';
      end if;
      continue;
    end if;
    if s.purchase_order_id is not null and l.q>l.expected_quantity then
      raise exception '受入数が工場発注の入庫予定数量を超えています。発注内容を確認してください';
    end if;
    if l.q=0 and l.boxes>0 then raise exception '未着分の実箱数は0か空欄です'; end if;
    v_item:=l.item_id;
    u:=coalesce(l.quantity_unit,l.supplied);
    if v_item is not null then
      select * into item from public.inventory_items where id=v_item;
      if not found or item.client_id is distinct from s.client_id then raise exception '入庫先の商品とクライアントが一致しません'; end if;
      if u is not null and u<>item.unit then raise exception '入庫先の商品と単位が一致しません'; end if;
      u:=item.unit;
    elsif u is not null and u not in ('個','巻','m','kg') then
      raise exception '入庫する商品の単位を確認してください';
    end if;
    if l.q>0 then
      if v_item is null then
        -- Old untyped API calls keep 031's existing item default. New calls
        -- use the PO / explicit unit. Expected boxes never become evidence.
        if u is null then
          insert into public.inventory_items(client_id,deal_id,item_name,first_arrived_at,created_by)
            values(s.client_id,s.deal_id,l.item_name,current_date,auth.uid()) returning id,unit into v_item,u;
        else
          insert into public.inventory_items(client_id,deal_id,item_name,unit,first_arrived_at,created_by)
            values(s.client_id,s.deal_id,l.item_name,u,current_date,auth.uid()) returning id into v_item;
        end if;
      end if;
      insert into public.inventory_transactions(item_id,tx_type,quantity_delta,quantity_unit,cartons_delta,occurred_on,deal_id,note,created_by)
        values(v_item,'inbound',l.q,u,l.boxes,current_date,s.deal_id,'入庫予定 '||s.shipment_no||' 検収',auth.uid());
    end if;
    update public.inbound_shipment_items set received_quantity=l.q,item_id=v_item,quantity_unit=u,received_cartons=l.boxes
      where id=l.id;
    if not found then raise exception '入庫明細を確定できません'; end if;
  end loop;
  if s.status='in_transit' then
    update public.inbound_shipments set status='received',received_at=now(),received_by=auth.uid() where id=s.id;
    if not found then raise exception '入庫結果を確定できません'; end if;
  end if;
  return jsonb_build_object('success',true);
end $$;
