// One fresh, in-memory #9 CRM. These empty prerequisites stand in for the
// surrounding schema only. All lead, evidence and project writes use #9 SQL.
import type { PGlite } from '@electric-sql/pglite'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
import { validateLeadCommand } from '../../src/lib/leads/lead'
import { validateInput, type Evidence, type EvidenceState } from '../../src/lib/leads/evidence'
import type { GrowthDecision, LeadRef, StaffScope } from '../../src/lib/contracts/work'
import { sales } from './standard-cup'
import { account, reviewer } from './growth'

export async function prepareGrowthCrm(db:PGlite) {
  await db.exec(`create role anon; create role authenticated; create schema auth;
    grant usage on schema auth to authenticated;
    create function auth.uid() returns uuid language sql stable as $$select current_setting('test.actor')::uuid$$;
    create table profiles(id uuid primary key,role text,display_name text);
    insert into profiles values ('${sales.actorId}','sales','模擬営業'),('${reviewer.actorId}','admin','模擬審査');
    create function public.is_staff() returns boolean language sql stable security definer set search_path=pg_catalog as $$
      select exists(select from public.profiles where id=auth.uid() and role in ('admin','sales')) $$;
    create table clients(id uuid primary key,company_name text,address text,short_name text,brand_name text,
      contact_name text,contact_role text,email text,phone text,contact_phone text);
    create table client_addresses(id uuid primary key,client_id uuid,label text);
    create table deals(id uuid primary key default gen_random_uuid(),deal_code text unique,deal_name text,client_id uuid,
      client_name_text text,brand_text text,desired_delivery_date date,sales_user_id uuid,master_status text default 'M01',
      simple_status text,visibility text,waiting_on text,last_activity_at timestamptz,archived_at timestamptz,created_at timestamptz default now());
    create table deal_status_history(deal_id uuid,from_status text,to_status text,from_simple_status text,to_simple_status text,changed_by uuid,note text,kind text);
    create table wizard_requests(request_id uuid primary key,user_id uuid,operation text,payload jsonb,result jsonb);
    create table order_agreements(id uuid primary key,deal_id uuid,status text,agreed_at timestamptz,seq integer);
    create table price_offers(deal_id uuid,status text,round integer);
    grant select on profiles,clients,deals,price_offers,order_agreements to authenticated;
    set test.actor='${sales.actorId}';`)
  await db.query('insert into clients(id,company_name,short_name,contact_name,email) values ($1,$2,$3,$4,$5)',
    [account.clientId,account.name,'つばめスタンド','模擬受付','inquiry@example.invalid'])
  for(const name of ['20261122000000_process_redesign_stage1','20261230092000_phase1_leads','20261231090000_phase1_lead_evidence'])
    await db.exec(await readFile(new URL('../../supabase/migrations/'+name+'.sql',import.meta.url),'utf8'))
  await db.exec('set role authenticated')
  return growthCrmCommands(db,'test.actor')
}

// Synthetic sessions only. Reuse the #9 commands on the dedicated PostgreSQL
// backends without recreating the in-memory prerequisite schema there.
export function growthCrmCommands(db:{query<T>(sql:string,args?:unknown[]):Promise<{rows:T[]}>},
  setting:'test.actor'|'request.jwt.claim.sub'){
  async function one<T>(sql:string,args:unknown[]=[]){
    const {rows}=await db.query<T>(sql,args)
    assert.equal(rows.length,1)
    return rows[0]
  }
  const directory=async()=>{
    const rows=await db.query<{clientId:string;name:string;alias:string}>(
      'select id as "clientId",company_name as name,short_name as alias from clients')
    // The registry number belongs to the independent synthetic company record,
    // never to a new column or a number provided by the proposal writer.
    return rows.rows.map(row=>({...row,aliases:[row.alias],
      corporationNumber:row.clientId===account.clientId?account.corporationNumber:null}))
  }
  // Each writer has its own local counter. It cannot detect other writers.
  let version=0
  async function save(command:Record<string,string>,request:string=randomUUID()){
    const input=validateLeadCommand(command)
    const result=(await one<{result:{lead_id:string;version:number;deal_id:string|null}}>(
      'select save_sales_lead_v1($1,$2::jsonb) result',[request,input])).result
    version++
    return result
  }
  async function evidence(leadId:string,clientId:string){
    return (await one<{value:EvidenceState}>('select phase1_lead_evidence($1,$2,null,null) as value',[leadId,clientId])).value
  }
  async function record(ref:LeadRef,revision:number,data:Evidence){
    validateInput({leadId:ref.leadId,clientId:ref.clientId,actorId:sales.actorId,leadVersion:ref.version,revision,data})
    const result=(await one<{value:number}>('select phase1_save_lead_evidence($1,$2,$3,$4,$5,$6,$7) as value',
      [ref.leadId,ref.clientId,sales.actorId,randomUUID(),ref.version,revision,data])).value
    version++
    return result
  }
  async function growth(actor:StaffScope,ref:LeadRef){
    assert.ok([sales.actorId,reviewer.actorId].includes(actor.actorId))
    await db.query('select set_config($1,$2,false)',[setting,actor.actorId])
    try{
      return (await one<{value:GrowthDecision}>('select phase1_lead_growth($1,$2,$3) as value',
        [ref.leadId,ref.clientId,ref.contactId])).value
    } finally { await db.query('select set_config($1,$2,false)',[setting,sales.actorId]) }
  }
  return {one,directory,save,evidence,record,growth,authorizationStamp:()=>String(version)}
}
