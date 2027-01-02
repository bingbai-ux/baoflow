'use client'

import { useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import type { Review } from '../../lib/growth/sales'

import { axes, conditions } from '../../lib/growth/review'

type Props={onReview:(result:Review)=>void;busy:boolean;canRevise:boolean;marketing:boolean;notice:ReactNode;permitted:boolean;guidance?:string}

function nextField(form:HTMLFormElement){
  const unchecked=form.querySelector<HTMLInputElement>('input[type=checkbox]:not(:checked)')
  const unscored=Array.from(form.querySelectorAll<HTMLSelectElement>('select:not(:disabled)')).find(item=>!item.value)
  const target=unchecked??unscored??form.querySelector('textarea')
  if(target instanceof HTMLElement)target.focus()
}

export function QualityReview({onReview,busy,canRevise,marketing,notice,permitted,guidance}:Props) {
  const team=marketing?'集客':'営業'
  const [problem,setProblem]=useState('')
  const [count,setCount]=useState(0)
  const [scored,setScored]=useState(0)
  const [reason,setReason]=useState(false)
  const ready=count===conditions.length
  const locked=busy||permitted!==true
  const complete=!locked&&ready&&scored===axes.length&&reason
  function countScores(form:HTMLFormElement){
    setScored(Array.from(form.querySelectorAll('select')).filter(item=>item.value).length)
  }
  const form=useRef<HTMLFormElement>(null)
  const advance=useRef<HTMLInputElement|HTMLSelectElement|null>(null)
  // Move only on explicit keyboard input. The next fieldset must be enabled
  // before moving from the last checkbox into the first empty score.
  useLayoutEffect(()=>{
    if(form.current&&advance.current instanceof HTMLInputElement&&advance.current.checked&&
        advance.current===document.activeElement)nextField(form.current)
    advance.current=null
  },[count])
  function keyDown(e:KeyboardEvent<HTMLFormElement>){
    const field=e.target
    if(e.nativeEvent.isComposing||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||locked)return
    if(field instanceof HTMLInputElement&&field.type==='checkbox'&&e.key===' '){
      if(e.repeat)e.preventDefault()
      else advance.current=field.checked?null:field
    }
    if(field instanceof HTMLSelectElement&&/^[1-5]$/.test(e.key)){
      e.preventDefault()
      if(e.repeat)return
      advance.current=field.value?null:field
      field.value=e.key
      countScores(e.currentTarget)
    }
  }
  function keyUp(e:KeyboardEvent<HTMLFormElement>){
    if(e.target===advance.current&&e.target instanceof HTMLSelectElement&&e.key===e.target.value){
      advance.current=null
      nextField(e.currentTarget)
    }
  }
  function submit(e:FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const action=(e.nativeEvent as SubmitEvent).submitter?.getAttribute('value')
    // Holding an incomplete review still records a decision on the receipt.
    if(locked || (action==='revise'&&!canRevise))return
    if(action!=='hold'&&action!=='revise'&&action!=='recommend'){
      setProblem('審査結果を選んでください。')
      return
    }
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
  return <form ref={form} className="proposal-review" onSubmit={submit} onKeyDown={keyDown} onKeyUp={keyUp}
    onBlur={()=>{advance.current=null}}>
    <fieldset disabled={locked} onChange={e=>{
      setCount(e.currentTarget.querySelectorAll('input:checked').length)
      setScored(0)
    }}>
      <legend>{team}に戻す前の確認 <small aria-live="polite">{count} / {conditions.length} 項目</small></legend>
      <details>
        <summary>判断に使う情報を見る</summary>
        {guidance?<p>{guidance}</p>:(
          <p>模擬相談の紙カップは350ml。案内に使えるのは{marketing?'購入目的':'相談の目的'}と容量のみです。写真やロゴは使わず、確定していない料金・納期・製造条件は約束しません。</p>
        )}
      </details>
      <p className="proposal-keys">スペースで確認、数字の1〜5で評価すると次の欄に進みます。</p>
      {conditions.map(([name,label])=><label key={name}>
        <input name={name} type="checkbox" required />{label}
      </label>)}
    </fieldset>
    <fieldset key={ready?1:0} className="proposal-axes" hidden={!ready} disabled={locked||!ready}><legend>品質の評価 <small>1 低い 〜 5 高い</small></legend>
      {axes.map(([key,name])=><label key={key}>{name}
        <select name={key} required defaultValue="" onChange={e=>countScores(e.currentTarget.form!)}>
          <option value="" disabled>未評価</option>
          {[1,2,3,4,5].map(n=><option key={n} value={n}>{n}</option>)}
        </select>
      </label>)}
    </fieldset>
    {!ready && <p className="proposal-help">5項目がそろうと品質の評価に進めます。</p>}
    <label>{team}への申し送り
      <textarea disabled={locked} required rows={2} maxLength={300} name="note" onChange={e=>{
        setReason(!!e.currentTarget.value.trim())
        if(problem)setProblem('')
      }} placeholder="提案に残したい点や、次に確認すること"/>
    </label>
    {canRevise&&ready&&<p className="proposal-help">質問をひとつに絞る修正は1回までです。ほかの修正は保留して担当者に戻してください。</p>}
    {notice}
    {problem && <p role="alert">{problem}</p>}
    <div className="proposal-actions">
      <button className="ux-primary" type="submit" value="recommend" disabled={!complete}><Check size={17} aria-hidden/>確認結果を{team}に戻す</button>
      {canRevise&&<button className="ux-secondary" type="submit" value="revise" disabled={!complete}>修正を依頼</button>}
      <button className="ux-secondary" type="submit" formNoValidate value="hold" disabled={locked}>保留する</button>
    </div>
  </form>
}
