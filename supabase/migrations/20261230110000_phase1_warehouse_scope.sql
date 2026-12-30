-- The old logistics login covers different jobs. A carrier assigned to a
-- shipment leg needs no warehouse/client directory permission. Never infer
-- custody from a free-text site name, a login, a shipment or an invitation.
-- No backfill. Authorise the legacy roster before opening the warehouse UI.
create schema bao_warehouse;
revoke all on schema bao_warehouse from public,anon,authenticated;
grant usage on schema bao_warehouse to authenticated;

create table bao_warehouse.access_events (
  seq bigint generated always as identity primary key,
  id uuid not null unique,
  operator_id uuid not null,
  partner_id uuid not null,
  client_id uuid not null,
  decision text not null check(decision in ('allow','revoke','disabled')),
  through_day date,
  reason text not null check(length(btrim(reason)) between 1 and 300),
  actor uuid,
  happened_at timestamptz not null default clock_timestamp(),
  command jsonb,
  check((decision='allow')=(through_day is not null)),
  check(through_day is null or isfinite(through_day)),
  check(decision='disabled' or (actor is not null and command is not null))
);
create index custody_by_person on bao_warehouse.access_events(operator_id,client_id,seq desc);
create index custody_by_partner on bao_warehouse.access_events(partner_id,seq desc);
alter table bao_warehouse.access_events enable row level security;
revoke all on all tables in schema bao_warehouse from public,anon,authenticated;
revoke all on all sequences in schema bao_warehouse from public,anon,authenticated;

-- A temporary deactivation must not silently re-open access on reactivation.
-- Keep identities as audit references without blocking legitimate deletions.
create function bao_warehouse.disable_access() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  insert into bao_warehouse.access_events(id,operator_id,partner_id,client_id,decision,reason,actor)
  select gen_random_uuid(),x.operator_id,x.partner_id,x.client_id,'disabled','担当者・所属・保管先の変更',auth.uid()
  from (
    select distinct on (operator_id,client_id) * from bao_warehouse.access_events
    where (tg_table_name='profiles' and operator_id=old.id)
       or (tg_table_name='logistics_partners' and partner_id=old.id)
       or (tg_table_name='clients' and client_id=old.id)
    order by operator_id,client_id,seq desc
  ) x where x.decision='allow' and not exists(
    select from bao_warehouse.access_events y where y.operator_id=x.operator_id and y.client_id=x.client_id and y.seq>x.seq
  );
  return null;
end $$;
create trigger warehouse_user_changed after update of role,logistics_partner_id,email on public.profiles for each row
  when(old.role is distinct from new.role or old.logistics_partner_id is distinct from new.logistics_partner_id
       or old.email is distinct from new.email) execute function bao_warehouse.disable_access();
create trigger warehouse_partner_changed after update of is_active,partner_kind on public.logistics_partners for each row
  when(old.is_active is distinct from new.is_active or old.partner_kind is distinct from new.partner_kind)
  execute function bao_warehouse.disable_access();
create trigger warehouse_user_removed after delete on public.profiles for each row execute function bao_warehouse.disable_access();
create trigger warehouse_partner_removed after delete on public.logistics_partners for each row execute function bao_warehouse.disable_access();
create trigger warehouse_client_removed after delete on public.clients for each row execute function bao_warehouse.disable_access();

-- Explicit, admin-reviewed access is per named operator and customer. No
-- direct grants on the ledger. Serialize roster changes with reassignments.
create function public.phase1_warehouse_access(p_request uuid,p_input jsonb)
returns uuid language plpgsql security definer set search_path='' as $$
declare
  me uuid:=auth.uid(); existing bao_warehouse.access_events; previous bao_warehouse.access_events;
  worker public.profiles; partner public.logistics_partners; customer public.clients;
  op text:=p_input->>'decision'; proof text:=btrim(p_input->>'reason'); until_day date;
