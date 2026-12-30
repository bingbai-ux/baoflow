'use client'
import Link from 'next/link'

// Sprint 12: 入庫予定 (輸送追跡 → 着荷検収)。スタッフとロジポータルで共用。
// - 一覧: 追跡番号 (17TRACK リンク)、予定明細、状態
// - 輸送中のものは「検収して入庫」: 予定数のまま OK / その場で修正して確定
// - 新規作成: クライアント・輸送情報・明細 (既存在庫アイテム or 新規商品名)

import { useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  createInboundShipment,
  receiveInboundShipment,
  cancelInboundShipment,
  type InboundShipmentRow,
} from '@/lib/actions/inbound'
import type { InventoryItemRow } from '@/lib/actions/inventory'
import { useUi } from '@/components/ui/ui-store'
import { SearchField, matchesSearch } from '@/components/ui/search-field'
import { formatDate } from '@/lib/utils/format'
import { QUANTITY_UNITS } from '@/lib/process/package-spec'
import { isInventoryInteger } from '@/lib/utils/inventory-validation'

interface ClientOpt {
  id: string
  company_name: string
  short_name: string | null
}

export interface InboundFocus {
  id: string; deal_name: string | null; deal_code: string; client_id: string | null; archived_at: string | null
  carrier?: string | null; tracking_number?: string | null; shipped_on?: string | null; openForm: boolean; ordered: boolean
}

interface Props {
  shipments: InboundShipmentRow[]
  clients: ClientOpt[]
  items: InventoryItemRow[]
  focus?: InboundFocus | null
}

const inputCls =
  'bg-[#EFEFEA] rounded-[12px] px-3 py-2 text-[12px] font-body text-[#351E28] border border-transparent outline-none focus:border-[#351E28] w-full'

export function InboundSection({ shipments, clients, items, focus }: Props) {
  const itemUnits = new Map(items.map(i => [i.id, i.unit]))
  const canAdd = !focus || (!focus.ordered && !focus.archived_at && !!focus.client_id && clients.some(c => c.id === focus.client_id))
  const [showNew, setShowNew] = useState(canAdd && !!focus?.openForm && !shipments.some(s => s.status !== 'cancelled'))
  const [search,setSearch] = useState('')
  const visible = shipments.filter(s => matchesSearch(search,[
    s.shipment_no, s.tracking_number, s.deal?.deal_code, s.client?.company_name, s.client?.short_name,
    ...s.lines.map(line => line.item_name),
  ]))
  const inTransit = visible.filter(s => s.status === 'in_transit')
    .sort((a,b) => (a.eta_date || '9999').localeCompare(b.eta_date || '9999'))
  const done = visible.filter(s => s.status !== 'in_transit')

  return (
    <div className="space-y-3">
      {focus && <div className="shipment-info">
        <Link href={`/deals/${focus.id}?step=12`}>← {focus.deal_name || focus.deal_code}</Link>
        <span>この案件の入庫記録</span>
        <Link href="/inventory?tab=inbound">全件を表示</Link>
        {focus.ordered ? <Link href={`/deals/${focus.id}?step=11`}>工場発注に紐づけて入庫予定を作成 →</Link> : !canAdd && <p role="alert">入庫予定を追加するには、取引先が登録された進行中の案件を選んでください。</p>}
      </div>}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <p className="text-[12px] text-[#84787D] font-body">
          {inTransit.length ? '届いた商品の受入数を確認し、在庫に反映します。' : '入庫前に、商品ごとの予定数と箱数を登録できます。'}
        </p>
        <button
          type="button"
          disabled={!canAdd}
          data-secondary={!!inTransit.length}
          onClick={() => setShowNew((v) => !v)}
          className="rounded-full bg-[#351E28] text-[#C9A2B8] text-[12px] font-bold px-4 py-2 hover:brightness-95"
        >
          {showNew ? '作成フォームを閉じる' : '+ 入庫予定をつくる'}
        </button>
      </div>

      {(shipments.length > 3 || !!search) && <SearchField label="追跡番号・取引先・商品を検索" value={search} onChange={setSearch} count={visible.length}/>}
      {showNew && canAdd && (
        <NewInboundForm
          key={(focus?.id || '') + '/' + (focus?.client_id || '')}
          clients={clients}
          items={items}
          focus={focus}
          onDone={() => { setSearch(''); setShowNew(false) }}
        />
      )}

      {!showNew && !inTransit.length && (!search || !done.length) && (
        <p className="text-[12px] text-[#84787D] font-body bg-white rounded-[16px] border border-[#E2E1DA] px-4 py-5">
          {search ? '該当する入庫記録がありません。' : '輸送中の入庫予定はありません。'}
        </p>
      )}
      {inTransit.map((s) => (
        <ShipmentCard key={s.id} shipment={s} itemUnits={itemUnits} />
      ))}

      {done.length > 0 && (
        <details open={!!search || undefined} className="bg-[#FBFAF6] rounded-[16px] border border-[#E2E1DA]">
          <summary className="px-4 py-2.5 text-[12px] font-bold text-[#351E28] cursor-pointer">
            処理済みの入庫予定 ({done.length})
          </summary>
          <div className="px-2 pb-2 space-y-2">
            {done.map((s) => (
              <ShipmentCard key={s.id} shipment={s} itemUnits={itemUnits} />
            ))}
          </div>
        </details>
      )}
    </div>
  )
}

