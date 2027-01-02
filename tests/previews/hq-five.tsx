import {useEffect, useRef, useState} from 'react'
import {ArrowLeft,ArrowRight,ChevronRight,Clock3,FileText,History,Mail,
  ListOrdered,Layers,RotateCcw,Store,Factory,Ship,Warehouse,BriefcaseBusiness,Check,AlertCircle} from 'lucide-react'
import {WorkDialog} from '../../src/components/ui/work-dialog'
import {display,finalReview,jumps,move,openScene,point,scopeOf,warehousePlan,shipmentWork,stageNames,stepAt,terminal,handoffView,type HandoffScene,type Who,type Exercise} from './hq-five-example'
import './hq-five.css'

type Cup={mark:Promise<HTMLImageElement|null>;paint:(canvas:HTMLCanvasElement,mark:HTMLImageElement)=>void}
const jobs:Record<Who,typeof Store>={'運営':BriefcaseBusiness,'顧客':Store,'工場':Factory,'輸出業者':Ship,'日本ロジ':Warehouse}
const desks:Record<Who,string>={'運営':'営業・案件管理','顧客':'マイページ','工場':'工場ポータル','輸出業者':'担当便','日本ロジ':'入出庫'}
const roleName=(owner:Who)=>owner==='日本ロジ'?'日本ロジセンター':owner
const alternate='見積 Q-01'
const isMoney=(id:string)=>['report','bank'].includes(id)
const pad=(n:number)=>String(n).padStart(2,'0')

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
  const Icon=jobs[actor]
  return <span className="five-person"><Icon size={17} aria-hidden/>{roleName(actor)}</span>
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

const requests=['口径を90 mmから92 mmに変更','ロゴの印刷位置を5 mm上に変更']

// Only a reviewer can change scenes. A request for changes never advances
// this edition, approves a different one, or unlocks the factory action.
function Changes({deliver,cancel}:{deliver:(rows:string[])=>void;cancel:()=>void}){
  const [selected,pick]=useState<string[]>([])
  return <fieldset className="five-changes">
    <legend>修正したい点を選んでください</legend>
    {requests.map(name=><label key={name} className="five-attest">
      <input type="checkbox" checked={selected.includes(name)} onChange={event=>{
        const checked=event.target.checked
        pick(before=>checked?[...before,name]:before.filter(row=>row!==name))
      }}/>{name}
    </label>)}
    <p className="five-note">変更例を選ぶと運営にまとめて伝える流れを試せます。工場への依頼は保留になります。</p>
    <div className="five-actions"><button type="button" className="five-secondary" onClick={cancel}>戻る</button>
      <button type="button" className="work-primary" disabled={!selected.length} onClick={()=>deliver(selected)}>修正をまとめて依頼</button>
    </div>
  </fieldset>
}

// Read-only examples inside the handoff. Viewing another point in time
// never changes the selected direct delivery or enables an approval.
function WarehouseReview(){
  const [received,setReceived]=useState(false)
  const selected=warehousePlan[received?2:1]
  const approved=100
  const remaining=approved-scopeOf('direct').amount-selected.booked
  return <>
    <div className="five-time" role="group" aria-label="初回の入庫前後を比べる">
      <button type="button" aria-pressed={!received} onClick={()=>setReceived(false)}>W-01 入庫前</button>
      <button type="button" aria-pressed={received} onClick={()=>setReceived(true)}>W-01 入庫後</button>
    </div>
    <div className="five-balance" aria-live="polite" aria-atomic="true">
      <b>{received?'営業が次の20個の予定を確認':'初回20個の入庫記録待ち'}</b>
      <p>未割当 {selected.unallocated}個　検品承認残 {remaining}個</p>
      <span>{received?'同じ品目で W-02 の明細を準備します。':'輸送日は未確認。次の手配は保留です。'}</span>
    </div>
    <table className="five-bookings" aria-label="入庫予定を登録した時点ごとの数量">
      <thead><tr><th scope="col">発注 PO-35</th><th scope="col">予定累計</th><th scope="col">入庫済み</th><th scope="col">未割当</th></tr></thead>
      <tbody>{warehousePlan.map(row=><tr key={row.label} aria-current={selected===row?'step':undefined}>
        <th scope="row">{row.label}</th><td>{row.booked}個</td><td>{row.received}個</td><td>{row.unallocated}個</td>
      </tr>)}</tbody>
    </table>
    <small>承認済み{approved}個。入庫予定は在庫に含みません。</small>
  </>
}

