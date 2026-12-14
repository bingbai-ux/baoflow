'use client'

// 再設計 工程1: 案件画面の9工程バー・残り日数・工程の手動変更。
// 進み具合の表示はこの1本だけ（従来の13ステップの帯は、このバーに統合した）。

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { PROCESS_STAGES, clampStage, daysLeft, stageLabel } from '@/lib/process/stages'
import { ProcessBar, DaysLeftBadge } from '@/components/process/process-bar'
import { setProcessStage } from '@/lib/actions/projects'
import { formatDate } from '@/lib/utils/format'
import { useUi } from '@/components/ui/ui-store'

export function StageHeader({ dealId, stage, dueDate, today, complete, archived, selected, onSelect, minStage = 1, children }: {
  dealId: string; stage: number; dueDate: string | null; today: string; complete?: boolean; archived?: boolean
  /** いま作業欄に表示している工程（1〜9）と、その切り替え */
  selected?: number; onSelect?: (stage: number) => void
  /** 記録（見積・発行済み書類など）から分かる最低の工程。これより前へは手で戻せない */
  minStage?: number
  /** 表示中の工程の中の作業（複数あるときだけ）を並べる場所 */
  children?: React.ReactNode
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const current = clampStage(stage)
  const left = daysLeft(dueDate, today, complete)
  const change = (next: number) => {
    if (next === current) return
    setError(null)
    startTransition(async () => {
      const res = await setProcessStage(dealId, next)
      if (!res.success) { setError(res.error || '工程を変更できませんでした'); return }
      toast(`工程を「${stageLabel(next)}」に変更しました`)
      router.refresh()
    })
  }
  return (
    <section aria-label="工程と納期" className="deal-stages">
      <div className="stage-info">
        <p><strong>{current} / 9 {stageLabel(current)}</strong></p>
        <div className="stage-due">{dueDate && <><span className="due-label">希望納期</span><time dateTime={dueDate}>{formatDate(dueDate)}</time></>}<DaysLeftBadge value={left}/></div>
      </div>
      <ProcessBar stage={current} selected={selected} onSelect={onSelect} />
      <select className="stage-picker" aria-label="表示する工程" value={selected || current}
        onChange={e => onSelect?.(Number(e.target.value))}>
        {PROCESS_STAGES.map(s => <option key={s.n} value={s.n}>{s.n}　{s.label}{s.n === current ? '（現在）' : ''}</option>)}
      </select>
      {children}
      {!archived && (
        <details className="stage-edit">
          <summary>工程を手で直す</summary>
          <div role="group" aria-label="工程を選ぶ" className="flex flex-wrap gap-1">
            {PROCESS_STAGES.map(s => (
              <button key={s.n} type="button" disabled={pending || s.n < minStage} aria-pressed={s.n === current} onClick={() => change(s.n)}
                className="rounded-input border px-3 text-[12px] font-bold disabled:opacity-40">
                {s.n} {s.label}
              </button>
            ))}
          </div>
          <p className="mt-2 text-xs">現在の工程のみ変更します。契約や入金の記録は変わりません。</p>
          {minStage > 1 && <p className="mt-1 text-xs">記録があるため「{stageLabel(minStage)}」より前には戻せません。</p>}
        </details>
      )}
      {error && <p role="alert" className="mt-2">{error}</p>}
    </section>
  )
}
