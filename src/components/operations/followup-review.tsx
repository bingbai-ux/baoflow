'use client'

import Link from 'next/link'
import { useRef, useState } from 'react'
import { japanTime } from '@/lib/handoffs/domain'
import type { ReviewPolicy } from '@/lib/handoffs/timing'
import { PARTY } from '@/lib/process/work'
import { followupReasons, followupRoute, followupTarget, trialPolicy, trialStage, type Followup } from '@/lib/operations/followup-review'
import styles from './operations.module.css'

const pageSize=25
type Filter='all'|'overdue'|'activity'|'trial'
const labels={all:'すべて',overdue:'期限超過',activity:'連絡あり',trial:'再連絡の候補'}
const stages={overdue:'期限超過',today:'本日期限',soon:'期限間近'}

function Trial({onChange}:{onChange:(value:ReviewPolicy|null)=>void}){
  const [invalid,setInvalid]=useState(false)
  return <details>
    <summary>再連絡のタイミングを試す</summary>
    <p>初回の送信受付と宛先を照合でき、その後の連絡が見つからない依頼を絞り込みます。土日を除く日本時間で試算します。</p>
    <form className={styles.filters+' mt-3'} onChange={()=>{setInvalid(false);onChange(null)}}
      onSubmit={event=>{
        event.preventDefault()
        const data=new FormData(event.currentTarget)
        const value=(key:string)=>String(data.get(key)??'')
        const policy=trialPolicy(value('opens'),value('closes'),value('holidays'),data.has('checked'),value('ahead'),value('interval'))
        setInvalid(!policy)
        onChange(policy)
      }}>
      <label>始業<input name="opens" type="time" required/></label>
      <label>終業<input name="closes" type="time" required/></label>
      <label>休業日（任意）<input name="holidays" placeholder="年-月-日 を空白区切り"/></label>
      <label>期限の何分前から<input name="ahead" type="number" min="0" step="1" required/></label>
      <label>受付から空ける時間（分）<input name="interval" type="number" min="0" step="1" required/></label>
      <label className={styles.check}><input type="checkbox" name="checked" required/>営業時間と休業日を確認しました</label>
      <button type="submit" className="work-primary">候補を確認</button>
    </form>
    {invalid&&<p role="alert" className={styles.problem}>営業時間の順序、休業日の形式（最大93日分）、分数を確認してください。</p>}
    <small>試算は保存しません。送付予約や自動送信も行いません。</small>
  </details>
}

export function FollowupList({rows,asOf}:{rows:Followup[];asOf:number}){
  const listHead=useRef<HTMLDivElement>(null)
  const [filter,setFilter]=useState<Filter>('all')
  const [policy,setPolicy]=useState<ReviewPolicy|null>(null)
  const [offset,setOffset]=useState(0)
  const reset=(tab:Filter)=>{setFilter(tab);setOffset(0)}
  function showResults(next:number){
    setOffset(next)
    listHead.current?.focus({preventScroll:true})
    listHead.current?.scrollIntoView({block:'start'})
  }
  const all=rows.map(row=>({row,stage:trialStage(row,asOf,policy),overdue:Date.parse(row.dueAt)<asOf}))
  const groups={all,overdue:all.filter(x=>x.overdue),activity:all.filter(x=>x.row.reason==='activity'),trial:all.filter(x=>x.stage)}
  const current=groups[filter]
  const total=current.length
  return <>
    <div className={styles.row}>
      <small>{japanTime(new Date(asOf).toISOString())} 時点（日本時間）</small>
      <a href={followupRoute}>最新に更新</a>
    </div>
    {!all.length?<p role="status" className={styles.hint}>回答を待っている依頼はありません。</p>:<>
      <div className={styles.tabs+' scroll-mt-24'} tabIndex={-1} ref={listHead} role="group" aria-label="回答の絞り込み">
        {(Object.keys(labels) as Filter[]).map(f=>f==='trial'&&!policy?null:
          <button key={f} type="button" aria-pressed={filter===f} onClick={()=>reset(f)}>{labels[f]} {groups[f].length}件</button>)}
      </div>
      {total>1&&<small role="status">{total>pageSize?`${offset+1}〜${Math.min(total,offset+pageSize)} / ${total}件 ・ `:''}
        重要な依頼を先に、期限が近い順</small>}
      {filter==='trial'&&<p className={styles.hint}>読み込み時点の試算です。別の手段で回答や連絡がなかったか、案件ごとに確認してください。自動送信はありません。</p>}
      {total===0?<p role="status">条件に合う依頼はありません。</p>:
        <ol aria-label="回答待ちの依頼" start={offset+1} className={styles.deliveryRows}>
          {current.slice(offset,offset+pageSize).map(({row:r,stage,overdue})=>{
            const title=r.code||'番号未設定'
            return <li key={r.id} className={styles.reviewItem}>
              <strong>{r.critical&&<em>重要<br/></em>}{PARTY[r.party]}</strong>
              <div><small>{title}</small><p><bdi>{r.task||'依頼の対象を確認してください'}</bdi></p></div>
              <div><p>{followupReasons[r.reason]}</p>
                <small>{overdue?<em>期限超過 </em>:stage?<em>{stages[stage]} </em>:'回答期限 '}
                  <time dateTime={r.dueAt}>{japanTime(r.dueAt)}</time></small></div>
              <Link href={followupTarget(r)} prefetch={false}
                aria-label={title+' '+PARTY[r.party]+' '+(r.task||'依頼先')+' を確認'}>案件で確認 →</Link>
            </li>
          })}
        </ol>}
      {total>pageSize&&<div className={styles.row}>
        <button className={styles.button} disabled={!offset} type="button" onClick={()=>showResults(offset-pageSize)}>前の25件</button>
        <button className={styles.button} disabled={offset+pageSize>=total} type="button" onClick={()=>showResults(offset+pageSize)}>次の25件</button>
      </div>}
      <Trial onChange={value=>{
        setPolicy(value)
        if(value){setFilter('trial');showResults(0)}
        else if(filter==='trial')reset('all')
      }}/>
    </>}
  </>
}
