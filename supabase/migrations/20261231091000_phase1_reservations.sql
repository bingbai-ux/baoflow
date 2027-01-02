-- One reservation per confirmed line, released by cancelling or shipping the
-- request. The existing movement trigger remains the only stock calculator.
create index phase1_reserved_by_item on public.shipment_request_items(item_id,request_id) include (quantity);
create index phase1_requests_held on public.shipment_requests(client_id,id) where status='confirmed';

create function bao_warehouse.reserved(p_item uuid) returns bigint
language sql volatile security definer set search_path='' as $$
  select coalesce(sum(l.quantity),0) from public.shipment_request_items l
    join public.shipment_requests r on r.id=l.request_id
    where l.item_id=p_item and r.status='confirmed';
$$;
revoke all on function bao_warehouse.reserved(uuid) from public,anon,authenticated;

create function bao_warehouse.reservation() returns trigger
language plpgsql security definer set search_path='' as $$
declare h public.shipment_requests; line record; available integer;
begin
  if tg_table_name='shipment_request_items' then
    if tg_op<>'INSERT' then raise exception '出荷明細は変更できません。取消後に再依頼してください。'; end if;
    select * into h from public.shipment_requests where id=new.request_id for update;
    if not found or h.status<>'requested'
      or (h.requested_by is distinct from auth.uid() and public.is_staff() is not true)
      or not exists(select from public.inventory_items where id=new.item_id and client_id=h.client_id)
    then raise exception '在庫と依頼の会社・承認状態を確認してください。'; end if;
    return new;
  end if;
  if tg_op='INSERT' then
    if new.status<>'requested' or new.requested_by is distinct from auth.uid()
      or new.confirmed_by is not null or new.shipped_by is not null or new.shipped_at is not null
    then raise exception '出荷依頼は本人が承認前の状態で登録してください。'; end if;
    return new;
  end if;
  if tg_op='DELETE' then raise exception '出荷依頼の履歴は削除できません。取消を記録してください。'; end if;
  if (to_jsonb(new)-array['status','updated_at','confirmed_by','shipped_by','shipped_at'])
       is distinct from (to_jsonb(old)-array['status','updated_at','confirmed_by','shipped_by','shipped_at'])
    or (new.confirmed_by is distinct from old.confirmed_by and not (old.status='requested' and new.status='confirmed'))
    or ((new.shipped_by,new.shipped_at) is distinct from (old.shipped_by,old.shipped_at)
      and not (old.status='confirmed' and new.status='shipped'))
  then raise exception '依頼内容を変更する場合は取消後に再依頼してください。'; end if;
  -- 044 and warehouse scope still enforce role, assignment and transition.
  if new.status=old.status or new.status not in ('confirmed','shipped') then return new; end if;
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception '最新の在庫を読み直してから操作してください。';
  end if;
  if new.status='confirmed' then
    if public.is_staff() is not true or auth.uid() is null or new.confirmed_by is distinct from auth.uid()
    then raise exception '承認する担当者を確認してください。'; end if;
  elsif auth.uid() is null or new.shipped_by is distinct from auth.uid() or new.shipped_at is null then
    raise exception '出荷担当者と出庫記録を確認してください。';
  end if;
  -- Header first, then items in the same order as ship_shipment_request_atomic.
  -- A separate volatile query after each lock sees any intervening commits.
  for line in select item_id,sum(quantity) as q from public.shipment_request_items
      where request_id=old.id group by item_id order by item_id loop
    select quantity_on_hand into available from public.inventory_items
      where id=line.item_id and client_id=old.client_id for update;
    if not found then raise exception '在庫と依頼の会社を確認してください。'; end if;
    if new.status='confirmed' then
      if available-bao_warehouse.reserved(line.item_id)<line.q then
        raise exception '確保できる在庫が不足しています。再読込して他の承認済み依頼と入庫を確認してください。';
      end if;
    elsif not exists(select from public.inventory_transactions t
      where t.item_id=line.item_id and t.tx_type='outbound' and t.quantity_delta=-line.q
        and t.note='出荷依頼 '||old.request_no and t.destination is not distinct from old.destination_name
        and t.created_by=auth.uid() and t.created_at=transaction_timestamp()
        and t.xmin=pg_current_xact_id()::xid)
    then raise exception '依頼に対応する出庫を同時に記録してください。'; end if;
  end loop;
  if not found then raise exception '出荷する商品がありません。'; end if;
  return new;
end $$;
revoke all on function bao_warehouse.reservation() from public,anon,authenticated;
create trigger phase1_lock_shipment before insert or update or delete on public.shipment_requests
  for each row execute function bao_warehouse.reservation();
