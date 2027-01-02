import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {display,jumps,move,openScene,people,point,stageNames,stepAt,terminal,type Who,type Exercise} from './hq-five-example'
import './hq-five.css'

type Cup={mark:Promise<HTMLImageElement|null>;paint:(canvas:HTMLCanvasElement,mark:HTMLImageElement)=>void}
const tabs=['担当の作業','進行状況','確認の履歴'] as const
type Tab=(typeof tabs)[number]
const whoLabel:Record<Who,string>={'運営':'営業担当','顧客':'発注担当','工場':'製造担当','輸出業者':'中国側の担当','日本ロジ':'倉庫担当'}
const whoInitial:Record<Who,string>={'運営':'営','顧客':'客','工場':'工','輸出業者':'輸','日本ロジ':'倉'}
const roleName=(owner:Who)=>owner==='日本ロジ'?'日本ロジセンター':owner
const alternate='見積 Q-01'
const primary=tabs[0]
const isMoney=(id:string)=>['report','bank'].includes(id)

function ProductImage({cup}:{cup:Cup}){
  const ref=useRef<HTMLCanvasElement>(null)
  const [failed,set]=useState(false)
  useEffect(()=>{
    let active=true
    cup.mark.then(mark=>{
      if(!active)return
      if(!ref.current||!mark)throw Error('画像なし')
      cup.paint(ref.current,mark)
    }).catch(()=>{if(active)set(true)})
    return ()=>{active=false}
  },[cup])
  return <figure className="five-cup">{failed?<span role="status">画像を表示できません。<br/>寸法から確認できます。</span>:
    <canvas ref={ref} width="640" height="640" aria-label="紙カップ 350 mL の参考図" role="img"/>}
    <figcaption>参考図</figcaption></figure>
}
function Badge({actor}:{actor:Who}){
  return <span className="five-person"><b aria-hidden="true">{whoInitial[actor]}</b>{roleName(actor)}</span>
}

function Numbers({data}:{data:[string,string,string][]}){
  return <dl className="five-numbers">{data.map(([label,value,unit])=>
    <div key={label}><dt>{label}</dt><dd>{value}<span>{unit}</span></dd></div>)}</dl>
}
function Packing({stale=false}){
  return <div className="five-diff">
    <div><span>{stale?'旧版':'変更前'}</span><strong>100個 × 1箱</strong><small>合計100個</small></div>
    <div aria-hidden="true">→</div>
    <div><span>変更後</span><strong>20個 × 5箱</strong><small>合計100個</small></div>
  </div>
}