function trackingUrl(no: string) {
  return `https://t.17track.net/ja#nums=${encodeURIComponent(no)}`
}

function ShipmentCard({ shipment: s, itemUnits }: { shipment: InboundShipmentRow; itemUnits: Map<string, string> }) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [receiving, setReceiving] = useState(false)
  const [qtys, setQtys] = useState<Record<string, string>>({})
  const [cartons, setCartons] = useState<Record<string, string>>({})
  const [units, setUnits] = useState<Record<string, string>>({})
  const unitOf = (l: InboundShipmentRow['lines'][number]) =>
    l.quantity_unit || (s.status === 'in_transit' && l.item_id ? itemUnits.get(l.item_id) : '') || units[l.id] || ''
  const [notice,setNotice] = useState('')
  const [confirmCancel,setConfirmCancel] = useState(false)

  const badge =
    s.status === 'in_transit'
      ? { label: '輸送中', cls: 'bg-[#D7EFFF] text-[#33566F]' }
      : s.status === 'received'
        ? { label: '入庫済み', cls: 'bg-[#AEB8A0] text-[#4C5544]' }
        : { label: '取消', cls: 'bg-[#EFEFEA] border border-[#E2E1DA] text-[#84787D]' }

  const confirmReceive = () =>
    startTransition(async () => {
      if (!s.lines.length) return setNotice('入庫明細を確認できません。運営に連絡してください。')
      if (s.lines.some(l => qtys[l.id]?.trim() === '')) {
        setNotice('受入数を入力してください。未着分は0と入力します。')
        return
      }
      const payload = s.lines.map((l) => ({
        line_id: l.id,
        received_quantity: Number(qtys[l.id] ?? l.expected_quantity),
        quantity_unit: unitOf(l) || null,
        received_cartons: cartons[l.id]?.trim() ? Number(cartons[l.id]) : null,
      }))
      if (payload.some(row => !isInventoryInteger(row.received_quantity, 0)))
        return setNotice('受入数は0以上の整数で入力してください。')
      if (payload.some(row => row.received_quantity > 0 && !row.quantity_unit))
        return setNotice('単位が未記録の商品は、納品書を確認して受入単位を選んでください。')
      if (payload.some(row => row.received_cartons != null && (!isInventoryInteger(row.received_cartons, 0) || (!row.received_quantity && row.received_cartons > 0))))
        return setNotice('実際の箱数は0以上の整数で入力してください。未着分は0か空欄です。')
      try {
        const r = await receiveInboundShipment(s.id, payload)
        if (r.success) {
          toast('検収して入庫しました')
          setReceiving(false)
          router.refresh()
        } else setNotice(r.error || '入庫に失敗しました')
      } catch {
        setNotice('受入結果を確認できません。同じ内容で再試行するか、入庫記録を確認してください。')
      }
    })

  const cancel = () =>
    startTransition(async () => {
      const r = await cancelInboundShipment(s.id)
      if (r.success) {
        toast('入庫予定を取り消しました')
        router.refresh()
      } else setNotice(r.error || '取消に失敗しました')
    })

  return (
    <div className="inbound-card bg-white rounded-[16px] border border-[#E2E1DA]" data-case-unsaved={receiving && Object.keys({...qtys,...cartons,...units}).length > 0 || undefined}>
      <div className="px-4 py-2.5 flex items-center gap-2.5 flex-wrap border-b border-[#EFEFEA]">
        <span className="fc-num text-[11px] text-[#84787D]">{s.shipment_no}</span>
        <span className="text-[12.5px] font-bold text-[#351E28]">
          {s.client?.short_name || s.client?.company_name || 'クライアント未指定'}
        </span>
        {s.deal?.deal_code && (
          <span className="fc-num text-[10.5px] text-[#84787D]">案件 {s.deal.deal_code}</span>
        )}
        <span className={`rounded-full text-[10px] font-bold px-2 py-[2px] ${badge.cls}`}>
          {badge.label}
        </span>
        <span className="flex-1" />
        {s.eta_date && (
          <span className="fc-num text-[11px] text-[#84787D]">到着予定 {formatDate(s.eta_date)}</span>
        )}
      </div>

      <div className="px-4 py-2 flex items-center gap-3 flex-wrap text-[11.5px] font-body border-b border-[#EFEFEA]">
        {s.carrier_name && <span>{s.carrier_name}</span>}
        {s.shipped_on && <span>{formatDate(s.shipped_on)} 発送</span>}
        {s.tracking_number ? (
          <>
            <span className="fc-num text-[#351E28]">追跡 {s.tracking_number}</span>
            <a
              href={trackingUrl(s.tracking_number)}
              target="_blank"
              rel="noreferrer"
              className="rounded-full bg-[#D7EFFF] text-[#33566F] text-[10.5px] font-bold px-2.5 py-[3px] no-underline hover:brightness-95"
            >
              17TRACK で追跡 ↗
            </a>
          </>
        ) : (
          <span className="text-[#AEB8A0]">追跡番号 未登録</span>
        )}
        {s.note && <span className="text-[#84787D]">{s.note}</span>}
      </div>

      <ul className="inbound-lines" aria-label="入庫明細">
        {s.lines.map(l => {
          const received = s.status === 'received' ? l.received_quantity
            : receiving && qtys[l.id] !== '' ? Number(qtys[l.id] ?? l.expected_quantity) : null
          const difference = received != null && Number.isSafeInteger(received) && received >= 0 ? received - l.expected_quantity : null
          return <li key={l.id}>
            <div className="inbound-name">
              <strong>{l.item_name}</strong>
              {!l.item_id && s.status === 'in_transit' && <small>新規商品</small>}
            </div>
            <div>予定 <strong>{l.expected_quantity.toLocaleString('ja-JP')}{l.quantity_unit || (l.item_id && s.status === 'in_transit' ? itemUnits.get(l.item_id) : null) || '（単位未記録）'}</strong>
              {l.expected_cartons != null && <small>（{l.expected_cartons.toLocaleString('ja-JP')}箱）</small>}
            </div>
            {(s.status === 'received' || receiving) && <div className="inbound-count">
              {s.status === 'received'
                ? <><span>受入 <strong>{l.received_quantity?.toLocaleString('ja-JP') ?? '未登録'}{l.quantity_unit}</strong></span>
                    <small className="block">{l.received_cartons == null ? '実箱数未確認' : '実箱数 ' + l.received_cartons.toLocaleString('ja-JP') + '箱'}</small></>
                : <>
                  {!l.quantity_unit && !l.item_id && <label className="block">受入単位
                    <select value={units[l.id] ?? ''} aria-label={l.item_name + ' の受入単位'} disabled={pending}
                      className="ml-2 min-h-11" onChange={e => { setNotice(''); setUnits(u => ({ ...u, [l.id]: e.target.value })) }}>
                      <option value="">選択してください</option>
                      {QUANTITY_UNITS.map(unit => <option key={unit}>{unit}</option>)}
                    </select>
                  </label>}
                  <label className="block">受入数 {unitOf(l)}
                    <input type="number" inputMode="numeric" min={0} step={1} disabled={pending}
                      value={qtys[l.id] ?? String(l.expected_quantity)}
                      aria-label={l.item_name + ' の受入数'}
                      onChange={e => { setNotice(''); setQtys(q => ({ ...q, [l.id]: e.target.value })) }}/>
                  </label>
                  <label className="block mt-1">実箱数
                    <input type="number" inputMode="numeric" min={0} step={1} disabled={pending}
                      placeholder="未確認" aria-label={l.item_name + ' の実箱数'} value={cartons[l.id] ?? ''}
                      onChange={e => { setNotice(''); setCartons(c => ({ ...c, [l.id]: e.target.value })) }}/>
                  </label>
                </>}
              {difference != null && difference !== 0 && <small role="status" className="stock-diff block">
                予定より {Math.abs(difference).toLocaleString('ja-JP')}{unitOf(l)} {difference < 0 ? '不足' : '超過'}
              </small>}
            </div>}
          </li>
        })}
      </ul>
      {notice && <p role="alert" className="stock-diff px-4 py-2">{notice}</p>}
      {s.status === 'in_transit' && (
        <div className="px-4 py-2.5 border-t border-[#EFEFEA] flex items-center gap-2 flex-wrap">
          {confirmCancel ? <>
            <p className="text-[13px]">この入庫予定を取り消しますか？</p>
            <button type="button" disabled={pending} className="stock-diff px-3" onClick={cancel}>取り消す</button>
            <button type="button" disabled={pending} onClick={() => {setConfirmCancel(false);setNotice('')}}>戻る</button>
          </> : receiving ? (
            <>
              <button
                type="button"
                onClick={confirmReceive}
                disabled={pending}
                className="rounded-full bg-[#E9F056] text-[#666C14] text-[12px] font-extrabold px-4 py-2 disabled:opacity-40 hover:brightness-95"
              >
                {pending ? '…' : 'この数で入庫を確定する'}
              </button>
              <button
                type="button"
                disabled={pending} onClick={() => {setReceiving(false);setNotice('');setQtys({});setCartons({});setUnits({})}}
                className="rounded-full bg-white border border-[#E2E1DA] text-[#84787D] text-[11.5px] font-bold px-3 py-2"
              >
                やめる
              </button>
              <span className="text-[12px] text-[#84787D]">確定すると受入数が在庫に加わります。実箱数は空欄なら未確認のままです。</span>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setReceiving(true)}
                className="rounded-full bg-[#E9F056] text-[#666C14] text-[12px] font-bold px-4 py-2 hover:brightness-95"
              >
                届いた → 検収して入庫
              </button>
              <button
                type="button"
                onClick={() => setConfirmCancel(true)}
                disabled={pending}
                className="rounded-full bg-white border border-[#FF5C34] text-[#B03616] text-[11px] font-bold px-3 py-2 disabled:opacity-40"
              >
                取消
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}

interface NewLine {
  item_id: string
  item_name: string
  unit: string
  qty: string
  cartons: string
}

const blankLine = (): NewLine => ({ item_id: '', item_name: '', unit: '個', qty: '', cartons: '' })

function NewInboundForm({
  clients,
  items,
  focus,
  onDone,
}: {
  clients: ClientOpt[]
  items: InventoryItemRow[]
  focus?: InboundFocus | null
  onDone: () => void
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [clientId, setClientId] = useState(focus?.client_id || '')
  const [carrier, setCarrier] = useState(focus?.carrier || '')
  const [tracking, setTracking] = useState(focus?.tracking_number || '')
  const [eta, setEta] = useState('')
  const [note, setNote] = useState('')
  const [lines, setLines] = useState<NewLine[]>(() => [blankLine()])
  const requestKey = useRef<string | null>(null)
  const changeClient = (next: string) => {
    if (next === clientId || pending || focus) return
    const dirty = carrier || tracking || eta || note || lines.some(l => l.item_id || l.item_name || l.qty || l.cartons || l.unit !== '個')
    if (dirty && !window.confirm('クライアントを変更すると、商品・数量・配送情報・メモが消えます。変更しますか？')) return
    setClientId(next)
    setLines([blankLine()])
    setCarrier('')
    setTracking('')
    setEta('')
    setNote('')
    requestKey.current = null
  }

  const clientItems = items.filter((i) => i.client_id === (clientId || null))

  const setLine = (idx: number, patch: Partial<NewLine>) =>
    setLines((ls) => ls.map((l, i) => (i === idx ? { ...l, ...patch } : l)))

  const submit = () =>
    startTransition(async () => {
      if (lines.some(l => (l.item_id ? !clientItems.some(i => i.id === l.item_id && i.unit === l.unit) : !l.item_name.trim()) || !isInventoryInteger(Number(l.qty), 1))) {
        toast('各行に商品と予定数を入力してください。不要な行は削除できます。', 'warn')
        return
      }
      requestKey.current ??= crypto.randomUUID()
      const r = await createInboundShipment({
        request_key: requestKey.current,
        client_id: clientId || null,
        deal_id: focus?.id || null,
        shipped_on: focus?.shipped_on || null,
        carrier_name: carrier,
        tracking_number: tracking,
        eta_date: eta || null,
        note,
        lines: lines
          .map((l) => {
            const existing = l.item_id ? clientItems.find((i) => i.id === l.item_id) : null
            return {
              item_id: l.item_id || null,
              item_name: existing?.item_name || l.item_name,
              quantity_unit: l.unit,
              expected_quantity: Number(l.qty),
              expected_cartons: l.cartons ? Number(l.cartons) : null,
            }
          }),
      }).catch(() => ({ success: false, error: '作成結果を確認できません。入庫記録を確認するか、同じ内容で再試行してください。' }))
      if (r.success) {
        toast('入庫予定を作成しました')
        onDone()
        router.refresh()
      } else {
        toast(r.error || '作成に失敗しました', 'warn')
      }
    })

  return (
    <fieldset disabled={pending} className="min-w-0 bg-white rounded-[16px] border-[1.5px] border-[#E9F056] p-4 space-y-3">
      <p className="text-[13px] font-display font-bold text-[#351E28]">入庫予定をつくる</p>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <label className="text-[10.5px] text-[#84787D] font-body">
          クライアント
          <select value={clientId} disabled={!!focus} onChange={e => changeClient(e.target.value)} className={inputCls}>
            <option value="">— 選択 —</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.short_name || c.company_name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-[10.5px] text-[#84787D] font-body">
          輸送会社
          <input value={carrier} onChange={(e) => setCarrier(e.target.value)} className={inputCls} placeholder="例: SF Express / 海運" />
        </label>
        <label className="text-[10.5px] text-[#84787D] font-body">
          追跡番号
          <input value={tracking} onChange={(e) => setTracking(e.target.value)} className={inputCls} placeholder="あとから追加も可" />
        </label>
        <label className="text-[10.5px] text-[#84787D] font-body">
          到着予定日
          <input type="date" value={eta} onChange={(e) => setEta(e.target.value)} className={inputCls} />
        </label>
      </div>

      <div className="space-y-1.5">
        <p className="text-[10.5px] font-bold text-[#84787D]">入庫する商品・予定数・箱数</p>
        {lines.map((l, idx) => (
          <div key={idx} className="flex items-center gap-2 flex-wrap">
            <select
              aria-label={`商品 ${idx + 1}`}
              value={l.item_id}
              onChange={(e) => {
                const selected = clientItems.find(i => i.id === e.target.value)
                if ((l.item_name || l.qty || l.cartons) && !window.confirm('商品を変更すると、この行の入力が消えます。変更しますか？')) return
                setLine(idx, { ...blankLine(), item_id: e.target.value, unit: selected?.unit ?? '個' })
              }}
              className={`${inputCls} w-auto min-w-[180px] max-w-full flex-1`}
            >
              <option value="">新規商品（名前を入力）</option>
              {clientItems.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.item_name}(現在 {i.quantity_on_hand}
                  {i.unit})
                </option>
              ))}
            </select>
            {!l.item_id && (
              <input
                aria-label={`新規商品名 ${idx + 1}`}
                value={l.item_name}
                onChange={(e) => setLine(idx, { item_name: e.target.value })}
                className={`${inputCls} w-auto flex-1 min-w-[160px]`}
                placeholder="新規商品名"
              />
            )}
            {!l.item_id && <select aria-label={`数量単位 ${idx + 1}`} value={l.unit}
              onChange={e => setLine(idx, {unit:e.target.value})} className={`${inputCls} w-[80px] min-h-11`}>
              {QUANTITY_UNITS.map(unit => <option key={unit}>{unit}</option>)}
            </select>}
            <input
              type="number"
              min={1}
              value={l.qty}
              onChange={(e) => setLine(idx, { qty: e.target.value })}
              className={`${inputCls} w-[90px] text-right fc-num`}
              aria-label={`予定数 ${idx + 1}`} placeholder="数量"
            />
            <input
              type="number"
              min={0}
              value={l.cartons}
              onChange={(e) => setLine(idx, { cartons: e.target.value })}
              className={`${inputCls} w-[80px] text-right fc-num`}
              aria-label={`箱数 ${idx + 1}`} placeholder="箱数"
            />
            {lines.length > 1 && <button type="button" className="min-h-11 px-2 text-xs" aria-label={`${idx + 1}行目を削除`}
              onClick={() => setLines(ls => ls.filter((_,i) => i !== idx))}>削除</button>}
          </div>
        ))}
        <button
          type="button"
          onClick={() => setLines((ls) => [...ls, blankLine()])}
          className="rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[10.5px] font-bold px-2.5 py-1"
        >
          + 行を追加
        </button>
      </div>

      <div className="flex items-center gap-2.5 flex-wrap">
        <button
          type="button"
          onClick={submit}
          disabled={pending}
          className="rounded-full bg-[#351E28] text-[#C9A2B8] text-[12px] font-bold px-4 py-2 disabled:opacity-40 hover:brightness-95"
        >
          {pending ? '…' : 'この内容で作成する'}
        </button>
        <input
          value={note}
          aria-label="入庫予定のメモ"
          onChange={(e) => setNote(e.target.value)}
          className={`${inputCls} flex-1`}
          placeholder="メモ(任意)"
        />
      </div>
    </fieldset>
  )
}
