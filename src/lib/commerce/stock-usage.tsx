'use client'

import {useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode} from 'react'
import {createPortal} from 'react-dom'
import {ArrowLeft, ArrowRight, Check, ChevronDown, CircleAlert, Package, Pencil, Warehouse} from 'lucide-react'
import {coverage, displayRate, quantityFor, usageRate, type Period, type Usage} from './forecast'
import type {BuyerUsageCommand} from './usage-owner'
import './stock-usage.css'

type View=Readonly<{state:'read';version:string;unit:string;usage:Usage|null;replenishmentOnly?:true}>
type Estimate=Readonly<{state:'estimate';unit:string;onHand:number}>
type Props={
  actorId:string;clientId:string;itemId:string;product:string;unit:string;onHand:number;art?:ReactNode
  action:(command:BuyerUsageCommand)=>Promise<View|Estimate|{state:'held'|'recheck'}>
}
type Page='closed'|'loading'|'input'|'confirm'|'saved'|'remove'|'held'|'recheck'
const empty:Usage={text:'',period:'day'}
const title={loading:'設定を確認しています',input:'使用量を入力',confirm:'保存内容の確認',saved:'使用量の設定',
  remove:'使用量の利用をやめますか？',held:'使用量を確認できません',recheck:'変更結果を確認できません'}
const label={day:'1日あたり',month:'1か月あたり'}
const versionKey=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
const topic='bao-stock-usage-recheck'
function listen(){
  try{return new BroadcastChannel(topic)}catch{return null}
}
// A write can finish after its dialog has closed. Send only the previous
// opaque version, even when the result is unknown. This never confirms a save.
function retire(version:string){
  if(!versionKey(version))return
  const channel=listen()
  try{channel?.postMessage(version)}catch{
    // A tab with unavailable messaging must recheck when it returns.
  }finally{channel?.close()}
}
const count=(quantity:number)=>quantity.toLocaleString('ja-JP',{maximumFractionDigits:1})
function daysText(days:number){
  if(days===0)return '0日分'
  if(days<1)return '1日未満'
  return (Number.isInteger(days)?'':'約')+count(days)+'日分'
}

// Compare the declared period and exact decimal, never its converted label.
function matches(command:BuyerUsageCommand,view:View){
  if(command.kind==='read')return true
  if(command.version===view.version)return false
  if(command.kind==='withdraw')return view.usage===null
  if(!view.usage||command.usage.period!==view.usage.period)return false
  const requested=usageRate(command.usage),saved=usageRate(view.usage)
  return requested.state==='ready'&&saved.state==='ready'&&requested.count===saved.count&&requested.scale===saved.scale
}

function Stock({product,unit,onHand,art}:Pick<Props,'product'|'unit'|'onHand'|'art'>){
  return <section className="su-stock" aria-label="倉庫の在庫">
    <div className="su-art">{art??<Package size={80} strokeWidth={1.25} aria-hidden/>}</div>
    <div className="su-product">
      <h2 className={art==null?'su-name-only':undefined}>{product}</h2>
      <div className="su-balance"><span><Warehouse size={18} aria-hidden/>倉庫の在庫</span>
        <span><strong>{Number.isSafeInteger(onHand)&&onHand>=0?count(onHand):'—'}</strong> {unit}</span></div>
      <details>
        <summary>出庫と使用量の違い <ChevronDown size={15} aria-hidden/></summary>
        <p>出庫は倉庫から出た数です。各拠点で実際に使った数は出庫から推定せず、申告した使用量で試算します。</p>
      </details>
    </div>
  </section>
}

export function StockUsage({actorId,clientId,itemId,product,unit,onHand,art,action}:Props){
  return <UsageSession key={JSON.stringify([actorId,clientId,itemId,product,unit])}
    product={product} unit={unit} onHand={onHand} art={art} action={action}/>
}

