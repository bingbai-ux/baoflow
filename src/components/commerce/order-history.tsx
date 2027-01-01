'use client'

import {useEffect, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode} from 'react'
import {ArrowLeft, ArrowRight, ChevronDown, CircleAlert, CircleCheck, History, Monitor, RefreshCw, ShoppingBag} from 'lucide-react'

import {validQuantity} from '../../lib/process/offer-format'

export type Detail = Readonly<{name:string; code:string; quantity:number; unit:string; design:string;
  cartons:number; rim:number; height:number; print:string; coating:string}>
type Proceed = {open:()=>Promise<ReactElement>; timing:ReactElement}
export type Decision = (Proceed & {kind:'ready'|'saved'|'occupied';gross:number;through:string}) |
  (Proceed & {kind:'expired'}) | {kind:'pending';timing:ReactElement;requestId:string} | {kind:'checked';timing:ReactElement}
type HistoryProps = {item:Detail; picture:()=>ReactNode; inspect:(expired:boolean)=>Promise<Decision>
  portal?:{exit:()=>void;refresh:()=>void}}
const css=`
/* Keep the original Work palette and the established commerce figure and buttons. */
.hx-bar{background:white;border-bottom:var(--rule)}
.hx-bar>div,.hx-wrap{width:min(100% - 48px,948px);margin:auto}
.hx-bar>div,.hx-home,.hx-small,.hx-back,.hx-heading,.hx-heading label,.hx-pair,.hx-link,.hx-state{display:flex;align-items:center}
.hx-bar>div,.hx-heading,.hx-pair{justify-content:space-between}
.hx-bar>div{min-height:60px;gap:16px}
.hx-home{font-weight:650;letter-spacing:-.025em;font-size:16px;gap:9px}
.hx-home .login-mark{width:26px;height:26px;border-radius:7px;font-size:15px}
.hx-small{font-size:12px;color:var(--muted);gap:6px}
.hx-back,.hx-link{gap:7px;min-height:44px;color:var(--accent);background:none;border:0;padding:0;font-weight:550}
.hx-back:hover,.hx-link:hover{text-decoration:underline;text-underline-offset:4px}
.hx-wrap{margin:clamp(28px,7vh,74px) auto 42px;overflow-wrap:anywhere}
.hx-heading{gap:12px;margin-bottom:21px}
.hx-heading label{color:var(--muted);gap:10px;font-size:13px}
.hx-picker{position:relative;display:flex;align-items:center}
.hx-picker svg{pointer-events:none;position:absolute;right:8px;color:var(--muted)}
.hx-heading .hx-picker select{appearance:none;-webkit-appearance:none;min-height:44px;padding:6px 29px 6px 11px;border:var(--rule);border-radius:8px;color:var(--ink);background:white}
.hx-heading select:disabled{color:var(--muted)}
.hx-heading p,.hx-meta,.hx-visual figcaption,.hx-help,.hx-body dt,.hx-body summary{font-size:13px;color:var(--muted)}
.hx-heading p{display:flex;align-items:center;gap:7px}
.hx-heading h1{font-size:26px;letter-spacing:-.03em;font-weight:650;line-height:1.4;margin-top:5px}
.hx-box{display:grid;grid-template-columns:minmax(0,1fr) minmax(350px,1.06fr);border:var(--rule);border-radius:15px;background:white}
.hx-box .hx-visual{background:linear-gradient(134deg,var(--tint),var(--row) 56%,var(--line));display:grid;place-items:center;min-width:0;position:relative;border-radius:14px 0 0 14px}
.hx-visual img{width:100%;height:min(386px,43vw);display:block;object-fit:contain}
.hx-visual figcaption{position:absolute;bottom:17px;left:22px;font-size:12px}
.hx-visual .hx-empty{max-width:210px;text-align:center;line-height:1.65;color:var(--muted);padding:12px}
.hx-body{padding:clamp(24px,3.6vw,44px);min-width:0}
.hx-body h2{font-size:23px;font-weight:650;letter-spacing:-.035em;line-height:1.35}
.hx-meta{margin-top:6px;line-height:1.7}
.hx-facts{margin:23px 0 0}
.hx-body .hx-pair{display:flex;gap:14px;margin-top:12px}
.hx-body dd{text-align:right;font-size:14px;font-weight:550}
.hx-body details[open]{padding-bottom:7px}
.hx-body .hx-link{font-size:13px;justify-content:flex-start;color:var(--accent);list-style:none;line-height:1.5;margin-top:2px}
.hx-link::-webkit-details-marker{display:none}
.hx-body details[open] svg{transform:rotate(180deg)}
.hx-body details p{line-height:1.75;color:var(--muted);font-size:13px}
.hx-budget{border-top:var(--rule);margin-top:9px;padding-top:20px}
.hx-budget .hx-pair{margin:0}
.hx-budget .hx-pair>span{font-size:14px;font-weight:550}
.hx-money{font-size:26px;font-weight:650;letter-spacing:-.025em}
.hx-money small{font-size:15px;margin-left:3px}
.hx-body .co-timing{display:block;line-height:1.7;color:var(--muted);font-size:12px;margin-top:6px}
.hx-body .hx-go,.hx-estimate .hx-go{border:0;display:flex;gap:9px;width:100%;font-size:15px;font-weight:600;min-height:48px;margin-top:21px;white-space:normal}
.hx-help{margin-top:10px;line-height:1.6;font-size:12px;text-align:center}
.hx-note{color:var(--accent);background:var(--tint);padding:13px 15px;border-radius:9px}
.hx-note[data-warning]{background:var(--alert);color:var(--amber)}
.hx-state{gap:8px;line-height:1.55;font-weight:600;font-size:14px}
.hx-state svg{flex-shrink:0}
.hx-note p{margin:4px 0 0 26px;font-size:13px;line-height:1.65}
.hx-until,.hx-number{font-size:12px;color:var(--muted);line-height:1.65;margin-top:6px}
.hx-number{overflow-wrap:anywhere}
.hx-back:disabled{color:var(--muted)}
.hx-back:disabled:hover{text-decoration:none}
.hx-wrap :is(button,select,summary):focus-visible,.hx-back:focus-visible{outline:2px solid var(--active);outline-offset:3px}
.hx-focus:focus,.hx-destination:focus{outline:none}
.hx-estimate .co-end{padding:clamp(18px,5vw,36px);margin-top:0;gap:17px;overflow-wrap:anywhere}
.hx-estimate .hx-meta{margin:0 0 -13px}
.hx-line{padding:15px 0;border-block:var(--rule)}
.hx-line h2{font-size:17px;font-weight:600;margin-bottom:6px}
.hx-line p,.hx-estimate .co-custom small{font-size:13px;line-height:1.65;font-weight:400;color:var(--muted)}
.hx-estimate .co-custom input{width:100%;font-size:18px}
.hx-estimate .co-custom small[role=alert]{color:var(--red)}
.hx-estimate .hx-go{margin-top:0}
.hx-estimate .hx-help{margin:-6px 0 0}
.hx-result{display:flex;justify-content:space-between;align-items:center;gap:10px}
.hx-result strong{font-size:20px;max-width:70%;text-align:right}
.hx-destination [data-reorder] .co-cart .co-plan{margin-bottom:14px}
.hx-destination [data-reorder] .co-cart summary{display:flex;align-items:center;justify-content:space-between;gap:8px}
.hx-destination [data-reorder] .co-cart .hub-note{text-wrap:pretty}
.hx-out{display:flex;gap:12px;flex-wrap:wrap;max-width:948px;margin:13px auto 0;padding:0 16px}
@media(max-width:760px){
 .hx-bar>div,.hx-wrap{width:min(100% - 32px,520px)}
 .hx-bar>div{min-height:50px;gap:6px}
 .hx-small{font-size:11px;gap:4px}
 .hx-home{font-size:14px;gap:7px}
 .hx-home .login-mark{width:22px;height:22px;font-size:13px;border-radius:6px}
 .hx-heading{margin-bottom:14px;gap:7px}
 .hx-heading label{font-size:12px;gap:5px}
 .hx-heading .hx-picker select{padding-left:9px;font-size:14px}
 .hx-heading h1{font-size:21px;margin-top:3px}
 .hx-heading p{gap:6px;font-size:12px}
 .hx-wrap{margin-top:23px}
 .hx-box{grid-template-columns:minmax(0,1fr)}
 .hx-box .hx-visual{border-radius:14px 14px 0 0;min-height:150px}
 .hx-visual img{height:clamp(154px,48vw,222px)}
 .hx-visual figcaption{bottom:9px;left:14px;font-size:11px}
 .hx-body{padding:20px}
 .hx-body h2{font-size:21px}
 .hx-facts{margin-top:17px}
 .hx-meta{margin-top:4px}
 .hx-body .hx-pair{margin-top:9px}
 .hx-budget .hx-pair{margin-top:0}
 .hx-budget{padding-top:14px;margin-top:6px}
 .hx-money{font-size:24px}
 .hx-body .hx-go{margin-top:17px}
 .hx-out{max-width:552px;margin-top:4px}
}
@media(max-width:380px){
 .hx-wrap,.hx-bar>div{width:calc(100% - 24px)}
 .hx-heading label{display:grid;gap:1px}
 .hx-heading .hx-picker select{padding-left:7px;padding-right:23px}
 .hx-body{padding:16px}
 .hx-body .co-timing{font-size:11px}
 .hx-budget .hx-pair{gap:5px}
 .hx-heading h1{font-size:20px}
 .hx-small svg{display:none}
 .hx-note{padding:11px 12px}
 .hx-note p{margin-left:0}
 .hx-visual figcaption{font-size:10px}
}
`

