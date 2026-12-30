'use client'

import * as React from 'react'
import { trialDelivery, type ForecastPlan, type Trial } from '@/lib/handoffs/forecast'
import { showRange } from '@/lib/handoffs/domain'
import { dateText, diffDays } from '@/lib/process/delivery'
import { todayInJapan } from '@/lib/process/stages'
import { ArrivalCalculator, emptyTrip } from './arrival-calculator'

const button = 'rounded-full border min-h-11 px-3 py-2 font-bold'
const muted = 'text-[var(--muted)]'
type Result = Exclude<Trial, {error: string}>
type Label = '合意日' | '希望日'

function Comparison({ trial, label }: { trial: Result; label: Label }) {
  const { target, latestStart, latestCutoff, daysToStart, selected } = trial
  if (!target) return <p>合意日・希望日が未設定のため、最遅開始日は未確認です。</p>
  const delay = diffDays(target,selected.day)
  const limitingTrip = trial.choices.find(c=>c.cutoff===latestCutoff && c.day<=target)
  const message = delay > 0
    ? selected.from <= target ? `最大${delay}日遅れる可能性` : `${diffDays(target,selected.from)}日以上遅れる見込み`
    : delay === 0 ? '最終日が同日' : `最終日でも${-delay}日早い見込み`
  return <>
    <p>{label} {dateText(target)} ・ <strong>{message}</strong></p>
    {!latestCutoff ? <p>遅い場合でも間に合う便がありません。ほかの便や日程を確認してください。</p> :
      <p>間に合う最終締切　{dateText(latestCutoff)}
        {limitingTrip && (selected.cutoff !== latestCutoff || delay > 0) && <strong>（候補{limitingTrip.number}の場合）</strong>}<br />
        製造の最遅開始日　{latestStart && daysToStart !== null ?
          <strong>{dateText(latestStart)}（{daysToStart < 0 ? `未着手なら${-daysToStart}日超過` :
            daysToStart === 0 ? '今日が期限' : `残り${daysToStart}日`}）</strong> :
          '工場の営業日数が未確認'}</p>}
  </>
}

export type ForecastDraft = { date: string; from: string; basis: string; estimate: string }

// Preview and transfer never save, publish, approve, book or notify.
export function ForecastTrial({ target, label, replace, apply }: {
  target: string | null; label: Label; replace: boolean; apply: (draft: ForecastDraft) => void
}) {
  const [plan,setPlan] = React.useState<ForecastPlan>({
    production:'', quality:'', papers:'', food:'unknown', precheck:'', filing:'unknown', filed:'', inspection:'',
    departures:[emptyTrip], clearance:'', domestic:'', closures:[], verifiedOn:null, factoryDays:'', factoryClosures:[], target,
  })
  const [result,setResult] = React.useState<Trial | null>(null)
  const panel = React.useRef<HTMLDetailsElement>(null)
  const update = (changes: Partial<ForecastPlan>) => {
    setResult(null)
    setPlan(p => ({ ...p,verifiedOn:null,...changes }))
  }
  function transfer(trial: Result) {
    if (trial.asOf !== todayInJapan() || trial.target !== target) {
      setPlan(p => ({ ...p,verifiedOn:null,target }))
      setResult({error:'基準日が変わりました。締切と予定を確認し、もう一度試算してください。'})
      return
    }
    const { day, from } = trial.selected
    apply({ date:day, from:day === from ? '' : from, basis:'schedule', estimate:trial.evidence })
    if (panel.current) {
      panel.current.open = false
      panel.current.querySelector('summary')?.focus()
    }
  }
  return <details ref={panel} className="min-w-0 text-[12.5px] rounded-input border p-2">
    <summary className="min-h-11 cursor-pointer content-center font-bold">準備状況と便の予定から試算する</summary>
    <div className="grid min-w-0 gap-3">
      <p>全数が揃う最後の便について、日本時間の日付で比較します。試算だけでは保存・共有されません。</p>
      <ArrivalCalculator plan={plan} update={update} />
      <label className="flex gap-2 items-start min-h-11">
        <input type="checkbox" className="mt-1" checked={plan.verifiedOn === todayInJapan()}
          onChange={e=>update({verifiedOn:e.target.checked ? todayInJapan() : null})} />
        <span>過去の工程の完了、同日でも間に合う締切時刻、各日数と休業日（土日と追加日）を確認しました。</span>
      </label>
      <p className={muted}>通関と国内配送の休業日が異なる場合や未確認の工程がある場合は、担当者に確認のうえ手動入力してください。</p>
      <button className={button} type="button" onClick={()=>setResult(trialDelivery(plan,todayInJapan()))}>到着見込みを試算</button>
      {result && ('error' in result ? <p role="alert">未確認 ・ {result.error}</p> : <>
        <div role="status" className="grid gap-1 rounded-input bg-[var(--tint)] p-3">
          <strong className="text-[14px]">到着見込み　{showRange(result.selected.from,result.selected.day)}</strong>
          <p>候補{result.selected.number} ・ 集荷締切 {dateText(result.selected.cutoff)}</p>
          <Comparison trial={result} label={label} />
        </div>
        <p>出荷準備 {dateText(result.ready)} → 日本着 {dateText(result.selected.arrives)}<br />
          {result.selected.waitingFor.join('・')}が揃う {dateText(result.selected.gate)} から通関を計算<br />
          通関完了の目安　{showRange(result.selected.releaseFrom,result.selected.release)}</p>
        {result.choices.length > 1 && <details>
          <summary className="cursor-pointer min-h-11 content-center">便を比べて切り替える（{result.choices.length}件）</summary>
          <p className={muted}>最初は到着の最終日が早い便を表示します。便の予約は行いません。</p>
          {result.choices.map(c=><button type="button" key={c.number} aria-pressed={c===result.selected}
            className="block w-full min-h-11 border-t text-left py-2 aria-pressed:font-bold"
            onClick={()=>setResult(trialDelivery(plan,todayInJapan(),c.number))}>
            候補{c.number}{c===result.selected && '（表示中）'} ・ 締切 {dateText(c.cutoff)}<br />到着 {showRange(c.from,c.day)}</button>)}
        </details>}
        {result.excluded.map(reason=><p key={reason}>{reason}</p>)}
        {result.evidence.length > 500 ? <p role="alert">社内用の根拠が500文字を超えるため転記できません。日付と確認した資料を手動で入力してください。</p> :
          <button className={button} type="button" onClick={()=>transfer(result)}>
            {replace ? '入力中の到着日と根拠の種類を試算で置き換える' : '到着見込みと社内の根拠に転記'}
          </button>}
      </>)}
    </div>
  </details>
}
