import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight, Check, ChevronDown, ClipboardCheck, History, MessageSquareText, ShieldCheck, UserRound } from 'lucide-react'
import { QualityReview } from '../../src/components/growth/quality-review'
import { renderPlan } from '../../src/lib/growth/editorial'
import { axes, conditions, requireReview, type Review } from '../../src/lib/growth/review'
import '../../src/components/growth/proposal.css'

// Isolated design sample only. Use the real permitted copy and review rules,
// no server imports, network, publisher, client identity or stored decisions.
const text=renderPlan({product:'cup',capacityMl:350,purpose:'CREATE'},{topic:'CREATE'},true)
const previous='最初に確認することを、飲み物の量に絞ってください。'
const receipt=[
  ['制作を依頼','集客責任者'],['初稿を提出','制作担当'],
  ['修正を依頼','審査担当'],['第2稿を再提出','制作担当'],
]
const titles={
  ready:'修正した原稿が届きました',review:'第2稿を審査',confirm:'審査結果の確認',
  unknown:'記録の結果を確認してください',adopted:'第2稿を社内で採用しました',
  held:'第2稿を保留にしました',revoked:'利用許可が取り消されました',
}
type Step=keyof typeof titles
type RecordState={revision:2;stage:'adopted'|'held'}
function Recheck({reset}:{reset:()=>void}){
  const [step,show]=useState<Step>('ready')
  const [lost,simulate]=useState(false)
  const [decision,choose]=useState<Review>()
  const [problem,report]=useState('')
  const header=useRef<HTMLHeadingElement>(null)
  const entered=useRef(false)
  const record=useRef<RecordState|null>(null)
  const permitted=useRef(true)
  const visible=['ready','review','confirm'].includes(step)
  const final=step==='adopted'||step==='held'
  const hold=decision?.decision==='hold'
  const action=hold?'保留を記録する':'第2稿を社内で採用'
  const history=final?[...receipt,[step==='held'?'第2稿を保留':'第2稿を社内で採用','審査担当']]:receipt
  useLayoutEffect(()=>{
    if(entered.current){
      header.current?.focus({preventScroll:true})
      window.scrollTo(0,0)
    }
    entered.current=true
  },[step])
  function select(result:Review){
    if(!permitted.current||step!=='review'||record.current)return
    try{
      requireReview(result)
      if(result.decision==='revise')throw Error()
      report('')
      choose(result)
      show('confirm')
    }catch{report('確認内容と判断理由を見直してください。')}
  }
  function save(){
    if(!permitted.current||step!=='confirm'||!decision||record.current)return
    const saved={revision:2,stage:hold?'held':'adopted'} as const
    record.current=saved
    choose(undefined)
    show(lost?'unknown':saved.stage)
  }
  function lookup(){
    const original=record.current
    if(!permitted.current||step!=='unknown')return
    if(!original||original.revision!==2){report('元の受付と原稿の版を確認してください。');return}
    show(original.stage)
  }
  return <main className="proposal-work creative-sample">
    <style>{`
      .creative-sample .proposal-crumb {justify-content:space-between}
      .creative-sample .proposal-crumb span {display:flex;gap:6px;align-items:center}
      .creative-sample .proposal-note {margin-top:16px;gap:10px;padding:15px}
      .creative-sample .proposal-note b {color:var(--ink)}
      .creative-sample article p {font-size:15px;line-height:1.95;white-space:pre-wrap}
      .creative-sample .proposal-meta {margin-bottom:13px}
      .creative-sample .decision {margin-block:18px 0;font-size:14px;border-top:var(--rule);padding-top:18px}
      .creative-sample .decision p {white-space:pre-wrap;line-height:1.8;margin-top:9px}
      .creative-sample .review-values {margin-top:14px;border-bottom:var(--rule)}
      .creative-sample .review-values summary {display:flex;align-items:center;gap:8px;cursor:pointer;list-style:none;flex-wrap:wrap}
      .creative-sample .review-values summary::-webkit-details-marker {display:none}
      .creative-sample .review-values summary b {display:inline-flex;align-items:center;gap:3px;margin-left:auto;color:var(--active);font-weight:550}
      .creative-sample .review-values[open] summary svg {transform:rotate(180deg)}
      .creative-sample .review-values h3 {margin:4px 0 6px;font-size:13px}
      .creative-sample .review-values dl {display:block;margin:0 0 14px;padding:0}
      .creative-sample .review-values dl>div {display:flex;justify-content:space-between;align-items:baseline;gap:10px;padding-block:6px;line-height:1.55}
      .creative-sample .review-values dl>div+div {border-top:var(--rule)}
      .creative-sample .review-values dt {min-width:0}
      .creative-sample .review-values dd {flex-shrink:0;margin:0;white-space:nowrap;font-weight:550;font-variant-numeric:tabular-nums}
      .creative-sample .review-values dd svg {display:inline;vertical-align:middle;color:var(--active);margin-right:3px}
      .creative-sample .steps {margin:20px 0 6px;padding:0;list-style:none}
      .creative-sample .steps li {display:flex;align-items:flex-start;gap:12px;position:relative;min-height:60px}
      .creative-sample .steps li:not(:last-child)::before {content:'';position:absolute;left:10px;top:23px;bottom:2px;border-left:var(--rule)}
      .creative-sample .steps li>span {display:grid;place-items:center;width:21px;height:21px;border-radius:50%;background:var(--row);color:var(--muted)}
      .creative-sample .steps li:last-child>span {background:var(--active);color:white}
      .creative-sample .steps strong {font-weight:550;font-size:14px}
      .creative-sample .steps small {display:block;margin-top:3px}
      .creative-sample .tools label {min-height:44px;display:flex;align-items:center;gap:8px}
      .creative-sample .tools button {font-size:13px;width:100%;margin-block:4px}
      .creative-sample .tools input {accent-color:var(--active);width:17px;height:17px;margin:0}
      .creative-sample [hidden] {display:none}
      @media(max-width:750px){.creative-sample .proposal-crumb {font-size:12px}.creative-sample article p {font-size:14px}}
    `}</style>
    <div className="proposal-crumb"><span>集客　/　原稿の再審査</span><span><UserRound size={15} aria-hidden/>審査担当</span></div>
    <header className="proposal-title"><div>
      <h1>紙カップ選びのご案内</h1>
      <p>新しいカップを探している方へ · 社内確認用</p>
    </div></header>
    <div className="proposal-columns">
      <section className="proposal-focus" aria-labelledby="creative-status">
        <div className="proposal-meta"><span><ClipboardCheck size={15} aria-hidden/>第2稿</span><span>{visible?'次の担当　審査担当':'外部公開なし'}</span></div>
        <h2 id="creative-status" ref={header} tabIndex={-1}>{titles[step]}</h2>
        {visible&&<>
          {step!=='confirm'&&<div className="proposal-note"><MessageSquareText size={18} aria-hidden/>
            <div><b>前回の指摘</b>{previous}</div></div>}
          <article><h3>改稿後の本文<span>350ml · 紙カップ</span></h3><p>{text}</p></article>
          {step==='ready'&&<div className="proposal-actions">
            <button className="ux-primary" onClick={()=>show('review')}>第2稿を審査する<ArrowRight size={17} aria-hidden/></button>
          </div>}
          {step!=='ready'&&<div hidden={step!=='review'}>
            <QualityReview onReview={select} busy={step!=='review'} canRevise={false} marketing permitted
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
              <button className="ux-primary" onClick={save}><Check size={17} aria-hidden/>{action}</button>
              <button className="ux-secondary" onClick={()=>show('review')}>審査を見直す</button>
            </div>
          </>}
        </>}
        {step==='unknown'&&<>
          <p className="proposal-muted">記録時に応答が途切れました。再登録せず、元の受付で第2稿の結果を照会してください。</p>
          <div className="proposal-actions"><button className="ux-primary" onClick={lookup}>元の受付を確認<ArrowRight size={17} aria-hidden/></button></div>
        </>}
        {final&&<p className="proposal-muted">{step==='adopted'?'集客責任者が制作履歴で採用した版を確認できます。掲載や配信は行っていません。':'集客責任者が制作履歴で保留を確認できます。この版は利用できません。'}</p>}
        {step==='revoked'&&<p className="proposal-muted">本文と審査内容を非表示にしました。集客責任者に素材の利用範囲を確認してください。</p>}
        {problem&&<p role="alert">{problem}</p>}
        {(final||step==='revoked')&&<div className="proposal-actions"><button className="ux-secondary" onClick={reset}>見本を最初から試す</button></div>}
      </section>
      {step!=='revoked'&&<aside aria-label="制作履歴">
        <h2><History size={17} aria-hidden/>制作履歴</h2>
        <ol className="steps">{history.map(([what,who])=><li key={what}>
          <span><Check size={13} strokeWidth={2.5} aria-hidden/></span><div><strong>{what}</strong><small>{who}</small></div>
        </li>)}</ol>
        {visible&&<p className="proposal-ok"><ShieldCheck size={16} aria-hidden/>社内審査の利用許可あり</p>}
        {!final&&<details className="tools"><summary>見本の操作</summary>
          {visible&&<label><input type="checkbox" checked={lost} onChange={e=>simulate(e.target.checked)}/>記録時に応答を中断</label>}
          <button className="ux-secondary" onClick={()=>{permitted.current=false;choose(undefined);report('');show('revoked')}}>利用許可の取消を試す</button>
        </details>}
      </aside>}
    </div>
    <footer>操作見本です。入力はこの画面だけで使い、再読込で消えます。</footer>
  </main>
}
export default function CreativeReview(){
  const [version,restart]=useState(0)
  return <Recheck key={version} reset={()=>{window.scrollTo(0,0);restart(v=>v+1)}}/>
}