begin
  if me is null or (select role::text from public.profiles where id=me for share) is distinct from 'admin'
  then raise exception 'WAREHOUSE_DENIED'; end if;
  if p_request is null or jsonb_typeof(p_input) is distinct from 'object' or
    p_input-array['decision','operatorId','partnerId','clientId','previous','reason','through','confirmed',
                  'operator','partner','client']<>'{}'::jsonb or
    not (p_input ?& array['decision','operatorId','partnerId','clientId','previous','reason','through',
                          'confirmed','operator','partner','client']) or
    p_input->'confirmed' is distinct from 'true'::jsonb or op is null or op not in ('allow','revoke')
    or jsonb_typeof(p_input->'reason') is distinct from 'string'
    or coalesce(proof,'') !~ '[^[:space:]　]' or length(proof)>300 or proof ~ '[[:cntrl:]]'
  then raise exception 'WAREHOUSE_INPUT'; end if;
  perform pg_advisory_xact_lock(hashtextextended('warehouse:'||p_request,0));
  select * into existing from bao_warehouse.access_events where id=p_request;
  if found then
    if existing.actor=me and existing.command=p_input then return existing.id; end if;
    raise exception 'WAREHOUSE_CHANGED';
  end if;
  select * into partner from public.logistics_partners where id=(p_input->>'partnerId')::uuid for share;
  select * into worker from public.profiles where id=(p_input->>'operatorId')::uuid for update;
  select * into customer from public.clients where id=(p_input->>'clientId')::uuid for share;
  if partner.id is null or partner.partner_kind is distinct from 'warehouse' or partner.is_active is not true
    or worker.id is null or worker.role::text is distinct from 'logistics' or worker.logistics_partner_id is distinct from partner.id
    or customer.id is null or partner.company_name is distinct from p_input->>'partner'
    or customer.company_name is distinct from p_input->>'client'
    or jsonb_build_array(worker.display_name,worker.email) is distinct from p_input->'operator'
  then raise exception 'WAREHOUSE_CHANGED'; end if;
  select * into previous from bao_warehouse.access_events where operator_id=worker.id and client_id=customer.id
    order by seq desc limit 1;
  if previous.id is distinct from (p_input->>'previous')::uuid then raise exception 'WAREHOUSE_CHANGED'; end if;
  if op='allow' then
    if coalesce(p_input->>'through','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' or
      nullif(btrim(worker.email),'') is null then raise exception 'WAREHOUSE_INPUT'; end if;
    until_day:=(p_input->>'through')::date;
    if until_day<(clock_timestamp() at time zone 'Asia/Tokyo')::date then raise exception 'WAREHOUSE_INPUT'; end if;
  elsif previous.decision is distinct from 'allow' or previous.partner_id is distinct from partner.id
    or p_input->'through' is distinct from 'null'::jsonb then raise exception 'WAREHOUSE_CHANGED'; end if;
  insert into bao_warehouse.access_events(id,operator_id,partner_id,client_id,decision,through_day,reason,actor,command)
  values(p_request,worker.id,partner.id,customer.id,op,until_day,proof,me,p_input);
  return p_request;
end $$;

-- Used as a statement-level initplan. A previous client login on a factory
-- or carrier profile confers no rights to its former customer's stock.
create function bao_warehouse.client_ids()
returns uuid[] language sql stable security definer set search_path='' as $$
  select case when a.role::text='client' and a.client_id is not null then array[a.client_id]
    when a.role::text='logistics' then array(
      select e.client_id from (
        select distinct on (client_id) client_id,partner_id,decision,through_day
        from bao_warehouse.access_events where operator_id=a.id order by client_id,seq desc
      ) e join public.logistics_partners p on p.id=e.partner_id
      where e.decision='allow' and e.through_day>=(statement_timestamp() at time zone 'Asia/Tokyo')::date
        and p.id=a.logistics_partner_id and p.is_active and p.partner_kind='warehouse'
    ) else '{}'::uuid[] end
  from public.profiles a where a.id=auth.uid()
$$;

create function public.phase1_warehouse_directory()
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare kind text; visible uuid[];
begin
  if auth.uid() is null or not public.is_logistics() then raise exception 'WAREHOUSE_DENIED'; end if;
  select p.partner_kind into kind from public.profiles a join public.logistics_partners p on p.id=a.logistics_partner_id
    where a.id=auth.uid() and p.is_active;
  visible:=bao_warehouse.client_ids();
  return jsonb_build_object('kind',coalesce(kind,'unassigned'),'clients',
    coalesce((select jsonb_agg(jsonb_build_object('id',id,'company_name',company_name,'short_name',short_name)
      order by company_name,id) from public.clients where id=any(visible)),'[]'::jsonb));
end $$;

-- Display names and current decisions only to a current administrator.
-- Previous IDs include revoked and automatically ended assignments, so a
-- stale grant cannot undo a withdrawal, even across an A -> B -> A change.
create function public.phase1_warehouse_roster(p_partner uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare partner public.logistics_partners;
begin
  if auth.uid() is null or public.current_app_role() is distinct from 'admin' then raise exception 'WAREHOUSE_DENIED'; end if;
  select * into partner from public.logistics_partners where id=p_partner and partner_kind='warehouse';
  if not found then raise exception 'WAREHOUSE_CHANGED'; end if;
  return jsonb_build_object(
    'partner',partner.company_name,'active',partner.is_active,
    'today',(statement_timestamp() at time zone 'Asia/Tokyo')::date,
    'people',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',display_name,'email',email) order by display_name,id)
      from public.profiles where role::text='logistics' and logistics_partner_id=partner.id),'[]'::jsonb),
    'clients',coalesce((select jsonb_agg(jsonb_build_object('id',id,'name',company_name) order by company_name,id)
      from public.clients),'[]'::jsonb),
    'latest',coalesce((select jsonb_agg(jsonb_build_object(
      'operatorId',e.operator_id,'clientId',e.client_id,'id',e.id,'decision',e.decision,
      'through',e.through_day,'reason',e.reason,'at',e.happened_at,'actor',a.display_name) order by e.seq desc)
      from (select distinct on (h.operator_id,h.client_id) h.*
        from bao_warehouse.access_events h join public.profiles p on p.id=h.operator_id
        where p.logistics_partner_id=partner.id and p.role::text='logistics'
        order by h.operator_id,h.client_id,h.seq desc) e
      left join public.profiles a on a.id=e.actor),'[]'::jsonb));
