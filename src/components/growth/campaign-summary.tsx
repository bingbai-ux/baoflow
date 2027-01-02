'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { ArrowRight, CalendarDays, CircleCheck, FileClock, ShieldCheck } from 'lucide-react'
import type { CampaignCaseDisplay } from '../../lib/growth/campaign-case'
import { WorkDialog } from '../ui/work-dialog'
import './campaign-summary.css'

export type CampaignSummaryView=CampaignCaseDisplay
// One-way notification from the host. No case IDs, amounts or permission
// decisions travel in this event. A fresh server lookup is the only way back.
const invalidationEvent='bao:campaign-invalidated'
type Matched=Extract<CampaignSummaryView,{state:'matched'}>
type Props={initial:CampaignSummaryView;lookupAction:()=>Promise<CampaignSummaryView>}
type Panel={source:CampaignSummaryView;view:CampaignSummaryView;phase:'summary'|'loading'|'details'}

const number=(value:number)=>(value<0?'−':'')+Math.abs(value).toLocaleString('ja-JP')
const yen=(value:number)=>number(value)+'円'
const date=(iso:string)=>iso.replace(/^(\d{4})-0?(\d+)-0?(\d+)$/,'$1年$2月$3日')
const metric=(n:number|null|undefined,unit:string)=>n==null?'未計測':<>{number(n)}<small>{unit}</small></>

function period({period:{from,through},attribution:{medium}}:Matched){
  const span=from===through?date(from):date(from)+'〜'+date(through)
  return span+'　'+(medium==='web'?'Web広告':medium)
}

// A missing posting cannot establish either the invoiced sale or its cost.
type Posted=Matched & {actual:{bookedJpy:number}}
const posted=(view:CampaignSummaryView):view is Posted=>view.state==='matched'&&view.actual.bookedJpy!==null

function Totals({data}:{data:Posted}){
  const {actual,attribution,costs,measurement}=data
  const labels={media:'広告費',production:'制作費',referral:'紹介料',appointment:'商談設定料',closing:'成約支援料'}
  return <div className="impact-lines">
    <p className="impact-muted">{period(data)}</p>
    <p className="impact-muted">この案件の成約日　{date(attribution.wonOn)}</p>
    <dl>
      <div><dt>売上（税別）<small>返品 {yen(actual.returnedNetJpy)} を反映済み</small></dt><dd>{yen(actual.bookedJpy)}</dd></div>
      <div><dt>原価</dt><dd>{yen(actual.grossProfitJpy-actual.bookedJpy)}</dd></div>
      <div className="impact-sub"><dt>粗利</dt><dd>{yen(actual.grossProfitJpy)}</dd></div>
      {(Object.keys(labels) as (keyof typeof labels)[]).map(kind=>{
        const fee=costs[kind]
        return fee&&<div key={kind}>
          <dt>追加の{labels[kind]}<small>原価に含む分 {yen(fee.inGrossJpy)}</small></dt>
          <dd>{yen(-fee.additionalJpy)}</dd>
        </div>
      })}
      <div className="impact-sub impact-final"><dt>集客費を引いた粗利</dt><dd>{yen(actual.contributionJpy)}</dd></div>
    </dl>
    <p className="impact-tips">原価に含む分は、すでに粗利に反映されています。追加分の合計 {yen(actual.acquisitionJpy)} だけを集客費として引いています。</p>
    <p className="impact-muted">表示 {metric(measurement.impressions,'回')}　クリック {metric(measurement.clicks,'回')}　作業時間 {metric(actual.caseMinutes,'分')}</p>
    <p className="impact-muted">この案件の成約に結び付いた記録です。広告で売上がどれだけ増えたかは未確認です。</p>
  </div>
}

function summary(source:CampaignSummaryView):Panel{
  return {source,view:source,phase:'summary'}
}

