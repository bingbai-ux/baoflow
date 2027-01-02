'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { readPages } from '@/lib/supabase/read-pages'
import { requireSalesAccess } from './deal-access'
import { readLeadEvents, readLeadList, staffForLeads } from '@/lib/leads/repository'
import {
  normalizedCompany, uuid, validateLeadCommand, type Company, type LeadCommand, type LeadFilters, type Lookup,
} from '@/lib/leads/lead'

async function authorized() {
  const db = await createClient()
  if (await requireSalesAccess(db)) throw Error('営業・管理者のみ利用できます')
  return db
}

export async function fetchLeadList(filters: LeadFilters) {
  const staff = await staffForLeads()
  if (!staff) throw Error('営業・管理者のみ利用できます')
  return readLeadList(staff.db, staff.actor, filters)
}

export async function fetchLeadEvents(id: string, before: number) {
  if (typeof id!=='string' || !uuid.test(id) || !Number.isSafeInteger(before) || before<=0) throw Error('履歴を確認してください')
  return readLeadEvents(await authorized(),id,before)
}

export async function findLeadCompanies(name: string) {
  if (typeof name!=='string' || !name.trim() || name.length>160) throw Error('会社名を確認してください')
  const db = await authorized()
  const [companies, leads] = await Promise.all([
    db.rpc('sales_lead_companies_v1',{p_name:name.trim()}),
    db.from('sales_lead_queue').select('id,title,brand,phase').eq('company_key',normalizedCompany(name))
      .order('updated_at',{ascending:false}).order('id').limit(6),
  ])
  if (companies.error || !Array.isArray(companies.data) || leads.error || !leads.data) throw Error('会社の候補を確認できませんでした')
  return {
    companies: companies.data.slice(0,20) as Company[], companyOverflow: companies.data.length>20,
    similar: leads.data.slice(0,5), more: leads.data.length>5,
  }
}

export async function leadProjectOptions(leadId: string, clientId: string): Promise<Lookup> {
  if (typeof leadId!=='string' || typeof clientId!=='string' || !uuid.test(leadId) || !uuid.test(clientId)) throw Error('取引先を選んでください')
  const db = await authorized()
  const [lead, company] = await Promise.all([
    db.from('sales_leads').select('client_id,company_name').eq('id',leadId).single(),
    db.from('clients').select('company_name').eq('id',clientId).single(),
  ])
  if (lead.error || company.error || !lead.data || !company.data
     || (lead.data.client_id ? lead.data.client_id!==clientId
       : normalizedCompany(lead.data.company_name)!==normalizedCompany(company.data.company_name))) throw Error('商談と取引先の対応を確認してください')
  const [contacts,brands,deals]=await Promise.all([
    readPages<Lookup['contacts'][number]>((from,to)=>db.from('client_contacts').select('id,name',{count:'exact'})
      .eq('client_id',clientId).order('is_primary',{ascending:false}).order('id').range(from,to)),
    readPages<Lookup['brands'][number]>((from,to)=>db.from('brands').select('id,name',{count:'exact'})
      .eq('client_id',clientId).order('name').order('id').range(from,to)),
    readPages<Lookup['deals'][number]>((from,to)=>db.from('sales_lead_options').select('id,deal_code,deal_name',{count:'exact'})
      .eq('client_id',clientId).order('created_at',{ascending:false}).order('id').range(from,to)),
  ])
  if (contacts.error || brands.error || deals.error) throw Error('取引先の候補を読み込めませんでした')
  return {contacts:contacts.rows,brands:brands.rows,deals:deals.rows}
}

export async function recoverLeadRequest(requestId: string) {
  if (typeof requestId!=='string' || !uuid.test(requestId)) throw Error('保存要求を確認してください')
  const staff=await staffForLeads()
  if (!staff) throw Error('営業・管理者のみ利用できます')
  const {data,error}=await staff.db.from('sales_lead_events').select('lead_id,version,deal_id')
    .eq('request_id',requestId).eq('actor_id',staff.actor).maybeSingle()
  if (error) throw Error('保存履歴を照合できませんでした')
  return data as {lead_id:string;version:number;deal_id:string|null}|null
}

const uncertain = '保存結果を確認できません。履歴を確認するか、同じ内容でもう一度お試しください'
type Result = { ok: true; leadId:string; dealId:string|null } | { ok:false; error:string; uncertain:boolean }

export async function saveSalesLead(requestId: string, input: unknown, expectedActor: string): Promise<Result> {
  if (typeof requestId!=='string' || !uuid.test(requestId)) return {ok:false,error:'保存要求を確認してください',uncertain:false}
  let command: LeadCommand
  try {
    command=validateLeadCommand(input)
  } catch (e) {
    return {ok:false,error:e instanceof Error ? e.message : '入力内容を確認してください',uncertain:false}
  }
  const staff=await staffForLeads()
  if (!staff || staff.actor!==expectedActor) return {ok:false,error:'ログインした担当者を確認してください',uncertain:false}
  try {
    const {data,error}=await staff.db.rpc('save_sales_lead_v1',{p_request_id:requestId,p_input:command})
    if (error) {
      const rejected = (message:string): Result=>({ok:false,error:message,uncertain:false})
      if (error.code==='P0001') return rejected(error.message)
      if (error.code==='PGRST202') return rejected('リード管理の準備が整っていません。管理者に連絡してください')
      if (error.code==='42501') return rejected('担当者の権限を確認してください')
      if (error.code==='23505') return rejected('同じ会社・ブランド・相談名または案件の記録があります。リード一覧から確認してください')
      if (/^(22|23)/.test(error.code)) return rejected('対象の登録情報と入力した日付・金額・条件を確認してください')
      return {ok:false,error:uncertain,uncertain:true}
    }
    const expectedVersion=command.action==='open' ? 1 : Number(command.version)+1
    if (!data || typeof data.lead_id!=='string' || !uuid.test(data.lead_id) || data.version!==expectedVersion
      || (command.action!=='open' && data.lead_id!==command.lead_id)
      || (command.deal_id && data.deal_id!==command.deal_id)
      || (command.action==='project' && (typeof data.deal_id!=='string' || !uuid.test(data.deal_id)))) {
      return {ok:false,error:uncertain,uncertain:true}
    }
    revalidatePath('/leads')
    revalidatePath(`/leads/${data.lead_id}`)
    if (command.action==='project') {
      revalidatePath('/')
      revalidatePath('/deals')
      revalidatePath('/clients')
    }
    return {ok:true,leadId:data.lead_id,dealId:data.deal_id}
  } catch {
    return {ok:false,error:uncertain,uncertain:true}
  }
}
