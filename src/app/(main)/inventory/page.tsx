import { readPages } from '@/lib/supabase/read-pages'
import { createClient } from '@/lib/supabase/server'
import { notFound, redirect } from 'next/navigation'
import { listInventory, listOutboundHistory } from '@/lib/actions/inventory'
import { listInboundShipments } from '@/lib/actions/inbound'
import { listShipmentRequests } from '@/lib/actions/shipment-requests'
import { InventoryTabs, type InventoryTab, type ClientOpt as ClientOption, type DealOpt as DealOption } from '@/components/inventory/inventory-tabs'

// Sprint 12: 在庫保管サービス (スタッフ)。
// 在庫台帳 / 入庫予定(輸送追跡・検収) / 出荷依頼 / 発送履歴 / 保管料。

interface Props {
  searchParams: Promise<{ tab?: string; deal?: string; forDeal?: string }>
}

export default async function InventoryPage({ searchParams }: Props) {
  const params = await searchParams
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const dealId = params.forDeal || params.deal
  if (dealId && !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(dealId)) notFound()
  const [stock, { rows: clients, error: clientsError }, { rows: deals, error: dealsError }, inb, reqs, out, focus, freight] = await Promise.all([
    listInventory(),
    readPages<ClientOption>((from,to)=>supabase.from('clients')
      .select('id,company_name,short_name,email,storage_rate_config',{count:'exact'})
      .order('company_name').order('id').range(from,to).returns<ClientOption[]>()),
    readPages<DealOption>((from,to)=>supabase.from('deals')
      .select('id,deal_code,deal_name,client_id',{count:'exact'})
      .is('archived_at',null).order('last_activity_at',{ascending:false}).order('id').range(from,to).returns<DealOption[]>()),
    listInboundShipments(dealId),
    listShipmentRequests(),
    listOutboundHistory(),
    dealId ? supabase.from('deals').select('id,deal_code,deal_name,client_id,archived_at,factory_purchase_orders(status)').eq('id',dealId).maybeSingle() : null,
    dealId ? supabase.from('deal_shipments').select('carrier,tracking_number,shipped_on').eq('deal_id',dealId).maybeSingle() : null,
  ])

  if ([stock.error, clientsError, dealsError, inb.error, reqs.error, out.error, focus?.error, freight?.error].some(Boolean)) throw new Error('在庫と入出庫の情報を読み込めませんでした')
  if (dealId && !focus?.data) notFound()
  const { items } = stock

  const valid: InventoryTab[] = ['stock', 'inbound', 'requests', 'shipping', 'fees']
  const initialTab = valid.includes(params.tab as InventoryTab)
    ? (params.tab as InventoryTab)
    : 'stock'

  return (
    <InventoryTabs actor={user.id}
      initialTab={initialTab}
      key={dealId || 'all'}
      focus={focus?.data ? { ...focus.data,
        carrier: freight?.data?.carrier, tracking_number: freight?.data?.tracking_number,
        shipped_on: freight?.data?.shipped_on, ordered: focus.data.factory_purchase_orders.some((order:{status:string}) => order.status === 'ordered'), openForm: !!params.deal && !params.forDeal } : null}
      items={items}
      clients={clients || []}
      deals={deals || []}
      shipments={inb.shipments}
      requests={reqs.requests}
      outbound={out.txs}
    />
  )
}
