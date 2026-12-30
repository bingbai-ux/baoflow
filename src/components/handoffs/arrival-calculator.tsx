'use client'

import * as React from 'react'
import type { ForecastPlan } from '@/lib/handoffs/forecast'

const field = 'block min-w-0 rounded-input border min-h-11 px-2 mt-1 w-full text-[14px]'
const button = 'rounded-full border min-h-11 px-3 py-2 font-bold'
const pair = 'grid min-w-0 gap-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,10rem),1fr))]'
const group = 'grid min-w-0 gap-2 border-t pt-2'
const note = 'text-[var(--muted)]'
const calendarFields = {
  production:'製造完了', quality:'製造後の品質確認', papers:'輸入書類の準備',
  precheck:'食品の事前確認完了', filed:'食品届の提出', inspection:'食品届の審査完了',
}

export const emptyTrip = { cutoff:'', leaves:'', arrives:'' }

function ClosureDays({ label, onChange }: { label: string; onChange: (days: string[]) => void }) {
  return <label>{label}（追加の休業日があれば1行に1日）
    <textarea className={field} rows={2} placeholder="2027-01-01" onChange={e=>onChange(e.target.value.split(/\s+/).filter(Boolean))} />
  </label>
}

// These controls belong only to the local estimate, outside the save form.
export function ArrivalCalculator({ plan, update }: { plan: ForecastPlan; update: (changes: Partial<ForecastPlan>) => void }) {
  const date = (name: keyof typeof calendarFields) => <label>{calendarFields[name]}
    <input className={field} type="date" value={plan[name]} onChange={e=>update({[name]:e.target.value})} />
  </label>
  const requirement = (name: 'food' | 'filing', label: string) => <label>{label}
    <select className={field} value={plan[name]} onChange={e=>update({[name]:e.target.value})}>
      <option value="unknown">要否を確認中</option><option value="required">必要</option><option value="not_required">不要と確認済み</option>
    </select>
  </label>
  return <>
    <fieldset className={group}>
      <legend className="font-bold">1　出荷準備と輸入手続き</legend>
      <p className={note}>完了した工程は実績日、これからの工程は確認した予定日を入力します。輸入書類・食品届は並行して準備できます。</p>
      <div className={pair}>{date('production')}{date('quality')}</div>
      {requirement('food','出荷前の食品確認')}
      {plan.food === 'required' && date('precheck')}
      <div className={pair}>{date('papers')}{requirement('filing','輸入時の食品届')}</div>
      {plan.filing === 'required' && <div className={pair}>{date('filed')}{date('inspection')}</div>}
    </fieldset>
    {plan.departures.map((trip,index)=><fieldset key={index} className={group}>
      <legend className="font-bold">2　便の候補 {index+1}</legend>
      <div className={pair}>{(['cutoff','leaves','arrives'] as const).map((key,j)=><label key={key}>{['集荷締切','出発日','日本到着日'][j]}
        <input className={field} type="date" value={trip[key]} onChange={e=>update({
          departures:plan.departures.map((d,k)=>k===index ? {...d,[key]:e.target.value} : d),
        })} /></label>)}</div>
    </fieldset>)}
    <div className="flex gap-2 flex-wrap">
      <button className={button} type="button" onClick={()=>update({departures:[...plan.departures,emptyTrip]})}>別の便も比較</button>
      {plan.departures.length>1 && <button className={button} type="button" onClick={()=>update({departures:plan.departures.slice(0,-1)})}>最後の候補を外す</button>}
    </div>
    <fieldset className={group}>
      <legend className="font-bold">3　通関からお届けまで</legend>
      <p className={note}>営業日で入力します。例　2 または 1-3。0は当営業日、1は翌営業日です。土日以外の休業日も確認してください。</p>
      <div className={pair}>{(['clearance','domestic'] as const).map(key=><label key={key}>{key==='clearance'?'通関':'国内配送'}（営業日）
        <input className={field} type="text" autoComplete="off" maxLength={9} value={plan[key]} placeholder="1-3"
          onChange={e=>update({[key]:e.target.value})} /></label>)}</div>
      <ClosureDays label="通関・国内配送" onChange={closures=>update({closures})} />
    </fieldset>
    {plan.target && <details>
      <summary className="min-h-11 cursor-pointer content-center font-bold">製造の最遅開始日も試算する（任意）</summary>
      <div className="grid gap-2">
        <label>製造開始から品質確認完了まで（工場の営業日）
          <input className={field} type="text" maxLength={9} autoComplete="off" value={plan.factoryDays}
            onChange={e=>update({factoryDays:e.target.value})} placeholder="未確認" /></label>
        <ClosureDays label="工場" onChange={factoryClosures=>update({factoryClosures})} />
        <p className={note}>幅がある場合は長い日数で逆算します。工場が土日休業でない場合は日数を空欄にしてください。</p>
      </div>
    </details>}
  </>
}
