import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { listClients } from '@/lib/actions/clients'
import { readPages } from '@/lib/supabase/read-pages'
import { approvedAmount } from '@/lib/deals/case-workspace'
import {
  listFactories,
  getFactory,
  getFactoryRollup,
} from '@/lib/actions/factories'
import { listStaff, getStaff, getStaffRollup } from '@/lib/actions/staff'
import { listLogisticsPartners } from '@/lib/actions/logistics-partners'
import { ClientProfile } from '@/components/process/client-profile'
import { MasterTabs } from '@/components/master/master-tabs'

interface Props {
  searchParams: Promise<{ tab?: string; id?: string }>
}

export default async function MasterPage({ searchParams }: Props) {
  const params = await searchParams
  const tab: 'clients' | 'factories' | 'staff' | 'logistics' =
    params.tab === 'factories'
      ? 'factories'
      : params.tab === 'staff'
        ? 'staff'
        : params.tab === 'logistics'
          ? 'logistics'
          : 'clients'

  // 既存ブックマークを保ち、詳細には他のマスターの一覧を取得しない。
  if (tab === 'clients' && params.id) return <ClientProfile id={params.id} fromMaster />

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  // 一覧に表示する集計だけを、同じ閲覧権限のまま取得する。
  const [clients, factories, staff, partners, companyStats, staffStats, factoryStats] = await Promise.all([
    listClients(),
    listFactories(),
    listStaff(),
    listLogisticsPartners(),
    tab === 'clients' ? readPages((from,to) => supabase.from('deals')
      .select('id,client_id,simple_status,deal_quotes(status,total_billing_tax_jpy)',{count:'exact'})
      .order('id').range(from,to)) : null,
    tab === 'staff' ? readPages((from,to) => supabase.from('deals')
      .select('id,sales_user_id,simple_status',{count:'exact'}).order('id').range(from,to)) : null,
    tab === 'factories' ? readPages((from,to) => supabase.from('deal_quotes')
      .select('id,factory_id',{count:'exact'}).not('factory_id','is',null).order('id').range(from,to)) : null,
  ])
  if (companyStats?.error || staffStats?.error || factoryStats?.error) {
    throw new Error('案件・見積の集計を取得できませんでした')
  }
  const totals = new Map<string,{approved_total_jpy:number; missing_amounts:number; in_progress_count:number}>()
  for (const d of companyStats?.rows || []) {
    if (!d.client_id) continue
    const record = totals.get(d.client_id) ?? {approved_total_jpy:0, missing_amounts:0, in_progress_count:0}
    const amount = approvedAmount(d.deal_quotes)
    record.approved_total_jpy += amount.total
    record.missing_amounts += amount.missing
    if (d.simple_status !== 'delivered') record.in_progress_count++
    totals.set(d.client_id,record)
  }
  const clientsWithTotal = clients.map(c => ({
    ...c, ...(totals.get(c.id) ?? {approved_total_jpy:0, missing_amounts:0, in_progress_count:0}),
  }))
  const inProgressByStaff = new Map<string,number>()
  for (const d of staffStats?.rows || []) {
    if (d.sales_user_id && d.simple_status !== 'delivered') {
      inProgressByStaff.set(d.sales_user_id, (inProgressByStaff.get(d.sales_user_id) || 0) + 1)
    }
  }
  const quoteCountByFactory = new Map<string,number>()
  for (const q of factoryStats?.rows || []) {
    if (q.factory_id) quoteCountByFactory.set(q.factory_id, (quoteCountByFactory.get(q.factory_id) || 0) + 1)
  }
  const factoriesWithStats = factories.map((f) => ({
    ...f,
    quote_count: quoteCountByFactory.get(f.id) || 0,
  }))

  const staffWithStats = staff.map((s) => ({
    ...s,
    in_progress_count: inProgressByStaff.get(s.id) || 0,
  }))

  // Selected detail
  let selectedFactory = null
  let selectedStaff = null
  if (params.id) {
    if (tab === 'factories') {
      const f = await getFactory(params.id)
      if (f) {
        const rollup = await getFactoryRollup(params.id)
        selectedFactory = { factory: f, rollup }
      }
    } else if (tab === 'staff') {
      const s = await getStaff(params.id)
      if (s) {
        const rollup = await getStaffRollup(params.id)
        selectedStaff = { staff: s, rollup }
      }
    }
  }
  const selectedPartner =
    tab === 'logistics' && params.id ? partners.find((p) => p.id === params.id) || null : null

  return (
    <>
      <div className="py-[18px]">
        <h1 className="font-display text-[22px] font-semibold text-[#351E28] tracking-tight">{tab === 'factories' ? '工場' : tab === 'staff' ? 'スタッフ' : tab === 'logistics' ? '配送業者' : '取引先の管理'}</h1>
        <p className="text-[11px] text-[#84787D] font-body mt-1">{tab === 'clients' ? '取引先を選ぶと、担当者・請求先・案件の確認とログイン招待ができます。' : tab === 'staff' ? '担当者を選び、担当案件と権限を確認します。' : tab === 'factories' ? '工場を選び、連絡先や見積の履歴を確認します。' : '配送業者や倉庫を選び、連絡先と担当範囲を確認します。'}</p>
      </div>

      <MasterTabs
        tab={tab}
        clients={clientsWithTotal}
        factories={factoriesWithStats}
        staff={staffWithStats}
        partners={partners}
        selectedFactory={selectedFactory}
        selectedStaff={selectedStaff}
        selectedPartner={selectedPartner}
      />
    </>
  )
}