end $$;

-- A bad historical child must not turn an atomic request into a partial
-- shipment simply because the wrong lines were hidden by row security.
create function bao_warehouse.consistent_lines(parent_id uuid,customer_id uuid,inbound boolean)
returns boolean language sql stable security definer set search_path='' as $$
  select case when not coalesce(customer_id=any(bao_warehouse.client_ids()),false) then false
  when inbound then not exists(
    select from public.inbound_shipment_items l left join public.inventory_items i on i.id=l.item_id
    where l.shipment_id=parent_id and l.item_id is not null and i.client_id is distinct from customer_id
  ) else not exists(
    select from public.shipment_request_items l left join public.inventory_items i on i.id=l.item_id
    where l.request_id=parent_id and i.client_id is distinct from customer_id
  ) end
$$;

-- Existing staff rights and existing customer policies still have to pass.
-- The former logistics directory policy cannot hide non-name fields, so use
-- the projection above. No direct client records are needed for WMS.
create policy phase1_client_directory on public.clients as restrictive for select to authenticated
  using((select public.is_staff()) or ((select public.current_app_role())='client' and id=(select public.my_client_id())));
create policy phase1_item_scope on public.inventory_items as restrictive for all to authenticated
  using((select public.is_staff()) or client_id=any((select bao_warehouse.client_ids())::uuid[]));
create policy phase1_movement_scope on public.inventory_transactions as restrictive for all to authenticated
  using((select public.is_staff()) or exists(select from public.inventory_items i where i.id=item_id));
create policy phase1_inbound_scope on public.inbound_shipments as restrictive for all to authenticated
  using((select public.is_staff()) or (client_id=any((select bao_warehouse.client_ids())::uuid[])
    and bao_warehouse.consistent_lines(id,client_id,true)));
create policy phase1_request_scope on public.shipment_requests as restrictive for all to authenticated
  using((select public.is_staff()) or (client_id=any((select bao_warehouse.client_ids())::uuid[])
    and bao_warehouse.consistent_lines(id,client_id,false)));
create policy phase1_inbound_line_scope on public.inbound_shipment_items as restrictive for all to authenticated
  using((select public.is_staff()) or exists (
    select from public.inbound_shipments s where s.id=shipment_id and
      (inbound_shipment_items.item_id is null or exists(select from public.inventory_items i
       where i.id=inbound_shipment_items.item_id and i.client_id=s.client_id))));