// One optional scene for reviewers. Swapping the simulated result never
// edits the order, retains input or unlocks another part of the sample.
function HandoffReview({close}:{close:()=>void}){
  const [scene,go]=useState<HandoffScene>('short')
  const [matched,setMatched]=useState(false)
  const [other,selectOther]=useState(false)
  const {actor,title,detail,review,action,destination,shortage:s}=handoffView(scene,matched)
  const phase=review?'検品':scene==='desk'||scene==='result'?'運営の確認':'輸出担当'
  const comparing=scene==='result'
  const returned=scene==='returned'
  const first=other&&(returned||scene==='interrupted')
  const icon=first||scene==='released'?<Check size={18} aria-hidden/>:<Clock3 size={17} aria-hidden/>
  const subject=scene==='short'?'QC-01　92個承認済み':review?'QC-02　最新・判断待ち':
    first?'第1便　D-01　20個・1箱':'第2便　D-02　20個・1箱'
  const advance=()=>{
    if(first){selectOther(false);return}
    if(returned&&!matched)setMatched(true)
    if(destination)go(destination)
    else close()
  }
  return <WorkDialog title="検品と配送の引き継ぎ" close={close} closeLabel="この例を閉じる">
    <div className="five-rehearsal five-review-order">
      <div className="five-review-who"><Badge actor={actor}/><span>紙カップ 350 mL　PO-35</span></div>
      <div className="five-readback" role="status" aria-atomic="true">
        <span>{icon}{subject}</span>
        <strong>{first?'第1便は受領済みです':title}</strong>
        <p>{first?'第2便の確認に影響されません。第2便だけが保留中です。':detail}</p>
      </div>
      {scene==='short'?<Numbers data={[[ '未割当',String(s.open),'個'],['検品承認残',String(s.available),'個'],['次の1箱',String(s.box),'個']]}/>:
        review?<div className="five-evidence">
          <b>製造ロット</b><span>L-12　工場報告 100個</span>
          <b>{scene==='pending'?'待っている作業':'確認資料'}</b>
          <span>{scene==='pending'?'運営の検品確認':'製品・梱包・検品動画'}</span>
        </div>:<div className="five-evidence">
          <b>作業</b><span>中国物流拠点で受領</span>
          <b>{first?'対象便':scene==='released'?'次の担当':'確認先'}</b>
          <span>{first?'D-01 のみ':scene==='released'?'輸出担当':'運営の配送担当'}</span>
        </div>}
      {comparing&&<div>
        <small>照合結果の例</small>
        <div className="five-time" role="group" aria-label="照合結果の例">
          <button aria-pressed={!matched} onClick={()=>setMatched(false)}>受付が不明</button>
          <button aria-pressed={matched} onClick={()=>setMatched(true)}>受付が一致</button>
        </div>
      </div>}
      <button type="button" className="work-primary" onClick={advance}>
        {first?'第2便に戻る':action}{destination&&<ChevronRight aria-hidden/>}
      </button>
      <div className="five-review-examples">
        {scene!=='short'&&<button onClick={()=>{go('short');setMatched(false);selectOther(false)}}>検品から見直す</button>}
        {scene==='short'&&<button onClick={()=>go('interrupted')}>配送から見る</button>}
        {(scene==='interrupted'||returned)&&!first&&<button onClick={()=>selectOther(true)}>第1便を確認</button>}
        {scene==='released'&&<button onClick={()=>{go('interrupted');setMatched(false)}}>配送から見直す</button>}
      </div>
      <small>{phase}の見本　実際の保存・通知・解除はありません</small>
    </div>
  </WorkDialog>
}

