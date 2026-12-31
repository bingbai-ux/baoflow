import { readFile } from 'node:fs/promises'
import type { PGlite, Transaction } from '@electric-sql/pglite'
import { isDeepStrictEqual } from 'node:util'
import type { CatalogOffer } from '../../src/lib/contracts/catalog'
import type { ClientScope } from '../../src/lib/contracts/work'
import { amount, check, id } from '../../src/lib/finance/check'
import { estimateUsage, type UsageAuthority } from '../../src/lib/finance/usage'
import type { Balance, Forecast, forecastReplenishment } from '../../src/lib/finance/warehouse'
import { buyer, order100, sales } from './standard-cup'

type UsageProjection=Extract<ReturnType<typeof estimateUsage>,{state:'forecast'}>['projection']
type Proposal=ReturnType<typeof forecastReplenishment>|UsageProjection

type ReadEstimate=()=>{offer:CatalogOffer;balance:Balance;plan:Forecast;authority:UsageAuthority|null;nowMs:number}
type Stopped={source?:UsageProjection['origin']['source'];consentId:string;consentRevision:number;evidenceId:string;revision:number;grantStopped:boolean}
type Entry={location_id:string;projection:Proposal|null;acknowledged_by:string|null;blocked_through:number;withdrawn_origin:Stopped|null}

async function lockSuggestion(tx:Transaction,plan:Forecast|Proposal){
  const key=[plan.clientId,plan.itemId,plan.locationId]
  await tx.query('insert into finance_exercise.suggestion(client_id,item_id,location_id) values($1,$2,$3) '+
    'on conflict(client_id,item_id) do nothing',key)
  const {rows:[entry]}=await tx.query<Entry>('select * from finance_exercise.suggestion '+
    'where client_id=$1 and item_id=$2 for update',key.slice(0,2))
  return {key,entry}
}

// Same issue remains open through changes in usage and ETA. Acknowledgement
// suppresses the prompt only. It cannot approve a modified order or send it.
export async function recordSuggestion(db:PGlite,actor:ClientScope,projection:Proposal,acknowledge=false,readEstimate?:ReadEstimate) {
  actor=structuredClone(actor)
  projection=structuredClone(projection)
  check(actor.role==='client' && id(actor.actorId) && actor.clientId===projection.clientId,'この顧客の補充提案を確認できません')
  return db.transaction(async tx=>{
    const {key,entry}=await lockSuggestion(tx,projection)
    check(amount(projection.revision,1) && projection.revision>entry.blocked_through,
      '利用停止後の古い提案です。許諾を確認して再計算してください')
    const old=entry.projection,same=isDeepStrictEqual(old,projection)
    check(entry.location_id===projection.locationId && (!old ||
      (old.sku===projection.sku && old.specRevision===projection.specRevision &&
       old.packingRevision===projection.packingRevision && old.unit===projection.unit)),
      '補充提案の保管場所と商品・梱包版を確認してください')
    check(!old || (old.revision<projection.revision && old.asOf<=projection.asOf) || same,
      '補充提案の最新版を照合してください')
    check(!acknowledge || (same && projection.action==='propose'),'最新の提案を読み直してください')
    const origin=projection.origin,stop=entry.withdrawn_origin
    if(stop)check(origin && (!stop.source||origin.source===stop.source) &&
      origin.consentId===stop.consentId && origin.evidenceId===stop.evidenceId &&
      origin.revision>stop.revision && origin.consentRevision>=stop.consentRevision+(stop.grantStopped?1:0),
    '利用停止後の申告と許諾を確認してください')
    if(old?.origin)check(origin && origin.consentId===old.origin.consentId &&
      origin.evidenceId===old.origin.evidenceId && origin.source===old.origin.source &&
      origin.revision>=old.origin.revision && origin.consentRevision>=old.origin.consentRevision,
    '使用量の最新版を確認してください')
    if(origin===null){
      // A stand-alone warehouse alert has no order authority. Once linked
      // to a reorder source it must not bypass the consent-aware reader.
      const linked=await tx.query('select 1 from finance_exercise.repeat_source where client_id=$1 and item_id=$2',key.slice(0,2))
      check(!readEstimate && !linked.rows.length,'販売記録と許諾の版を付けて補充提案を再計算してください')
    }else{
      // Recompute with the authoritative reader after locking, not the copy used
      // to calculate the queued estimate. No browser-supplied order is accepted.
      check(readEstimate,'使用量の原本を再取得してください')
      const {offer,balance,plan,authority,nowMs}=readEstimate()
      const latest=estimateUsage(actor,offer,balance,plan,authority?.record??null,authority,nowMs)
      check(latest.state==='forecast' && isDeepStrictEqual(latest.projection,projection),
        '使用量の原本と許諾を照合してください')
    }
    const active=projection.action!=='watch'
    const acknowledged=active ? entry.acknowledged_by ?? (acknowledge?actor.actorId:null) : null
    await tx.query('update finance_exercise.suggestion set projection=$4::jsonb,acknowledged_by=$5 '+
      'where client_id=$1 and item_id=$2 and location_id=$3',[...key,JSON.stringify(projection),acknowledged])
    return {opened:active && (!old || old.action==='watch'),acknowledged:acknowledged!==null,action:projection.action}
  })
}