create policy phase1_request_line_scope on public.shipment_request_items as restrictive for all to authenticated
  using((select public.is_staff()) or exists (
    select from public.shipment_requests s join public.inventory_items i on i.client_id=s.client_id
      where s.id=request_id and i.id=shipment_request_items.item_id));

-- Only staff or the customer can place a request. A warehouse ships the
-- confirmed quantities without changing an order, destination or history.
create policy phase1_request_create on public.shipment_requests as restrictive for insert to authenticated
  with check((select public.is_staff()) or (select public.current_app_role())='client');
create policy phase1_request_lines_create on public.shipment_request_items as restrictive for insert to authenticated
  with check((select public.is_staff()) or (select public.current_app_role())='client');
do $$ declare t text;
begin
  foreach t in array array['inventory_transactions','inventory_items','shipment_request_items',
                           'shipment_requests','inbound_shipments','inbound_shipment_items'] loop
    execute format('create policy phase1_no_logistics_delete on public.%I as restrictive for delete to authenticated using((select public.is_staff()))',t);
  end loop;
  foreach t in array array['inventory_transactions','shipment_request_items'] loop
    execute format('create policy phase1_no_logistics_rewrite on public.%I as restrictive for update to authenticated using((select public.is_staff()))',t);
  end loop;
end $$;

create function bao_warehouse.protect() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  customer uuid; actor_id uuid:=auth.uid(); actor_role text; warehouse_id uuid;
  permission bao_warehouse.access_events;
