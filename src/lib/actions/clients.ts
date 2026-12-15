'use server'

import { createClient as createSupabase } from '@/lib/supabase/server'
import { revalidatePath } from 'next/cache'
import { readPages } from '@/lib/supabase/read-pages'
import { requireSalesAccess } from './deal-access'
import type { Client } from '@/lib/types'
import type { ClientRollup } from './master-types'

export interface ClientInput {
  company_name: string
  short_name?: string | null
  brand_name?: string | null
  contact_name?: string | null
  industry?: string | null
  phone?: string | null
  contact_phone?: string | null
  email?: string | null
  address?: string | null
  default_delivery_address?: string | null
  billing_to?: string | null
  tax_id?: string | null
  payment_terms?: string | null
  tax_rate?: number | null
  since?: string | null
  notes?: string | null
}

function parseFormData(input: ClientInput | FormData): ClientInput {
  if (!(input instanceof FormData)) return input
  const text = (key: string): string | null => {
    const v = (input.get(key) as string)?.trim()
    return v ? v : null
  }
  const num = (key: string): number | null => {
    const v = input.get(key) as string | null
    if (!v) return null
    const n = Number(v)
    return Number.isFinite(n) ? n : null
  }
  return {
    company_name: text('company_name') || '',
    short_name: text('short_name'),
    brand_name: text('brand_name'),
    contact_name: text('contact_name'),
    industry: text('industry'),
    phone: text('phone'),
    contact_phone: text('contact_phone'),
    email: text('email'),
    address: text('address'),
    default_delivery_address: text('default_delivery_address'),
    billing_to: text('billing_to'),
    tax_id: text('tax_id'),
    payment_terms: text('payment_terms'),
    tax_rate: num('tax_rate'),
    since: text('since'),
    notes: text('notes'),
  }
}

export async function listClients(): Promise<Client[]> {
  const supabase = await createSupabase()
  const { rows, error } = await readPages<Client>((from,to) => supabase.from('clients')
    .select('*',{count:'exact'}).order('company_name').order('id').range(from,to).returns<Client[]>())
  if (error) throw new Error('クライアント一覧を取得できませんでした')
  return rows
}

export async function getClient(id: string): Promise<Client | null> {
  const supabase = await createSupabase()
  const { data } = await supabase.from('clients').select('*').eq('id', id).single()
  return (data as Client) || null
}

export async function createClientRecord(
  input: ClientInput | FormData
): Promise<{ data: Client | null; error: string | null }> {
  const supabase = await createSupabase()
  const data = parseFormData(input)
  if (!data.company_name?.trim()) return { data: null, error: '会社名は必須です' }

  const { data: row, error } = await supabase.from('clients').insert(data).select().single()
  if (error) return { data: null, error: error.message }
  revalidatePath('/clients')
  revalidatePath('/master')
  revalidatePath('/deals')
  return { data: row as Client, error: null }
}

export async function updateClientRecord(
  id: string,
  input: ClientInput | FormData,
  section?: 'company' | 'billing',
): Promise<{ data: Client | null; error: string | null }> {
  const supabase = await createSupabase()
  const denied = await requireSalesAccess(supabase)
  if (denied) return { data:null, error:denied }
  if (section !== undefined && section !== 'company' && section !== 'billing') {
    return { data:null, error:'編集箇所が不明です。取引先を開き直してください。' }
  }
  const data = parseFormData(input)
  if (section && !(input instanceof FormData)) return { data:null,error:'編集内容を確認してください。' }
  const includes = (key:string) => input instanceof FormData && input.has(key)
  if ((!section || (section === 'company' && includes('company_name'))) && !data.company_name?.trim()) {
    return { data: null, error: '会社名は必須です' }
  }
  if (section === 'billing' && input instanceof FormData && input.get('tax_rate') && data.tax_rate == null) {
    return { data:null,error:'税率には数値を入力してください。' }
  }

  // 旧フォームは全項目。新フォームは開いたセクションのうち変更したキーだけを保存する。
  const { billing_to, tax_id, payment_terms, tax_rate, ...company } = data
  const fields = section === 'billing' ? { billing_to, tax_id, payment_terms, tax_rate } : company
  const patch = section ? Object.fromEntries(Object.entries(fields).filter(([key]) => includes(key))) : data
  if (!Object.keys(patch).length) return { data:null,error:'変更する項目を選んでください。' }
  const { data: row, error } = await supabase
    .from('clients')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single()
  if (error) return { data: null, error: error.message }
  revalidatePath(`/clients/${id}`)
  revalidatePath('/deals/new')
  revalidatePath('/clients')
  revalidatePath('/master')
  revalidatePath('/deals')
  return { data: row as Client, error: null }
}

export async function deleteClientRecord(
  id: string
): Promise<{ success: boolean; error?: string }> {
  const supabase = await createSupabase()
  const denied = await requireSalesAccess(supabase)
  if (denied) return {success:false,error:denied}
  const { count, error: countError } = await supabase
    .from('deals')
    .select('id', { count: 'exact', head: true })
    .eq('client_id', id)
  if (countError || count == null) return { success:false, error:'案件数を確認できないため削除できません' }
  if (count > 0) {
    return { success: false, error: `案件 ${count} 件が参照中のため削除できません` }
  }
  const { error } = await supabase.from('clients').delete().eq('id', id)
  if (error) return { success: false, error: error.message }
  revalidatePath('/clients')
  revalidatePath('/master')
  return { success: true }
}

export async function getClientRollup(clientId: string): Promise<ClientRollup> {
  const supabase = await createSupabase()
  const { data: deals } = await supabase
    .from('deals')
    .select('id, deal_code, deal_name, simple_status, last_activity_at')
    .eq('client_id', clientId)
    .order('last_activity_at', { ascending: false })

  const dealList = deals || []
  const dealIds = dealList.map((d) => d.id)

  let approvedByDeal = new Map<string, number>()
  let approvedTotalAll = 0
  if (dealIds.length > 0) {
    const { data: quotes } = await supabase
      .from('deal_quotes')
      .select('deal_id, total_billing_tax_jpy, status')
      .in('deal_id', dealIds)
      .eq('status', 'approved')
    for (const q of quotes || []) {
      const v = Number(q.total_billing_tax_jpy) || 0
      approvedByDeal.set(q.deal_id, (approvedByDeal.get(q.deal_id) || 0) + v)
      approvedTotalAll += v
    }
  }

  const recent = dealList.slice(0, 10).map((d) => ({
    id: d.id,
    deal_code: d.deal_code,
    deal_name: d.deal_name,
    simple_status: d.simple_status,
    last_activity_at: d.last_activity_at,
    approved_total_jpy: approvedByDeal.get(d.id) || 0,
  }))

  return {
    client_id: clientId,
    deal_count: dealList.length,
    in_progress_count: dealList.filter((d) => d.simple_status !== 'delivered').length,
    approved_total_jpy: approvedTotalAll,
    recent_deals: recent,
  }
}
