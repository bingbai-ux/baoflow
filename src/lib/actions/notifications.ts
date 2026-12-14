'use server'

import { createClient as createSupabase } from '@/lib/supabase/server'
import { loadCases } from '@/lib/process/cases'
import { daysLeft, stageLabel, todayInJapan } from '@/lib/process/stages'
import type { NotifItem } from './notifications-types'

const URGENT_DAYS = 14
const STALE_DAYS = 5

export async function listNotifications(): Promise<NotifItem[]> {
  const supabase = await createSupabase()
  const today = new Date()

  const currentDate = todayInJapan()
  const deals = await loadCases(supabase)
  const items: NotifItem[] = []
  const {data:{user}}=await supabase.auth.getUser()
  const profile=user?await supabase.from('profiles').select('role').eq('id',user.id).maybeSingle():null
  if(profile?.data&&['sales','admin'].includes(profile.data.role)){
    const {data:reports,error}=await supabase.from('client_payment_reports').select('id,packet_id,amount_jpy,paid_on').eq('status','pending').order('created_at').limit(10)
    if(error)throw new Error('入金申告通知を確認できません。再試行してください')
    const ids=(reports||[]).map(r=>r.packet_id),packets=ids.length?await supabase.from('client_document_packets').select('id,deal_id,status').in('id',ids):{data:[],error:null}
    if(packets.error)throw new Error('入金申告の対象を確認できません')
    for(const r of reports||[]){const p=packets.data?.find(p=>p.id===r.packet_id&&p.status==='active');if(p)items.push({id:`client-payment-${r.id}`,kind:'paid',icon:'入',title:'入金申告・BAO実着金確認待ち',body:`${r.paid_on} · 申告額 ¥${Number(r.amount_jpy).toLocaleString('ja-JP')} — 銀行明細を確認してください`,when:'確認待ち',dealId:p.deal_id,href:`/deals/${p.deal_id}/settlement`})}
  }

  // 再設計 工程3: 自分あてのお知らせ（顧客が商品内容を確認した、など）。直近14日分。
  if (user) {
    const since = new Date(today.getTime() - 14 * 86400000).toISOString()
    const { data: notes, error: notesError } = await supabase.from('notifications').select('id, deal_id, content, created_at')
      .eq('user_id', user.id).eq('type', 'dashboard').eq('status', 'pending').gte('created_at', since).order('created_at', { ascending: false }).limit(10)
    if (notesError) throw new Error('お知らせを確認できません。再試行してください')
    for (const n of notes || []) items.push({ id: `note-${n.id}`, kind: 'mention', icon: '確', title: '案件のお知らせ', body: n.content || '', when: relativeTime(new Date(n.created_at)), dealId: n.deal_id, href: n.deal_id ? `/deals/${n.deal_id}` : null })
  }

  for (const d of deals) {
    if (d.complete) continue
    // Urgent: delivery within 14 days
    if (d.desired_delivery_date) {
      const dueDays = daysLeft(d.desired_delivery_date, currentDate).days
      if (dueDays != null && dueDays <= URGENT_DAYS) {
        items.push({
          id: `urgent-${d.id}`,
          kind: 'urgent',
          icon: '⚠',
          title: `${d.deal_code} ${daysLeft(d.desired_delivery_date,currentDate).text}`,
          body: `${d.deal_name || '案件'} — ${formatJpDate(d.desired_delivery_date)}納品予定`,
          when: relativeTime(today),
          dealId: d.id,
        })
      }
    }
    // Stale: no update in 5+ days
    if (d.last_activity_at) {
      const stale = Math.floor((today.getTime() - Date.parse(d.last_activity_at)) / 86400000)
      if (stale >= STALE_DAYS) {
        items.push({
          id: `stale-${d.id}`,
          kind: 'stale',
          icon: '●',
          title: `${d.deal_code} 状態が停滞`,
          body: `${stageLabel(d.stage)}のまま${stale}日経過 — 確認を`,
          when: `${stale}日前`,
          dealId: d.id,
        })
      }
    }
  }

  // Sprint 13: 在庫サービスの通知 (未処理の出荷依頼 / 到着予定を過ぎた輸送中の入庫予定)
  const [{ data: reqs, error: reqError }, { data: inbound, error: inboundError }] = await Promise.all([
    supabase
      .from('shipment_requests')
      .select('id, request_no, destination_name, created_at, client:clients(company_name, short_name)')
      .eq('status', 'requested')
      .order('created_at', { ascending: false })
      .limit(10),
    supabase
      .from('inbound_shipments')
      .select('id, shipment_no, eta_date, tracking_number, client:clients(company_name, short_name)')
      .eq('status', 'in_transit')
      .not('eta_date', 'is', null)
      .lte('eta_date', currentDate)
      .limit(10),
  ])
  if (reqError || inboundError) throw new Error('在庫の通知を確認できません')
  for (const r of reqs || []) {
    const c = Array.isArray(r.client) ? r.client[0] : r.client
    items.push({
      id: `req-${r.id}`,
      kind: 'inventory',
      icon: '出',
      title: `出荷依頼 ${r.request_no}`,
      body: `${c?.short_name || c?.company_name || ''} → ${r.destination_name || ''} — 確認して出荷してください`,
      when: relativeTime(today),
      href: '/inventory?tab=requests',
    })
  }
  for (const s of inbound || []) {
    const c = Array.isArray(s.client) ? s.client[0] : s.client
    items.push({
      id: `inb-${s.id}`,
      kind: 'inventory',
      icon: '入',
      title: `入庫予定 ${s.shipment_no} 到着予定日を経過`,
      body: `${c?.short_name || c?.company_name || ''} — 着荷していれば検収して入庫してください`,
      when: relativeTime(today),
      href: '/inventory?tab=inbound',
    })
  }

  // Sort: urgent first, then stale
  items.sort((a, b) => {
    if (a.kind === 'urgent' && b.kind !== 'urgent') return -1
    if (b.kind === 'urgent' && a.kind !== 'urgent') return 1
    return 0
  })

  return items.slice(0, 20)
}

function formatJpDate(s: string): string {
  const d = new Date(s)
  return `${d.getMonth() + 1}/${d.getDate()}`
}

function relativeTime(time: Date): string {
  const minutes = Math.floor((Date.now() - time.getTime()) / 60000)
  if (minutes < 1) return '今'
  if (minutes < 60) return minutes + '分前'
  if (minutes < 1440) return Math.floor(minutes / 60) + '時間前'
  return Math.floor(minutes / 1440) + '日前'
}
