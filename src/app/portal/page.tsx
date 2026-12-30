import { customerWorkspace } from '@/lib/portal/customer-workspace'
// Sprint 12: クライアントポータル本実装。
// 自社在庫のリアルタイム閲覧 / 発注 (出荷依頼) / 発注履歴 / 入庫予定 / 発送履歴。
// データは RLS (client_read_own / client_insert_own) で自社分のみに絞られる。

import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { PortalShell } from '@/components/external/portal-shell'
import { ClientPortal } from '@/components/portal/client-portal'
import { todayInJapan } from '@/lib/process/stages'
import { loadCustomerDateSummaries } from '@/lib/handoffs/load'

export default async function PortalHome() {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/portal/login')

  const {userLabel,company,deals,items,inbound,requests,outbound}=await customerWorkspace(supabase,user.id)
  const shell = {
    title: 'お客様ページ',
    loginPath: '/portal/login',
    userLabel,
  }

  if (!company) {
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

  const dates=await loadCustomerDateSummaries(supabase,deals.map(d=>d.id))
  return (
    <PortalShell {...shell} wide>
      <ClientPortal clientName={company} items={items} requests={requests} today={todayInJapan()}
        inbound={inbound} outbound={outbound} deals={deals} dates={dates}/>
    </PortalShell>
  )
}
