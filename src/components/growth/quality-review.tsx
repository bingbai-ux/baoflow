'use client'

import { useState, type FormEvent } from 'react'
import { Check } from 'lucide-react'
import type { Review } from '../../lib/growth/sales'

import { axes, conditions } from '../../lib/growth/review'

type Props={onReview:(result:Review)=>void;busy:boolean;canRevise:boolean;marketing:boolean}

export function QualityReview({onReview,busy,canRevise,marketing}:Props) {
  const team=marketing?'集客':'営業'
  const [problem,setProblem]=useState('')
  const [count,setCount]=useState(0)
  const ready=count===conditions.length
  function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const action=(e.nativeEvent as SubmitEvent).submitter?.getAttribute('value')
    const hold=action==='hold'
    const data=new FormData(e.currentTarget)
    const checks=Object.fromEntries(conditions.map(([key])=>[key,data.has(key)])) as Review['checks']
    const scores=Object.fromEntries(axes.map(([key])=>[key,data.get(key)?Number(data.get(key)):null])) as Review['scores']
    const note=String(data.get('note')??'').trim()
    if (!note) {
      setProblem(team+'への申し送りに理由を記入してください。')
      e.currentTarget.querySelector('textarea')?.focus()
      return
    }
    if (!hold && (!Object.values(checks).every(Boolean) || !Object.values(scores).every(n=>n!==null && n>=1 && n<=5))){
      setProblem('未確認の項目があります。すべての項目を確認するか、保留してください。')
      return
    }
    setProblem('')
    onReview({checks,scores,note,decision:hold?'hold':action==='revise'?'revise':'recommend'})
  }
  return <form className="proposal-review" onSubmit={submit}>
    <fieldset onChange={e=>setCount(e.currentTarget.querySelectorAll('input:checked').length)}>
      <legend>{team}に戻す前の確認 <small aria-live="polite">{count} / {conditions.length} 項目</small></legend>
      <details>
        <summary>判断に使う情報を見る</summary>
        <p>模擬相談の紙カップは350ml。案内に使えるのは{marketing?'購入目的':'相談の目的'}と容量のみです。写真やロゴは使わず、確定していない料金・納期・製造条件は約束しません。</p>
      </details>
      {conditions.map(([name,label])=><label key={name}>
        <input name={name} type="checkbox" required />{label}
      </label>)}
    </fieldset>
    <fieldset className="proposal-axes" hidden={!ready} disabled={!ready}><legend>品質の評価 <small>1 低い 〜 5 高い</small></legend>
      {axes.map(([key,name])=><label key={key}>{name}
        <select name={key} required defaultValue="">
          <option value="" disabled>未評価</option>
          {[1,2,3,4,5].map(n=><option key={n} value={n}>{n}</option>)}
        </select>
      </label>)}
    </fieldset>
    {!ready && <p className="proposal-help">5項目がそろうと品質の評価に進めます。</p>}
    <label>{team}への申し送り
      <textarea required rows={2} maxLength={300} name="note" placeholder="提案に残したい点や、次に確認すること"/>
    </label>
    {canRevise&&ready&&<p className="proposal-help">質問をひとつに絞る修正は1回までです。ほかの修正は保留して担当者に戻してください。</p>}
    {problem && <p role="alert">{problem}</p>}
    <div className="proposal-actions">
      <button className="ux-primary" type="submit" disabled={busy||!ready}><Check size={17} aria-hidden/>確認結果を{team}に戻す</button>
      {canRevise&&<button className="ux-secondary" type="submit" value="revise" disabled={busy||!ready}>修正を依頼</button>}
      <button className="ux-secondary" type="submit" formNoValidate value="hold" disabled={busy}>保留する</button>
    </div>
  </form>
}
