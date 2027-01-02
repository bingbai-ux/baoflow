import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight, Check, ChevronDown, CircleAlert, PackageOpen, RefreshCw } from 'lucide-react'
import { customerMilestone, needsShipmentReview } from '../../src/lib/portal/customer-progress'
import { PROCESS_STAGE_COUNT } from '../../src/lib/process/stages'
import { carton, exerciseNow, paperCup, priceBook } from '../fixtures/standard-cup'

// A separate, published example. A carrier report is not the buyer's receipt.
// No production status, private portal URL or customer action is inferred here.
const lot = priceBook.tiers.find(t => t.quantity === 100)
if (!lot || lot.grossJpy !== 2787 || carton.unitsPerCarton !== lot.quantity ||
    paperCup.specification.fields.capacity !== 350)
  throw Error('注文の見本と商品・金額を照合してください。')

const sample = {
  name: paperCup.name, edition: 'D1', quantity: lot.quantity, gross: lot.grossJpy,
  cartons: lot.quantity / carton.unitsPerCarton, fields: paperCup.specification.fields,
  promised: '2027-01-05', shipped: '2027-01-04', reported: '2027-01-05',
}
const shipment = {
  id: '71000000-0000-4000-8000-000000000001', deal_code: 'DEMO-0105', deal_name: sample.name,
  desired_delivery_date: sample.promised, last_activity_at: exerciseNow, simple_status: 'shipped',
  jobs: [{stage: 9, priority: 'receipt', product: sample.name, href: '',
    label: '届いた商品を確認', hint: '数量や印刷、傷みをご確認ください。'}],
} satisfies Parameters<typeof customerMilestone>[0]
const milestone = customerMilestone(shipment)
if (!needsShipmentReview(shipment) || milestone.step !== 9) throw Error('検収待ちの注文を照合してください。')
const job = shipment.jobs[0]
const date = (iso:string) => iso.slice(0,4) + '年' + shortDate(iso)
function shortDate(iso:string){ return Number(iso.slice(5,7)) + '月' + Number(iso.slice(8)) + '日' }

