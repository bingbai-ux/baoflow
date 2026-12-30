-- Candidate. Manual stock entry only. The two original inventory RPCs,
-- their validation, row policies and quantity trigger remain authoritative.
-- Receipts are append-only, captured by the actual committed movement.
create schema bao_stock;
revoke all on schema bao_stock from public,anon,authenticated;
grant usage on schema bao_stock to authenticated;
create table bao_stock.receipts (
  request_id uuid primary key,
  actor_id uuid not null,
  actor_role text not null check(actor_role in ('sales','admin','logistics')),
  operation text not null check(operation in ('new','movement')),
  item_id uuid not null,
  movement_id uuid not null unique,
  client_id uuid,
  version bytea not null check(octet_length(version)=32),
  created_at timestamptz not null default clock_timestamp()
);
alter table bao_stock.receipts enable row level security;
revoke all on bao_stock.receipts from public,anon,authenticated;
-- Only the current owner may retrieve an acknowledgement. No role has
-- direct read access to the private ledger, the input stamp or other actors.
create function bao_stock.acknowledge(p_request uuid,p_stamp bytea) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare ticket bao_stock.receipts;
begin
  select r.* into ticket from bao_stock.receipts r
    join public.inventory_items i on i.id=r.item_id and i.client_id is not distinct from r.client_id
    join public.inventory_transactions t on t.item_id=i.id and t.id=r.movement_id and t.created_by=r.actor_id
    where r.request_id=p_request and r.actor_id=auth.uid() and r.actor_role=public.current_app_role()
      and (public.is_staff() or (r.actor_role='logistics' and r.client_id=any(bao_warehouse.client_ids())));
  if not found then return null; end if;
  if p_stamp is not null and ticket.version is distinct from p_stamp then raise exception 'STOCK_REQUEST_CHANGED'; end if;
  return jsonb_build_object('state','recorded','itemId',ticket.item_id,'movementId',ticket.movement_id,
    'operation',ticket.operation,'createdAt',ticket.created_at);
end $$;
revoke all on function bao_stock.acknowledge(uuid,bytea) from public,anon,authenticated;
grant execute on function bao_stock.acknowledge(uuid,bytea) to authenticated;

-- The transaction-local marker contains neither addresses nor free text.
-- An unmarked receipt, shipment, reversal or legacy entry is unaffected.
create function bao_stock.capture_movement() returns trigger
language plpgsql security definer set search_path='' as $$
declare label jsonb:=nullif(current_setting('bao_stock.entry',true),'')::jsonb;
begin
  if label is null then return new; end if;
  if auth.uid() is null or new.created_by is distinct from auth.uid() then raise exception 'STOCK_DENIED'; end if;
  insert into bao_stock.receipts(request_id,actor_id,actor_role,operation,item_id,movement_id,client_id,version)
    select (label->>'id')::uuid,new.created_by,public.current_app_role(),label->>'kind',new.item_id,new.id,
      i.client_id,decode(label->>'version','hex') from public.inventory_items i where i.id=new.item_id;
  if not found then raise exception 'STOCK_UNVERIFIED'; end if;
  return new;
exception when unique_violation then raise exception 'STOCK_REQUEST_CHANGED';
end $$;
revoke all on function bao_stock.capture_movement() from public,anon,authenticated;
create trigger phase1_receipt_on_manual_stock after insert on public.inventory_transactions
  for each row execute function bao_stock.capture_movement();

create function public.phase1_stock_entry(p_request uuid,p_kind text,p_input jsonb,p_seen jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  proof jsonb;
  item public.inventory_items;
  expected uuid;
  stamp bytea;
  result jsonb;
begin
  if auth.uid() is null or public.current_app_role() is null or public.current_app_role() not in ('admin','sales','logistics')
    then raise exception 'STOCK_DENIED'; end if;
  if p_request is null or p_kind is null or p_kind not in ('new','movement','check')
    then raise exception 'STOCK_INVALID'; end if;
  -- Queue equal requests before looking at disposition. An exact retry
  -- returns the first result even after other legitimate stock movements.
  perform pg_advisory_xact_lock(hashtextextended('stock/'||p_request::text,0));
  if p_kind<>'check' then
    if jsonb_typeof(p_input) is distinct from 'object' or (p_kind='new' and p_seen is not null)
        or (p_kind='movement' and jsonb_typeof(p_seen) is distinct from 'object')
      then raise exception 'STOCK_INVALID'; end if;
    stamp:=sha256(convert_to(jsonb_build_array(p_kind,p_input,p_seen)::text,'UTF8'));
  end if;
  proof:=bao_stock.acknowledge(p_request,stamp);
  if p_kind='check' and proof is null then return jsonb_build_object('state','unconfirmed'); end if;
  if proof is null then
    if p_kind='movement' then
      select * into item from public.inventory_items where id=(p_input->>'item_id')::uuid for update;
      if not found then raise exception 'STOCK_DENIED'; end if;
      if (p_seen->>'updatedAt')::timestamptz is distinct from item.updated_at
        or p_seen-'updatedAt' is distinct from jsonb_build_object('id',item.id,'client',item.client_id,
          'deal',item.deal_id,'unit',item.unit,'quantity',item.quantity_on_hand,'cartons',item.cartons_on_hand)
        then raise exception 'STOCK_CHANGED'; end if;
      expected:=item.id;
    elsif p_kind='new' then
      if nullif(p_input->>'deal_id','') is not null then
        perform from public.deals d where d.id=(p_input->>'deal_id')::uuid and d.archived_at is null
          and (d.client_id is null or d.client_id=nullif(p_input->>'client_id','')::uuid) for share;
        if not found then raise exception 'STOCK_DEAL_CHANGED'; end if;
      end if;
    else
      raise exception 'STOCK_INVALID';
    end if;
    perform set_config('bao_stock.entry',jsonb_build_object('id',p_request,'kind',p_kind,
      'version',encode(stamp,'hex'))::text,true);
    if p_kind='new' then
      result:=public.create_inventory_item_atomic(p_input);
      expected:=(result->>'itemId')::uuid;
    else
      result:=public.record_inventory_transaction_atomic(p_input);
    end if;
    perform set_config('bao_stock.entry','',true);
    proof:=bao_stock.acknowledge(p_request,stamp);
    if proof is null or result->>'success' is distinct from 'true'
      or (proof->>'itemId')::uuid is distinct from expected then raise exception 'STOCK_UNVERIFIED'; end if;
  end if;
  -- The caller must still be able to see the actual ledger row under RLS.
  if not exists(select from public.inventory_transactions t join public.inventory_items i on i.id=t.item_id
    where t.id=(proof->>'movementId')::uuid and t.created_by=auth.uid() and i.id=(proof->>'itemId')::uuid)
    then raise exception 'STOCK_DENIED'; end if;
  return proof;
end $$;
revoke all on function public.phase1_stock_entry(uuid,text,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.phase1_stock_entry(uuid,text,jsonb,jsonb) to authenticated;