function UsageSession({product,unit,onHand,art,action}:Omit<Props,'actorId'|'clientId'|'itemId'>){
  const [view,setView]=useState<View|Estimate|null>(null)
  const record=view?.state==='read'?view:null
  const estimate=view?.state==='estimate'&&view.onHand===onHand&&view.unit===unit
  const issued=useRef(false)
  const [page,setPage]=useState<Page>('closed')
  const [draft,setDraft]=useState<Usage>(empty)
  const [period,setPeriod]=useState<Period>('day')
  const [attempted,setAttempted]=useState(false)
  const [notice,setNotice]=useState('')
  const [pending,setPending]=useState(false)
  const running=useRef<{retired:Set<string>;recheck:boolean}|null>(null),generation=useRef(0)
  const displayed=useRef<string|null>(null),edited=useRef(false)
  const panel=useRef<HTMLDialogElement>(null),field=useRef<HTMLInputElement>(null),heading=useRef<HTMLHeadingElement>(null)
  const headingId=useId(),noteId=useId()
  const opened=page!=='closed'
  const viewing=page==='saved'||page==='remove'
  const value=viewing?record?.usage??empty:draft
  const rate=usageRate(value)
  const days=onHand===0?0:coverage(value,onHand)?.days
  const need=quantityFor(value,2)
  const invalid=rate.state!=='ready'&&(attempted||rate.state!=='empty')
  const amount=(input:Usage)=>label[input.period]+' '+input.text+' '+unit

  const open=useCallback((next:Page,message='')=>{
    setNotice(message)
    setAttempted(false)
    setPage(next)
  },[])
  const close=useCallback(()=>{
    generation.current++
    displayed.current=null
    edited.current=false
    setView(null)
    setDraft(empty)
    open('closed')
  },[open])
  useLayoutEffect(()=>{
    if(!opened)return
    const dialog=panel.current!
    dialog.showModal()
    let channel=listen()
    const invalidate=()=>{
      if(!displayed.current)return
      displayed.current=null
      setView(null)
      if(!edited.current)setDraft(empty)
      open('held')
    }
    const resume=()=>{
      if(channel||document.hidden)return
      if(running.current)running.current.recheck=true
      invalidate()
    }
    if(channel){
      channel.onmessage=({data})=>{
        if(!versionKey(data))return
        running.current?.retired.add(data)
        if(data===displayed.current)invalidate()
      }
      channel.onmessageerror=()=>{
        channel?.close()
        channel=null
        resume()
      }
    }
    document.addEventListener('visibilitychange',resume)
    window.addEventListener('focus',resume)
    window.addEventListener('pagehide',close)
    return ()=>{
      channel?.close()
      document.removeEventListener('visibilitychange',resume)
      window.removeEventListener('focus',resume)
      window.removeEventListener('pagehide',close)
      dialog.close()
    }
  },[opened,close,open])
  useLayoutEffect(()=>{
    if(opened)heading.current?.focus({preventScroll:true})
  },[opened,page])

  // Only an explicit confirmation writes. A lost response or stale version
  // removes every write control until a fresh, authenticated read succeeds.
  async function run(command:BuyerUsageCommand){
    if(running.current)return
    if(command.kind!=='read'){
      if(!record||displayed.current!==command.version)return
      issued.current=true
    }
    const flight={retired:new Set<string>(),recheck:false}
    running.current=flight
    displayed.current=null
    const turn=++generation.current
    const changing=!!record?.usage
    const keepInput=edited.current&&command.kind==='read'&&(page==='held'||page==='recheck')
    setPending(true)
    setView(null)
    if(!keepInput){edited.current=false;setDraft(empty)}
    open('loading')
    let possibleChange=command.kind!=='read'
    try{
      const answer=await action(command)
      possibleChange=answer.state==='read'||answer.state==='recheck'
      // Never mask an existing declaration or a lost acknowledgement with
      // a local estimate, even after closing and reopening this item.
      if(answer.state==='read'||answer.state==='recheck')issued.current=true
      if(turn!==generation.current)return
      if(answer.state==='estimate'){
        if(issued.current||answer.unit!==unit||!Number.isSafeInteger(onHand)||onHand<0||answer.onHand!==onHand)
          return open(command.kind==='read'?'held':'recheck')
        setView(answer)
        setPeriod('day')
        return open('input')
      }
      if(answer.state!=='read')return open(answer.state==='recheck'?'recheck':'held')
      if(!versionKey(answer.version)||flight.recheck||flight.retired.has(answer.version)||
        answer.unit!==unit||(answer.usage!==null&&usageRate(answer.usage).state!=='ready')||
        !matches(command,answer))return open(command.kind==='read'?'held':'recheck')
      displayed.current=answer.version
      setView(answer)
      // Restoring a typed trial never resumes the prior confirmation.
      if(keepInput)return open('input')
      setDraft(answer.usage??empty)
      setPeriod(answer.usage?.period??'day')
      open(answer.usage?'saved':'input',command.kind==='read'?'':command.kind==='withdraw'?
        (answer.replenishmentOnly?'補充の計算から外しました。':'補充と次回購入の計算から外しました。'):changing?'使用量を変更しました。':'使用量を保存しました。')
    }catch{
      if(turn===generation.current)open(command.kind==='read'?'held':'recheck')
    }finally{
      if(command.kind!=='read'&&possibleChange)retire(command.version)
      running.current=null
      setPending(false)
    }
  }
  function read(){return run({kind:'read'})}
  function confirm(){
    if(!record||record.replenishmentOnly)return
    if(rate.state!=='ready'){
      setAttempted(true)
      field.current?.focus()
      return
    }
    open('confirm')
  }

  return <>
    <button type="button" className="stock-usage-trigger" aria-haspopup="dialog" disabled={pending}
      onClick={event=>{event.stopPropagation();void read()}}>使用量を設定・確認</button>
    {page!=='closed'&&createPortal(<dialog ref={panel} className="stock-usage" aria-labelledby={headingId}
      onClick={event=>event.stopPropagation()} onCancel={event=>{event.preventDefault();close()}}>
      <header className="su-nav"><div>
        <span className="su-path"><Package size={18} aria-hidden/>購入後の在庫<span aria-hidden>/</span>使用量</span>
        <button type="button" onClick={close}><ArrowLeft size={16} aria-hidden/>閉じる</button>
      </div></header>
      <div className="su-main">
        <div className="su-panel">
          <Stock product={product} unit={unit} onHand={onHand} art={art}/>
          <section className="su-use" aria-labelledby={headingId} aria-busy={page==='loading'}>
            <header><h1 id={headingId} ref={heading} tabIndex={-1}>{title[page]}</h1>
              {page==='input'&&<span>任意</span>}
              {page==='saved'&&<span className="su-on"><Check size={14} aria-hidden/>利用中</span>}
            </header>
            {notice&&<p className="su-notice" role="status"><Check size={16} aria-hidden/>{notice}</p>}
            {page==='loading'?null:!record&&!estimate?<>
              <p role="alert">{page==='recheck'?'変更の結果が不明です。再送せず、現在の設定を読み直してください。':
                '使用量と利用条件を確認できませんでした。現在の設定を読み直してください。'}</p>
              <button type="button" className="su-primary" onClick={read}>設定を確認</button>
            </>:<>
              {page==='input'?<>
                <p>全拠点で使う合計を入力してください。</p>
                {record?.usage&&<p className="su-current">現在の設定　{amount(record.usage)}</p>}
                <div className="su-editor">
                  <div role="group" aria-label="入力する期間" className="su-switch">
                    {(['day','month'] as const).map(p=><button type="button" key={p} aria-pressed={period===p}
                      onClick={()=>setPeriod(p)}>{label[p]}</button>)}
                  </div>
                  <label className="su-field">
                    <input type="text" ref={field} inputMode="decimal" maxLength={20} autoComplete="off"
                      aria-label={'全拠点の使用量、'+label[period]} aria-invalid={invalid} aria-describedby={noteId}
                      placeholder={period==='day'?'例 10':'例 300'} value={displayRate(draft,period)}
                      onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)confirm()}}
                      onChange={e=>{edited.current=true;setDraft({text:e.target.value,period});setNotice('')}}/>
                    <span>{unit}</span>
                  </label>
                  <p id={noteId} className={invalid?'su-error':'su-tip'} role="status">
                    {invalid?<><CircleAlert size={16} aria-hidden/>0より大きい数を入力してください。小数は6桁までです。</>:
                      draft.period!==period&&rate.state==='ready'?'換算表示です。'+(estimate?'試算':'保存')+'には入力した「'+amount(draft)+'」を使います。':
                      '1か月を30日として計算します。'}
                  </p>
                </div>
              </>:<div className="su-rate">
                {page==='confirm'&&record?.usage&&<p>変更前　{amount(record.usage)}</p>}
                <p>{page==='remove'?'利用中の設定':'全拠点の合計'}<strong>{amount(value)}</strong></p>
              </div>}
              {page!=='remove'&&<div className="su-math" aria-live="polite" aria-atomic="true">
                <dl>
                  <div><dt>倉庫在庫の目安</dt><dd>{rate.state==='ready'&&days!==undefined?daysText(days):'—'}</dd></div>
                  <div><dt>2か月の必要数</dt><dd>{need!==null?count(need)+unit:'—'}</dd></div>
                </dl>
                <p>{rate.state==='ready'?'各拠点の手元在庫は含みません。1か月は30日で試算し、発注数は箱の入数に合わせて別に確認します。':'使用量を入れると目安がわかります。'}</p>
              </div>}
              {page==='input'&&<>
                <p className="su-note">{estimate?'この画面だけの試算です。入力した使用量は保存されず、利用設定も変わりません。':record?.replenishmentOnly?
                  '今は試算のみです。保存には、補充と次回購入の両方に利用できる同意設定が必要です。':
                  '試算だけでも使えます。自動発注はしません。'}</p>
                {record&&!record.replenishmentOnly&&<button type="button" className="su-primary" onClick={confirm}>保存内容を確認 <ArrowRight size={18} aria-hidden/></button>}
                {record?.usage&&<button type="button" className="su-link" onClick={read}>変更せずに戻る</button>}
              </>}
              {page==='confirm'&&record&&<>
                <p className="su-note">この使用量を、同じ商品の補充と次回購入時の数量・保管の目安に使います。いつでも変更や利用停止ができます。自動発注はしません。</p>
                <div className="su-actions">
                  <button type="button" className="su-back" onClick={()=>open('input')}><ArrowLeft size={16} aria-hidden/>戻る</button>
                  <button type="button" className="su-primary" onClick={()=>run({kind:'share',version:record.version,agreed:true,usage:draft})}>
                    {record.usage?'同意して変更':'同意して保存'}</button>
                </div>
              </>}
              {page==='saved'&&record&&<>
                <p className="su-note">{record.replenishmentOnly?
                  '補充の目安にだけ使っています。次回購入の比較には使いません。':
                  'この使用量を、補充と次回購入時の数量・保管の目安に使います。在庫数や発注内容は変わりません。'}</p>
                {!record.replenishmentOnly&&<button type="button" className="su-primary" onClick={()=>open('input')}><Pencil size={16} aria-hidden/>使用量を変更</button>}
                <button type="button" className="su-link" onClick={()=>open('remove')}>利用をやめる</button>
              </>}
              {page==='remove'&&record&&<>
                <p>{record.replenishmentOnly?'この使用量を補充の計算から外します。':'この使用量を、補充と次回購入時の数量・保管の計算から外します。'}<br/>倉庫の在庫数や過去の注文は変わりません。</p>
                <div className="su-actions">
                  <button type="button" className="su-back" onClick={read}>戻る</button>
                  <button type="button" className="su-stop" onClick={()=>run({kind:'withdraw',version:record.version})}>利用をやめる</button>
                </div>
              </>}
            </>}
          </section>
        </div>
      </div>
    </dialog>,document.body)}
  </>
}
