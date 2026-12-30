'use client'

// Sprint 12: 出荷依頼の管理 (スタッフ / ロジポータル共用)。
// requested → 確認 → 出荷(出庫仕訳) → 納品完了。却下も可。

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  confirmShipmentRequest,
  shipShipmentRequest,
  deliverShipmentRequest,
  cancelShipmentRequest,
  type ShipmentRequestRow,
} from '@/lib/actions/shipment-requests'
import { REQUEST_STATUS_LABEL, REQUEST_STATUS_BADGE } from '@/lib/utils/shipment-status'
import { useUi } from '@/components/ui/ui-store'
import { formatDate } from '@/lib/utils/format'
import {SearchField,matchesSearch} from '@/components/ui/search-field'

interface Props {
  requests: ShipmentRequestRow[]
  mode: 'staff' | 'logistics'
}

export function RequestsSection({ requests, mode }: Props) {
  const [search,setSearch]=useState('')
  // Always count the whole authorized queue, including rows hidden by search.
  const reserved = new Map<string,number>()
  for (const r of requests) {
    if (r.status === 'confirmed') for (const line of r.items) {
      reserved.set(line.item_id,(reserved.get(line.item_id) ?? 0) + line.quantity)
    }
  }
  const visible=requests.filter(r=>matchesSearch(search,[r.request_no,r.client?.company_name,r.destination_name,...r.items.map(i=>i.item?.item_name)]))
  const order = mode === 'staff' ? ['requested','confirmed','shipped'] : ['confirmed','shipped','requested']
  const active = visible.filter((r) => r.status === 'requested' || r.status === 'confirmed' || r.status === 'shipped')
    .sort((a,b) => order.indexOf(a.status) - order.indexOf(b.status) || (a.desired_date || '9999').localeCompare(b.desired_date || '9999'))
  const done = visible.filter((r) => r.status === 'delivered' || r.status === 'cancelled')

  return (
    <div className="space-y-3">
      <p className="text-[12px] text-[#84787D] font-body">
        {mode==='staff'?'依頼内容と在庫を確認して承認してください。承認すると在庫を確保し、倉庫が出荷・納品を記録します。':'承認済みの依頼を出荷し、到着後に納品完了を記録してください。営業承認待ちの依頼は操作できません。'}
      </p>
      {requests.length>0&&<SearchField label="依頼番号・商品・届け先で検索" value={search} onChange={setSearch} count={visible.length}/>}
      {active.length === 0 && (!search || !done.length) && (
        <p className="text-[12px] text-[#84787D] font-body bg-white rounded-[16px] border border-[#E2E1DA] px-4 py-5">
          {search?'一致する出荷依頼はありません。検索を解除してください。':'進行中の出荷依頼はありません。'}
        </p>
      )}
      {active.map((r) => (
        <RequestCard key={r.id} request={r} mode={mode} reserved={reserved} />
      ))}
      {done.length > 0 && (
        <details open={!!search || undefined} className="bg-[#FBFAF6] rounded-[16px] border border-[#E2E1DA]">
          <summary className="px-4 py-2.5 text-[12px] font-bold text-[#351E28] cursor-pointer">
            完了・キャンセル ({done.length})
          </summary>
          <div className="px-2 pb-2 space-y-2">
            {done.map((r) => (
              <RequestCard key={r.id} request={r} mode={mode} reserved={reserved} />
            ))}
          </div>
        </details>
      )}
    </div>
  )
}