begin
  -- RLS used the snapshot at the start of the statement. A row edit may have
  -- waited for a stock lock while the operator changed or access was revoked.
  -- Synchronize with phase1_warehouse_access and reassignment, then read the
  -- current decision in a separate statement under READ COMMITTED.
  if actor_id is null then return new; end if; -- postgres maintenance; RLS still applies to API roles
  select p.role::text,p.logistics_partner_id into actor_role,warehouse_id
    from public.profiles p where p.id=actor_id for share;
  if actor_role in ('sales','admin') then return new; end if;
  if actor_role is distinct from 'logistics' or warehouse_id is null then raise exception 'WAREHOUSE_DENIED'; end if;
  perform from public.logistics_partners where id=warehouse_id and is_active and partner_kind='warehouse' for share;
  if not found then raise exception 'WAREHOUSE_DENIED'; end if;
  if tg_table_name='inventory_items' then
    if tg_op='INSERT' then
      if new.created_by is distinct from auth.uid() or new.quantity_on_hand<>0 or new.thumbnail_url is not null
        or new.product_id is not null then raise exception 'WAREHOUSE_ITEM'; end if;
    elsif new.client_id is distinct from old.client_id or new.deal_id is distinct from old.deal_id
      or new.thumbnail_url is distinct from old.thumbnail_url
      or new.product_id is distinct from old.product_id or new.id<>old.id or new.created_by is distinct from old.created_by
      or (new.quantity_on_hand<>old.quantity_on_hand and pg_trigger_depth()<2)
    then raise exception 'WAREHOUSE_ITEM'; end if;
    customer:=new.client_id;
  elsif tg_table_name='inventory_transactions' then
    if new.created_by is distinct from auth.uid() then raise exception 'WAREHOUSE_ITEM'; end if;
    select client_id into customer from public.inventory_items where id=new.item_id;
  elsif tg_table_name='shipment_requests' then
    if (to_jsonb(new)-array['status','updated_at','shipped_by','shipped_at'])
      is distinct from (to_jsonb(old)-array['status','updated_at','shipped_by','shipped_at'])
      or not ((new.status='shipped' and old.status='confirmed' and new.shipped_by=auth.uid() and new.shipped_at is not null)
        or (new.status='delivered' and old.status='shipped' and new.shipped_by is not distinct from old.shipped_by
          and new.shipped_at is not distinct from old.shipped_at)) is true
    then raise exception 'WAREHOUSE_REQUEST'; end if;
    if new.status='shipped' and (
      not exists(select from public.shipment_request_items where request_id=old.id)
      or exists(select from (
        select item_id,sum(quantity) as q from public.shipment_request_items where request_id=old.id group by item_id
      ) l where not exists (
        select from public.inventory_transactions x where x.item_id=l.item_id and x.quantity_delta=-l.q
          and x.note='出荷依頼 '||old.request_no and x.tx_type='outbound'
          and x.destination is not distinct from old.destination_name
          and x.created_at=transaction_timestamp() and x.created_by=auth.uid()
      ))) then raise exception 'WAREHOUSE_REQUEST'; end if;
    customer:=new.client_id;
  elsif tg_table_name='inbound_shipments' then
    if tg_op='UPDATE' and (new.client_id is distinct from old.client_id or new.id<>old.id
      or new.deal_id is distinct from old.deal_id or new.created_by is distinct from old.created_by)
    then raise exception 'WAREHOUSE_INBOUND'; end if;
    if new.status='received' and (
      old.status<>'in_transit' or new.received_by is distinct from auth.uid() or new.received_at is null
      or not exists(select from public.inbound_shipment_items where shipment_id=old.id)
      or exists(select from public.inbound_shipment_items where shipment_id=old.id and
        (received_quantity is null or received_quantity<0 or (received_quantity>0 and item_id is null)))
      or exists(select from (
        select item_id,sum(received_quantity) as q from public.inbound_shipment_items
          where shipment_id=old.id and received_quantity>0 group by item_id
      ) l where l.q is distinct from (
        select sum(x.quantity_delta) from public.inventory_transactions x where x.item_id=l.item_id
          and x.note='入庫予定 '||old.shipment_no||' 検収' and x.tx_type='inbound'
          and x.created_at=transaction_timestamp() and x.created_by=auth.uid()
      ))) then raise exception 'WAREHOUSE_INBOUND'; end if;
    if old.status='received' and new.status<>'received' then raise exception 'WAREHOUSE_INBOUND'; end if;
    customer:=new.client_id;
  elsif tg_table_name='inbound_shipment_items' then
    if new.shipment_id<>old.shipment_id or new.id<>old.id or (old.item_id is not null and new.item_id is distinct from old.item_id)
      or new.expected_quantity<>old.expected_quantity or old.received_quantity is not null
      or not exists (select from public.inbound_shipments where id=new.shipment_id and status='in_transit')
    then raise exception 'WAREHOUSE_INBOUND'; end if;
    select client_id into customer from public.inbound_shipments where id=new.shipment_id;
  end if;
  select e.* into permission from bao_warehouse.access_events e
    where e.operator_id=actor_id and e.client_id=customer order by e.seq desc limit 1;
  if permission.decision is distinct from 'allow' or permission.partner_id is distinct from warehouse_id
     or permission.through_day<(clock_timestamp() at time zone 'Asia/Tokyo')::date
    then raise exception 'WAREHOUSE_DENIED'; end if;
  if tg_table_name in ('inventory_items','inventory_transactions') then
    if new.deal_id is not null and not exists(select from public.deals where id=new.deal_id and client_id=customer)
      then raise exception 'WAREHOUSE_ITEM'; end if;
  end if;
  return new;
end $$;
create trigger phase1_warehouse_inventory before insert or update on public.inventory_items for each row execute function bao_warehouse.protect();
create trigger phase1_warehouse_ledger before insert on public.inventory_transactions for each row execute function bao_warehouse.protect();
create trigger phase1_warehouse_outbound before update on public.shipment_requests for each row execute function bao_warehouse.protect();
create trigger phase1_warehouse_inbound before update on public.inbound_shipments for each row execute function bao_warehouse.protect();
create trigger phase1_warehouse_lines before update on public.inbound_shipment_items for each row execute function bao_warehouse.protect();

revoke all on all functions in schema bao_warehouse from public,anon,authenticated;
grant execute on function bao_warehouse.client_ids(),bao_warehouse.consistent_lines(uuid,uuid,boolean) to authenticated;
revoke all on function public.phase1_warehouse_access(uuid,jsonb),public.phase1_warehouse_directory(),public.phase1_warehouse_roster(uuid)
  from public,anon,authenticated;
grant execute on function public.phase1_warehouse_access(uuid,jsonb),public.phase1_warehouse_directory(),public.phase1_warehouse_roster(uuid)
  to authenticated;
