'use client'

import * as React from 'react'
import Link from 'next/link'
import { contactCheck, prepareFirstContact, reviewedWording, requestTitle, reviewRequests, type Correspondence } from '@/lib/handoffs/correspondence'
import { japanTime } from '@/lib/handoffs/domain'
import type { HandoffDetails } from '@/lib/handoffs/types'

const muted='text-[12px] text-[var(--muted)]'
const button='min-h-11 text-[var(--accent)] font-semibold'
const labels={email:'メール',wechat:'WeChat',link:'返信ページ',phone:'電話',meeting:'打合せ',memo:'社内メモ'}
const sendState={draft:'未送信',accepted:'送信受付済み・回答は未確認',unknown:'送信結果不明',rejected:'送信失敗'}
type Request = ReturnType<typeof reviewRequests>[number]

export function ContactEvidence({item,check,open,dealId,prepare}:{
  prepare?:(verified:number|null,unanswered:number|null)=>boolean
  dealId?:string
  item:Request; check:ReturnType<typeof contactCheck>; open:Correspondence['open']
}) {
  const [stale,setStale]=React.useState(false)
  const [verified,setVerified]=React.useState<number|null>(null)
  const [unanswered,setUnanswered]=React.useState<number|null>(null)
  const inspect=(channel:'record'|'chat')=>{
    setVerified(null)
    setUnanswered(null)
    open(channel)
  }
  const template=reviewedWording(item,check,verified,unanswered)
  return <div className="space-y-2 py-2 text-[13px] [overflow-wrap:anywhere]">
    <p><bdi>{requestTitle(item)}</bdi></p>
    {!item.recordId && <p className={muted}>
      {item.status ? sendState[item.status] : '送信状況は未確認'} ・ 回答期限　{japanTime(item.dueAt)}（日本時間）
    </p>}
    {check.target ? <p>宛先 ・ <bdi>{check.target.name} 〈{check.target.address}〉</bdi>
      <span className="block text-[12px] text-[var(--muted)]">参照先　{check.target.basis}</span>
    </p> : <p>宛先は未確定です。受信本文からは判断できません。</p>}
    {check.stop && <p className="text-[var(--amber)]">{item.recordId?'受信を確認':item.status==='draft'?'初回の連絡を保留':'催促を保留'} ・ {check.stop}</p>}
    {check.count>0 && <details>
      <summary className="cursor-pointer min-h-11 content-center">受信の根拠を見る（{check.count}件）</summary>
      <p className={muted}>新しい順に3件まで。原文の抜粋です。差出人、依頼との対応、合意は未確認です。</p>
      {check.evidence.map(row=><blockquote key={row.id} className="border-l-2 pl-3 my-2">
        <p className={muted}>{labels[row.channel]} ・ {japanTime(row.when)}（日本時間）
          {row.line>0 && ` ・ 本文 ${row.line}行目`}{row.topic && ' ・ 関連語　'+row.topic}</p>
        <bdi>{row.text || '本文なし'}</bdi>
      </blockquote>)}
    </details>}
    <div className="flex flex-wrap gap-x-4">
      {dealId&&item.recordId&&<Link prefetch={false} className={button+' inline-flex items-center'}
        href={'/deals/'+encodeURIComponent(dealId)+'?worklog=reply&source='+encodeURIComponent(item.recordId)}>
        この受信の要点・応答を照合</Link>}
      <button className={button} type="button" onClick={()=>inspect('record')}>トークで照合</button>
      <button className={button} type="button" onClick={()=>inspect('chat')}>個別チャットを確認（既読になります）</button>
    </div>
    {check.template && check.target && <fieldset>
      <legend className={muted}>案件を読み込んだ時点の情報です。最新の連絡を確認すると定型文を表示できます。確認内容は保存されません。</legend>
      <label className="flex gap-2 min-h-11 items-center">
        <input type="checkbox" checked={verified!==null} onChange={e=>setVerified(e.currentTarget.checked?Date.now():null)}/>
        {check.template==='ask'?'上の宛先が今回の連絡先です':'上の宛先と前回の送付先が一致しています'}
      </label>
      <label className="flex gap-2 min-h-11 items-center">
        <input type="checkbox" checked={unanswered!==null} onChange={e=>setUnanswered(e.currentTarget.checked?Date.now():null)}/>
        {check.template==='ask'?'別の手段でも未連絡です':'チャットやメールを含め、回答や再連絡はありません'}
      </label>
      {verified!==null && unanswered!==null && !template && <p role="alert">案件を読み直し、現在の回答期限を確認してください。</p>}
      {template && <div className="bg-[var(--row)] p-3 space-y-2 rounded-input">
        <strong>{check.template==='ask'?'確認依頼':'催促'}の文例</strong>
        <p lang="ja">{template.ja}</p>
        {template.zh && <p lang="zh-CN"><span className={muted} lang="ja">中国語訳　</span>{template.zh}</p>}
        <p className={muted}>定型文です。案件の情報や受信本文は含みません。ここからは送信されません。</p>
        {check.template==='ask'&&prepare&&<button className={button} type="button" onClick={()=>{
          const moved=prepare(verified,unanswered)
          setStale(!moved)
          if(moved){setVerified(null);setUnanswered(null)}
        }}>トークで文案を編集する</button>}
        {stale&&<p role="alert">宛先や前回の送付を確認できません。再読み込みして送付履歴を確認してください。</p>}
      </div>}
    </fieldset>}
  </div>
}

