'use client'

import { compareDay } from '@/lib/handoffs/domain'

// 再設計 工程1: 案件画面の9工程バー・残り日数・工程の手動変更。
// 進み具合の表示はこの1本だけ（従来の13ステップの帯は、このバーに統合した）。

import { ChevronDown } from 'lucide-react'
import { useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { PROCESS_STAGES, clampStage, daysLeft, stageLabel } from '@/lib/process/stages'
import { ProcessBar, DaysLeftBadge } from '@/components/process/process-bar'
import { setProcessStage } from '@/lib/actions/projects'
import { WorkDialog } from '@/components/ui/work-dialog'
import { dateText, deliveryOutlook, shipBy, type DeliveryFacts, type DeliveryOutlook } from '@/lib/process/delivery'
import { useUi } from '@/components/ui/ui-store'
import type { ArrivalIndicator } from '@/lib/handoffs/priority'

export function StageHeader({ dealId, stage, dueDate, today, outlook, indicator, agreedOn, confirmedArrival, etaFrom, complete, delivery, archived, selected, onSelect, minStage = 1, children }: {
  indicator: ArrivalIndicator
  agreedOn?:string|null; confirmedArrival?:boolean; etaFrom?:string|null
  dealId: string; stage: number; dueDate: string | null; today: string; outlook: DeliveryOutlook; delivery: DeliveryFacts; complete?: boolean; archived?: boolean
  /** いま作業欄に表示している工程（1〜9）と、その切り替え */
  selected: number; onSelect: (stage: number) => boolean
  /** 記録（見積・発行済み書類など）から分かる最低の工程。これより前へは手で戻せない */
  minStage?: number
  /** 表示中の工程の中の作業（複数あるときだけ）を並べる場所 */
  children?: (close: () => void) => React.ReactNode
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [estimating, setEstimating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [panel, setPanel] = useState<'stages' | 'dates' | null>(null)
  const stagesButton = useRef<HTMLButtonElement>(null)
  const datesButton = useRef<HTMLButtonElement>(null)
  const current = clampStage(stage)
  const canPlan = !archived && !delivery.shipped && !delivery.arrived && !complete
  const trial = canPlan && <button type="button" className="ux-text-action" onClick={() => setEstimating(true)}>日付を試算</button>
  const left = daysLeft(agreedOn || dueDate, today, complete || outlook.kind==='actual')
  const change = (next: number) => {
    if (next === current) return
    setError(null)
    startTransition(async () => {
      const res = await setProcessStage(dealId, next)
      if (!res.success) { setError(res.error || '工程を変更できませんでした'); return }
      toast(`工程を「${stageLabel(next)}」に変更しました`)
      setPanel(null)
      stagesButton.current?.focus()
      router.refresh()
    })
  }
  return (
    <section aria-label="工程と納期" className="case-route" onKeyDown={e => {
      if (e.key !== 'Escape' || !panel || estimating || pending) return
      e.preventDefault()
      const trigger = panel === 'stages' ? stagesButton : datesButton
      trigger.current?.focus()
      setPanel(null)
    }}>
      <div className="case-route-line">
        <button className="route-switch" type="button" ref={stagesButton}
          aria-expanded={panel === 'stages'} aria-controls="case-stages"
          onClick={() => setPanel(panel === 'stages' ? null : 'stages')}>
          <span className="route-name"><span className="sr-only">現在の工程 </span>
            <strong>{current} / 9 {stageLabel(current)}</strong>
            <ChevronDown size={15} aria-hidden="true" />
          </span>
          <span aria-hidden="true" className="route-track">
            {PROCESS_STAGES.map(s => <span key={s.n} data-stage={s.n === current ? 'now' : s.n < current ? 'past' : 'future'} />)}
          </span>
          <span className="sr-only">全工程を表示</span>
        </button>
        <div role="group" aria-label="希望日と到着日" className="route-schedule">
        <button type="button" className="route-dates" ref={datesButton} aria-expanded={panel === 'dates'}
          aria-controls="case-dates" onClick={() => setPanel(panel === 'dates' ? null : 'dates')}>
          <span className="arrival" data-arrival={indicator.tone}>
            <span>{outlook.title}</span>
            {etaFrom && outlook.date && etaFrom!==outlook.date && <time dateTime={etaFrom}>{dateText(etaFrom)} 〜 </time>}
            {outlook.date ? <time dateTime={outlook.date}>{dateText(outlook.date)}</time> : <strong>{outlook.source === 'receipt' ? '記録なし' : '未算出'}</strong>}
            {(outlook.comparison || indicator.note) && <b>{[outlook.comparison,indicator.note].filter(Boolean).join(' ・ ')}</b>}
            {outlook.excludesInspection && <span className="arrival-partial">検査日数を除く</span>}
          </span>
          <span className="stage-due">
            {agreedOn ? <><span>合意納期</span><time dateTime={agreedOn}>{dateText(agreedOn)}</time></>
              :dueDate && <><span>希望納期</span><time dateTime={dueDate}>{dateText(dueDate)}</time></>}
            {outlook.kind==='actual'&&!complete ? <strong>{confirmedArrival?'受領済み':'受領確認中'}</strong> : <DaysLeftBadge value={left}/>}
          </span>
          <span className="sr-only">日付の根拠{canPlan && 'と試算'}</span>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
          <div id="case-dates" hidden={panel !== 'dates'} className="route-basis">
            <p>{outlook.basis}</p>
            {agreedOn&&dueDate&&<p>希望納期　{dateText(dueDate)} ・ 合意納期　{dateText(agreedOn)}</p>}
            {trial}
            {estimating && <DeliveryTrial desired={agreedOn || dueDate} agreement={!!agreedOn} today={today} plan={delivery} close={() => setEstimating(false)} />}
          </div>
        </div>
      </div>
      <div id="case-stages" hidden={panel !== 'stages'}>
        <ProcessBar stage={current} selected={selected} onSelect={n => { if (onSelect(n)) setPanel(null) }} />
        {children?.(() => setPanel(null))}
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
      </div>
    </section>
  )
}

/** 工場の予定が決まる前の仮計算。実際の製造・出荷記録と切り離し、一切保存しない。 */
function DeliveryTrial({ desired, agreement, today, plan, close }: {
  agreement: boolean
  desired: string | null; today: string; plan: DeliveryFacts; close: () => void
}) {
  const targetLabel=agreement?'合意納期':'希望納期'
  const inspectionRequired = !!plan.inspectionRequired
  const [ship, setShip] = useState(plan.dueOn && plan.dueOn >= today ? plan.dueOn : '')
  const [travel, setTravel] = useState(String(plan.transitDays ?? ''))
  const [check, setCheck] = useState(String(plan.inspectionDays ?? ''))
  const days = (value: string) => /^\d{1,3}$/.test(value) && Number(value) <= 365 ? Number(value) : null
  const latest = shipBy(desired,days(travel),inspectionRequired ? days(check) : 0)
  const estimate = ship && ship >= today ? deliveryOutlook({
    shippedOn: ship, transitDays: days(travel), inspectionRequired,
    inspectionDays: inspectionRequired ? days(check) : null,
  }, desired, today) : null
  return <WorkDialog title="到着日を試算" close={close}>
    <div className="hub-form delivery-trial">
      <p>工場を出る日と日数を仮に決めます。{plan.dueOn && plan.dueOn >= today && '最初は完成予定日に出荷する想定です。'}この試算は保存されず、案件の予定も変わりません。</p>
      <label>工場を出る見込日<input type="date" min={today} value={ship} onChange={e => setShip(e.target.value)} /></label>
      <label>輸送にかかる日数<input inputMode="numeric" placeholder="0〜365" value={travel} onChange={e => setTravel(e.target.value)} /></label>
      {inspectionRequired && <label>食品検査にかかる日数<input inputMode="numeric" placeholder="0〜365" value={check} onChange={e => setCheck(e.target.value)} /></label>}
      <div role="status" aria-live="polite" className="trial-result">
        {estimate?.date ? <>
          <p>試算した到着日　<strong>{dateText(estimate.date)}</strong></p>
          <p>{desired ? `${targetLabel} ${dateText(desired)} ・ ${agreement?compareDay(estimate.date,desired,'合意日'):estimate.comparison}` : '希望納期は未設定です。'}</p>
        </> : ship && ship < today ? '工場を出る日は今日以降で指定してください。'
          : '日付と日数をすべて入力してください。日数は0〜365の整数です。'}
        {latest && <p>{targetLabel}から逆算した出荷の目安　<strong>{dateText(latest)}</strong> まで{latest < today && '（経過しています）'}</p>}
      </div>
      <div className="ux-actions"><button type="button" className="ux-secondary" onClick={close}>案件に戻る</button></div>
    </div>
  </WorkDialog>
}
