'use client'

// Sprint 12: 在庫画面のタブ (スタッフ用)。
// 在庫台帳 / 入庫予定(輸送追跡・検収) / 出荷依頼 / 発送履歴 / 保管料。

import { SectionNavigation, useSectionNavigation } from '@/components/ui/section-navigation'
import { InventoryClient } from './inventory-client'
import { InboundSection, type InboundFocus } from './inbound-section'
import { RequestsSection } from './requests-section'
import { ShippingHistory } from './shipping-history'
import { StorageFeeSection } from './storage-fee'
import type { InventoryItemRow, OutboundHistoryRow } from '@/lib/actions/inventory'
import type { InboundShipmentRow } from '@/lib/actions/inbound'
import type { ShipmentRequestRow } from '@/lib/actions/shipment-requests'

export interface ClientOpt {
  id: string
  email?: string | null
  company_name: string
  short_name: string | null
  storage_rate_config?: Record<string, unknown> | null
}
export interface DealOpt {
  client_id:string|null
  id: string
  deal_code: string
  deal_name: string | null
}

export type InventoryTab = 'stock' | 'inbound' | 'requests' | 'shipping' | 'fees'

interface Props {
  actor:string
  initialTab: InventoryTab
  focus: InboundFocus | null
  items: InventoryItemRow[]
  clients: ClientOpt[]
  deals: DealOpt[]
  shipments: InboundShipmentRow[]
  requests: ShipmentRequestRow[]
  outbound: OutboundHistoryRow[]
}

export function InventoryTabs({
  initialTab,
  actor,
  focus,
  items,
  clients,
  deals,
  shipments,
  requests,
  outbound,
}: Props) {
  const [tab, setTab] = useSectionNavigation<InventoryTab>(['stock', 'inbound', 'requests', 'shipping', 'fees'], initialTab)

  const inTransit = shipments.filter((s) => s.status === 'in_transit').length
  const openReq = requests.filter((r) => r.status === 'requested' || r.status === 'confirmed' || r.status === 'shipped').length

  const TABS: Array<{ id: InventoryTab; label: string; badge?: number }> = [
    { id: 'stock', label: '在庫台帳', badge: items.length },
    { id: 'inbound', label: '入庫予定', badge: inTransit },
    { id: 'requests', label: '出荷依頼', badge: openReq },
    { id: 'shipping', label: '発送履歴' },
    { id: 'fees', label: '保管料' },
  ]

  return (
    <div>
      <header className="pt-4">
        <h1 className="font-display text-[21px] font-extrabold">在庫・入出庫</h1>
        <p className="ux-page-hint">{{
          stock:'取引先と商品を選び、預かっている在庫と出荷できる数量を確認します。',
          inbound:'届いた箱数と商品ごとの数量を照合し、実際に受け入れた分を記録します。',
          requests:'依頼ごとに出荷先と数量を確認し、発送した分を記録します。',
          shipping:'発送日・届け先・追跡番号から、出荷した内容を確認します。',
          fees:'取引先と対象期間を選び、保管料の明細を確認してから請求書を発行します。',
        }[tab]}</p>

      </header>
      <SectionNavigation label="在庫管理の表示" items={TABS} value={tab} onChange={setTab} />
      {tab === 'stock' && <InventoryClient actor={actor} items={items} clients={clients} deals={deals} />}
      {tab === 'inbound' && (
        <InboundSection
          shipments={shipments}
          clients={clients}
          items={items}
          focus={focus}
        />
      )}
      {tab === 'requests' && <RequestsSection requests={requests} mode="staff" />}
      {tab === 'shipping' && <ShippingHistory txs={outbound} />}
      {tab === 'fees' && <StorageFeeSection items={items} clients={clients} />}
    </div>
  )
}