// Mount inside the existing case ledger. Do not put financial figures in
// prefetched HTML or restore a previous view from browser history.
export function CampaignLedger({lookupAction}:Pick<Props,'lookupAction'>){
  const marker=useRef<HTMLSpanElement>(null)
  const [view,show]=useState<(Props&{source:Props['lookupAction']})|null>(null)
  useEffect(()=>{
    const ledger=marker.current?.closest('details')
    if(!ledger)return
    const info=ledger.closest('#case-info')
    let generation=0,open=false
    let timer:number|undefined
    function clearExpiry(){
      if(timer!==undefined)window.clearTimeout(timer)
      timer=undefined
    }
    function discard(){
      generation++
      clearExpiry()
      show(null)
    }
    function hide(){
      open=false
      discard()
    }
    // Keep the current opening consumed. A duplicate pageshow cannot
    // initiate a read while the revoked ledger is still on screen.
    const invalidate=()=>flushSync(discard)
    const showing=()=>ledger.open&&!info?.hasAttribute('hidden')&&!document.hidden
    const sync=()=>{
      const visible=showing()
      if(open===visible)return
      if(!visible){hide();return}
      open=true
      const key=++generation
      let deadline=Infinity
      const hidden={state:'hidden'} as const
      async function read():Promise<CampaignSummaryView>{
        const start=performance.now()
        if(key!==generation||!showing()||!(start<deadline))return hidden
        const data=await lookupAction()
        if(key!==generation||!showing())return hidden
        const now=performance.now()
        if(!(now>=start&&now<deadline)){invalidate();return hidden}
        if(data.state!=='matched')return data
        // Charge the entire request to the server's remaining allowance.
        // Details may shorten, never renew, the current opening. Reject
        // missing durations and values outside the browser timer range.
        const ttl='displayForMs' in data?data.displayForMs:null
        if(typeof ttl!=='number'||!Number.isSafeInteger(ttl)||ttl<=0||ttl>2_147_483_647){
          invalidate()
          return hidden
        }
        deadline=Math.min(deadline,start+ttl)
        const remaining=Math.floor(deadline-now)
        if(remaining<=0){invalidate();return hidden}
        clearExpiry()
        timer=window.setTimeout(()=>{if(key===generation)invalidate()},remaining)
        return data
      }
      void read().then(initial=>{
        if(generation===key)show({initial,lookupAction:read,source:lookupAction})
      },()=>{if(generation===key)show(null)})
    }
    const leave=()=>flushSync(hide)
    const visible=()=>{if(document.hidden)leave();else sync()}
    const watch=new MutationObserver(sync)
    watch.observe(ledger,{attributes:true,attributeFilter:['open']})
    if(info)watch.observe(info,{attributes:true,attributeFilter:['hidden']})
    document.addEventListener('visibilitychange',visible)
    window.addEventListener(invalidationEvent,invalidate)
    window.addEventListener('pagehide',leave)
    window.addEventListener('pageshow',sync)
    sync()
    return ()=>{
      // A different lookup may temporarily replace this one and switch
      // back before replying. Forget the old value as well as its timer.
      discard()
      watch.disconnect()
      document.removeEventListener('visibilitychange',visible)
      window.removeEventListener(invalidationEvent,invalidate)
      window.removeEventListener('pagehide',leave)
      window.removeEventListener('pageshow',sync)
    }
  },[lookupAction])
  return <><span hidden ref={marker}/>{view?.source===lookupAction&&
    <CampaignSummary initial={view.initial} lookupAction={view.lookupAction}/>}</>
}

export function CampaignSummary({initial,lookupAction}:Props){
  const [panel,setPanel]=useState(()=>summary(initial))
  const action=useRef<HTMLButtonElement>(null)
  const title=useId(),result=useId()
  // A route refresh supersedes even an in-flight lookup for the previous case.
  if(panel.source!==initial){
    setPanel(summary(initial))
    return null
  }
  const {view,phase}=panel
  if(view.state==='hidden')return null
  async function details(){
    const request:Panel={source:initial,view:{state:'hold'},phase:'loading'}
    setPanel(request)
    let next:CampaignSummaryView
    try{next=await lookupAction()}catch{next={state:'hold'}}
    setPanel(current=>current===request?
      {source:initial,view:next,phase:posted(next)?'details':'summary'}:current)
  }
  function close(){
    setPanel({...panel,phase:'summary'})
    requestAnimationFrame(()=>action.current?.focus())
  }
  const actual=posted(view)?view.actual:null
  return <section className="impact-case" aria-labelledby={title}>
    <div className="impact-label"><h2 id={title}>集客と採算</h2><span><ShieldCheck size={15} aria-hidden/>担当管理者のみ</span></div>
    <article className="impact-card" aria-live="polite" aria-busy={phase==='loading'}>
      {posted(view)&&actual?<><header className="impact-period">
        <span><CalendarDays size={16} aria-hidden/>{period(view)}</span>
        <span><CircleCheck size={16} aria-hidden/>照合済み</span>
      </header>
      <dl className="impact-metrics">
        <div><dt>訪問</dt><dd>{metric(view.measurement.visits,'回')}</dd></div>
        <div><dt>商談</dt><dd>{metric(view.measurement.discussions,'件')}</dd></div>
        <div><dt>売上（税別）</dt><dd>{metric(actual.bookedJpy,'円')}</dd></div>
      </dl>
      <section className="impact-result" aria-labelledby={result}>
        <h3 id={result}>集客費を引いた粗利</h3>
        <p className="impact-value">{metric(actual.contributionJpy,'円')}</p>
        {actual.grossProfitJpy>0&&actual.contributionJpy>0&&actual.contributionJpy<=actual.grossProfitJpy&&
          <div className="impact-track" aria-hidden><i style={{width:(100*actual.contributionJpy/actual.grossProfitJpy)+'%'}}/></div>}
        <p className="impact-formula"><span>粗利 <b>{yen(actual.grossProfitJpy)}</b></span><span>−</span><span>集客費 <b>{yen(actual.acquisitionJpy)}</b></span></p>
      </section>
      <div className="impact-action">
        <button ref={action} type="button" className="work-primary" aria-haspopup="dialog" onClick={details}>金額の内訳を見る<ArrowRight size={16} aria-hidden/></button>
      </div></>:<div className="impact-wait">
        <FileClock size={23} aria-hidden/>{phase==='loading'?<p>最新の金額を確認しています</p>:<div>
          <h3>金額を確認できません</h3>
          <p>広告と受注の記録、または費用の照合が完了していません。</p>
          <p><strong>担当管理者</strong>は、掲載と受注の対応、費用の訂正状況を確認してください。</p>
        </div>}
      </div>}
    </article>
    {phase==='details'&&posted(view)&&<WorkDialog title="金額の内訳" close={close}>
      <Totals data={view}/>
    </WorkDialog>}
  </section>
}
