'use server'

import { createClient as createSupabase } from '@/lib/supabase/server'
import type { SearchHit } from './search-types'

export async function searchAll(query: string): Promise<SearchHit[]> {
  const supabase = await createSupabase()
  const q = (query || '').trim().toLowerCase()
  const escape = (s: string) => s.replace(/[\\%_"*]/g, m => '\\' + m)

  const hits: SearchHit[] = []

  // Deals
  let dealsQ = supabase
    .from('deals')
    .select('id, deal_code, deal_name, client_name_text, last_activity_at')
    .is('archived_at', null)
    .order('last_activity_at', { ascending: false })
    .limit(8)
  if (q) {
    const e = escape(q)
    dealsQ = dealsQ.or(
      `deal_name.ilike."%${e}%",deal_code.ilike."%${e}%",client_name_text.ilike."%${e}%"`
    )
  }
  const { data: deals, error: dealsError } = await dealsQ
  if (dealsError) throw new Error('検索結果を取得できませんでした')
  for (const d of deals || []) {
    hits.push({
      kind: 'deal',
      id: d.id,
      title: d.deal_name || '(案件名未設定)',
      sub: `${d.deal_code} · ${d.client_name_text || ''}`.trim(),
      badge: '案件',
      href: `/deals/${d.id}`,
    })
  }

  // Clients
  let clientsQ = supabase
    .from('clients')
    .select('id, company_name, short_name, industry')
    .order('company_name', { ascending: true })
    .limit(6)
  if (q) {
    const e = escape(q)
    clientsQ = clientsQ.or(
      `company_name.ilike."%${e}%",short_name.ilike."%${e}%",brand_name.ilike."%${e}%"`
    )
  }
  const { data: clients, error: clientsError } = await clientsQ
  if (clientsError) throw new Error('検索結果を取得できませんでした')
  for (const c of clients || []) {
    hits.push({
      kind: 'client',
      id: c.id,
      title: c.short_name || c.company_name,
      sub: c.industry || 'クライアント',
      badge: '取引先',
      href: `/clients/${c.id}`,
    })
  }

  // Factories
  let factoriesQ = supabase
    .from('factories')
    .select('id, factory_name, name_cn, contact_name')
    .order('factory_name', { ascending: true })
    .limit(6)
  if (q) {
    const e = escape(q)
    factoriesQ = factoriesQ.or(
      `factory_name.ilike."%${e}%",name_cn.ilike."%${e}%",contact_name.ilike."%${e}%"`
    )
  }
  const { data: factories, error: factoriesError } = await factoriesQ
  if (factoriesError) throw new Error('検索結果を取得できませんでした')
  for (const f of factories || []) {
    hits.push({
      kind: 'factory',
      id: f.id,
      title: f.factory_name,
      sub: [f.name_cn, f.contact_name].filter(Boolean).join(' · ') || '工場',
      badge: '工場',
      href: `/master?tab=factories&id=${f.id}`,
    })
  }

  return hits
}
