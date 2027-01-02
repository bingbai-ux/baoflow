import { Suspense, use, useLayoutEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, ChevronDown, CircleAlert, Package, Pencil, Warehouse } from 'lucide-react'
import './hq-usage.css'

// Only the combined offline preview provides this port. Nothing in the
// screen can choose a buyer, stock item, price, grant, time or revision.
type Period='day'|'month'
type Usage=Readonly<{text:string;period:Period}>
type View=Readonly<{expected:unknown;available:boolean;usage:Usage|null}>
type Command={kind:'share';agreed:true;usage:Usage}|{kind:'withdraw'}
type Sample={
  stock:{received:number;shipped:number};product:string;unit:string
  mark:Promise<HTMLImageElement|null>;paint:(canvas:HTMLCanvasElement,mark:HTMLImageElement)=>void
  read:()=>View;change:(expected:unknown,command:Command)=>View
  displayRate:(usage:Usage,period:Period)=>string
  preview:(usage:Usage)=>{state:'ready';days:number;need:number}|{state:'empty'|'invalid'|'unknown'}
}
type Page='input'|'confirm'|'saved'|'remove'|'unavailable'
const empty:Usage={text:'',period:'day'}
const title={input:'使用量を入力',confirm:'保存内容の確認',saved:'使用量の設定',remove:'使用量の利用をやめますか？',unavailable:'使用量を確認できません'}
const label={day:'1日あたり',month:'1か月あたり'}
const count=(quantity:number)=>quantity.toLocaleString('ja-JP',{maximumFractionDigits:1})
function daysText(days:number){
  if(days<1)return '1日未満'
  return (Number.isInteger(days)?'':'約')+count(days)+'日分'
}

function Stock({sample,logo}:{sample:Sample;logo:HTMLImageElement|null}){
  const canvas=useRef<HTMLCanvasElement>(null),note=useRef<HTMLParagraphElement>(null)
  const {received,shipped}=sample.stock
  useLayoutEffect(()=>{
    const node=canvas.current,error=note.current
    if(!node||!error)return
    try{
      if(!logo)throw Error('見本の印刷を確認してください。')
      sample.paint(node,logo)
      node.hidden=false
      error.hidden=true
    }catch{
      node.hidden=true
      error.hidden=false
    }
  },[sample,logo])
  return <section className="su-stock" aria-label="在庫の内訳">
    <div className="su-art">
      <canvas ref={canvas} width={960} height={960} role="img" aria-label="紙カップ 350ml の立体見本" />
      <p ref={note} hidden role="status">立体見本を表示できません。</p>
      <small>350 mL &nbsp; / &nbsp; D1</small>
    </div>
    <div className="su-product">
      <h2>{sample.product}</h2>
      <div className="su-balance"><span><Warehouse size={18} aria-hidden/>倉庫の在庫</span>
        <span><strong>{count(received-shipped)}</strong> {sample.unit}</span></div>
      <details>
        <summary>入出庫の内訳 <ChevronDown size={15} aria-hidden/></summary>
        <p>入庫 {received}{sample.unit} − 出庫 {shipped}{sample.unit} ＝ 残り {received-shipped}{sample.unit}。<br/>出庫は倉庫から出た数です。使用量には加えません。</p>
      </details>
    </div>
  </section>
}