function State({warning=false,icon,title,children}:{
  warning?:boolean;icon:ReactNode;title:string;children:string
}){
  return <div className="hx-note" data-warning={warning||undefined}>
    <div className="hx-state">{icon}{title}</div>
    <p>{children}</p>
  </div>
}

function Terms({value}:{value:Decision}){
  const warning=<CircleAlert aria-hidden size={18}/>
  switch(value.kind){
    case 'ready':return <><div className="hx-pair"><span>商品計（税込）</span>
      <strong className="hx-money">{value.gross.toLocaleString('ja-JP')}<small>円</small></strong></div>
      <p className="hx-until">価格の有効期限　{value.through}</p></>
    case 'expired':return <State warning icon={warning} title="価格の期限が切れました">前回の仕様と数量を未送信の見積案に引き継ぎます。数量は変更できます。</State>
    case 'pending':return <>
      <State warning icon={warning} title="前の受付結果が不明です">再送せず、担当者が下の番号と受付記録を照合します。見本では連絡は不要です。</State>
      <div className="hx-number">受付番号 <bdi>{value.requestId}</bdi></div>
    </>
    case 'occupied':return <State warning icon={warning} title="カートに別の内容があります">中身は変えていません。先にカートの内容をご確認ください。</State>
    case 'saved':return <State icon={<ShoppingBag aria-hidden size={18}/>} title="同じ仕様がカートに入っています">もう一度追加せず、続きから確認できます。</State>
    case 'checked':return <State icon={<CircleCheck aria-hidden size={18}/>} title="この内容は確認済みです">この端末にあるのは購入確認の控えです。実際の注文や決済はありません。</State>
  }
}