// A withdrawal removes the cached estimate, preserving the version boundary
// so that a delayed calculation cannot bring back the withdrawn numbers.
// evidenceRevision is the event number read from the declaration history
// (Commerce expected.revision), not the last cached suggestion number.
export async function withdrawEstimate(db:PGlite,actor:ClientScope,plan:Forecast,
  current:UsageAuthority & {evidenceRevision?:number}) {
  check(actor.role==='client' && id(actor.actorId) && actor.actorId===current.actorId &&
    actor.clientId===current.clientId && actor.clientId===plan.clientId && current.purpose==='replenishment' &&
    current.itemId===plan.itemId && current.locationId===plan.locationId && current.consentId===plan.consentId &&
    current.sku===plan.sku && current.specRevision===plan.specRevision &&
    current.packingRevision===plan.packingRevision && current.unit===plan.unit && amount(plan.revision,1) &&
    (current.active===false || current.record===null),'現在の利用停止を照合してください')
  check(id(current.consentId) && id(current.evidenceId) && amount(current.consentRevision,1),
    '現在の利用停止を照合してください')
  const {consentId,evidenceId,consentRevision,evidenceRevision,active,scope,actorId}=current
  check(evidenceRevision===undefined || amount(evidenceRevision,1),'利用停止の申告履歴を確認してください')
  plan=structuredClone(plan)
  await db.transaction(async tx=>{
    const {key,entry}=await lockSuggestion(tx,plan)
    const previous=entry.projection?.origin??entry.withdrawn_origin
    const legacy=entry.projection?.origin===null
    if(legacy){
      // Older direct POS proposals have no source reference. A matching locked
      // planning copy is required before this withdrawal can be attributed.
      const owner=await tx.query(`select 1 from finance_exercise.repeat_source
        where client_id=$1 and item_id=$2 and snapshot#>>'{plan,locationId}'=$3
          and snapshot#>>'{plan,consentId}'=$4 and snapshot#>>'{permission,actorId}'=$5 for update`,
      [...key,consentId,actorId])
      check(scope==='stock-item' && owner.rows.length===1,'旧提案の利用停止と担当を照合してください')
    }
    if(previous?.source)check(scope===(previous.source==='declared-estimate'?'all-sites':'stock-item'),
      '利用停止の対象範囲を確認してください')
    // A revocation or a newer withdrawal event supersedes even a later ETA
    // calculated before the stop. Reject stale events after a fresh share.
    if(active && evidenceRevision!==undefined && previous)
      check(entry.projection?evidenceRevision>previous.revision:evidenceRevision>=previous.revision,
        '利用停止の申告履歴を確認してください')
    const through=active && evidenceRevision===undefined?plan.revision:
      Math.max(plan.revision,entry.blocked_through,entry.projection?.revision??0)
    check(entry.location_id===plan.locationId && entry.blocked_through<=through &&
      (!entry.projection || entry.projection.revision<=through),
    '利用停止と最新の提案を照合してください')
    check(!previous || (previous.consentId===consentId && previous.evidenceId===evidenceId &&
      previous.consentRevision<=consentRevision),'現在の利用停止を照合してください')
    // A revoked permission requires a fresh permission too. A withdrawn
    // declaration alone can be replaced by a new, independently read statement.
    // Without a withdrawal event number, require a fresh permission. A
    // delayed declaration may predate the withdrawal but postdate the cache.
    const stop:Stopped={consentId,evidenceId,consentRevision,source:legacy?'pos':previous?.source,
      revision:Math.max(previous?.revision??0,evidenceRevision??0),
      grantStopped:!active || evidenceRevision===undefined || (entry.withdrawn_origin?.grantStopped===true &&
        entry.withdrawn_origin.consentRevision===consentRevision)}
    await tx.query('update finance_exercise.suggestion set projection=null,acknowledged_by=null,'+
      'blocked_through=$4,withdrawn_origin=$5::jsonb where client_id=$1 and item_id=$2 and location_id=$3',
    [...key,through,JSON.stringify(stop)])
    // Invalidate only this grant's derived planning copy. Leave the order,
    // warehouse movements, approved decision and draft untouched.
    await tx.query(`update finance_exercise.repeat_source
      set snapshot=jsonb_set(jsonb_set(snapshot,'{plan,history}','[]'),'{plan,consentActive}','false')
      where client_id=$1 and item_id=$2 and snapshot#>>'{plan,locationId}'=$3
        and snapshot#>>'{plan,consentId}'=$4`,[...key,consentId])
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