// A separate rehearsal of the interruption. None of its choices is a
// receipt, a permission or a completion mark for the walkthrough underneath.
function InterruptedDelivery({close,restart}:{close:()=>void;restart?:()=>void}){
  const [order,setOrder]=useState<1|2>(2)
  const [outcome,show]=useState<'missing'|'confirmed'|'held'|'stale'|'updated'|'reopened'>(()=>
    restart?'reopened':'missing')
  // The hash only picks a fixed scene in the offline sample. A reload can
  // never prove a receipt or complete any part of the case underneath it.
  const paused=outcome==='reopened'||outcome==='held'
  useEffect(()=>{
    if(restart||window.location.protocol!=='file:'||(!paused&&outcome!=='missing'))return
    const restore=window.location.hash
    window.history.replaceState(null,'','#reopened')
    return ()=>{
      if(window.location.hash==='#reopened')window.history.replaceState(null,'',window.location.href.split('#')[0]+restore)
    }
  },[paused,outcome,restart])
  const [stage,advance]=useState(-1)
  const [checked,check]=useState(false)
  const balance=warehousePlan[stage]
  const receiving=stage===1||stage===3
  const first=stage<2
  const shipment=first?'W-01':'W-02'
  const complete=stage===4
  const actor=receiving?'日本ロジ':'運営'
  const label=order===1?'第1便': '第2便'
  const text=order===1?'第1便の引き継ぎは記録済みです。':
    outcome==='missing'?'引き継ぎ中に通信が切れました。':
    outcome==='reopened'?'第2便の記録は保留中です。':
    outcome==='held'?'元の受付が見つかりません。':
    outcome==='stale'?'記録済みです。画面の更新に失敗しました。':
    outcome==='updated'?'最新の記録を表示しました。':'同じ受付で引き継ぎを確認しました。'
  return <WorkDialog title={stage<0?'配送の記録を確認':'倉庫分の受け渡し'} close={close} closeLabel="例を閉じる">
    <div className="five-rehearsal">
      <div className="five-review-who"><Badge actor={actor}/><span>紙カップ 350 mL</span></div>
      {stage<0?<><div className="five-time" role="group" aria-label="同じ発注の便を選ぶ">
        {([1,2] as const).map(n=><button type="button" key={n} aria-pressed={order===n} onClick={()=>setOrder(n)}>
          第{n}便　D-0{n}
        </button>)}
      </div>
      <div className="five-readback" role="status" aria-atomic="true">
        <span>発注 PO-35　／　{label} D-0{order}　20個・1箱</span>
        <strong>{text}</strong>
        {order===1?<p>国内配送担当へ　受付 R-01{paused&&<><br/>第2便 D-02 は保留中です。</>}</p>:
          outcome==='reopened'?<p>画面を開き直しました。再入力せず、通信が切れた D-02 の記録を確認してください。</p>:
          outcome==='held'?<p>再入力は保留中です。運営の配送担当に、発注 PO-35 の第2便 D-02 の引き継ぎを確認してください。</p>:
          outcome==='missing'?<p>受付 R-02 を照会します。再送はしません。</p>:
          outcome==='stale'?<p>受付 R-02 は保存されています。第2便の表示だけを更新します。</p>:
          <p>受付 R-02　国内配送担当へ<br/>追加の保存はありません。</p>}
      </div>
      {order===1?<button className="work-primary" onClick={()=>setOrder(2)}>第2便に戻る</button>:
        outcome==='missing'?<button className="work-primary" onClick={()=>show('confirmed')}>D-02 の記録を確認</button>:
        outcome==='reopened'?<button className="work-primary" onClick={()=>show('held')}>D-02 の履歴を見る</button>:
        outcome==='held'?<button className="work-primary" onClick={restart??(()=>show('missing'))}>{restart?'見本を最初から見る':'別の例を試す'}</button>:
        outcome==='stale'?<button className="work-primary" onClick={()=>show('updated')}>D-02 の表示を更新</button>:
        <button className="work-primary" onClick={()=>advance(0)}>同じ発注の倉庫分を見る<ChevronRight/></button>}
      {order===2&&outcome==='missing'&&<div className="five-review-examples">
        <button type="button" onClick={()=>show('reopened')}>再読込後の例</button>
        <button type="button" onClick={()=>show('stale')}>表示だけ失敗した例</button>
      </div>}
      </>:<>
        <div className="five-readback" aria-live="polite" aria-atomic="true">
          <span>{receiving?'荷物が届いた場面の見本':'発注 PO-35　／　100個のうち直送60個'}</span>
          <strong>{complete?'倉庫分の40個がそろいました':receiving?shipment+' の1箱を入庫':shipment+' の入庫予定を登録'}</strong>
          <p>{complete?'出庫はまだです。顧客の検収には加えません。':receiving?
            '荷札と中身を照合します。予定を登録した時点では在庫は増えません。':
            first?'倉庫分40個のうち、最初の20個です。発送日・到着予定日は未定です。':
            '初回の20個が届きました。同じ品目に次の1箱を登録できます。'}</p>
        </div>
        <div className="five-evidence" aria-label="倉庫分の内訳">
          {receiving?<><b>入庫元</b><span>{shipment}　20個・1箱</span></>:<>
            <b>未割当</b><span>{balance.unallocated}個</span>
            {!complete&&<><b>今回の予定</b><span>20個・1箱</span></>}
          </>}
          <b>入庫済み</b><span>{balance.received}個</span>
        </div>
        {receiving&&<label className="five-attest"><input type="checkbox" checked={checked} onChange={e=>check(e.target.checked)}/>
          荷札 {shipment} と現物20個を確認しました
        </label>}
        {complete?<button className="work-primary" onClick={close}>案件に戻る</button>:
          <button key={stage} disabled={receiving&&!checked} className="work-primary" onClick={()=>{
            check(false)
            advance(stage+1)
          }}>{shipment}{receiving?' の20個を入庫':' の20個を予定に登録'}</button>}
      </>}
      <small>{paused?'再読込後の見本　実際の照会や送信はありません':'操作見本　実際の記録や送信はありません'}</small>
    </div>
  </WorkDialog>
}

// Keep the open explanation readable above the sticky action on a phone.
function revealDetail(details:HTMLDetailsElement){
  if(!details.open)return
  const controls=details.closest('.five-work')?.querySelector('.five-command')
  if(!controls)return
  const {top,bottom}=details.getBoundingClientRect()
  const action=controls.getBoundingClientRect()
  const missing=Math.max(bottom+action.height+20,action.bottom+4)-window.innerHeight
  if(missing>0&&top>0)window.scrollBy({top:Math.min(missing,top),behavior:'instant'})
}