const next={
  ready:['同じ仕様でカートに入れる','次の画面で数量と支払方法を確認できます。残るのは購入確認の控えだけです。'],
  expired:['同じ仕様で見積へ','見積依頼の受付は0件です。カートの中身は変わりません。'],
  saved:['カートの確認を続ける','まだ注文していません。'],
  occupied:['今のカートを確認','履歴の商品は追加しません。'],
} as const

// Previous artwork is reference only. No price, cart or submission is supplied.
export function HistoryQuote({name,design,quantity,unit,verify}:Pick<Detail,'name'|'design'|'quantity'|'unit'>&{
  verify?:(quantity:number)=>Promise<boolean>
}){
  const [raw,change]=useState(String(quantity))
  const [reviewed,review]=useState(false)
  const [checking,check]=useState(false)
  const [failed,fail]=useState(false)
  async function confirm(){
    if(!valid||checking)return
    if(reviewed||!verify)return review(!reviewed)
    check(true)
    fail(false)
    try{
      if(await verify(Number(raw)))review(true)
      else fail(true)
    }catch{fail(true)}
    finally{check(false)}
  }
  const heading=useRef<HTMLHeadingElement>(null)
  const valid=/^\d+$/.test(raw) && validQuantity(Number(raw))
  useLayoutEffect(()=>{
    heading.current?.focus({preventScroll:true})
    window.scrollTo(0,0)
  },[reviewed])
  return <main className="client-hub co-shop hx-estimate">
    <section className="hub-section co-end" aria-busy={checking}>
      <p className="hx-meta">再注文 · 未送信の見積案（受付0件）</p>
      <h1 className="hx-focus" ref={heading} tabIndex={-1}>{reviewed?'見積依頼の下書き':'見積の条件'}</h1>
      <div className="hx-line">
        <h2>{name}</h2>
        <p>前回のデザイン {design} を参照</p>
        <p>前回の納品先へ一括</p>
      </div>
      {reviewed
        ? <p className="hx-result">希望数量 <strong>{Number(raw).toLocaleString('ja-JP')}{unit}</strong></p>
        : <label className="co-custom">希望数量（{unit}）
          <input type="text" inputMode="numeric" value={raw} disabled={checking} aria-invalid={!valid}
            aria-describedby="hx-hint" onChange={event=>change(event.target.value)}/>
          <small id="hx-hint" role={valid?undefined:'alert'}>{valid?'前回は'+quantity+unit+'です。':'1以上の整数を入力してください。'}</small>
        </label>}
      <State warning icon={<CircleAlert size={18} aria-hidden/>} title="前回の価格は期限切れです">
        次はお客様による条件の確認です。見積依頼が届いた後に、営業担当が新しい価格と納期を確認します。
      </State>
      {failed&&<p role="alert">注文の条件を確認できません。注文履歴に戻って読み直してください。</p>}
      <button type="button" className="work-primary hx-go" disabled={!valid||checking} onClick={confirm}>
        {reviewed ? <><ArrowLeft size={16} aria-hidden/>条件を見直す</> : <>見積条件を確認<ArrowRight size={16} aria-hidden/></>}
      </button>
      <p className="hx-help">{verify?'下書きの確認までです。見積依頼は送信しません。':'この見本では見積依頼を送信しません。'}</p>
    </section>
  </main>
}