create trigger phase1_lock_request_items before insert or update or delete on public.shipment_request_items
  for each row execute function bao_warehouse.reservation();

-- An outbound posts its movement before closing the reservation in the same
-- transaction. Check the final balance, including for unrelated adjustments.
create function bao_warehouse.keep_reservations() returns trigger
language plpgsql security definer set search_path='' as $$
declare remaining integer;
begin
  if current_setting('transaction_isolation')<>'read committed' then
    raise exception '最新の在庫を読み直してから操作してください。';
  end if;
  select quantity_on_hand into remaining from public.inventory_items where id=new.id;
  if remaining is null or remaining<bao_warehouse.reserved(new.id) then
    raise exception '出荷承認済みの在庫は別の出庫に使えません。依頼一覧を確認してください。';
  end if;
  return null;
end $$;
revoke all on function bao_warehouse.keep_reservations() from public,anon,authenticated;
create constraint trigger phase1_keep_reserved_stock after update of quantity_on_hand on public.inventory_items
  deferrable initially deferred for each row when (new.quantity_on_hand<old.quantity_on_hand)
  execute function bao_warehouse.keep_reservations();

-- A retry with the same key must describe the same requester, company,
-- destination and the same multiset of lines. No second shipment is created.
create function public.phase1_request_shipment(p_request_id uuid,p_input jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare n text:='SR-'||replace(p_request_id::text,'-',''); h public.shipment_requests; company uuid;
begin
  if auth.uid() is null or p_request_id is null then raise exception '依頼者と受付番号を確認してください。'; end if;
  if public.current_app_role()='client' then company:=public.my_client_id();
  elsif public.is_staff() then company:=(p_input->>'client_id')::uuid;
  end if;
  if company is null or (nullif(p_input->>'client_id','') is not null and (p_input->>'client_id')::uuid<>company)
  then raise exception '依頼者の会社を確認してください。'; end if;
  perform pg_advisory_xact_lock(hashtextextended('shipment:'||n,0));
  select * into h from public.shipment_requests where request_no=n;
  if not found then return public.create_shipment_request_atomic(p_input,n); end if;
  if h.requested_by is distinct from auth.uid() or h.client_id<>company
    or h.destination_name is distinct from trim(p_input->>'destination_name')
    or h.destination_address is distinct from nullif(trim(p_input->>'destination_address'),'')
    or h.desired_date is distinct from nullif(p_input->>'desired_date','')::date
    or h.note is distinct from nullif(trim(p_input->>'note'),'')
    or (select jsonb_agg(v order by v) from (
          select jsonb_build_array(item_id,quantity,note) v from public.shipment_request_items where request_id=h.id
        ) a) is distinct from (select jsonb_agg(v order by v) from (
          select jsonb_build_array(item_id,quantity,nullif(trim(note),'')) v
          from jsonb_to_recordset(p_input->'items') x(item_id uuid,quantity numeric,note text)
        ) b)
  then raise exception 'この受付番号の依頼内容と一致しません。履歴を確認してください。'; end if;
  return jsonb_build_object('success',true,'requestNo',h.request_no,'replayed',true,'status',h.status);
end $$;

-- Detect a new line added to a pending request after the screen was read.
create function public.phase1_confirm_shipment(p_id uuid,p_lines jsonb) returns jsonb
language plpgsql security invoker set search_path='' as $$
declare h public.shipment_requests;
begin
  if public.is_staff() is not true or auth.uid() is null then raise exception '営業担当が承認してください。'; end if;
  select * into h from public.shipment_requests where id=p_id for update;
  if not found or h.status<>'requested' or jsonb_typeof(p_lines) is distinct from 'array'
    or (select jsonb_agg(jsonb_build_array(l.id,l.item_id,l.quantity) order by l.id)
        from public.shipment_request_items l where l.request_id=p_id)
       is distinct from (select jsonb_agg(v order by v->>0) from jsonb_array_elements(p_lines) v)
  then raise exception '依頼内容か状態が変わりました。再読込して確認してください。'; end if;
  update public.shipment_requests set status='confirmed',confirmed_by=auth.uid()
    where id=p_id and status='requested';
  if not found then raise exception '依頼を承認できません。'; end if;
  return jsonb_build_object('success',true);
end $$;
revoke all on function public.phase1_request_shipment(uuid,jsonb),public.phase1_confirm_shipment(uuid,jsonb) from public,anon;
grant execute on function public.phase1_request_shipment(uuid,jsonb),public.phase1_confirm_shipment(uuid,jsonb) to authenticated;