function Detail({state,cup}:{state:Exercise;cup:Cup}){
  const {step,showPrice,operator,buyer,stock,showPo}=display(state)
  const {id}=step,customerOrOffice=operator||buyer
  const shipment=['export','pickup','depart'].includes(id)
  const warehouse=state.viewer==='日本ロジ'
  const showPacking=['spec','customerSpec','invite','rfq'].includes(id)
  const activeStock=stock&&!state.unknown
  const quoteRef=state.stale?alternate:step.ref
  const scope=scopeOf(id),partial=scope.amount!==100
  const order=id==='case'?'温かい飲み物用・単色印刷':state.stale?'100個入り × 1箱':scope.packing
  const subtitle=id==='case'||showPacking?'納品希望日　1月31日':
    !partial&&showPo?'発注 PO-35　／　仕様 S-03':scope.about
  const ownFullOrder=customerOrOffice||state.viewer==='工場'
  return <section className="five-source" aria-label="対象の明細">
    <div className="five-doc">
      <ProductImage cup={cup}/>
      <div className="five-title">
        <span className="five-caption">{quoteRef}</span>
        <h2>紙カップ 350 mL</h2>
        <p>{showPacking?'温かい飲み物用':order}</p>
        <small>{subtitle}</small>
      </div>
      <div className="five-qty"><small>{scope.what}</small><strong>{scope.amount}<span> 個</span></strong></div>
    </div>
    {id==='case'&&<section className="five-message">
      <div><Mail size={16} aria-hidden/>青葉珈琲からの相談</div>
      <p>1月31日までに、ホット用の350 mLの紙カップを100個お願いします。正面にロゴを1色で入れられますか？</p>
    </section>}
    {showPacking&&<div className="five-evidence">
      <b>素材</b><span>紙・片面PE</span><b>サイズ</b><span>口径90 / 底径55 / 高さ110 mm</span>
      <b>印刷</b><span>正面中央・単色</span><b>梱包</b><span>20個入り × 5箱</span>
      <b>図面</b><span>紙カップ D1（参考図）</span>
    </div>}
    {state.stale&&<Packing stale/>}
    {isMoney(id)&&<Numbers data={[[id==='bank'?'顧客の申告額':'前受金','1,394','円'],['着金確認済み','0','円'],['未収','2,787','円']]}/>}
    {showPrice&&!state.stale&&<div className="five-price">
      <div><span>商品計（税込）</span><strong>2,787 円</strong></div>
      <span>指定先までの送料込み</span>
      <details><summary>内訳と支払条件</summary>
        <dl><div><dt>商品計（税別）</dt><dd>2,533 円</dd></div><div><dt>消費税</dt><dd>254 円</dd></div>
          <div><dt>発注前の前受分</dt><dd>1,394 円</dd></div><div><dt>納品後の残額</dt><dd>1,393 円</dd></div></dl>
      </details>
    </div>}
    {id==='contract'&&<details className="five-spec" onToggle={e=>revealDetail(e.currentTarget)}><summary>ログイン後の戻り先</summary>
      <ol className="five-return">
        <li><b>同じ画面からログイン</b><span>発注後に「顧客ポータルで支払条件を確認」を開きます。</span></li>
        <li><b>マイページで紙カップを選択</b><span>「見積を確認して回答」から、見積 I-07-Q の金額と支払条件を確認し、本人が承認します。</span></li>
        <li><b>「見積・請求」で請求 I-07 を開く</b><span>振込後に「請求と申告履歴を確認」から前受分を申告します。</span></li>
      </ol>
      <small>見本では書類名と手順だけを表示します。</small>
    </details>}
    {id==='firstProof'&&<div className="five-evidence"><b>対象</b><span>校正 V1</span>
      <b>修正依頼</b><span>ロゴを正面中央に移してください。</span></div>}
    {['revise','proof','sign'].includes(id)&&<div className="five-evidence">
      <b>V1　差し戻し</b><span>ロゴ位置の修正</span>
      <b>V2　今回の版</b><span>正面中央・単色</span>
      <small>参考図は正式な印刷原稿ではありません。見本内で回答の流れだけを試せます。</small>
    </div>}
    {id==='sign'&&<div className="five-schedule">
      <b>1月31日までに届く数量は未定です</b>
      <p>直送60個は製造に20日かかります。工場の開始日と配送会社の到着見込みを確認中です。</p>
      <p>倉庫分40個は、入庫後に出荷を依頼できます。店舗へのお届け日は未定です。</p>
    </div>}
    {shipment&&<div className="five-evidence">
      <b>第2便　D-02</b><span>20個・1箱</span>
      <b>記録の対象</b><span>{id==='export'?'中国側の輸出許可':id==='depart'?'工場から出荷':'輸出業者が受領'}</span>
      <b>照合する資料</b><span>{id==='export'?'許可書 EX-02（例）':'荷札 D-02（例）'}</span>
    </div>}
    {['start','make','review'].includes(id)&&<div className="five-evidence">
      <b>製造ロット</b><span>L-12</span><b>校正 V2</b><span>顧客・工場ともに承認済み</span>
      {id!=='start'&&<><b>検品資料</b><span>製品写真・梱包写真・動画（見本）</span></>}
    </div>}
    {id==='direct'&&<div className="five-evidence">
      <b>第1便</b><span>良品19個・再検収で1個を確認</span>
      <b>第2・3便</b><span>各20個を受領</span>
    </div>}
    {id==='handover'&&<div className="five-evidence">
      <b>引き継ぎ先</b><span>国内の配送担当</span><b>到着予定</b><span>配送担当の回答待ち</span>
    </div>}
    {id==='inbound'&&<Numbers data={[['入庫済み','20','個'],['今回','20','個'],['記録後の在庫','40','個']]}/>}
    {activeStock&&<><Numbers data={[['帳簿在庫',String(stock[0]),'個'],['確保済み',String(stock[1]),'個'],['追加依頼可',String(stock[2]),'個']]}/>
      {state.index===terminal&&<p className="five-note">出庫記録 1件　−10個　／　出庫後の実箱数は未確認</p>}</>}
    {partial&&customerOrOffice&&<details className="five-spec"
      onToggle={e=>{if(id==='handover')revealDetail(e.currentTarget)}}><summary>{id==='handover'?'注文全体と倉庫の入庫予定':'注文全体の内訳'}</summary>
      {id==='handover'?<p>全100個　直送60個・倉庫40個</p>:<>
        <p>合計100個　20個入り × 5箱</p>
        <p>直送60個（3箱）と倉庫分40個（入庫時2箱）です。</p>
      </>}
      {id==='handover'&&operator&&<WarehouseReview/>}
      {scope.amount===10&&<p>今回の10個は倉庫分の一部です。注文数には加算しません。</p>}
    </details>}
    {warehouse&&id==='release'&&<details className="five-spec"><summary>入庫時の記録</summary>
      <p>W-01 と W-02 で各20個、計40個・2箱。出庫後の箱数は未確認です。</p>
    </details>}
    {ownFullOrder&&!partial&&!showPacking&&id!=='case'&&<details className="five-spec"><summary>寸法と印刷仕様</summary>
      <p>口径90 mm・底径55 mm・高さ110 mm。紙、片面PE、単色印刷。</p>
      <small>見本の寸法です。実際の製造には正式図面と用途の確認が必要です。</small>
    </details>}
  </section>
}

