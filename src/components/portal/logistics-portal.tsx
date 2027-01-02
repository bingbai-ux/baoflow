'use client'

// Sprint 12: ロジ会社(倉庫)ポータル。
// 入庫予定の追跡・検収入庫 / 任意のクライアントを選んだ手動入庫 / 出荷依頼の出荷処理 / 発送履歴。

import { useState } from 'react'
import { SectionNavigation, useSectionNavigation } from '@/components/ui/section-navigation'
import { InboundSection } from '@/components/inventory/inbound-section'
import { RequestsSection } from '@/components/inventory/requests-section'
import { ShippingHistory } from '@/components/inventory/shipping-history'
import { useStockEntry } from '@/components/inventory/stock-entry'
import { todayInJapan } from '@/lib/process/stages'
import { stockVersion } from '@/lib/warehouse/stock-ledger'
import type { InventoryItemRow, OutboundHistoryRow } from '@/lib/actions/inventory'
import type { InboundShipmentRow } from '@/lib/actions/inbound'
import type { ShipmentRequestRow } from '@/lib/actions/shipment-requests'
import { useUi } from '@/components/ui/ui-store'
import {SearchField,matchesSearch} from '@/components/ui/search-field'

interface ClientOpt {
  id: string
  company_name: string
  short_name: string | null
}

interface Props {
  actor:string
  shipments: InboundShipmentRow[]
  requests: ShipmentRequestRow[]
  items: InventoryItemRow[]
  clients: ClientOpt[]
  outbound: OutboundHistoryRow[]
}

type Tab = 'inbound' | 'manual' | 'requests' | 'shipping' | 'stock'

const inputCls =
  'bg-[#EFEFEA] rounded-[12px] px-3 py-2 text-[12.5px] font-body text-[#351E28] border border-transparent outline-none focus:border-[#B03616] w-full'

export function LogisticsPortal({ actor, shipments, requests, items, clients, outbound }: Props) {
  const inTransit = shipments.filter((s) => s.status === 'in_transit').length
  const readyReq = requests.filter(r => r.status === 'confirmed').length
  const waitingReq = requests.filter(r => r.status === 'requested').length
  const onRoad = requests.filter(r => r.status === 'shipped').length
  // 入口だけで選ぶ。最後の1件を出荷しても処理結果が消えないようにする。
  const [initial] = useState<Tab>(!inTransit && (readyReq || onRoad) ? 'requests' : 'inbound')
  const [tab, setTab] = useSectionNavigation<Tab>(['inbound', 'manual', 'requests', 'shipping', 'stock'], initial)

  const TABS: Array<{ id: Tab; label: string }> = [
    { id: 'inbound', label: `入庫予定 (${inTransit})` },
    { id: 'manual', label: '手動入庫' },
    { id: 'requests', label: `出荷依頼 (${readyReq + waitingReq + onRoad})` },
    { id: 'shipping', label: '発送履歴' },
    { id: 'stock', label: `在庫一覧 (${items.length})` },
  ]

  return (
    <div className="space-y-4">
      <header className="warehouse-head">
        <h1 className="font-display text-[20px] font-bold">倉庫の入出庫</h1>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px]">
          {readyReq>0 && tab!=='requests' && <button type="button" onClick={() => setTab('requests')} className="min-h-[44px] rounded-full bg-[#E9F056] text-[#666C14] font-bold px-4">承認済み {readyReq}件の出荷を記録</button>}
          {onRoad > 0 && <span className="text-[#84787D]">出荷済み・到着確認待ち {onRoad}件</span>}
          {waitingReq > 0 && <span className="text-[#84787D]">営業の承認待ち {waitingReq}件</span>}
        </div>
      </header>
      <SectionNavigation label="倉庫の表示" items={TABS} value={tab} onChange={setTab} />

      {tab === 'inbound' && (
        <InboundSection shipments={shipments} clients={clients} items={items} />
      )}
      {tab === 'manual' && <ManualInbound actor={actor} clients={clients} items={items} />}
      {tab === 'requests' && <RequestsSection requests={requests} mode="logistics" />}
      {tab === 'shipping' && <ShippingHistory txs={outbound} />}
      {tab === 'stock' && <StockList items={items} clients={clients} />}
    </div>
  )
}