function Detail({state,cup}:{state:Exercise;cup:Cup}){
  const {step,showPrice,operator,buyer,stock,showPo}=display(state)
  const {id}=step,customerOrOffice=operator||buyer
  const shipment=id==='export'
  const warehouse=state.viewer==='日本ロジ'
  const packing=['rfq','quote','agree'].includes(id)
  const activeStock=stock&&!state.unknown
  const quoteRef=state.stale?alternate:step.ref
  const order=state.index<point('rfq')?'入数は工場に確認':state.stale?'100個入り × 1箱':'20個入り × 5箱'
  const ownFullOrder=customerOrOffice||state.viewer==='工場'
  return <section className="five-source" aria-label="対象の明細">
    <div className="five-doc">
      <ProductImage cup={cup}/>
      <div className="five-title">
        <span className="five-caption">{quoteRef}</span>
        <h2>紙カップ 350 mL</h2>
        <p>{shipment?'第2便　20個入り × 1箱':warehouse?'倉庫分　20個入り × 2箱':order}</p>
        <small>{showPo?'発注 PO-35　／　仕様 S-03':shipment?'集荷予定 1月18日　中国側':warehouse?'倉庫 W-01　／　W-02':'仕様 S-03　／　図面 D1'}</small>
      </div>
      {ownFullOrder&&!shipment&&<div className="five-qty"><small>合計数量</small><strong>100<span> 個</span></strong></div>}
    </div>
    {packing&&<Packing stale={state.stale}/>}
    {showPrice&&!state.stale&&<div className="five-price">
      <div><span>商品計（税込）</span><strong>2,787 円</strong></div>
      <span>指定先までの送料込み</span>
      <details><summary>内訳と支払条件</summary>
        <dl><div><dt>商品計（税別）</dt><dd>2,533 円</dd></div><div><dt>消費税</dt><dd>254 円</dd></div>
          <div><dt>発注前の前受分</dt><dd>1,394 円</dd></div><div><dt>納品後の残額</dt><dd>1,393 円</dd></div></dl>
      </details>
    </div>}
    {isMoney(id)&&<Numbers data={[[id==='bank'?'顧客の申告額':'前受金','1,394','円'],['着金確認済み','0','円'],['未収','2,787','円']]}/>}
    {['proof','sign'].includes(id)&&<div className="five-evidence">
      <b>V1　差し戻し</b><span>ロゴ位置の修正</span>
      <b>V2　今回の版</b><span>正面中央・単色</span>
      <small>参考図は正式な印刷原稿ではありません。見本内で回答の流れだけを試せます。</small>
    </div>}
    {shipment&&<div className="five-evidence">
      <b>第2便　D-02</b><span>20個・1箱</span>
      <b>記録の対象</b><span>中国側の輸出許可</span>
      <b>照合する資料</b><span>許可書 EX-02（例）</span>
    </div>}
    {id==='handover'&&<div className="five-evidence"><b>直送</b><span>20個ずつ3便</span><b>日本ロジ</b><span>20個ずつ2便</span></div>}
    {id==='inbound'&&<Numbers data={[['入庫予定','40','個'],['入庫数','40','個'],['実箱数','2','箱']]}/>}
    {activeStock&&<><Numbers data={[['帳簿在庫',String(stock[0]),'個'],['確保済み',String(stock[1]),'個'],['追加依頼可',String(stock[2]),'個']]}/>
      {state.index===terminal&&<p className="five-note">出庫記録 1件　−10個　／　出庫後の実箱数は未確認</p>}</>}
    {ownFullOrder&&!shipment&&<details className="five-spec"><summary>寸法と印刷仕様</summary>
      <p>口径90 mm・底径55 mm・高さ110 mm。紙、片面PE、単色印刷。</p>
      <small>見本の寸法です。実際の製造には正式図面と用途の確認が必要です。</small>
    </details>}
  </section>
}

function History({state}:{state:Exercise}){
  const {receipts}=display(state)
  return <section className="five-box five-history">
    <h2>確認の履歴</h2>
    <p>この担当が確認できる記録だけを表示します。</p>
    {receipts.length===0?<p>対象の記録はまだありません。</p>:
    <ol>{receipts.map(row=><li key={row.id}>
      <div><b>{row.done}</b><span>{row.ref}</span></div>
      <Badge actor={row.owner}/>
    </li>)}</ol>}
  </section>
}

function Timeline({state,back}:{state:Exercise;back:()=>void}){
  const {step,selected}=display(state)
  const current=state.unknown?'出庫結果の確認待ち':selected?step.title:'担当者の作業中'
  return <section className="five-box five-progress"><h2>案件の進行状況</h2>
    <p>工程の番号は共通です。便ごとの受領と倉庫の残りは別に確認します。</p>
    <ol>{stageNames.map(s=>{
      const now=s.n===step.stage
      return <li key={s.n} aria-current={now?'step':undefined}>
        <span className="five-step">0{s.n}</span><b>{s.label}</b>
        <span>{now?current:s.n<step.stage?'引き継ぎ済み':'これから'}</span>
        {now&&<button className="five-secondary" onClick={back}>{selected?'作業に戻る':'状況を見る'}</button>}
      </li>
    })}</ol>
  </section>
}

