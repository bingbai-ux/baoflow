'use client'

import { useState, type FormEvent } from 'react'
import { Check } from 'lucide-react'
import type { Review } from '../../lib/growth/sales'

const conditions = [
  ['facts','相談内容と商品の事実が一致'],['terms','利用許諾と表現の条件を確認'],
  ['rights','素材の利用権を確認'],['brand','ブランド基準に適合'],
  ['manufacturing','未確定の価格・納期・製造を約束していない'],
] as const
const axes = [
  ['strategy','提案の目的'],['relevance','顧客の理解'],['originality','独自性'],
  ['clarity','伝わりやすさ'],['action','次の行動'],
] as const

export function QualityReview({onReview,busy}:{onReview:(result:Review)=>void;busy:boolean}) {
  const [problem,setProblem]=useState('')
  const [count,setCount]=useState(0)
  const ready=count===conditions.length
  function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const hold=(e.nativeEvent as SubmitEvent).submitter?.getAttribute('value')==='hold'
    const data=new FormData(e.currentTarget)
    const checks=Object.fromEntries(conditions.map(([key])=>[key,data.has(key)])) as Review['checks']
    const scores=Object.fromEntries(axes.map(([key])=>[key,data.get(key)?Number(data.get(key)):null])) as Review['scores']
    const note=String(data.get('note')??'').trim()
    if (!note) {
      setProblem('営業への申し送りに理由を記入してください。')
      e.currentTarget.querySelector('textarea')?.focus()
      return
    }
    if (!hold && (!Object.values(checks).every(Boolean) || !Object.values(scores).every(n=>n!==null && n>=1 && n<=5))){
      setProblem('未確認の項目があります。すべての項目を確認するか、保留してください。')
      return
    }
    setProblem('')
    onReview({checks,scores,note,decision:hold?'hold':'recommend'})
  }
  return <form className="proposal-review" onSubmit={submit}>
    <fieldset onChange={e=>setCount(e.currentTarget.querySelectorAll('input:checked').length)}>
      <legend>営業に戻す前の確認 <small aria-live="polite">{count} / {conditions.length} 項目</small></legend>
      <details>
        <summary>判断に使う情報を見る</summary>
        <p>模擬相談の紙カップは350ml。案内に使えるのは相談の目的と容量のみです。写真やロゴは使わず、確定していない料金・納期・製造条件は約束しません。</p>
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
    <label>営業への申し送り
      <textarea required rows={2} maxLength={300} name="note" placeholder="提案に残したい点や、次に確認すること"/>
    </label>
    {problem && <p role="alert">{problem}</p>}
    <div className="proposal-actions">
      <button className="ux-primary" type="submit" disabled={busy||!ready}><Check size={17} aria-hidden/>確認結果を営業に戻す</button>
      <button className="ux-secondary" type="submit" formNoValidate value="hold" disabled={busy}>保留する</button>
    </div>
  </form>
}
