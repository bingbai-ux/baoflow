// Sprint 12: クライアントポータル本実装。
// 自社在庫のリアルタイム閲覧 / 発注 (出荷依頼) / 発注履歴 / 入庫予定 / 発送履歴。
// データは RLS (client_read_own / client_insert_own) で自社分のみに絞られる。

import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { PortalShell } from '@/components/external/portal-shell'
import { ClientPortal } from '@/components/portal/client-portal'
import { listInventory, listOutboundHistory } from '@/lib/actions/inventory'
import { listShipmentRequests } from '@/lib/actions/shipment-requests'
import { listInboundShipments } from '@/lib/actions/inbound'
import { todayInJapan } from '@/lib/process/stages'
import { portalMyDeals } from '@/lib/actions/portal-data'
import { loadCustomerDateSummaries } from '@/lib/handoffs/load'

export default async function PortalHome() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/portal/login')

  const { data: profile, error: profileError } = await supabase
    .from('profiles')
    .select('display_name, email, client_id')
    .eq('id', user.id)
    .single()

  if (profileError) throw new Error('アカウント情報を取得できませんでした')
  const shell = {
    title: 'お客様ページ',
    loginPath: '/portal/login',
    userLabel: profile?.display_name || profile?.email || null,
  }

  if (!profile?.client_id) {
    return (
      <PortalShell {...shell}>
        <div className="bg-white rounded-[16px] border p-8" style={{ borderColor: 'rgba(229,163,46,0.25)' }}>
          <h1 className="font-display text-[18px] font-bold mb-2">アカウントの紐付けが未完了です</h1>
          <p className="text-[13px] leading-relaxed">
            このアカウントはまだ会社に紐付いていません。(bao) の担当者から届いた
            <b>招待リンク</b>を開いて有効化するか、担当者にご連絡ください。
          </p>
        </div>
      </PortalShell>
    )
  }

  const mine = portalMyDeals()
  const [{ data: client, error: clientError }, inv, reqs, inb, out, deals, dates] = await Promise.all([
    supabase.from('clients').select('company_name, short_name').eq('id', profile.client_id).single(),
    listInventory(),
    listShipmentRequests(),
    listInboundShipments(),
    listOutboundHistory(),
    mine,
    mine.then(rows=>loadCustomerDateSummaries(supabase,rows.map(d=>d.id))),
  ])

  if ([clientError, inv.error, reqs.error, inb.error, out.error].some(Boolean)) throw new Error('在庫と依頼を取得できませんでした')

  return (
    <PortalShell {...shell} wide>
      <ClientPortal
        clientName={client?.short_name || client?.company_name || 'お客'}
        items={inv.items}
        requests={reqs.requests}
        today={todayInJapan()}
        inbound={inb.shipments.filter(s => s.client_id === profile.client_id && s.status === 'in_transit')
          .map(({id,deal_id,shipment_no,tracking_number,eta_date,lines}) => ({
            id, deal_id, shipment_no, tracking_number, eta_date,
            lines:lines.map(({item_name,expected_quantity}) => ({item_name,expected_quantity})),
          }))}
        outbound={out.txs}
        deals={deals}
        dates={dates}
      />
    </PortalShell>
  )
}