// The example can select a price scenario. In the portal only the validated
// order decides which action is available. Back must re-read the same source.
export default function HistoryReview({item,picture,inspect,portal}:HistoryProps){
  const [expired,setExpired]=useState(false)
  const [serial,retry]=useState(0)
  const [value,setValue]=useState<Decision|null>(null)
  const [failed,setFailed]=useState(false)
  const [busy,setBusy]=useState(false)
  const [page,setPage]=useState<ReactElement|null>(null)
  const heading=useRef<HTMLHeadingElement>(null)
  const destination=useRef<HTMLDivElement>(null)
  const [saving,setSaving]=useState(false)
  // The existing checkout owns the write. Mirror its busy state for the back
  // button outside the inert region, and check it again at activation.
  const writing=()=>!!destination.current?.querySelector('[aria-busy="true"]')
  useLayoutEffect(()=>{
    const root=destination.current
    if(!root){setSaving(false);return}
    const update=()=>setSaving(writing())
    const watch=new MutationObserver(update)
    watch.observe(root,{childList:true,subtree:true,attributes:true,attributeFilter:['aria-busy']})
    update()
    return ()=>watch.disconnect()
  },[page])
  const first=useRef(true)
  const opening=useRef(false)
  useEffect(()=>{
    if(page)return
    let here=true
    inspect(expired).then(result=>{if(here)setValue(result)}).catch(()=>{if(here)setFailed(true)})
    return ()=>{here=false}
  },[expired,inspect,page,serial])
  useLayoutEffect(()=>{
    if(first.current){first.current=false;if(!portal)return}
    const target=page ? destination.current : heading.current
    target?.focus({preventScroll:true})
    window.scrollTo(0,0)
  },[page,portal])
  function reload(){
    if(portal)return portal.refresh()
    setFailed(false)
    setValue(null)
    retry(v=>v+1)
  }
  async function go(){
    if(opening.current||!value||!('open' in value)||failed)return
    opening.current=true
    setBusy(true)
    try{setPage(await value.open())}
    catch{setFailed(true);setValue(null)}
    finally{setBusy(false);opening.current=false}
  }
  const image=page?null:picture()
  const action=value && 'open' in value ? next[value.kind]:null
  const retryAllowed=failed||value?.kind==='pending'
  return <>
    <style>{css}</style>
    {portal ? !page&&<nav aria-label="前の画面" className="hx-out">
      <button type="button" className="hx-back" disabled={busy} onClick={portal.exit}>
        <ArrowLeft size={16} aria-hidden/>案件に戻る
      </button>
    </nav> : <header className="hx-bar"><div>
      <div className="hx-home"><span className="login-mark" aria-hidden>B</span>BAO Connect</div>
      <span className="hx-small"><Monitor size={14} aria-hidden/>再注文の見本 · 送信なし</span>
    </div></header>}
    {page ? <>
      <nav aria-label="前の画面" className="hx-out">
        <button type="button" className="hx-back" disabled={saving}
          onClick={()=>{if(!writing()){reload();setPage(null)}}}>
          <ArrowLeft aria-hidden size={16}/>注文履歴に戻る</button>
        {saving && <span role="status" className="hx-small">保存中です。完了後に戻れます。</span>}
      </nav>
      <div className="hx-destination" tabIndex={-1} ref={destination}>{page}</div>
    </> : <main className="hx-wrap">
      <div className="hx-heading">
        <div><p><History aria-hidden size={15}/>注文履歴 · No. {item.code}</p>
          <h1 className="hx-focus" tabIndex={-1} ref={heading}>もう一度注文する</h1></div>
        {!portal&&<label>表示例<span className="hx-picker"><select disabled={busy} value={expired?'expired':'ready'} onChange={event=>{
          if(opening.current)return
          reload()
          setExpired(event.target.value==='expired')
        }}><option value="ready">価格有効</option><option value="expired">期限切れ</option></select><ChevronDown size={14} aria-hidden/></span></label>}
      </div>
      <article className="hx-box">
        <figure className="hx-visual">
          {image ?? <span className="hx-empty">形状を表示できません。「仕様と価格の詳細」で寸法をご確認ください。</span>}
          {image && <figcaption>無地の形状見本</figcaption>}
        </figure>
        <div className="hx-body">
          <h2>{item.name}</h2>
          <p className="hx-meta">前回の仕様 · デザイン {item.design} · {item.print}印刷</p>
          <dl className="hx-facts">
            <div className="hx-pair"><dt>数量</dt><dd>{item.quantity}{item.unit}（{item.cartons}箱）</dd></div>
            <div className="hx-pair"><dt>受け取り</dt><dd>前回の納品先へ一括</dd></div>
          </dl>
          <details><summary className="hx-link">仕様と価格の詳細<ChevronDown aria-hidden size={15}/></summary>
            <p>デザイン {item.design} · {item.print}印刷 · {item.coating}</p>
            <p>口径 {item.rim} mm · 高さ {item.height} mm</p>
            {value?.timing}
          </details>
          <section className="hx-budget" aria-label="今回の条件">
            <div aria-live="polite" aria-atomic="true">
              {failed ? <State warning title="内容を読み直してください" icon={<CircleAlert size={18} aria-hidden/>}>
                履歴かカートが変わったか、端末の保存内容を確認できません。最新の内容を読み直してください。
              </State> : value ? <Terms value={value}/> : <p>今回の条件を確認中です…</p>}
            </div>
            {action && <>
              <button type="button" className="work-primary hx-go" onClick={go} disabled={busy}>
                {busy?'確認中…':action[0]}<ArrowRight aria-hidden size={17}/></button>
              <p className="hx-help">{portal&&value?.kind==='ready'?'数量と支払見込みを確認できます。購入確認の控えだけが残り、注文は確定しません。':action[1]}</p>
            </>}
            {retryAllowed && <button type="button" className="work-primary hx-go" onClick={reload}>
              <RefreshCw aria-hidden size={16}/>読み直す</button>}
          </section>
        </div>
      </article>
    </main>}
  </>
}