function Confirm({state,submit,cancel}:{state:Exercise;submit:(id:string,checked:boolean)=>void;cancel:()=>void}){
  const {step,next,showPo}=display(state)
  const [checked,check]=useState(false)
  const ref=useRef<HTMLDialogElement>(null)
  useLayoutEffect(()=>{
    const dialog=ref.current!
    dialog.showModal()
    return ()=>dialog.close()
  },[])
  const count=step.id==='export'?'第2便 D-02　20個・1箱':step.id==='inbound'?'入庫 40個・2箱':
    step.id==='direct'?'直送 60個・3便':state.index>=point('request')?'4個 ＋ 6個　合計10個':
    state.index<point('rfq')?'100個・入数は確認前':'20個入り × 5箱　合計100個'
  return <dialog ref={ref} aria-labelledby="signoff" onCancel={event=>{event.preventDefault();cancel()}}>
    <span className="five-caption">操作見本　／　{roleName(step.owner)}</span>
    <h2 id="signoff">{step.action}</h2>
    <div className="five-review">
      <strong>{step.ref}　{showPo?'PO-35':''}</strong>
      <span>紙カップ 350 mL</span><b>{count}</b>
      {['quote','agree'].includes(step.id)&&<span>税込2,787円　送料込み<br/>前受1,394円　／　納品後1,393円</span>}
      {isMoney(step.id)&&<b>今回 1,394円　／　請求額 2,787円</b>}
      {next&&<p>次の担当　{roleName(next.owner)}</p>}
    </div>
    {step.check&&<label className="five-attest"><input type="checkbox" checked={checked} onChange={e=>check(e.target.checked)}/>{step.check}</label>}
    <p className="five-note">合成データで流れを試します。実際の送信・取引・在庫変更はありません。</p>
    <div className="five-actions"><button className="five-secondary" onClick={cancel}>戻る</button>
      <button type="button" className="five-primary" disabled={!!step.check&&!checked} onClick={()=>submit(step.id,checked)}>見本で確定する</button>
    </div>
  </dialog>
}

function Tabs({tab,go}:{tab:Tab;go:(next:Tab)=>void}){
  return <nav aria-label="案件メニュー">{tabs.map(t=><button key={t} type="button" aria-current={tab===t?'page':undefined}
    onClick={()=>go(t)}>{t}</button>)}</nav>
}

