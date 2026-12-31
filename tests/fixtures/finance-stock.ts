import { readFile } from 'node:fs/promises'
import type { PGlite } from '@electric-sql/pglite'
import type { ClientScope } from '../../src/lib/contracts/work'
import { check, id } from '../../src/lib/finance/check'
import type { forecastReplenishment } from '../../src/lib/finance/warehouse'
import { buyer, order100, sales } from './standard-cup'

type Proposal = ReturnType<typeof forecastReplenishment>

// Same issue remains open through changes in usage and ETA. Acknowledgement
// suppresses the prompt only. It cannot approve a modified order or send it.
export async function recordSuggestion(db:PGlite,actor:ClientScope,projection:Proposal,acknowledge=false) {
  check(actor.role==='client' && id(actor.actorId) && actor.clientId===projection.clientId,'この顧客の補充提案を確認できません')
  return db.transaction(async tx=>{
    const key=[projection.clientId,projection.itemId,projection.locationId]
    await tx.query('insert into finance_exercise.suggestion(client_id,item_id,location_id) values($1,$2,$3) on conflict(client_id,item_id) do nothing',key)
    const {rows:[entry]}=await tx.query<{location_id:string;projection:Proposal|null;acknowledged_by:string|null;same:boolean}>(
      'select *,projection=$3::jsonb as same from finance_exercise.suggestion where client_id=$1 and item_id=$2 for update',
      [projection.clientId,projection.itemId,JSON.stringify(projection)])
    const old=entry.projection
    check(entry.location_id===projection.locationId && (!old ||
      (old.sku===projection.sku && old.specRevision===projection.specRevision &&
       old.packingRevision===projection.packingRevision && old.unit===projection.unit)),
      '補充提案の保管場所と商品・梱包版を確認してください')
    check(!old || (old.revision<projection.revision && old.asOf<=projection.asOf) || entry.same,
      '補充提案の最新版を照合してください')
    check(!acknowledge || (entry.same && projection.action==='propose'),'最新の提案を読み直してください')
    const active=projection.action!=='watch'
    const acknowledged=active ? entry.acknowledged_by ?? (acknowledge?actor.actorId:null) : null
    await tx.query('update finance_exercise.suggestion set projection=$4::jsonb,acknowledged_by=$5 '+
      'where client_id=$1 and item_id=$2 and location_id=$3',[...key,JSON.stringify(projection),acknowledged])
    return {opened:active && (!old || old.action==='watch'),acknowledged:acknowledged!==null,action:projection.action}
  })
}

// Priors required by the existing stock migrations. No production SQL is
// copied or applied beyond this new PGlite database. This is not an RLS test.
export async function loadStock(db:PGlite) {
  const migration=(name:string)=>readFile('supabase/migrations/'+name+'.sql','utf8')
  await db.exec(`
    create role authenticated; create role anon;
    create schema auth; create schema bao_stock; create schema bao_warehouse;
    create function auth.uid() returns uuid language sql as $$ select '${sales.actorId}'::uuid $$;
    create function public.current_app_role() returns text language sql as $$ select 'sales'::text $$;
    create function public.is_staff() returns boolean language sql as $$ select true $$;
    create function public.is_logistics() returns boolean language sql as $$ select false $$;
    create function public.my_client_id() returns uuid language sql as $$ select '${buyer.clientId}'::uuid $$;
    create function update_updated_at_column() returns trigger language plpgsql as $$ begin NEW.updated_at=now();return NEW;end $$;
    create table clients(id uuid primary key);create table deals(id uuid primary key);
    create table deal_products(id uuid primary key);create table profiles(id uuid primary key);
    create table factory_purchase_orders(id uuid primary key,deal_id uuid,status text,snapshot jsonb);
    insert into profiles values('${sales.actorId}');insert into clients values('${buyer.clientId}');
    insert into deals values('${order100.dealId}');
  `)
  const initial=await migration('031_sprint10_waiting_on_and_inventory')
  const index=initial.indexOf('CREATE TABLE IF NOT EXISTS inventory_items (')
  check(index>0,'在庫台帳の定義を確認してください')
  await db.exec(initial.slice(index))
  const [service,invite]=(await migration('035_storage_service')).split('-- アカウント招待の受け取り')
  check(service && invite,'出荷依頼と招待の境界を確認してください')
  await db.exec(service)
  for(const name of ['038_inventory_atomic_workflows','20261231091000_phase1_reservations','20261231092000_phase1_inbound_units'])
    await db.exec(await migration(name))
}