/** 入庫予定を経由しない直接入庫: クライアント → 既存商品 or 新規商品 → 数量 */
function ManualInbound({ actor, clients, items }: { actor:string; clients: ClientOpt[]; items: InventoryItemRow[] }) {
  const { toast } = useUi()
  const [date,setDate]=useState(todayInJapan)
  const [unit,setUnit]=useState('個')
  const [seen,setSeen]=useState<ReturnType<typeof stockVersion>|null>(null)
  const [clientId, setClientId] = useState('')
  const [itemId, setItemId] = useState('')
  const [newName, setNewName] = useState('')
  const [qty, setQty] = useState('')
  const [cartons, setCartons] = useState('')
  const [note, setNote] = useState('')

  const clientItems = items.filter((i) => i.client_id === clientId)

  const selected=clientItems.find(i=>i.id===itemId)
  function resetEntry(){
    setItemId('')
    setSeen(null)
    setNewName('')
    setQty('')
    setCartons('')
    setNote('')
    setDate(todayInJapan())
    setUnit('個')
  }
  const {pending,locked,feedback,submit:save}=useStockEntry(actor,'warehouse',resetEntry)
  function canChangeTarget(){
    const edited=qty||cartons||note||newName||unit!=='個'||date!==todayInJapan()
    return !edited||window.confirm('入庫先を変更すると、入力中の商品名・数量・メモなどを破棄します。変更しますか？')
  }
  const submit=()=>{
    if(!clientId)return toast('クライアントを選んでください','warn')
    if(itemId){
      if(!selected||!seen||seen.client!==clientId||seen.id!==itemId)return toast('対象の商品をもう一度選択してください','warn')
      void save({kind:'movement',seen,input:{
        item_id:itemId,tx_type:'inbound',quantity:Number(qty),note:note||'手動入庫',occurred_on:date,
        cartons_delta:cartons?Number(cartons):null,
      }})
    }else{
      void save({kind:'new',input:{
        client_id:clientId,item_name:newName,unit:unit.trim(),first_quantity:Number(qty),first_arrived_at:date,
        first_cartons:cartons?Number(cartons):null,note:note||null,
      }})
    }
  }

  return (
    <div className="bg-white rounded-[16px] border border-[#E2E1DA] p-5 space-y-3 max-w-xl">
      <p className="text-[13px] font-display font-bold">クライアントを選んで直接入庫する</p>
      {feedback}
      <fieldset disabled={locked} className="min-w-0 space-y-3">
      <label className="block text-[11px] text-[#84787D]">
        クライアント <span className="text-[#B03616]">*</span>
        <select
          value={clientId}
          onChange={(e) => {
            if(!canChangeTarget())return
            setClientId(e.target.value)
            resetEntry()
          }}
          className={inputCls}
        >
          <option value="">— 選択 —</option>
          {clients.map((c) => (
            <option key={c.id} value={c.id}>
              {c.short_name || c.company_name}
            </option>
          ))}
        </select>
      </label>
      <label className="block text-[11px] text-[#84787D]">
        商品(登録済みから選ぶ / 新規)
        {!clientId&&<span className="block text-[11px] mb-1">先にクライアントを選択してください。</span>}
        <select value={itemId} onChange={e=>{
          if(!canChangeTarget())return
          const value=e.currentTarget.value
          const item=clientItems.find(i=>i.id===value)
          resetEntry()
          setSeen(item?stockVersion(item):null)
          setItemId(value)
        }} className={inputCls} disabled={!clientId}>
          <option value="">新規商品(下に名前を入力)</option>
          {clientItems.map((i) => (
            <option key={i.id} value={i.id}>
              {i.item_name}{i.item_code?' · '+i.item_code:''}
            </option>
          ))}
        </select>
      </label>
      {itemId&&seen&&<p className="text-[13px] text-[var(--ink)]" role="status">
        現在庫　{seen.quantity.toLocaleString('ja-JP')}{seen.unit}
        {qty&&Number.isSafeInteger(Number(qty))&&Number(qty)>0&&
          <> → 入庫後　{(seen.quantity+Number(qty)).toLocaleString('ja-JP')}{seen.unit}</>}
      </p>}
      <fieldset disabled={!clientId} className="min-w-0 space-y-3">
      {!itemId && (
        <div className="grid grid-cols-[minmax(0,1fr)_5rem] gap-3">
        <label className="block text-[12px] text-[var(--muted)]">
          新規商品名
          <input value={newName} onChange={(e) => setNewName(e.target.value)} className={inputCls} placeholder="例: PETカップ1000入" />
        </label>
        <label className="text-[12px]">単位<input className={inputCls} value={unit} onChange={e=>setUnit(e.currentTarget.value)}/></label>
        </div>
      )}
      <label className="block text-[12px]">入庫日（日本時間）
        <input className={inputCls} type="date" value={date} onChange={e=>setDate(e.currentTarget.value)}/>
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label className="block text-[11px] text-[#84787D]">
          入庫数量（{itemId?seen?.unit:unit}） <span className="text-[#B03616]">*</span>
          <input type="number" min={1} value={qty} onChange={(e) => setQty(e.target.value)} className={`${inputCls} fc-num text-right`} placeholder="0" />
        </label>
        <label className="block text-[11px] text-[#84787D]">
          カートン数
          <input type="number" min={0} value={cartons} onChange={(e) => setCartons(e.target.value)} className={`${inputCls} fc-num text-right`} placeholder="任意" />
        </label>
      </div>
      <label className="block text-[11px] text-[#84787D]">
        メモ
        <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="任意" />
      </label>
      <button
        type="button"
        onClick={submit}
        disabled={locked||!date||!clientId||!qty||(!itemId&&(!newName.trim()||!unit.trim()))}
        className="w-full rounded-full bg-[#E9F056] text-[#666C14] text-[13px] font-extrabold py-2.5 disabled:opacity-40 hover:brightness-95"
      >
        {pending ? '記録中…' : 'この内容で入庫する'}
      </button>
      </fieldset>
      </fieldset>
    </div>
  )
}