function HistoryPane({state}:{state:Exercise}){
  const {receipts}=display(state)
  return <section className="five-box five-history">
    <p>この画面までの記録例を、現在の担当に限って表示します。</p>
    {receipts.length===0?<p>対象の記録はまだありません。</p>:
    <ol>{receipts.map(row=><li key={row.id}>
      <div><b>{row.done}</b><span>{row.ref}</span></div>
      <Badge actor={row.owner}/>
    </li>)}</ol>}
  </section>
}

function Confirm({state,submit,cancel}:{state:Exercise;submit:(id:string,checked:boolean)=>void;cancel:()=>void}){
  const {step,next,showPo}=display(state)
  const [checked,check]=useState(false)
  const {amount,packing}=scopeOf(step.id)
  const count=step.id==='release'?'店舗向け　今回'+amount+'個':packing+'　合計'+amount+'個'
  return <WorkDialog title={step.action} close={cancel}><div className="five-confirm">
    <span className="five-caption">操作見本　／　{roleName(step.owner)}</span>
    <div className="five-review">
      <strong>{step.ref}　{showPo?'PO-35':''}</strong>
      <span>紙カップ 350 mL</span><b>{count}</b>
      {['quote','agree','invoice','contract','purchase'].includes(step.id)&&<span>税込2,787円　送料込み<br/>前受1,394円　／　納品後1,393円</span>}
      {isMoney(step.id)&&<b>今回 1,394円　／　請求額 2,787円</b>}
      {step.id==='contract'?<p>次はログインして見積 I-07-Q を最終確認します。</p>:next&&<p>次の画面　{roleName(next.owner)}</p>}
    </div>
    {step.check&&<label className="five-attest"><input type="checkbox" checked={checked} onChange={e=>check(e.target.checked)}/>{step.check}</label>}
    <p className="five-note">合成データで流れを試します。実際の送信・取引・在庫変更はありません。</p>
    <div className="five-actions"><button className="five-secondary" onClick={cancel}>戻る</button>
      <button type="button" className="work-primary" disabled={!!step.check&&!checked} onClick={()=>submit(step.id,checked)}>見本で確定する</button>
    </div>
  </div></WorkDialog>
}

function Route({index,jump,disabled}:{index:number;jump:(n:number)=>void;disabled:boolean}){
  const current=stepAt(index).stage
  return <nav aria-label="案件の流れ" className="five-route">
    <h2>案件の流れ</h2>
    <ol>{stageNames.map(({n,label})=>{
      const target=jumps.findIndex(s=>s.stage===n)
      return <li key={n}>
        <button aria-current={current===n?'step':undefined} type="button" disabled={disabled}
          onClick={()=>jump(target)}><span>{n}</span>{label}</button>
      </li>
    })}</ol>
  </nav>
}