function UsageScreen({sample}:{sample:Sample}){
  const logo=use(sample.mark)
  const [record,setRecord]=useState(sample.read)
  const [page,setPage]=useState<Page>(record.available?(record.usage?'saved':'input'):'unavailable')
  const [draft,setDraft]=useState<Usage>(record.usage??empty)
  const [period,setPeriod]=useState<Period>(draft.period)
  const [attempted,setAttempted]=useState(false)
  const [notice,setNotice]=useState('')
  const field=useRef<HTMLInputElement>(null),heading=useRef<HTMLHeadingElement>(null)
  const focusNext=useRef(false)
  const viewing=page==='saved'||page==='remove'
  const value=viewing?record.usage??empty:draft
  const estimate=sample.preview(value)
  const invalid=estimate.state!=='ready'&&(attempted||estimate.state!=='empty')
  const {unit}=sample
  const amount=(input:Usage)=>label[input.period]+' '+input.text+' '+unit

  function open(next:Page,message=''){
    setNotice(message)
    setAttempted(false)
    focusNext.current=true
    setPage(next)
  }
  useLayoutEffect(()=>{
    if(!focusNext.current)return
    focusNext.current=false
    if(page==='input')field.current?.focus()
    else heading.current?.focus()
  },[page])
  function read(message=''){
    try{
      const next=sample.read()
      setRecord(next)
      setDraft(next.usage??empty)
      setPeriod(next.usage?.period??'day')
      open(next.available?(next.usage?'saved':'input'):'unavailable',message)
    }catch{hold()}
  }
  function hold(){
    setRecord({available:false,usage:null,expected:null})
    setDraft(empty)
    open('unavailable')
  }
  function confirm(){
    if(estimate.state!=='ready'){
      setAttempted(true)
      field.current?.focus()
      return
    }
    open('confirm')
  }
  function submit(command:Command){
    try{
      const answer=sample.change(record.expected,command)
      if(!answer.available||Boolean(answer.usage)!==(command.kind==='share'))return hold()
      read(command.kind==='withdraw'?'補充の計算から外しました。':record.usage?'使用量を変更しました。':'使用量を保存しました。')
    }catch{hold()}
  }

  return <div className="su-root">
    <header className="su-nav"><div>
      <span className="su-brand">
        {/* eslint-disable-next-line @next/next/no-img-element -- the offline file includes the existing local logo */}
        {logo?<img alt="BAO" width={78} height={27} src={logo.src}/>:<strong>BAO</strong>}
        <span>CONNECT</span>
      </span>
      <span className="su-offline">操作見本<span>・外部送信なし</span></span>
    </div></header>
    <main className="su-main">
      <div className="su-path"><Package size={18} aria-hidden/>購入後の在庫<span aria-hidden>/</span>使用量</div>
      <div className="su-panel">
        <Stock sample={sample} logo={logo}/>
        <section className="su-use" aria-labelledby="usage-title">
          <header><h1 id="usage-title" ref={heading} tabIndex={-1}>{title[page]}</h1>
            {page==='input'&&<span>任意</span>}
            {page==='saved'&&<span className="su-on"><Check size={14} aria-hidden/>利用中</span>}
          </header>
          {notice&&<p className="su-notice" role="status"><Check size={16} aria-hidden/>{notice}</p>}
          {page==='unavailable'?<>
            <p role="alert">使用量と利用条件を確認できませんでした。現在の設定を読み直してください。</p>
            <button type="button" className="su-primary" onClick={()=>read()}>設定を確認</button>
          </>:<>
            {page==='input'?<>
              <p>全拠点で使う合計を入力してください。</p>
              {record.usage&&<p className="su-current">現在の設定　{amount(record.usage)}</p>}
              <div className="su-editor">
                <div role="group" aria-label="入力する期間" className="su-switch">
                  {(['day','month'] as const).map(p=><button type="button" key={p} aria-pressed={period===p}
                    onClick={()=>setPeriod(p)}>{label[p]}</button>)}
                </div>
                <label className="su-field">
                  <input type="text" ref={field} inputMode="decimal" maxLength={20} autoComplete="off"
                    aria-label={'全拠点の使用量、'+label[period]} aria-invalid={invalid} aria-describedby="usage-note"
                    placeholder={period==='day'?'例 10':'例 300'} value={sample.displayRate(draft,period)}
                    onKeyDown={e=>{if(e.key==='Enter'&&!e.nativeEvent.isComposing)confirm()}}
                    onChange={e=>{setDraft({text:e.target.value,period});setNotice('')}}/>
                  <span>{unit}</span>
                </label>
                <p id="usage-note" className={invalid?'su-error':'su-tip'} role="status">
                  {invalid?<><CircleAlert size={16} aria-hidden/>0より大きい数を入力してください。小数は6桁までです。</>:
                    draft.period!==period&&estimate.state==='ready'?'換算表示です。保存には入力した「'+amount(draft)+'」を使います。':
                    '1か月を30日として計算します。'}
                </p>
              </div>
            </>:<div className="su-rate">
              {page==='confirm'&&record.usage&&<p>変更前　{amount(record.usage)}</p>}
              <p>{page==='remove'?'利用中の設定':'全拠点の合計'}<strong>{amount(value)}</strong></p>
            </div>}
            {page!=='remove'&&<div className="su-math" aria-live="polite" aria-atomic="true">
              <dl>
                <div><dt>倉庫の在庫で</dt><dd>{estimate.state==='ready'?daysText(estimate.days):'—'}</dd></div>
                <div><dt>2か月の必要数</dt><dd>{estimate.state==='ready'?count(estimate.need)+unit:'—'}</dd></div>
              </dl>
              <p>{estimate.state==='ready'?'各拠点の手元にある在庫は含みません。':'使用量を入れると目安がわかります。'}</p>
            </div>}
            {page==='input'&&<>
              <p className="su-note">試算だけでも使えます。自動発注はしません。</p>
              <button type="button" className="su-primary" onClick={confirm}>保存内容を確認 <ArrowRight size={18} aria-hidden/></button>
              {record.usage&&<button type="button" className="su-link" onClick={()=>read()}>変更せずに戻る</button>}
            </>}
            {page==='confirm'&&<>
              <p className="su-note">この使用量を、同じ商品の補充と次回購入時の数量・保管の目安に使います。いつでも変更や利用停止ができます。自動発注はしません。</p>
              <div className="su-actions">
                <button type="button" className="su-back" onClick={()=>open('input')}><ArrowLeft size={16} aria-hidden/>戻る</button>
                <button type="button" className="su-primary" onClick={()=>submit({kind:'share',agreed:true,usage:draft})}>
                  {record.usage?'同意して変更':'同意して保存'}</button>
              </div>
            </>}
            {page==='saved'&&<>
              <p className="su-note">この使用量を補充と次回購入の目安に使います。在庫数や発注内容は変わりません。</p>
              <button type="button" className="su-primary" onClick={()=>open('input')}><Pencil size={16} aria-hidden/>使用量を変更</button>
              <button type="button" className="su-link" onClick={()=>open('remove')}>利用をやめる</button>
            </>}
            {page==='remove'&&<>
              <p>この使用量を補充と次回購入の計算から外します。<br/>倉庫の在庫数や過去の注文は変わりません。</p>
              <div className="su-actions">
                <button type="button" className="su-back" onClick={()=>read()}>戻る</button>
                <button type="button" className="su-stop" onClick={()=>submit({kind:'withdraw'})}>利用をやめる</button>
              </div>
            </>}
          </>}
        </section>
      </div>
      <footer>見本の数値は架空です。再読み込みで設定が消えます。</footer>
    </main>
  </div>
}

export default function Preview(sample:Sample){
  return <Suspense fallback={<p role="status">紙カップの見本を準備中です。</p>}><UsageScreen sample={sample}/></Suspense>
}
