import { useEffect, useRef, useState } from 'react'
import { ArrowRight, BookOpen, CalendarDays, Check, CirclePause, ClipboardCheck, ShieldCheck, UserRound } from 'lucide-react'
import { validateLeadCommand, type LeadCommand } from '../../src/lib/leads/lead'
import { event, account, id, reviewer, accepted, task, exercise } from '../fixtures/growth'
import { exerciseNow, sales } from '../fixtures/standard-cup'
import { previewPermission } from './growth-permission'
import '../../src/components/growth/proposal.css'

// A closed, pre-reviewed example. An operator cannot award a review here.
// The existing growth preview covers preparing a draft and independent review.
async function reviewedExample(){
  const sample=exercise()
  const {flow,source}=sample
  const draft=await flow.prepare(event,sales)
  source.complete()
  const result=await flow.review(reviewer,event.eventId,accepted)
  if(result.decision!=='recommend'||sales.actorId===reviewer.actorId||task.ownerId!==sales.actorId||
    draft.writerId!==sales.actorId||draft.requestId!==event.eventId||draft.revision!==event.revision)
    throw Error('営業担当と審査した原稿の版を確認できません')
  const permission=await previewPermission(sample,event,false)
  return {sample,permission,draft,note:accepted.note}
}
type Example=Awaited<ReturnType<typeof reviewedExample>>
type State='loading'|'reviewed'|'plan'|'unknown'|'saved'|'stopped'|'changed'|'unavailable'
const next={
  loading:'相談と担当を確認しています',reviewed:'原稿の審査が終わりました',plan:'次の対応を決める',
  saved:'相談に記録しました',unknown:'予定の保存結果が不明です',
  stopped:'連絡を停止しました',changed:'担当者が変わりました',unavailable:'原稿を開けません',
}
const day=(date:string)=>new Intl.DateTimeFormat('ja-JP',{month:'long',day:'numeric',timeZone:'Asia/Tokyo'}).format(new Date(date))
const today=exerciseNow.slice(0,10)

