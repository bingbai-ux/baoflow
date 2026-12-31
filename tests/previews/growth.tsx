import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, BookOpen, CalendarDays, Check, CirclePause, ClipboardCheck, Coffee, ShieldCheck, UserRound } from 'lucide-react'
import { QualityReview } from '../../src/components/growth/quality-review'
import { assess } from '../../src/lib/growth/lead'
import type { Draft, Review } from '../../src/lib/growth/sales'
import { projectOutcome } from '../../src/lib/growth/outcome'
import { adviseGrowth } from '../../src/lib/growth/director'
import { account, event, exercise, example, facts, reviewer, task, corrected, correctedFacts, director, conditions } from '../fixtures/growth'
import { exerciseNow, sales, paperCup } from '../fixtures/standard-cup'
import { previewPermission } from './growth-permission'
import '../../src/components/growth/proposal.css'

const labels = {
  start:['営業担当','提案の下書きを作る','相談内容をもとに質問をまとめます。お客様には送信しません。'],
  draft:['営業担当','下書きを確認する','相談の内容と合っているかを確認し、別の担当者に回します。'],
  review:['審査担当','この提案を営業に戻せますか','確認できない項目があれば、理由を記入して保留してください。'],
  reviewed:['営業担当','審査結果を確認する','実際の連絡は行いません。この相談が成約した場合の記録を確認できます。'],
  result:['営業担当','成約後の記録','同じ法人の商談と紙カップ案件を照合しました。金額はすべて模擬データです。'],
  revise:['営業担当','下書きを修正する','申し送りに沿って、最初の質問をひとつに絞ります。修正は1回までです。'],
  advice:['施策責任者','次の施策を検討','同じ受注から、案内にかかった費用と追加施策の条件を確認します。'],
  hold:['営業担当','提案を保留中','顧客情報と審査記録を確認してください。保留中は提案を進められません。'],
  stop:['営業担当','連絡を停止しました','同じ法人・連絡先への案内は行いません。作成済みの下書きも利用できません。'],
}
type Step=keyof typeof labels
const yen=(value:number|null)=>value===null?'未確認':value.toLocaleString('ja-JP')+'円'
const hours=(Date.parse(exerciseNow)-Date.parse(task.since))/3600000