const css = `
.hq-portal{max-width:828px;margin:clamp(22px,6vh,60px) auto;padding:0 20px 32px;overflow-wrap:anywhere}
.hq-portal :is(button,summary){min-height:44px;cursor:pointer}
.hq-portal :is(button,summary):focus-visible{outline:2px solid var(--active);outline-offset:3px}
.hq-portal :is(button,summary){display:inline-flex;align-items:center;justify-content:center;gap:7px}
.hq-portal button{border:0;font-weight:600}
.hq-portal .work-primary{padding:10px 18px;font-size:14px;white-space:nowrap}
.hq-portal .hp-link{padding:0 2px;background:transparent;color:var(--accent);font-size:13px}
.hq-portal .hp-link:hover{text-decoration:underline;text-underline-offset:3px}
.hq-portal header{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:18px}
.hq-portal header p,.hq-portal small,.hq-portal .hp-id{font-size:13px;color:var(--muted)}
.hq-portal header .hp-link{color:var(--muted);font-weight:500;white-space:nowrap}
.hq-portal h1{font-size:25px;font-weight:650;letter-spacing:-.03em;margin-top:2px}
.hq-portal .client-journey{padding:22px 28px 12px;gap:0}
.hq-portal .hp-id{justify-content:space-between}
.hq-portal .hp-id b{font-size:13px;padding:5px 10px}
.hq-portal .hp-product{display:grid;grid-template-columns:78px minmax(0,1fr) auto;gap:16px;margin:16px 0 20px}
.hq-portal .hp-art{width:100%;border-radius:12px;background:var(--tint)}
.hq-portal .hp-product h2{font-size:20px;letter-spacing:-.025em}
.hq-portal .hp-product p{font-size:14px;margin-top:3px}
.hq-portal .hp-money{text-align:right}
.hq-portal .hp-money strong{display:block;font-size:21px;font-weight:600}
.hq-portal .hp-steps{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));padding:20px 0;
  list-style:none;text-align:center;border-top:var(--rule)}
.hq-portal .hp-steps li{position:relative;display:grid;justify-items:center;gap:2px;padding:0 3px}
.hq-portal .hp-steps li+li:before{position:absolute;content:"";width:calc(100% - 32px);right:calc(50% + 16px);
  top:10px;height:2px;background:var(--line)}
.hq-portal .hp-steps li:nth-child(2):before{background:var(--active)}
.hq-portal .hp-steps li>span{width:22px;height:22px;margin-bottom:5px;border-radius:50%;
  display:grid;place-items:center;background:var(--active);color:white}
.hq-portal .hp-steps strong{font-weight:600;font-size:14px}
.hq-portal .hp-steps time,.hq-portal .hp-steps small{font-size:12px;color:var(--muted);font-weight:400}
.hq-portal .hp-steps li[aria-current] span{background:white;border:2px solid var(--active);box-shadow:0 0 0 4px var(--tint)}
.hq-portal .hp-steps li[aria-current] span:after{content:"";background:var(--active);width:8px;height:8px;border-radius:50%}
.hq-portal .hp-steps li[aria-current] strong{color:var(--accent)}
.hq-portal .journey-next{border:none;background:var(--tint);border-radius:10px;padding:17px 20px;justify-content:space-between;gap:14px}
.hq-portal h3{font-size:16px;font-weight:600}
.hq-portal .journey-next p{color:var(--ink);margin-top:3px}
.hq-portal .hp-inspection{background:var(--row);border-radius:10px;padding:18px 20px}
.hq-portal .hp-inspection p{margin:10px 0 14px}
.hq-portal dl{display:grid;grid-template-columns:110px minmax(0,1fr);gap:8px 12px;margin-top:12px;line-height:1.6}
.hq-portal dt{color:var(--muted)}
.hq-portal .hp-info{margin-top:8px}
.hq-portal summary{list-style:none;font-weight:550}
.hq-portal summary::-webkit-details-marker{display:none}
.hq-portal details[open]>summary svg{transform:rotate(180deg)}
.hq-portal .hp-info summary{width:100%;justify-content:space-between;color:var(--ink);font-size:14px;min-height:50px}
.hq-portal .hp-info dl{border-top:var(--rule);padding:16px 0 12px;margin-top:0}
.hq-portal .hp-info p{margin-bottom:12px}
.hq-portal .hp-repeat{border-top:var(--rule);padding-top:9px;display:flex;gap:12px;align-items:center;justify-content:space-between}
.hq-portal .hp-repeat p{font-size:12px}
.hq-portal .hp-demo{margin-top:10px;font-size:12px;color:var(--muted)}
.hq-portal .hp-demo button{padding:0 10px;font-weight:500;font-size:12px}
.hq-portal .hp-state{display:grid;justify-items:center;text-align:center;padding:48px 20px;gap:12px}
.hq-portal .hp-state>svg{color:var(--accent)}
.hq-portal .hp-state h2{font-size:18px}
.hq-portal .hp-state p{color:var(--muted);font-size:13px}
.hq-portal .hp-state .work-primary{margin-top:4px}
@media(max-width:650px){
  .hq-portal{padding:0 12px 20px;margin-top:18px}
  .hq-portal header{margin:0 2px 12px}
  .hq-portal h1{font-size:21px}
  .hq-portal .client-journey{padding:16px 14px 8px}
  .hq-portal .hp-product{grid-template-columns:54px minmax(0,1fr);gap:4px 12px;margin:14px 0}
  .hq-portal .hp-product h2{font-size:17px}
  .hq-portal .hp-product p{font-size:13px}
  .hq-portal .hp-money{display:flex;align-items:center;justify-content:space-between;grid-column:1/-1;margin-top:5px}
  .hq-portal .hp-money strong{font-size:18px}
  .hq-portal .hp-steps{padding:17px 0}
  .hq-portal .hp-steps strong,.hq-portal .hp-id,.hq-portal .hp-id b{font-size:12px}
  .hq-portal .journey-next,.hq-portal .hp-inspection{padding:14px}
  .hq-portal .work-primary{width:100%}
  .hq-portal .hp-repeat{align-items:start;flex-direction:column;gap:0;padding-top:14px}
  .hq-portal dl{grid-template-columns:6em minmax(0,1fr);gap:9px 8px}
}
`

type View = 'ready' | 'check' | 'empty' | 'failed' | 'loading'