function ExampleCase({reset}:{reset:()=>void}){
  const [state,show]=useState<State>('loading')
  const [example,load]=useState<Example>()
  const [action,edit]=useState('紙カップの必要数量と希望納期を確認する')
  const [due,setDue]=useState(task.dueOn??'')
  const [lost,simulate]=useState(false)
  const [busy,setBusy]=useState(false)
  const [error,report]=useState('')
  const record=useRef<LeadCommand|null>(null)
  const [saved,confirm]=useState<LeadCommand|null>(null)
  const waiting=useRef(false)
  const stopped=useRef(false)
  const heading=useRef<HTMLHeadingElement>(null)
  const input=useRef<HTMLTextAreaElement>(null)
  const date=useRef<HTMLInputElement>(null)
  useEffect(()=>{
    let active=true
    reviewedExample().then(data=>{
      if(active&&!stopped.current){load(data);show('reviewed')}
    },()=>{if(active&&!stopped.current)show('unavailable')})
    return ()=>{active=false}
  },[])
  useEffect(()=>{
    if(state!=='loading')heading.current?.focus({preventScroll:true})
    window.scrollTo(0,0)
  },[state])
  const halt=(reason:'stopped'|'changed')=>{
    stopped.current=true
    if(example){
      const {source,engine}=example.sample
      if(reason==='changed')source.record={...source.record,ownerId:id(101)}
      else{source.decision='stopped';engine.stop()}
    }
    load(undefined);report('');show(reason)
  }
  async function advance(){
    if(!example||waiting.current||stopped.current)return
    const {sample,permission}=example
    if(state==='plan'&&!action.trim()){
      report('次の対応を入力してください。');input.current?.focus();return
    }
    if(state==='plan'&&(!due||due<today||!date.current?.validity.valid)){
      report('1月5日以降の対応期限を選んでください。');date.current?.focus();return
    }
    waiting.current=true
    setBusy(true);report('')
    try{
      if(!permission.current())throw Error()
      if(state==='reviewed'){
        const linked=await sample.flow.handoff(sales,event.eventId)
        if(stopped.current)return
        if(linked.leadId!==event.sourceId||linked.version!==event.revision||!permission.current())throw Error()
        show('plan')
      }else if(state==='plan'){
        if(record.current)throw Error()
        const command=validateLeadCommand({action:'follow',lead_id:event.sourceId,version:String(event.revision),
          owner_id:sales.actorId,next_action:action,due_on:due,note:'審査済みの原稿を社内で引き取りました。未送信です。'},today)
        if(!permission.current())throw Error()
        record.current=command
        if(!lost)confirm(command)
        show(lost?'unknown':'saved')
      }else if(state==='unknown'){
        const prior=record.current
        if(prior?.lead_id!==event.sourceId||prior.owner_id!==sales.actorId||prior.version!==String(event.revision))throw Error()
        confirm(prior)
        show('saved')
      }
    }catch{
      if(!stopped.current){load(undefined);show('unavailable')}
    }finally{waiting.current=false;setBusy(false)}
  }
  const hand=state==='plan'
  const pending=state==='reviewed'||hand||state==='unknown'
  const ready=state==='reviewed'&&example
  return <main className="proposal-work">
    <div className="proposal-crumb">営業相談<span aria-hidden>／</span>社内引継ぎ</div>
    <header className="proposal-title">
      <div><h1>{account.name}</h1><p>新店の紙カップのご相談</p></div>
      {pending&&<button className="ux-secondary" onClick={()=>halt('stopped')}><CirclePause size={16} aria-hidden/>連絡を停止</button>}
    </header>
    <div className="proposal-columns">
      <section className="proposal-focus" aria-busy={busy||state==='loading'}>
        <div className="proposal-meta">
          <span><UserRound size={15} aria-hidden/>{example?'あなたが担当':'営業担当'}</span>
          {(hand||state==='unknown')&&example&&<span><ShieldCheck size={15} aria-hidden/>{example.permission.label}</span>}
          {(ready||saved)&&<span><CalendarDays size={15} aria-hidden/>対応期限 <time dateTime={saved?.due_on??task.dueOn!}>{day(saved?.due_on??task.dueOn!)}</time></span>}
        </div>
        <h2 ref={heading} tabIndex={-1}>{next[state]}</h2>
        {ready&&<>
          <p className="proposal-muted">{ready.permission.label}。原稿を引き取っても、お客様には送信されません。</p>
          <article><h3>提案文<span>第{ready.draft.revision}版・未送信</span></h3><p>{ready.draft.text}</p></article>
        </>}
        {(ready||hand)&&example&&<p className="proposal-note"><ClipboardCheck aria-hidden size={17}/><span>
          <b>{hand?`第${example.draft.revision}版・社内引取済み・未送信`:'審査担当からの申し送り'}</b>{example.note}</span></p>}
        {hand&&<div className="proposal-review">
          <label htmlFor="sales-action">次の対応</label>
          <textarea id="sales-action" ref={input} value={action} onChange={e=>{edit(e.target.value);report('')}} maxLength={200} rows={2}/>
          <label htmlFor="sales-date">対応期限</label>
          <input id="sales-date" ref={date} type="date" value={due} min={today}
            style={{display:'block',width:'100%',minWidth:0,minHeight:44,marginTop:6,padding:8,border:'var(--rule)',borderRadius:7,background:'white'}}
            onChange={e=>{setDue(e.target.value);report('')}}/>
          <p className="proposal-muted">この相談に社内用の予定を残します。</p>
        </div>}
        {saved&&<>
          <p className="proposal-ok"><Check size={17} aria-hidden/>引取済み・未送信</p>
          <article><h3>次の対応<span>営業担当</span></h3><p>{saved.next_action}</p></article>
          <p className="proposal-muted">社内の対応予定です。成約や注文としては扱いません。</p>
        </>}
        {state==='unknown'&&example&&<p role="alert">原稿の第{example.draft.revision}版は社内引取済み・未送信です。予定は再登録せず、元の受付を確認してください。</p>}
        {state==='changed'&&<p role="alert">この相談は別の担当者に移りました。原稿の引取と予定の記録はできません。</p>}
        {state==='unavailable'&&<p role="alert">相談記録で担当者、連絡の許可と最新の審査結果を確認してください。</p>}
        {state==='stopped'&&<p className="proposal-muted">この連絡先への案内を停止し、原稿を非表示にしました。相談の記録で停止状況を確認できます。</p>}
        {error&&<p role="alert">{error}</p>}
        <div className="proposal-actions">
          {pending&&<button className="ux-primary" disabled={busy} onClick={advance}>
            {hand?'相談に記録する':state==='unknown'?'元の受付を確認':'原稿を引き取る'}<ArrowRight size={16} aria-hidden/>
          </button>}
          {state!=='loading'&&!pending&&<button className="ux-secondary" onClick={reset}>見本を最初から試す</button>}
        </div>
      </section>
      <aside aria-label="相談の記録">
        <h2><BookOpen size={17} aria-hidden/>相談の記録</h2>
        {example&&<p className="proposal-ok"><ShieldCheck size={17} aria-hidden/>{example.permission.label}</p>}
        {state==='stopped'&&<p className="proposal-stopped">営業連絡を停止中</p>}
        <dl><dt>受付</dt><dd>1月4日</dd><dt>相談内容</dt><dd>新規出店</dd>
          <dt>原稿</dt><dd>{ready?'審査済み':hand||state==='unknown'||saved?'社内引取済み':'利用保留'}</dd>
          <dt>お客様への送信</dt><dd>なし</dd></dl>
        {example&&<details><summary>確認できていないこと</summary><p>必要数量・希望納期・金額・製造条件は未確定です。</p></details>}
        {pending&&<details><summary>{state==='unknown'?'担当が変わった場合を試す':'応答の中断・担当変更を試す'}</summary>
          {state!=='unknown'&&<label className="proposal-help" style={{display:'flex',alignItems:'center',minHeight:44,gap:8}}>
            <input type="checkbox" checked={lost} onChange={e=>simulate(e.target.checked)}/>記録時に応答を中断</label>}
          <button className="ux-secondary" onClick={()=>halt('changed')}>担当変更を試す</button>
        </details>}
      </aside>
    </div>
    <footer>2027年1月5日の審査済みの例です。入力はこの画面だけで使い、再読込で消えます。</footer>
  </main>
}
export default function SalesHandoff(){
  const [run,start]=useState(0)
  return <ExampleCase key={run} reset={()=>start(n=>n+1)}/>
}
