'use client'

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight, Check, ChevronDown, ClipboardCheck, History, MessageSquareText, ShieldCheck, UserRound } from 'lucide-react'
import { QualityReview } from './quality-review'
import { renderPlan } from '../../lib/growth/editorial'
import { axes, conditions, requireReview, type Review } from '../../lib/growth/review'
import './proposal.css'

import type { connectCreativeService } from '../../lib/growth/creative-owner'

type Desk=ReturnType<typeof connectCreativeService>['desk']
type Receipt=Awaited<ReturnType<Desk['recheck']>>
type Verdict=Awaited<ReturnType<Desk['decideRevision']>>
type Copy=Extract<Receipt,{state:'review'}>
type Props={
  lookupAction:()=>Promise<Receipt>
  submitAction:(stamp:string,version:string,decision:Review)=>Promise<Verdict>
}

// The server only projects a second submission with this verified history.
// The stamp covers the case, assignment, medium and the four original entries.
const receipt=[
  ['制作を依頼','集客責任者'],['初稿を提出','制作担当'],
  ['修正を依頼','審査担当'],['第2稿を再提出','制作担当'],
]
const titles={
  ready:'修正した原稿が届きました',review:'第2稿を審査',confirm:'審査結果の確認',
  unknown:'記録の結果を確認してください',adopted:'第2稿を社内で採用しました',
  held:'第2稿を保留にしました',revoked:'審査の条件を確認できません',loading:'審査の条件を確認しています',
}
type Step=keyof typeof titles