function List({index,jump,tryDelivery,tryHandoff}:{index:number;jump:(n:number)=>void;tryDelivery:()=>void;tryHandoff:()=>void}){
  return <div className="five-index">
    <p>場面を選ぶと、その画面の見本を開きます。実際の処理や保存は行いません。</p>
    <button type="button" className="five-try-delivery" onClick={tryHandoff}>
      検品と配送の引き継ぎを見る<ChevronRight aria-hidden/>
    </button>
    <button type="button" className="five-try-delivery" onClick={tryDelivery}>
      配送の通信切れと倉庫の分納を試す<ChevronRight aria-hidden/>
    </button>
    {stageNames.map(({n,label})=><section key={n}>
      <h3>{n}　{label}</h3>
      {jumps.map((scene,i)=>scene.stage===n&&<button key={scene.id} aria-current={index===i?'step':undefined}
        onClick={()=>jump(i)}>
        <Badge actor={scene.owner}/><span>{scene.title}</span><ChevronRight size={16} aria-hidden/>
      </button>)}
    </section>)}
  </div>
}
const incoming:Record<string,string>={
  case:'青葉珈琲からの新しい相談',
  spec:'相談 C-07 を案件 BA-0350 に登録',
  customerSpec:'運営から仕様 S-03 と図面 D1 が届きました',
  invite:'顧客が仕様 S-03 を確認しました',
  rfq:'運営から見積依頼 RF-08 が届きました',
  quote:'工場から見積依頼 RF-08 の回答が届きました',
  agree:'運営から見積 Q-02 が届きました',
  invoice:'顧客が見積 Q-02 に同意しました',
  contract:'運営から請求書 I-07 が届きました',
  report:'本人が見積 I-07-Q を承認した後の例',
  bank:'顧客から振込の申告が届きました',
  purchase:'前受分の着金を確認しました',
  firstProof:'運営から初回の校正 V1 が届きました',
  revise:'顧客からロゴの位置に修正依頼が届きました',
  proof:'運営から校正 V2 が届きました',
  sign:'工場が校正 V2 を承認しました',
  start:'顧客が校正 V2 を承認しました',
  make:'製造ロット L-12 を開始しました',
  review:'工場からロット L-12 の検品資料が届きました',
  depart:'運営が検品結果を承認しました',
  pickup:'工場から第2便の出荷連絡が届きました',
  export:'第2便を現地で受領しました',
  handover:'第2便の輸出許可と輸入側の記録が届きました',
  direct:'直送の3便すべてに配達の連絡が届きました',
  inbound:'W-01 は入庫済み　／　今回の予定は W-02',
  request:'日本ロジに40個が入庫されました',
  hold:'顧客から出荷依頼 R-10 が届きました',
  release:'運営が依頼 R-10 の10個を確保しました',
  holdProof:'日本ロジが依頼 R-10 の出庫を記録しました',
}

// These are scene controls for the reviewer. Only the action inside the
// current desk exercises a handoff. Looking ahead does not submit a form.
function Guide({state,jump,open}:{state:Exercise;jump:(n:number)=>void;open:()=>void}){
  const {index,unknown}=state
  const locked=unknown||state.unselected||state.stale
  useEffect(()=>{
    const browse=(event:KeyboardEvent)=>{
      if(locked||event.defaultPrevented||event.ctrlKey||event.altKey||event.metaKey||event.shiftKey||
        event.repeat||document.querySelector('dialog[open]')||!(event.target instanceof Element)||
        event.target.closest('input,summary,select,textarea,[contenteditable]'))return
      if(event.key!=='ArrowLeft'&&event.key!=='ArrowRight')return
      const to=index+(event.key==='ArrowLeft'?-1:1)
      if(to>=0&&to<=terminal){event.preventDefault();jump(to)}
    }
    document.addEventListener('keydown',browse)
    return ()=>document.removeEventListener('keydown',browse)
  },[index,jump,locked])
  return <div className="five-guide">
    <div className="five-brand"><span className="login-mark">B</span>BAO Connect</div>
    <span className="five-sample">操作見本<span>　実際の送信・保存なし</span></span>
    <nav aria-label="見本の画面送り">
      <button type="button" aria-label="前の画面" aria-keyshortcuts="ArrowLeft" title="前の画面（←）" disabled={locked||index===0} onClick={()=>jump(index-1)}><ArrowLeft/><span>前へ</span></button>
      <button type="button" className="five-locator" disabled={locked} onClick={open} aria-label="画面一覧"><ListOrdered/>
        <span>{pad(index+1)} / {jumps.length}</span></button>
      <button type="button" aria-label="次の画面" aria-keyshortcuts="ArrowRight" title="次の画面（→）" disabled={locked||index===terminal} onClick={()=>jump(index+1)}><span>次の画面</span><ArrowRight/></button>
    </nav>
  </div>
}

