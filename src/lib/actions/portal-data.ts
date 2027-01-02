'use server'

// Sprint 13: ポータル向けの限定データ取得 (SECURITY DEFINER RPC ラッパー)。

import { createClient } from '@/lib/supabase/server'

export interface PortalDeal {
  id: string
  document?: import('../portal/document-list').DocumentPointer|null
  jobs?: import('../portal/customer-shipping').CustomerShipment[]
  deal_code: string
  deal_name: string | null
  simple_status: string
  desired_delivery_date: string | null
  last_activity_at: string
}

export async function portalMyDeals(): Promise<PortalDeal[]> {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('portal_my_deals')
  if (error || !Array.isArray(data)) throw new Error('案件の進捗を取得できませんでした')
  return data.map(({id,deal_code,deal_name,simple_status,desired_delivery_date,last_activity_at}) =>
    ({id,deal_code,deal_name,simple_status,desired_delivery_date,last_activity_at}))
}

export interface FactoryRfqEntry {
  invitation_id: string
  rfq_number: string | null
  response_deadline: string | null
  request_message: string | null
  invitation_sent_at: string | null
  responded_at: string | null
  form_token: string | null
  form_status: string | null
  product_count: number
}

export async function portalFactoryRfqs(): Promise<FactoryRfqEntry[]> {
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('portal_factory_rfqs')
  if (error) throw new Error('工場への依頼を取得できませんでした')
  return (data || []) as FactoryRfqEntry[]
}