function RequestCard({ request: r, mode, reserved }: { request: ShipmentRequestRow; reserved: Map<string,number>; mode: 'staff' | 'logistics' }) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()

  const demand = new Map<string, number>()
  const grouped = new Map<string,ShipmentRequestRow['items']>()
  for (const line of r.items) {
    demand.set(line.item_id,(demand.get(line.item_id) || 0) + line.quantity)
    if(!grouped.has(line.item_id))grouped.set(line.item_id,[])
    grouped.get(line.item_id)!.push(line)
  }
  const checkStock = r.status === 'confirmed' || r.status === 'requested'
  const heldElsewhere = (id:string) => (reserved.get(id) ?? 0) - (r.status === 'confirmed' ? demand.get(id)! : 0)
  const unavailable = !r.items.length || r.items.some(i => i.item?.quantity_on_hand == null ||
    i.item.quantity_on_hand - heldElsewhere(i.item_id) < demand.get(i.item_id)!)
  const shortages=Array.from(grouped.values(),([line])=>{
    if(line.item?.quantity_on_hand==null)return null
    const missing=demand.get(line.item_id)!-Math.max(0,line.item.quantity_on_hand-heldElsewhere(line.item_id))
    return missing>0 ? line.item.item_name+' は '+missing.toLocaleString('ja-JP')+' '+line.item.unit+' 不足' : null
  }).filter(Boolean)
  const run = (fn: (id: string) => Promise<{ success: boolean; error?: string }>, ok: string) =>
    startTransition(async () => {
      const res = await fn(r.id)
      if (res.success) {
        toast(ok)
        router.refresh()
      } else {
        toast(res.error || '再読込して依頼の状態をご確認ください。', 'warn')
        router.refresh()
      }
    })

  return (
    <div className="bg-white rounded-[16px] border border-[#E2E1DA]">
      <div className="px-4 py-2.5 flex items-center gap-2.5 flex-wrap border-b border-[#EFEFEA]">
        <span className="fc-num break-all text-[11px] text-[#84787D]">{r.request_no}</span>
        <span className="text-[12.5px] font-bold text-[#351E28]">
          {r.client?.short_name || r.client?.company_name || '—'}
        </span>
        <span className={`rounded-full text-[10px] font-bold px-2 py-[2px] ${REQUEST_STATUS_BADGE[r.status]}`}>
          {REQUEST_STATUS_LABEL[r.status]}
        </span>
        <span className="flex-1" />
        <span className="fc-num text-[10.5px] text-[#84787D]">
          依頼 {formatDate(r.created_at)}
          {r.desired_date && ` · 希望 ${formatDate(r.desired_date)}`}
        </span>
      </div>

      <div className="px-4 py-2 text-[11.5px] font-body border-b border-[#EFEFEA]">
        <span className="text-[#84787D]">お届け先: </span>
        <span className="font-bold text-[#351E28]">{r.destination_name || '—'}</span>
        {r.destination_address && <span className="text-[#351E28] ml-2">{r.destination_address}</span>}
        {r.note && <span className="text-[#84787D] ml-2">備考: {r.note}</span>}
      </div>

      <ul className="inbound-lines" aria-label="出荷明細">
        {Array.from(grouped.values(),lines => {
          const i=lines[0]
          return <li key={i.item_id}>
            <div className="inbound-name"><strong>{i.item?.item_name || '商品未確認'}</strong>
              {lines.some(l=>l.note) && lines.map(l=><small key={l.id} className="block">{l.quantity.toLocaleString('ja-JP')} {i.item?.unit}　{l.note}</small>)}
            </div>
            <div>出荷数 <strong>{demand.get(i.item_id)!.toLocaleString('ja-JP')} {i.item?.unit}</strong>
              {lines.length>1 && <small className="block">内訳 {lines.map(l=>l.quantity.toLocaleString('ja-JP')).join(' + ')}</small>}
            </div>
            {checkStock && <div>現在庫 {i.item?.quantity_on_hand?.toLocaleString('ja-JP') ?? '未確認'} {i.item?.unit}
              {!!heldElsewhere(i.item_id) && i.item && <small className="block">
                他の依頼で {heldElsewhere(i.item_id).toLocaleString('ja-JP')} {i.item.unit} 確保済み ・ この依頼に使える数 {Math.max(0,i.item.quantity_on_hand-heldElsewhere(i.item_id)).toLocaleString('ja-JP')} {i.item.unit}
              </small>}
            </div>}
          </li>
        })}
      </ul>
      {unavailable && checkStock && <p role="alert" className="stock-diff px-4 py-2">{
        shortages.length ? shortages.join('、')+'しています。' : '必要な数量の在庫を確認できません。'
      }{mode==='staff' ? '入庫予定と他の承認済み依頼を確認してください。' : '運営担当者と在庫を確認してください。'}</p>}
      {(r.status === 'requested' || r.status === 'confirmed' || r.status === 'shipped') && (
        <div className="px-4 py-2.5 border-t border-[#EFEFEA] flex items-center gap-2 flex-wrap">
          {r.status !== 'requested' && <a
            href={`/print/request/${r.id}`}
            target="_blank"
            rel="noreferrer"
            className="rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[11px] font-bold px-3 min-h-[44px] inline-flex items-center no-underline hover:bg-[#FBFAF6]"
          >
            出荷指示書 →
          </a>}
          {r.status === 'requested' && mode === 'logistics' && <p className="text-[12px] text-[#84787D]">営業の承認待ちです。承認後に出荷を記録できます。</p>}
          {r.status === 'requested' && mode === 'staff' && (
            <button
              type="button"
              onClick={() => run(id => confirmShipmentRequest(id,r.items.map(i=>[i.id,i.item_id,i.quantity])), '承認して出荷分を確保しました')}
              disabled={pending || unavailable}
              className="rounded-full bg-[#351E28] text-[#C9A2B8] text-[12px] font-bold px-4 min-h-[44px] disabled:opacity-40 hover:brightness-95"
            >
              内容OK → 確認済みにする
            </button>
          )}
          {r.status === 'confirmed' && (
            <button
              type="button"
              onClick={() => run(shipShipmentRequest, '出荷しました(在庫から引き落とし)')}
              disabled={pending || unavailable}
              className="rounded-full bg-[#E9F056] text-[#666C14] text-[12px] font-extrabold px-4 min-h-[44px] disabled:opacity-40 hover:brightness-95"
            >
              出荷した → 在庫から引き落とす
            </button>
          )}
          {r.status === 'shipped' && (
            <button
              type="button"
              onClick={() => run(deliverShipmentRequest, '納品完了にしました')}
              disabled={pending}
              className="rounded-full bg-[#351E28] text-[#C9A2B8] text-[12px] font-bold px-4 min-h-[44px] disabled:opacity-40 hover:brightness-95"
            >
              届いた → 納品完了
            </button>
          )}
          {(r.status === 'requested' || r.status === 'confirmed') && mode === 'staff' && (
            <button
              type="button"
              onClick={() => { if (window.confirm('この出荷依頼を却下しますか？')) run(cancelShipmentRequest, '依頼をキャンセルしました') }}
              disabled={pending}
              className="rounded-full bg-white border border-[#FF5C34] text-[#B03616] text-[11px] font-bold px-3 min-h-[44px] inline-flex items-center disabled:opacity-40"
            >
              却下
            </button>
          )}
        </div>
      )}
    </div>
  )
}