export function CreativeRecheck({lookupAction,submitAction}:Props){
  const [step,show]=useState<Step>('loading')
  const [busy,lock]=useState(false)
  const [copy,display]=useState<Copy>()
  const [decision,choose]=useState<Review>()
  const [problem,report]=useState('')
  const [covered,cover]=useState(false)
  const header=useRef<HTMLHeadingElement>(null)
  const current=useRef<{stamp:string;version?:string}|undefined>(undefined)
  const pending=useRef(false)
  const uncertain=useRef(false)
  const changed=useRef(false)
  const active=useRef(false)
  const closed=useRef(false)
  const visible=!!copy&&['ready','review','confirm'].includes(step)
  const final=step==='adopted'||step==='held'
  const hold=decision?.decision==='hold'
  const action=hold?'保留を記録する':'第2稿を社内で採用'
  const history=final?[...receipt,[step==='held'?'第2稿を保留':'第2稿を社内で採用','審査担当']]:receipt
  useLayoutEffect(()=>{
    if(step==='loading')return
    header.current?.focus({preventScroll:true})
    header.current?.closest('.creative-recheck')?.scrollIntoView({block:'start',behavior:'instant'})
  },[step])

  const check=useCallback(async function inspect(next?:'review'|'confirm',save?:Review){
    if(closed.current||pending.current||!active.current)return
    pending.current=true
    lock(true)
    report('')
    const expected=current.current
    try{
      if(save)uncertain.current=true
      const result=save&&expected?.version
        ?await submitAction(expected.stamp,expected.version,save)
        :await lookupAction()
      if(!active.current)return
      if(result.state==='unknown')throw Error()
      if(result.state==='blocked'||(expected&&result.stamp!==expected.stamp)) {
        closed.current=true
      }else if(result.state==='review'){
        if(expected&&result.version!==expected.version)closed.current=true
        else if(uncertain.current){
          // No repeated write, including when the read model is behind.
          report('まだ記録を確認できません。元の受付で結果をご確認ください。')
          show('unknown')
        }else{
          current.current={stamp:result.stamp,version:result.version}
          display(result)
          if(!expected||next)show(next??'ready')
        }
      }else{
        current.current={stamp:result.stamp}
        uncertain.current=false
        display(undefined)
        choose(undefined)
        show(result.state)
      }
    }catch{
      if(!uncertain.current)closed.current=true
      else{
        display(undefined)
        choose(undefined)
        show('unknown')
      }
    }finally{
      pending.current=false
      if(active.current){
        if(closed.current){
          display(undefined)
          choose(undefined)
          report('')
          show('revoked')
        }
        lock(false)
        if(changed.current&&!document.hidden&&!closed.current){
          changed.current=false
          void inspect()
        }else if(!document.hidden||closed.current)cover(false)
      }
    }
  },[lookupAction,submitAction])

  useEffect(()=>{
    active.current=true
    const hide=()=>{if(!closed.current){cover(true);changed.current=true}}
    const resume=()=>{
      if(closed.current)return
      if(document.hidden){hide();return}
      if(!changed.current||pending.current)return
      changed.current=false
      void check()
    }
    void check()
    window.addEventListener('pagehide',hide)
    window.addEventListener('pageshow',resume)
    document.addEventListener('visibilitychange',resume)
    return ()=>{
      active.current=false
      window.removeEventListener('pagehide',hide)
      window.removeEventListener('pageshow',resume)
      document.removeEventListener('visibilitychange',resume)
    }
  },[check])

  function select(result:Review){
    if(pending.current||step!=='review'||!copy)return
    try{
      requireReview(result)
      if(result.decision==='revise')throw Error()
      choose(result)
      void check('confirm')
    }catch{report('確認内容と判断理由を見直してください。')}
  }
  function save(){
    if(step==='confirm'&&copy&&decision&&!uncertain.current)void check(undefined,decision)
  }
  return <section className="proposal-work creative-recheck" aria-busy={busy}>
    <style>{`
      .creative-recheck .proposal-crumb {justify-content:space-between}
      .creative-recheck .proposal-crumb span {display:flex;gap:6px;align-items:center}
      .creative-recheck .proposal-note {margin-top:16px;gap:10px;padding:15px}
      .creative-recheck .proposal-note b {color:var(--ink)}
      .creative-recheck article p {font-size:15px;line-height:1.95;white-space:pre-wrap}
      .creative-recheck .proposal-meta {margin-bottom:13px}
      .creative-recheck .decision {margin-block:18px 0;font-size:14px;border-top:var(--rule);padding-top:18px}
      .creative-recheck .decision p {white-space:pre-wrap;line-height:1.8;margin-top:9px}
      .creative-recheck .review-values {margin-top:14px;border-bottom:var(--rule)}
      .creative-recheck .review-values summary {display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none;flex-wrap:wrap}
      .creative-recheck .review-values summary::-webkit-details-marker {display:none}
      .creative-recheck .review-values summary b {display:inline-flex;align-items:center;gap:3px;margin-left:auto;color:var(--active);font-weight:550}
      .creative-recheck .review-values[open] summary svg {transform:rotate(180deg)}
      .creative-recheck .review-values h3 {margin:4px 0 6px;font-size:13px}
      .creative-recheck .review-values dl {display:block;margin:0 0 14px;padding:0}
      .creative-recheck .review-values dl>div {display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding-block:6px;line-height:1.55}
      .creative-recheck .review-values dl>div+div {border-top:var(--rule)}
      .creative-recheck .review-values dt {min-width:0}
      .creative-recheck .review-values dd {flex-shrink:0;margin:0;white-space:nowrap;font-weight:550;font-variant-numeric:tabular-nums}
      .creative-recheck .review-values dd svg {display:inline;vertical-align:middle;color:var(--active);margin-right:3px}
      .creative-recheck .steps {margin:20px 0 6px;padding:0;list-style:none}
      .creative-recheck .steps li {display:flex;align-items:flex-start;gap:12px;position:relative;min-height:60px}
      .creative-recheck .steps li:not(:last-child)::before {content:'';position:absolute;left:10px;top:23px;bottom:2px;border-left:var(--rule)}
      .creative-recheck .steps li>span {display:grid;place-items:center;width:21px;height:21px;border-radius:50%;background:var(--row);color:var(--muted)}
      .creative-recheck .steps li:last-child>span {background:var(--active);color:white}
      .creative-recheck .steps strong {font-weight:550;font-size:14px}
      .creative-recheck .steps small {display:block;margin-top:3px}
      .creative-recheck [hidden] {display:none}
      @media(max-width:750px){.creative-recheck .proposal-crumb {font-size:12px}.creative-recheck article p {font-size:14px}}
    `}</style>
    <div className="proposal-crumb"><span>集客　/　原稿の再審査</span><span><UserRound size={15} aria-hidden/>審査担当</span></div>
    <header className="proposal-title"><div>
      <h1>原稿の再審査</h1>
      <p>社内確認用 · 掲載や配信は行いません</p>
    </div></header>
    <div className="proposal-columns" hidden={covered}>
      <section className="proposal-focus" aria-labelledby="creative-status">
        {step!=='loading'&&step!=='revoked'&&<div className="proposal-meta"><span><ClipboardCheck size={15} aria-hidden/>第2稿</span><span>{visible?'次の担当　審査担当':'外部公開なし'}</span></div>}
        <h2 id="creative-status" ref={header} tabIndex={-1}>{titles[step]}</h2>
        {visible&&copy&&<>
          {step!=='confirm'&&<div className="proposal-note"><MessageSquareText size={18} aria-hidden/>
            <div><b>前回の指摘</b>{copy.previous}</div></div>}
          <article><h3>改稿後の本文<span>第2稿</span></h3><p>{copy.text}</p></article>
          {step==='ready'&&<div className="proposal-actions">
            <button className="ux-primary" disabled={busy} onClick={()=>void check('review')}>第2稿を審査する<ArrowRight size={17} aria-hidden/></button>
          </div>}
          {step!=='ready'&&<div hidden={step!=='review'}>
            <QualityReview onReview={select} busy={busy||step!=='review'} canRevise={false} marketing permitted
              guidance="前回の指摘と改稿後の本文を照合してください。確認できない条件があれば、理由を添えて保留にします。"
              notice={<p className="proposal-help">修正依頼は1回までです。さらに修正が必要なときは理由を添えて保留にします。次の画面で結果を確定します。</p>}/>
          </div>}
          {step==='confirm'&&decision&&<>
            <div className="decision"><h3>{hold?'保留の理由':'社内採用の理由'}</h3><p>{decision.note}</p></div>
            <details className="review-values">
              <summary>
                <span>必須確認 {conditions.filter(([key])=>decision.checks[key]).length}/{conditions.length}件</span>
                <span>評価入力 {axes.filter(([key])=>decision.scores[key]!==null).length}/{axes.length}件</span>
                <b>内訳<ChevronDown size={16} aria-hidden/></b>
              </summary>
              <h3>必須項目</h3>
              <dl>{conditions.map(([key,label])=><div key={key}>
                <dt>{label}</dt>
                <dd>{decision.checks[key]?<><Check size={14} aria-hidden/>確認済み</>:'未確認'}</dd>
              </div>)}</dl>
              <h3>品質の評価</h3>
              <dl>{axes.map(([key,label])=><div key={key}>
                <dt>{label}</dt>
                <dd>{decision.scores[key]===null?'未評価':decision.scores[key]+' / 5'}</dd>
              </div>)}</dl>
            </details>
            <p className="proposal-muted">{hold?'この版の利用を保留します。':'採用しても掲載や配信は始まりません。'}</p>
            <div className="proposal-actions">
              <button className="ux-primary" disabled={busy} onClick={save}><Check size={17} aria-hidden/>{action}</button>
              <button className="ux-secondary" disabled={busy} onClick={()=>void check('review')}>審査を見直す</button>
            </div>
          </>}
        </>}
        {step==='unknown'&&<>
          <p className="proposal-muted">記録時に応答が途切れました。再登録せず、元の受付で第2稿の結果を照会してください。</p>
          <div className="proposal-actions"><button className="ux-primary" disabled={busy} onClick={()=>void check()}>元の受付を確認<ArrowRight size={17} aria-hidden/></button></div>
        </>}
        {final&&<p className="proposal-muted">{step==='adopted'?'集客責任者が制作履歴で採用した版を確認できます。掲載や配信は行っていません。':'集客責任者が制作履歴で保留を確認できます。この版は利用できません。'}</p>}
        {step==='revoked'&&<p className="proposal-muted">本文と審査内容を非表示にしました。案件の担当者に審査権限と原稿の版、素材の利用範囲を確認してください。</p>}
        {problem&&<p role="alert">{problem}</p>}
      </section>
      {step!=='loading'&&step!=='revoked'&&<aside aria-label="制作履歴">
        <h2><History size={17} aria-hidden/>制作履歴</h2>
        <ol className="steps">{history.map(([what,who])=><li key={what}>
          <span><Check size={13} strokeWidth={2.5} aria-hidden/></span><div><strong>{what}</strong><small>{who}</small></div>
        </li>)}</ol>
        {visible&&<p className="proposal-ok"><ShieldCheck size={16} aria-hidden/>社内審査の利用許可あり</p>}
      </aside>}
    </div>
  </section>
}