export default function Portal({onShop}:{onShop?:()=>void} = {}) {
  const [view,show] = useState<View>('ready')
  const current = useRef(view)
  const focus = useRef<HTMLButtonElement>(null)
  const shade = useId()
  const ready = view === 'ready' || view === 'check'
  const loading = view === 'loading'
  useEffect(()=>{
    if (!loading) return
    // Demonstrate the wait using local state. Closing this example cancels it.
    const timer = window.setTimeout(()=>show('ready'),600)
    return ()=>window.clearTimeout(timer)
  },[loading])
  useLayoutEffect(()=>{
    if (current.current === view) return
    current.current = view
    focus.current?.focus()
  },[view])

  return <main className="hq-portal" aria-label="お客様のマイページ">
    <style>{css}</style>
    <header>
      <div><p>コーヒースタンド さま</p><h1>ご注文の進捗</h1></div>
      {ready && <button type="button" className="hp-link" onClick={()=>show('loading')}>
        <RefreshCw size={15} aria-hidden/>再読み込み</button>}
    </header>
    {ready ? <section className="client-journey" aria-label="検収待ちの注文">
      <div className="hp-id"><span>注文番号　{shipment.deal_code}</span><b>{milestone.label}待ち</b></div>
      <div className="hp-product">
        <svg className="hp-art" aria-hidden="true" viewBox="0 0 80 80">
          <defs><linearGradient id={shade}><stop stopColor="var(--line)"/><stop offset=".35" stopColor="white"/>
            <stop offset=".78" stopColor="white"/><stop offset="1" stopColor="var(--line)"/></linearGradient></defs>
          <ellipse cx="41" cy="66" rx="18" ry="3" fill="var(--accent)" opacity=".09"/>
          <path d="M20 18 27.7 62Q40 68 52.3 62L60 18Z" fill={`url(#${shade})`} stroke="var(--line)"/>
          <ellipse cx="40" cy="18" rx="20" ry="5" fill="var(--line)" stroke="white" strokeWidth="2.4"/>
        </svg>
        <div><h2>{sample.name}</h2><p>デザイン {sample.edition}　{sample.quantity}個（{sample.cartons}箱）</p></div>
        <div className="hp-money"><small>注文金額（税込）</small>
          <strong>{sample.gross.toLocaleString('ja-JP')}円</strong></div>
      </div>
      <ol className="hp-steps" aria-label="お届けの進捗">
        {[[sample.shipped,'発送'],[sample.reported,'配達報告']].map(([day,label])=>
          <li key={label}><span><Check size={14} strokeWidth={3} aria-hidden/></span>
            <strong>{label}</strong><time dateTime={day}>{shortDate(day)}</time></li>)}
        <li aria-current="step"><span/><strong>{milestone.label}</strong><small>工程 {milestone.step} / {PROCESS_STAGE_COUNT}</small></li>
      </ol>
      {view === 'ready' ? <div className="journey-next">
        <div><h3>次の担当はお客様です</h3><p>{job.hint}</p></div>
        <button type="button" className="work-primary" ref={focus} onClick={()=>show('check')}>
          {job.label}<ArrowRight size={16} aria-hidden/></button>
      </div> : <section className="hp-inspection" aria-label="届いた商品の確認項目" aria-live="polite">
        <h3>届いた商品と照らし合わせます</h3>
        <dl>
          <dt>数量</dt><dd>{sample.cartons}箱に{sample.quantity}個あるか</dd>
          <dt>印刷</dt><dd>デザイン {sample.edition} と同じか</dd>
          <dt>状態</dt><dd>へこみや汚れがないか</dd>
        </dl>
        <p>配達報告は届いています。この見本では検収結果を記録・送信しません。</p>
        <button type="button" className="work-primary" ref={focus} onClick={()=>show('ready')}>注文の進捗に戻る</button>
      </section>}
      <details className="hp-info">
        <summary>商品の仕様と納期<ChevronDown size={17} aria-hidden/></summary>
        <dl>
          <dt>サイズ</dt><dd>口径 {sample.fields.rim} mm・高さ {sample.fields.height} mm</dd>
          <dt>素材・印刷</dt><dd>{paperCup.material}・{sample.fields.coating}・{sample.fields.printing}</dd>
          <dt>合意納品日</dt><dd><time dateTime={sample.promised}>{date(sample.promised)}</time></dd>
          <dt>配達報告日</dt><dd><time dateTime={sample.reported}>{date(sample.reported)}</time></dd>
          <dt>検収日</dt><dd>未記録</dd>
        </dl>
        <p>この注文の記録は別の注文に引き継ぎません。未確認の仕様で製造は始まりません。</p>
      </details>
      {onShop && <footer className="hp-repeat">
        <p>再注文は、別の見本で数量を選び直します。</p>
        <button type="button" className="hp-link" onClick={()=>onShop()}>別の見本を見る<ArrowRight size={15} aria-hidden/></button>
      </footer>}
    </section> : <section className="hub-section hp-state" aria-label="注文の表示状態">
      {loading ? <p role="status">注文を再読み込み中です。</p> : <>
        {view==='failed' ? <CircleAlert size={30} aria-hidden/> : <PackageOpen size={30} aria-hidden/>}
        <div role={view==='failed'?'alert':'status'}>
          <h2>{view==='failed'?'注文を読み込めませんでした':'注文はまだありません'}</h2></div>
        <p>{view==='failed'?'再読み込みして、状況をご確認ください。':'ご注文後、こちらで進捗を確認できます。'}</p>
        <button type="button" className="work-primary" ref={focus} onClick={()=>show('loading')}>再読み込み</button>
      </>}
    </section>}
    {ready && <details className="hp-demo">
      <summary>表示例を切り替える<ChevronDown size={14} aria-hidden/></summary>
      <div>
        <button type="button" className="hp-link" onClick={()=>show('empty')}>注文なし</button>
        <button type="button" className="hp-link" onClick={()=>show('failed')}>読み込み失敗</button>
      </div>
    </details>}
  </main>
}
