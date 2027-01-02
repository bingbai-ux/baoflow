'use client'

// Sprint 13: 保管料 (クライアント別単価の保存 + 在庫証明書の発行)。
// 現在庫カートン数 × クライアント別の月額単価で概算する (簡易版)。
// 単価は clients.storage_rate_config.monthly_per_carton に保存され、次回も使われる。

import { useMemo, useState, useTransition } from 'react'
import { useWorkflowRequest } from '@/lib/hooks/use-workflow-request'
import { useRouter } from 'next/navigation'
import type { InventoryItemRow } from '@/lib/actions/inventory'
import { updateClientStorageRate } from '@/lib/actions/inventory'
import { issueStandaloneDocument } from '@/lib/actions/documents'
import { useUi } from '@/components/ui/ui-store'
import { formatJPY } from '@/lib/utils/format'
import { quantityGroups } from '@/lib/warehouse/stock-ledger'
import { StorageInvoices } from './storage-invoices'

interface ClientOpt {
  id: string
  company_name: string
  short_name: string | null
  email?: string | null
  storage_rate_config?: Record<string, unknown> | null
}

function storageRate(raw: unknown): number | null {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim())) return null
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : null
}

export function StorageFeeSection({
  items,
  clients,
}: {
  items: InventoryItemRow[]
  clients: ClientOpt[]
}) {
  const certRecovery = useWorkflowRequest('inventory-cert', 'document')
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [drafts, setDrafts] = useState<Record<string, string>>({})

  const rows = useMemo(() => {
    const byClient = new Map<string, InventoryItemRow[]>()
    const directory = new Map(clients.map(c => [c.id, c]))
    for (const i of items) {
      const key = i.client_id || 'none'
      const group = byClient.get(key) ?? []
      group.push(i)
      byClient.set(key, group)
    }
    return Array.from(byClient, ([key, group]) => {
      const c = directory.get(key)
      const cartons = group.reduce<number | null>((sum, i) =>
        sum == null || !i.cartons_verified || i.cartons_on_hand == null ? null : sum + i.cartons_on_hand, 0)
      return {
        key, clientId: c?.id ?? null,
        name: c ? c.short_name || c.company_name : '(クライアント未設定)',
        itemCount: group.length,
        quantities: quantityGroups(group),
        cartons,
        savedRate: storageRate(c?.storage_rate_config?.monthly_per_carton),
      }
    }).sort((a, b) => (b.cartons ?? -1) - (a.cartons ?? -1))
  }, [items, clients])

  const estimate = (r: (typeof rows)[number]) => {
    const rate = storageRate(drafts[r.key] ?? r.savedRate)
    return rate == null || r.cartons == null ? null : rate * r.cartons
  }
  const total = rows.reduce<number | null>((sum, r) => {
    const fee = estimate(r)
    return sum == null || fee == null ? null : sum + fee
  }, rows.length ? 0 : null)

  const saveRate = (clientId: string | null, value: number) => {
    if (!clientId) return
    startTransition(async () => {
      try {
        const res = await updateClientStorageRate(clientId, value)
        if (res.success) toast('単価を保存しました')
        else toast(res.error || '保存に失敗しました', 'warn')
      } catch {
        toast('保存の結果を確認できません。再読込して単価を確認してください。', 'warn')
      } finally {
        setDrafts(d => { const next = { ...d }; delete next[clientId]; return next })
        router.refresh()
      }
    })
  }

  const issueCert = (clientId: string | null, name: string) => {
    startTransition(async () => {
      try {
      const metadata = { client_id: clientId, client_name: name }
      const request_id = await certRecovery.requestId(metadata)
      const r = await issueStandaloneDocument({
        request_id,
        document_type: 'inventory_cert',
        metadata,
      })
      if (r.number && clientId) {
        certRecovery.complete()
        toast(`在庫証明書 ${r.number} を発行しました`)
        window.open(`/print/stock/${clientId}?no=${encodeURIComponent(r.number)}`, '_blank')
      } else {
        toast(r.error || '発行に失敗しました', 'warn')
      }
      } catch(e) { toast(e instanceof Error ? e.message : '発行結果を確認できません。履歴を確認してください', 'warn') }
    })
  }

  return (
    <div className="space-y-3">
      <StorageInvoices clients={clients} />
      <details className="rounded-[16px] border border-[#E2E1DA] bg-[#FBFAF6]">
        <summary className="min-h-[44px] flex items-center px-4 text-[12px] font-bold cursor-pointer">参考: 現在庫の概算・単価設定・在庫証明書</summary>
        <div className="space-y-3 p-4">
      {certRecovery.error && <p role="alert" className="text-[#B03616] text-[12px]">{certRecovery.error}</p>}
      {certRecovery.recovered && <div className="text-[12px]">前回発行した在庫証明書: {String(certRecovery.recovered.document_number || '')}
        <a className="underline ml-2" target="_blank" rel="noreferrer" href={`/print/stock/${encodeURIComponent(String((certRecovery.recovered.metadata as Record<string, unknown>)?.client_id || ''))}?no=${encodeURIComponent(String(certRecovery.recovered.document_number || ''))}`}>表示する</a>
        <button type="button" className="underline ml-2" onClick={certRecovery.complete}>新しい発行を始める</button>
      </div>}
      {certRecovery.unfinished && !certRecovery.recovered && <button type="button" className="underline text-[12px]" onClick={certRecovery.complete}>発行履歴を確認済み・新しい発行を始める</button>}
      <p className="text-[12px] text-[#84787D] font-body">
        実際の箱数 × 月額単価で概算します。単価を入力して欄を離れると保存されます。空欄にしても保存済みの単価は変わりません。
      </p>

      <div className="bg-white rounded-[16px] border border-[#E2E1DA] overflow-x-auto">
        <table className="w-full text-[11.5px] font-body" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead>
            <tr className="bg-[#FBFAF6] text-[#84787D] text-[10.5px] font-bold border-b border-[#E2E1DA]">
              <th className="text-left px-4 py-2">クライアント</th>
              <th className="text-right px-3 py-2">品目数</th>
              <th className="text-right px-3 py-2">単位別の数量</th>
              <th className="text-right px-3 py-2">カートン</th>
              <th className="text-right px-3 py-2">単価(円/CTN・月)</th>
              <th className="text-right px-3 py-2">保管料(月・概算)</th>
              <th className="text-right px-4 py-2 w-[130px]"></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const { key } = r
              const fee = estimate(r)
              return (
                <tr key={key} className={`border-b border-[#EFEFEA] last:border-b-0 ${i % 2 ? 'bg-[#FBFAF6]' : ''}`}>
                  <td className="px-4 py-2 font-bold text-[#351E28]">{r.name}</td>
                  <td className="px-3 py-2 text-right fc-num">{r.itemCount}</td>
                  <td className="px-3 py-2 text-right fc-num">{r.quantities.map(g =>
                    <div key={g.unit}>{g.quantity.toLocaleString('ja-JP')}{g.unit}</div>)}</td>
                  <td className="px-3 py-2 text-right fc-num font-bold">{r.cartons?.toLocaleString('ja-JP') ?? '未確認'}</td>
                  <td className="px-3 py-2 text-right">
                    <input
                      type="number"
                      min={0}
                      step="any"
                      aria-label={r.name + ' の保管単価（円/CTN・月）'}
                      value={drafts[key] ?? r.savedRate ?? ''}
                      onChange={(e) => setDrafts((d) => ({ ...d, [key]: e.target.value }))}
                      onBlur={(e) => {
                        const v = storageRate(e.currentTarget.value)
                        if (v != null && v !== r.savedRate) saveRate(r.clientId, v)
                        else {
                          if (v == null && (e.currentTarget.value || e.currentTarget.validity.badInput)) toast('単価は0以上で入力してください', 'warn')
                          setDrafts(d => { const next = { ...d }; delete next[key]; return next })
                        }
                      }}
                      disabled={!certRecovery.ready || !r.clientId || pending}
                      className="w-[90px] text-right fc-num bg-[#EFEFEA] rounded-[10px] px-2.5 py-1.5 border border-transparent outline-none focus:border-[#351E28] disabled:opacity-40"
                      placeholder="未設定"
                    />
                  </td>
                  <td className="px-3 py-2 text-right fc-num font-bold text-[#351E28]">
                    {fee == null ? '未確認' : formatJPY(fee)}
                  </td>
                  <td className="px-4 py-2 text-right">
                    <button
                      type="button"
                      onClick={() => issueCert(r.clientId, r.name)}
                      disabled={!certRecovery.ready || !r.clientId || pending}
                      className="rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[10.5px] font-bold px-2.5 py-1 hover:bg-[#FBFAF6] disabled:opacity-40"
                    >
                      在庫証明書
                    </button>
                  </td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr className="bg-[#D7EFFF]">
              <td className="px-4 py-2 font-bold text-[#33566F]" colSpan={5}>
                合計
              </td>
              <td className="px-3 py-2 text-right fc-num font-extrabold text-[#33566F]">
                {total == null ? '未確認' : formatJPY(total)}
              </td>
              <td />
            </tr>
          </tfoot>
        </table>
      </div>
      <p className="text-[10.5px] text-[#84787D] font-body">
        実際の箱数や単価を確認できない場合は、概算と合計を「未確認」と表示します。正式な請求には倉庫台帳と契約内容を使います。
      </p>
        </div>
      </details>
    </div>
  )
}