type WindowName='history'|'menu'|'confirm'|'recovery'|'handoff'
const linkStage=(s:Exercise)=>s.unknown?point('release'):s.index
export default function Five({cup}:{cup:Cup}){
  const resumeExample=typeof window!=='undefined'&&['#recovery','#reopened'].includes(window.location.hash)
  const reviewExample=typeof window!=='undefined'&&window.location.hash==='#handoff'
  const [state,set]=useState(()=>openScene(resumeExample?'handover':'case'))
  const [overlay,open]=useState<WindowName|null>(resumeExample?'recovery':reviewExample?'handoff':null)
  const [paused,pause]=useState(()=>typeof window!=='undefined'&&window.location.hash==='#reopened')
  const [lost,interrupt]=useState(false)
  const [confirmed,acknowledge]=useState(false)
  const [help,explain]=useState(false)
  const [handed,setHanded]=useState(false)
  const [completed,record]=useState<string[]>([])
  const [resume,remember]=useState(0)
  const [editing,edit]=useState(false)
  const [returned,requestChanges]=useState<string[]>([])
  const title=useRef<HTMLHeadingElement>(null)
  const returning=returned.length>0
  const {unknown,unselected,stale}=state
  const viewer=returning?'運営':state.viewer
  const index=linkStage(state)
  const {step,next,canStart}=display(state)
  const current=stepAt(index)
  const end=index===terminal
  const requiresDialog=finalReview(current.id)
  const inlineCheck=requiresDialog?undefined:current.check
  const work=shipmentWork(current.id)
  const issue=unknown||unselected||stale||editing||returning||paused
  const already=completed.includes(current.id)&&!issue&&!end
  const close=()=>{
    if(overlay==='handoff'&&window.location.hash==='#handoff')window.history.replaceState(null,'',window.location.href.split('#')[0])
    open(null)
  }
  function update(s:Exercise,byAction=false){
    set(s)
    close()
    setHanded(byAction)
    interrupt(false)
    acknowledge(false)
    explain(false)
    edit(false)
    requestAnimationFrame(()=>{
      title.current?.focus({preventScroll:true})
      window.scrollTo({top:0,behavior:'instant'})
    })
  }
  function restart(){
    if(paused){
      window.history.replaceState(null,'',window.location.href.split('#')[0])
      pause(false)
    }
    record([])
    remember(0)
    requestChanges([])
    update(openScene('case'))
  }
  function jump(i:number){
    if(issue)return
    if(i===resume)record(rows=>rows.filter(id=>point(id)<resume))
    update(openScene(stepAt(i).id))
  }
  function submit(id:string,ok:boolean){
    if(!canStart||already||issue)throw Error('現在の担当と作業を確認してください')
    const result=move(state,id,ok,lost)
    if(!result.unknown){
      record(rows=>[...rows,id])
      if(index===resume)remember(result.index)
    }
    update({...result,viewer:result.unknown?viewer:stepAt(result.index).owner},!result.unknown)
  }
  function completeLost(){
    record(rows=>[...rows,'release'])
    if(resume===point('release'))remember(terminal)
    update(openScene('holdProof'),true)
  }
  // Previewed steps are not receipts for the real sequence. On returning
  // to the first unfinished scene, drop any later rehearsal-only marks.
  const heading=paused?'第2便の記録を確認':returning?'修正依頼を受け取りました':editing?'修正点をまとめる':already?step.done:unknown?'出庫結果を確認する':unselected?'担当する便を選び直す':stale?'旧版を開いています':step.title
  const stage=stageNames[current.stage-1]
  const browsing=index!==resume
  const rail=viewer==='運営'
  const returnToWork=()=>jump(resume)
  return <div className="five-root">
    <Guide state={{...state,index,unselected:unselected||editing||returning||paused}} jump={jump} open={()=>open('menu')}/>
    <div className="five-frame">
    {rail&&<nav aria-label="運営のメニュー" className="work-rail">
      <a href="#five-case" aria-current="page"><Layers size={20} aria-hidden/><span>案件</span></a>
      <a href="#five-route"><ListOrdered size={20} aria-hidden/><span>工程</span></a>
      <a href="#five-records" aria-disabled={returning} onClick={event=>{
        event.preventDefault()
        if(!returning)open('history')
      }}><History size={20} aria-hidden/><span>履歴</span></a>
    </nav>}
    <div className="five-shell">
      <aside className="five-side" id="five-route" tabIndex={-1}>
        <div className="five-side-case"><span>案件 BA-0350</span><strong>紙カップ 350 mL</strong></div>
        <Route index={index} jump={jump} disabled={issue}/>
        <button className="five-restart" disabled={issue} onClick={restart}><RotateCcw/>最初から見る</button>
      </aside>
      <main id="five-case" tabIndex={-1}>
        <header className="five-header">
          <div><Badge actor={viewer}/><ChevronRight size={14} aria-hidden/><span>{desks[viewer]}</span></div>
          <button id="five-records" className="five-archive" disabled={returning} onClick={()=>open('history')}><History/>確認の履歴</button>
        </header>
        <div className="five-body" key={current.id+(issue?'hold':'active')}>
          <div className="five-stage">
            <span><b>案件 {stage.n} / 9</b>{stage.label}</span>
            <span><Clock3/>{current.due==='期限未設定'?'作業期限　未設定':'作業期限　'+current.due}</span>
          </div>
          {browsing&&!issue&&<div className="five-preview">
            <span>{index<resume?'完了した作業':'先の画面の見本'}</span>
            <button type="button" onClick={returnToWork}><RotateCcw/>今の作業に戻る</button>
          </div>}
          <div className="five-incoming" role="status">
            {issue?<AlertCircle/>:handed?<Check/>:<FileText/>}
            {paused?'発注 PO-35　／　D-02 は保留中':returning?'顧客からの修正依頼　／　仕様 S-03':already?'この操作は完了しています':unknown?'出庫直後に通信が切れました':stale?'見積 Q-01 は更新されています':unselected?'再開した発注に便の指定がありません':incoming[current.id]}
          </div>
          {work&&!issue&&<p className="five-operation">今回の作業　工程8 発送　／　{work}</p>}
          <h1 ref={title} tabIndex={-1}>{heading}</h1>
          {paused?<section className="five-problem">
            <p>通信が切れたため、引き継ぎの結果が分かりません。もう一度入力せず、運営の配送担当が元の記録を確認します。</p>
            <button className="work-primary" onClick={()=>open('recovery')}>D-02 の記録を見る</button>
            <button className="five-secondary" onClick={restart}>見本を最初から見る</button>
          </section>:returning?<section className="five-problem">
            <b>紙カップ 350 mL　／　修正 {returned.length}件</b>
            <ul>{returned.map(row=><li key={row}>{row}</li>)}</ul>
            <p>工場には依頼していません。運営で修正版を作り、変更点だけを顧客にまとめて確認します。</p>
            <button className="work-primary" onClick={restart}>別の例を最初から試す</button>
          </section>:editing?<Changes cancel={()=>update(state)} deliver={rows=>{
            requestChanges(rows)
            update(state)
          }}/>:unknown?<section className="five-problem">
            <b>依頼 R-10　出庫結果は未確認</b>
            <p>もう一度出庫せず、この依頼の記録を確認してください。追加依頼できる数は出庫の前後とも30個です。</p>
            <button className="work-primary" onClick={completeLost}>同じ依頼の記録を照会する</button>
          </section>:unselected?<section className="five-problem">
            <p>どちらも20個入り1箱です。許可書と同じ便を開いてください。</p>
            <small>第1便 D-01　20個　記録済み</small>
            <button className="work-primary" onClick={()=>update({...state,unselected:false})}>第2便 D-02　20個を開く</button>
          </section>:<section className="five-work" aria-label={roleName(viewer)+'の作業'}>
            <p className="five-note">{already?'同じ内容をもう一度送る必要はありません。':stale?'旧版では回答できません。変更後の箱数を確認してください。':step.note}</p>
            <Detail state={state} cup={cup}/>
            {step.id==='release'&&!already&&<label className="five-attest"><input type="checkbox" checked={lost}
              onChange={e=>interrupt(e.target.checked)}/>出庫直後の通信切れを試す</label>}
            {end&&<div role="status" className="five-stop">
              <b><AlertCircle size={17}/> 顧客の検収待ち</b>
              <p>検収済みは直送の60個です。出庫した10個の配達と顧客の検収を確認するまで、精算・再注文は保留です。</p>
              {help&&<p>依頼 R-10 の明細から出庫、配達、顧客本人の検収をたどります。数量が同じだけでは結び付けません。</p>}
            </div>}
            <div className="five-command">
              {inlineCheck&&!already&&<label className="five-attest">
                <input type="checkbox" checked={confirmed} onChange={e=>acknowledge(e.target.checked)}/>{inlineCheck}
              </label>}
              <div className="five-actions">
                {step.id==='customerSpec'&&!already&&<button type="button" className="five-secondary"
                  onClick={()=>{edit(true);title.current?.focus()}}>修正を依頼</button>}
                {['quote','agree'].includes(step.id)&&!stale&&!already&&<button type="button" className="five-secondary"
                  onClick={()=>update({...state,stale:true})}>旧版を開く</button>}
                {step.id==='export'&&!already&&<button className="five-secondary" onClick={()=>update({...state,unselected:true})}>再開を試す</button>}
                {end&&<button className="five-secondary" onClick={()=>explain(!help)}>{help?'閉じる':step.action}</button>}
                {stale?<button className="work-primary" onClick={()=>update({...state,stale:false})}>最新の見積 Q-02 に戻る</button>
                  :end?<button className="work-primary" onClick={restart}>相談の受付に戻る</button>
                  :already?<button className="work-primary" onClick={()=>jump(index+1)}>次の作業を見る<ArrowRight aria-hidden/></button>
                  :<button type="button" className="work-primary" disabled={!canStart||!!inlineCheck&&!confirmed}
                    onClick={()=>requiresDialog?open('confirm'):submit(step.id,confirmed)}>{step.action}<ArrowRight aria-hidden/></button>}
              </div>
            </div>
          </section>}
          {!issue&&next&&<div className="five-handoff">
            <span>{step.id==='direct'?'別便の作業例':step.id==='contract'?'ログインと見積承認後の例':'次の画面'}</span><div><Badge actor={next.owner}/><ChevronRight aria-hidden/>{next.title}</div>
          </div>}
          {step.id==='review'&&!issue&&<button type="button" className="five-try-delivery" onClick={()=>open('handoff')}>
            検品と配送の引き継ぎを見る<ChevronRight aria-hidden/>
          </button>}
          {step.id==='handover'&&!issue&&<button type="button" className="five-try-delivery" onClick={()=>open('recovery')}>
            配送の通信切れと倉庫の分納を試す<ChevronRight aria-hidden/>
          </button>}
          <p className="five-disclaimer">BA-0350 <span>・　操作見本　実際の送信・保存はありません</span><span>・　画面の移動はキーボードの ← → でもできます</span></p>
        </div>
      </main>
    </div>
    </div>
    {overlay==='menu'&&<WorkDialog title="画面一覧" close={close}><List index={index} jump={jump} tryDelivery={()=>open('recovery')} tryHandoff={()=>open('handoff')}/></WorkDialog>}
    {overlay==='handoff'&&<HandoffReview close={close}/>}
    {overlay==='recovery'&&<InterruptedDelivery close={close} restart={paused?restart:undefined}/>}
    {overlay==='history'&&<WorkDialog title="確認の履歴" close={close}><HistoryPane state={state}/></WorkDialog>}
    {overlay==='confirm'&&<Confirm state={state} submit={submit} cancel={close}/>}
  </div>
}
