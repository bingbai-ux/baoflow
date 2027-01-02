import assert from 'node:assert/strict'
import { buyer, sales } from './standard-cup'

// The isolated Supabase sandbox already has the application tables and roles.
// Seed only the synthetic actor and client, without credentials, invitations,
// role grants or any existing identity. The PGlite harness supplies these itself.
export const warehouseActor=`
  begin;
  do $empty$ begin
    if exists(select 1 from auth.users) or exists(select 1 from public.clients)
      or exists(select 1 from public.inventory_items)
      then raise exception 'warehouse exercise requires an empty sandbox'; end if;
  end $empty$;
  insert into public.clients(id,company_name) values ('${buyer.clientId}','Synthetic stock');
  insert into auth.users(id,email,aud,role,raw_user_meta_data)
    values ('${sales.actorId}','stock-race@example.invalid','authenticated','authenticated','{}');
  update public.profiles set role='sales' where id='${sales.actorId}';
  commit`
export const asWarehouseStaff=`
  set local role authenticated;
  set local request.jwt.claim.sub='${sales.actorId}';
  set local request.jwt.claims='{"sub":"${sales.actorId}","role":"authenticated"}';`

type Execute=(statement:string)=>Promise<string>
type Race=(one:string,two:string)=>Promise<[string,string]>
const left='60000000-0000-4000-8000-000000000001',right='60000000-0000-4000-8000-000000000002'
const number=(key:string)=>'SR-'+key.replaceAll('-','')
const where=(key:string)=>`from public.shipment_requests h where h.request_no='${number(key)}'`
const confirm=(key:string)=>`select public.phase1_confirm_shipment(h.id,
  (select jsonb_agg(jsonb_build_array(l.id,l.item_id,l.quantity) order by l.id)
   from public.shipment_request_items l where l.request_id=h.id))->>'success' ${where(key)}`
const ship=`select public.ship_shipment_request_atomic(h.id)->>'success' ${where(right)}`
const balance=`select i.quantity_on_hand,bao_warehouse.reserved(i.id),
  (select count(*) from public.inventory_transactions t where t.item_id=i.id and t.tx_type='outbound')
  from public.inventory_items i where i.client_id='${buyer.clientId}' and i.item_name='Synthetic stock'`
const prepare=`do $stock$
  declare item uuid; customer uuid:='${buyer.clientId}'; body jsonb;
  begin
    if public.is_staff() is not true or auth.uid() is distinct from '${sales.actorId}'::uuid
      then raise exception 'missing synthetic operator'; end if;
    item:=(public.create_inventory_item_atomic(jsonb_build_object('client_id',customer,
      'item_name','Synthetic stock','first_quantity',100,'first_cartons',1,'unit','個'))->>'itemId')::uuid;
    body:=jsonb_build_object('client_id',customer,'destination_name','Synthetic site',
      'items',jsonb_build_array(jsonb_build_object('item_id',item,'quantity',80)));
    perform public.phase1_request_shipment('${left}',body);
    perform public.phase1_request_shipment('${right}',body);
  end $stock$; select count(*) from public.shipment_requests
    where request_no in ('${number(left)}','${number(right)}') and status='requested'`
const refuse=`do $excess$ begin
  ${confirm(right).replace(/^select /,'perform ')};
  raise exception 'overbooked';
  exception when raise_exception then if sqlerrm not like '%在庫が不足%' then raise; end if;
  end $excess$; select 'shortage'`

// Same SQL on the local fixture and on the dedicated real PostgreSQL runner.
// Only the real runner can prove both statements waited for distinct backends.
export async function stockRace(execute:Execute,verify:Execute,race:Race){
  assert.equal(await execute(prepare),'2')
  assert.equal(await verify(balance),'100|0|0')
  assert.deepEqual(await race(confirm(left),refuse),['true','shortage'])
  assert.equal(await verify(balance),'100|80|0')
  assert.equal(await execute(`update public.shipment_requests set status='cancelled'
    where request_no='${number(left)}' and status='confirmed' returning status`),'cancelled')
  assert.equal(await verify(balance),'100|0|0')
  assert.equal(await execute(confirm(right)),'true')
  assert.equal(await verify(balance),'100|80|0')
  assert.deepEqual(await race(ship,ship),['true','true'])
  assert.equal(await verify(balance),'20|0|1')
}