function Case({reset}:{reset:()=>void}) {
  const [marketing,setMarketing]=useState(false)
  const session=useMemo(()=>exercise(undefined,undefined,marketing?'marketing':'sales'),[marketing])
  const [verified,setVerified]=useState<{session:typeof session;step:Step;info:Awaited<ReturnType<typeof previewPermission>>|null}>()
  const [revision,setRevision]=useState(false)
  const active=revision?corrected:event
  const resultFacts=revision?correctedFacts:facts
  const [advice,setAdvice]=useState<ReturnType<typeof adviseGrowth>>()
  const {flow,engine,source}=session
  const [draft,setDraft]=useState<Draft>()
  const [outcome,setOutcome]=useState<ReturnType<typeof projectOutcome>>()
  const [step,setStep]=useState<Step>('start')
  const [busy,setBusy]=useState(false)
  const [problem,setProblem]=useState('')
  const title=useRef<HTMLHeadingElement>(null)
  const working=useRef(false)
  const [owner,heading,description]=labels[step].map(text=>marketing
    ? text.replaceAll('営業','集客').replaceAll('提案','原稿'):text)
  const review=flow.reviews.at(-1)
  const stopped=step==='stop'
  const final=['stop','hold','result','advice'].includes(step)
  const taskHeading=step==='start'?(marketing?'新店向けの集客原稿を準備':task.action):heading
  const decision=step==='review'||step==='start'
  const permission=verified?.session===session&&verified.step===step ? verified.info : undefined
  useEffect(()=>{
    if(stopped)return
    let current=true
    previewPermission(session,active,marketing,step==='review').then(
      info=>{if(current)setVerified({session,step,info})},
      ()=>{if(current)setVerified({session,step,info:null})},
    )
    return ()=>{current=false}
  },[active,marketing,session,step,stopped])
  const notice=<div className="proposal-permission" role="group" aria-label="今回の用途と根拠">
    {permission ? <>
      <p className="proposal-ok"><ShieldCheck size={16} aria-hidden/>{permission.label}</p>
      <p>根拠　{permission.basis}</p>
      {step==='review'&&<p>未確認　価格・納期・製造条件</p>}
      <p>{marketing?'購入目的と容量のみ。公開不可。':'相談の目的と容量のみ。送信不可。'}</p>
    </> : <p role={permission===null?'alert':'status'}>{permission===null?
      (marketing?'集客原稿の利用許可':'営業案内の同意')+'を確認できません。':'利用条件を確認中です。'}</p>}
  </div>
  // Move focus with the committed step, never in a later frame that can
  // steal the first keystroke from the reviewer.
  useLayoutEffect(()=>{
    if(step!=='start')title.current?.focus({preventScroll:true})
    window.scrollTo(0,0)
  },[step])
  const move=setStep
  async function change(run:()=>Promise<Step>){
    if(working.current || final)return
    working.current=true
    setBusy(true)
    try{
      const next=await run()
      if(!engine.stopped)move(next)
    } catch {
      if(!engine.stopped) {
        setProblem('照合できませんでした。受付記録と利用範囲を確認してください。')
        move('hold')
      } else if(source.decision!=='stopped') {move('hold');setProblem('処理を停止しました。受付と費用を確認してください。')}
    } finally {working.current=false;setBusy(false)}
  }
  function prepare(){
    void change(async()=>{
      if(step==='revise')source.revise()
      const result=await flow.prepare(step==='revise'?corrected:active,sales)
      if(step==='revise')setRevision(true)
      source.complete()
      setDraft(result)
      return 'draft'
    })
  }
  function judge(input:Review){
    void change(async()=>{
      const result=await flow.review(reviewer,active.eventId,input)
      return result.decision==='recommend'?'reviewed':result.decision==='revise'?'revise':'hold'
    })
  }
  function result(){
    void change(async()=>{
      const ref=await flow.handoff(sales,active.eventId)
      setOutcome(projectOutcome(ref,resultFacts))
      return 'result'
    })
  }
  function advise(){
    try{
      setAdvice(adviseGrowth(director,active.lead,resultFacts,conditions))
      move('advice')
    }catch{
      setProblem('担当と費用の記録を照合できません。施策の判断を保留します。')
    }
  }
  function stop(){
    source.decision='stopped'
    engine.stop()
    setDraft(undefined)
    move('stop')
  }
  return <main className="proposal-work">
    <div className="proposal-crumb"><span>今日の仕事</span><span aria-hidden>／</span>営業相談</div>
    <header className="proposal-title">
      <div><h1>{account.name}</h1><p>新店で使う紙カップのご相談</p></div>
      {!final&&<button className="ux-secondary" onClick={stop}><CirclePause size={16} aria-hidden/>連絡を停止</button>}
    </header>
    <div className="proposal-columns">
      <section className="proposal-focus" aria-busy={busy}>
        <div className="proposal-meta">
          <span><UserRound size={15} aria-hidden/>{owner}</span>
          {!final&&<span><CalendarDays size={15} aria-hidden/>対応期限 <time dateTime={task.dueOn!}>1月6日</time></span>}
        </div>
        {step==='start'&&<fieldset className="partner-choice proposal-kind" disabled={busy} aria-label="下書きの用途">
          <label><input type="radio" name="purpose" checked={!marketing} onChange={()=>setMarketing(false)}/>営業提案</label>
          <label><input type="radio" name="purpose" checked={marketing} onChange={()=>setMarketing(true)}/>集客原稿</label>
        </fieldset>}
        <h2 ref={title} tabIndex={-1}>{taskHeading}</h2>
        <p className="proposal-muted" role="status">{marketing&&step==='start'
          ?'購入目的と容量から原稿を作ります。会社名や相談の原文は使いません。':description}</p>
        {problem && <p role="alert">{problem}</p>}
        {step==='start'&&<div className="proposal-product">
          <Coffee size={22} aria-hidden/><b>{paperCup.name}</b>{notice}
        </div>}
        {draft&&!final&&<article><h3>{marketing?'集客原稿':'提案文'} <span>第{draft.revision}版・未送信</span></h3><p>{draft.text}</p></article>}
        {review&&!stopped&&step!=='result'&&step!=='advice'&&<p className="proposal-note"><ClipboardCheck size={17} aria-hidden/><span><b>審査担当から</b>{review.note}</span></p>}
        {step==='result'&&outcome&&<section className="proposal-result">
          <h3>1月7日　紙カップ 100個</h3>
          <dl><dt>注文額（税込）</dt><dd>{yen(outcome.orderedGrossJpy)}</dd>
            <dt>会計上の売上（税別）</dt><dd>{yen(outcome.bookedJpy)}</dd>
            <dt>粗利</dt><dd>{yen(outcome.grossProfitJpy)}</dd></dl>
          <details><summary>紹介元別の報酬（支払前）</summary>
            {outcome.shares.map((share,i)=><p key={share.contractId}>紹介元 {i+1}　{share.amount}　条件 第{share.revision}版</p>)}
            <p>同じ注文を2件の売上に分けず、対象額の範囲内で配分しています。</p>
          </details>
        </section>}
        {step==='advice'&&advice&&<section className="proposal-result">
          <h3>{advice.next}</h3>
          <dl><dt>粗利</dt><dd>{yen(advice.grossProfitJpy)}</dd>
            <dt>紹介料</dt><dd>{yen(advice.referralJpy)}</dd>
            <dt>広告費</dt><dd>{yen(conditions.paidMediaJpy)}</dd>
            <dt>AI利用料</dt><dd>{yen(conditions.modelJpy)}</dd>
            <dt>費用を引いた残り</dt><dd>{yen(advice.contributionJpy)}</dd></dl>
          {advice.reasons.map(reason=><p key={reason}>{reason}</p>)}
          <details><summary>判断の根拠</summary>
            <p>この1件だけでは施策による上積みを判断できません。案内をしなかった場合と比較し、供給余力・納期・運転資金を確認します。予算は変更しません。</p>
          </details>
        </section>}
        {step==='review'&&<QualityReview notice={notice} permitted={!!permission} busy={busy} onReview={judge} marketing={marketing} canRevise={!revision}/>}
        <div className="proposal-actions">
          {step==='start'&&<button disabled={busy||!permission} className="ux-primary" onClick={prepare}>下書きを作成<ArrowRight size={16} aria-hidden/></button>}
          {step==='revise'&&<button disabled={busy} className="ux-primary" onClick={prepare}>修正版を作成</button>}
          {step==='result'&&<button disabled={busy} className="ux-primary" onClick={advise}>次の施策を検討</button>}
          {step==='draft'&&<button disabled={busy} className="ux-primary" onClick={()=>move('review')}>審査担当の画面へ<ArrowRight size={16} aria-hidden/></button>}
          {step==='reviewed'&&<button disabled={busy} className="ux-primary" onClick={result}>成約後の記録を見る<ArrowRight size={16} aria-hidden/></button>}
          {final&&<button className="ux-secondary" onClick={reset}>演習を最初からやり直す</button>}
        </div>
      </section>
      <aside aria-label="相談の根拠">
        <h2><BookOpen size={17} aria-hidden/>相談の記録</h2>
        {!decision&&permission&&<p className="proposal-ok"><ShieldCheck size={17} aria-hidden/>{permission.label}</p>}
        {stopped&&<p className="proposal-stopped"><CirclePause size={17} aria-hidden/>営業連絡を停止中</p>}
        <dl><dt>取得元</dt><dd>{example.evidence.provider}</dd>
          <dt>受付</dt><dd>1月4日{!final&&step==='start'&&'（'+hours+'時間前）'}</dd>
          <dt>相談のきっかけ</dt><dd>新規出店</dd></dl>
        <details><summary>根拠と未確認の項目</summary>
          <dl><dt>年間の購入額</dt><dd>{yen(example.segment.annualSpendJpy)}</dd>
            <dt>見込みの購入額</dt><dd>{yen(example.segment.potentialJpy)}</dd></dl>
          <p>{example.evidence.basis}。金額の根拠が不足しているため、評価点は未確定です。</p>
          <ul>{assess(example.ratings).rows.filter(r=>r.points!==null).map(r=><li key={r.factor}>{r.reason}</li>)}</ul>
        </details>
        <details><summary>原稿の利用範囲</summary>
          <p>社内確認用の文章のみ。写真・ロゴの使用と公開は許可されていません。</p>
          <p>{example.guide.basis} / {example.guide.version}</p>
        </details>
        <details><summary>対応履歴と利用量</summary>
          <ul>
            <li><Check size={14} aria-hidden/>既存の法人・担当を照合</li>
            {engine.history.map((row,i)=><li key={row.job.request_id}>
              下書き {i+1}　{row.result==='received'?'結果確認':'照合待ち'} / {row.units}単位
            </li>)}
            {flow.reviews.map((item,i)=><li key={item.requestId}>独立審査 第{i+1}版　{item.decision==='hold'?'保留':item.decision==='revise'?'修正依頼':'確認済み'}</li>)}
            {stopped&&<li>連絡停止</li>}
          </ul>
          <p>演習内の利用量 {engine.units} / {engine.policy.maxUnits} 単位<br/>実課金・実送信なし</p>
        </details>
      </aside>
    </div>
    <footer>2027年1月の模擬相談です。役割の切替・連絡停止はこの画面内だけで有効です。</footer>
  </main>
}
export default function Growth(){
  const [revision,setRevision]=useState(0)
  return <Case key={revision} reset={()=>setRevision(n=>n+1)}/>
}