export function ContactReview({dealId,details,correspondence:c,now,refresh}:{
  refresh?:()=>void
  dealId:string;details:HandoffDetails;correspondence:Correspondence;now:number
}) {
  const items=reviewRequests(dealId,details,c)
  const [choice,setChoice]=React.useState<string|null>(c.focusId||null)
  const [expanded,setExpanded]=React.useState(false)
  const box=React.useRef<HTMLDetailsElement>(null)
  React.useEffect(()=>{
    const container=box.current
    if(!container||!c.focusId||window.location.hash!=='#handoff-'+dealId)return
    container.open=true
    container.querySelector('summary')?.focus({preventScroll:true})
    container.scrollIntoView({block:'start'})
  },[c.focusId,dealId])
  if (!items.length&&!c.focusId) return null
  const item=choice ? items.find(x=>x.id===choice) : items[0]
  const check=item && expanded ? contactCheck(dealId,details,c,item,now) : null
  return <details ref={box} className="border-t scroll-mt-24" onToggle={e=>{
    if(e.target===e.currentTarget) setExpanded(e.currentTarget.open)
  }}>
    <summary className="cursor-pointer font-semibold min-h-11 content-center">受信・返信の確認　{items.length}件</summary>
    {expanded && <>
      {c.focusId&&<Link className={button+' inline-flex items-center'} prefetch={false} href="/analytics/operations/follow-up">
        ← 回答待ちの一覧に戻る
      </Link>}
      {!item&&<p role="status">指定の依頼は変更されたか、回答待ちの対象から外れました。</p>}
      {(items.length>1 || (!item&&items.length>0)) && <label className="block text-[13px]">確認する連絡
        <select className="block w-full min-w-0 min-h-11 border rounded-input" value={item?.id||''}
          onChange={e=>setChoice(e.currentTarget.value)}>
          {!item && <option value="" disabled>記録が変わりました。確認する連絡を選んでください</option>}
          {items.map(x=><option key={x.id} value={x.id}>{requestTitle(x)}</option>)}
        </select>
      </label>}
      {item && check && <ContactEvidence key={[item.id,now,item.status,check.target?.address,check.stop].join('/')}
        dealId={dealId} item={item} check={check} open={c.open}
        prepare={c.prepare&&c.context.mailReady&&refresh?(verified,unanswered)=>{
          const draft=prepareFirstContact(dealId,details,c,item,verified,unanswered,Date.now(),crypto.randomUUID(),refresh)
          if(!draft||!c.prepare)return false
          c.prepare(draft)
          return true
        }:undefined}/>}
    </>}
  </details>
}