export default function Five({cup}:{cup:Cup}){
  const [state,set]=useState(()=>openScene('quote'))
  const [tab,show]=useState<Tab>(primary)
  const [listing,list]=useState(false)
  const [confirm,ask]=useState(false)
  const [receipt,done]=useState(false)
  const [lost,interrupt]=useState(false)
  const [help,explain]=useState(false)
  const top=useRef<HTMLHeadingElement>(null)
  const {step,selected,next,operator,receipts}=display(state)
  const {viewer,index,unknown,stale,unselected}=state
  const interrupted=stale||unknown||unselected
  const end=index===terminal&&!unknown
  const focus=()=>requestAnimationFrame(()=>{
    top.current?.focus({preventScroll:true})
    window.scrollTo({top:0,behavior:'instant'})
  })
  const go=(t:Tab,all=false)=>{
    show(t);list(all);ask(false);explain(false);focus()
  }
  const jump=(id:string)=>{
    set(openScene(id));done(false);interrupt(false);go(primary)
  }
  const switchTo=(viewer:Who)=>{
    set({...state,viewer});done(false);go(primary)
  }
  const submit=(id:string,checked:boolean)=>{
    const result=move(state,id,checked,lost)
    set(result);ask(false);done(!result.unknown);interrupt(false);focus()
  }
  const demoTitle=!state.unknown&&state.viewer===step.owner?step.title:'引き継ぎを確認'
  const task=display(state)
  const previous=index>0?stepAt(index-1):null
  const showUnknown=unknown&&viewer==='日本ロジ'
  const owner=unknown?'日本ロジ':step.owner
  const showDesk=tab===primary&&!listing
  const viewTitle=tab!==primary?tab:listing?'担当の作業':showUnknown?'出庫結果を確認':receipt?'引き継ぎを記録しました':demoTitle
  const status=(showUnknown||interrupted&&selected)?'要確認':end?'照合待ち':selected?'あなたの作業':'担当者の作業中'
  const tray=<div className="five-tray">
    <div className="five-demo-label">操作見本 <span>合成データ・送信なし</span></div>
    <label><span>担当</span><select aria-label="見本の担当" title="担当を切り替えて見る" value={viewer} onChange={e=>switchTo(e.target.value as Who)}>
      {people.map(actor=><option key={actor} value={actor}>{actor}</option>)}</select></label>
    <label><span>場面</span><select aria-label="場面を選んで見本をやり直す" value="" onChange={e=>jump(e.target.value)}>
      <option value="" disabled>場面を選ぶ</option>{jumps.map(entry=><option key={entry.id} value={entry.id}>{entry.title}</option>)}</select></label>
    <button className="five-reset" onClick={()=>jump('quote')}>リセット</button>
  </div>
  return <div className="five-root">
    {tray}
    <div className="five-frame">
      <aside>
        <div className="five-brand"><span>BAO</span> Connect</div>
        <div className="five-actor"><b>{roleName(viewer)}</b><small>{whoLabel[viewer]}</small></div>
        <Tabs tab={tab} go={go}/>
        <div className="five-side-info">
          <span>確認中の案件</span><b>BA-0350</b>
          <span>紙カップ 350 mL</span>
          <button type="button" onClick={()=>go(primary,true)}>作業一覧を見る</button>
        </div>
      </aside>
      <main>
        <div className="five-crumb">
          <button type="button" onClick={()=>go(primary,true)}>担当の作業</button>
          {!listing&&<><span aria-hidden="true">／</span><button onClick={()=>go(primary)}>BA-0350</button></>}
          <div><Badge actor={viewer}/></div>
        </div>
        <div className="five-heading">
          <div><h1 ref={top} tabIndex={-1}>{viewTitle}</h1>
          <p>{operator?'青葉珈琲　／　':''}紙カップ 350 mL　·　工程 {step.stage} / 9</p></div>
          {showDesk&&<span className={'five-pill '+(interrupted||end?'warn':'')}>{receipt?'記録済み':status}</span>}
        </div>
        {tab===tabs[2]?<History state={state}/>:tab===tabs[1]?<Timeline state={state} back={()=>go(primary)}/>:
          listing?<section className="five-box five-list">
            <span className="five-caption">表示中 1件</span><h2>BA-0350　紙カップ 350 mL</h2>
            {selected&&!unknown&&<b>{step.title}　／　{step.due}</b>}
            {showUnknown&&<b>出庫の結果を照会　／　依頼 R-10</b>}
            {selected&&index===point('quote')&&<Packing/>}
            <button className="five-primary" onClick={()=>go(primary)}>{selected&&!unknown?'この作業を開く':'状況を見る'}</button>
          </section>:
          <div className="five-page">
            {showUnknown?<section className="five-box five-wait">
              <span className="five-pill warn">結果が不明です</span>
              <h2>再出庫せず、依頼 R-10 を確認</h2>
              <p>保存後に通信が途切れました。追加依頼できる数は出庫の前後とも30個です。依頼番号で出庫記録を確認してください。</p>
              <button className="five-primary" onClick={()=>{set({...state,unknown:false});done(true);focus()}}>同じ依頼の記録を照会する</button>
            </section>:receipt&&previous?<section className="five-box five-wait" role="status">
              <span className="five-caption">{previous.ref}　／　{roleName(previous.owner)}</span><h2>{previous.done}</h2>
              {end?<p>出庫記録は1件、−10個。帳簿在庫30個、確保0個、追加依頼可30個。実箱数と顧客の受領は未確認です。</p>:
                <p>次は{roleName(step.owner)}が「{step.title}」を担当します。</p>}
              {end&&<p>次は運営が納品との対応を確認します。</p>}
              <button className="five-primary" onClick={()=>switchTo(step.owner)}>
                {selected?'次の作業へ':roleName(step.owner)+'の見本を見る'}</button>
            </section>:!selected||unknown?<section className="five-box five-wait">
              <h2>今、あなたの作業はありません</h2>
              <p>{operator||viewer==='顧客'?roleName(owner)+'の確認を待っています。':'新しい担当作業が届いたら、ここに表示します。'}</p>
              <button className="five-primary" onClick={()=>switchTo(owner)}>{roleName(owner)}の見本を見る</button>
            </section>:<>
              <section className="five-box five-work">
                <div className="five-due"><span>{roleName(viewer)}{next&&next.owner!==viewer?' → '+roleName(next.owner):'の作業'}</span><b>{step.due}{!end&&' まで'}</b></div>
                <p>{stale?'古い見積 Q-01 を開いています。回答は引き継がれません。最新の差分を確認してください。':
                  unselected?'再ログイン後に便を特定できませんでした。数量は同じです。割り当てられた便を確認してください。':step.note}</p>
                {unselected?<div className="five-choice"><span>第1便 D-01　20個　記録済み</span>
                  <button className="five-primary" onClick={()=>set({...state,unselected:false})}>第2便 D-02　20個を開く</button></div>:
                  <Detail state={state} cup={cup}/>}
                {end&&help&&<div className="five-stop" role="status">入庫明細と出庫依頼、納品先の受領控えを運営が確認します。発注・便・数量が一致するまで検収、精算、再注文は保留です。</div>}
                {step.id==='release'&&<label className="five-attest five-fault"><input type="checkbox" checked={lost} onChange={e=>interrupt(e.target.checked)}/>見本で出庫直後の通信切れを試す</label>}
                {!unselected&&<div className="five-actions">
                  {stale?<button className="five-primary" onClick={()=>set({...state,stale:false})}>最新の見積 Q-02 に戻る</button>:
                  end?<button className="five-primary" onClick={()=>explain(!help)}>{help?'確認方法を閉じる':step.action}</button>:
                  <button className="five-primary" disabled={!task.canStart} onClick={()=>ask(true)}>{step.action}</button>}
                  {['quote','agree'].includes(step.id)&&!stale&&<button className="five-secondary" onClick={()=>set({...state,stale:true})}>旧版を開く</button>}
                  {step.id==='export'&&<button className="five-secondary" onClick={()=>set({...state,unselected:true})}>中断からの再開を試す</button>}
                </div>}
              </section>
              <div className="five-rail">
                <section className="five-box five-now">
                  <div><span>現在の工程</span><b>{stageNames[step.stage-1].label}</b></div>
                  <div className="five-bar" aria-hidden="true">{stageNames.map(s=><i key={s.n} data-status={s.n===step.stage?'now':s.n<step.stage?'past':'next'}/>)}</div>
                  <button onClick={()=>go(tabs[1])}>進行状況を見る</button>
                </section>
                <section className="five-box five-next">
                  <h2>{end?'保留中':'引き継ぎ先'}</h2>
                  {next?<><Badge actor={next.owner}/><p>{next.title}</p></>:<p>倉庫分の検収記録が必要です。</p>}
                </section>
                {receipts[0]&&<section className="five-box five-recent">
                  <h2>直前の記録</h2><b>{receipts[0].done}</b><small>{receipts[0].ref}</small>
                  <button onClick={()=>go(tabs[2])}>履歴を開く</button>
                </section>}
              </div>
            </>}
          </div>}
        <footer>合成データ　／　期限は日本時間の例です。実際の注文や送信は行いません。</footer>
      </main>
    </div>
    {confirm&&<Confirm state={state} submit={submit} cancel={()=>ask(false)}/>}
  </div>
}