function StockList({ items, clients }: { items: InventoryItemRow[]; clients: ClientOpt[] }) {
  const [search,setSearch]=useState('')
  const visible=items.filter(i=>matchesSearch(search,[i.item_name,clients.find(c=>c.id===i.client_id)?.company_name]))
  const nameOf = (id: string | null) => {
    const c = clients.find((x) => x.id === id)
    return c ? c.short_name || c.company_name : '—'
  }
  return (
    <div><SearchField label="商品・クライアントで検索" value={search} onChange={setSearch} count={visible.length}/>
      {visible.length===0&&<p className="text-[12px]">一致する在庫がありません。検索を解除してください。</p>}
      <div className="bg-white rounded-[16px] border border-[#E2E1DA] overflow-x-auto">
      <table className="w-full text-[11.5px]" style={{ fontVariantNumeric: 'tabular-nums' }}>
        <thead>
          <tr className="bg-[#FBFAF6] text-[#84787D] text-[10.5px] font-bold border-b border-[#E2E1DA]">
            <th className="text-left px-4 py-2">クライアント</th>
            <th className="text-left px-3 py-2">商品</th>
            <th className="text-right px-3 py-2">現在庫</th>
            <th className="text-right px-3 py-2">CTN</th>
            <th className="text-left px-4 py-2">置き場所</th>
          </tr>
        </thead>
        <tbody>
          {visible.map((i, idx) => (
            <tr key={i.id} className={`border-b border-[#EFEFEA] last:border-b-0 ${idx % 2 ? 'bg-[#FBFAF6]' : ''}`}>
              <td className="px-4 py-1.5">{nameOf(i.client_id)}</td>
              <td className="px-3 py-1.5 font-bold text-[#351E28]">{i.item_name}</td>
              <td className="px-3 py-1.5 text-right fc-num font-bold">
                {i.quantity_on_hand.toLocaleString()} {i.unit}
              </td>
              <td className="px-3 py-1.5 text-right fc-num">{i.cartons_on_hand ?? '—'}</td>
              <td className="px-4 py-1.5 text-[#84787D]">
                {[i.warehouse_name, i.location_note].filter(Boolean).join(' ') || '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div></div>
  )
}
