import { useLayoutEffect, useRef, useState } from 'react'
import { ArrowRight, ChevronDown, Clock3, Coffee, Package, TriangleAlert } from 'lucide-react'
import { ProcessBar } from '../../src/components/process/process-bar'
import { WorkDialog } from '../../src/components/ui/work-dialog'
import { PROCESS_STAGES, stageLabel } from '../../src/lib/process/stages'
import { carton, exerciseNow, factoryPacking, order100, paperCup, priceBook, sales } from '../fixtures/standard-cup'
import { caseGuidance, type CaseReading } from './hq-case-guidance'

// Display exercise only. The factory's reply is deliberately different from
// the catalogue carton. Never change that fixture or turn this into an order.
const current = 3
const quantity = 100
const requested = carton.unitsPerCarton
const supplied = 20
const drawing = paperCup.specification.drawing?.version
if (drawing !== 'D1' || paperCup.basis.kind !== 'synthetic' || requested !== 100)
  throw Error('紙カップの図面と希望の入数を確認してください')

const examples = {mismatch:'入数の違い',waiting:'再回答待ち',revised:'再回答あり',empty:'回答なし',failed:'読込失敗'} as const
type Example = keyof typeof examples

// Only the five reviewed views are fixtures. Other work from an actual case
// must never turn into one of the sample dialogs.
function exampleCheck(example:Example) {
  const waiting=example==='waiting'||example==='empty'
  const edition=example==='empty'?null:example==='revised'?2:1
  const request={
    rfqId:'example',invitationId:'cup-factory',edition:example==='waiting'||example==='revised'?2:1,
    dealId:order100.dealId,factoryId:factoryPacking.factoryId,variantId:'sample-cup-d1',
    specRevision:paperCup.specRevision,quoteId:priceBook.tiers[0].quoteId,quantity,unitsPerCarton:requested,
  }
  const reading:CaseReading|null=example==='failed'?null:{
    dealId:request.dealId,actorId:sales.actorId,asOf:Date.parse(exerciseNow),financialHold:false,
    summary:{desiredOn:'2027-02-19',firstForecastOn:null,originalOn:null,agreedOn:null,
      etaOn:edition?'2027-02-22':null,etaFrom:null,actualOn:null,proposedOn:null,
      updatedAt:exerciseNow,nextUpdateAt:null,risk:false,openCount:0,next:null,
      planCount:0,receivedCount:0,partial:false},
    request,reply:edition?{...request,unitsPerCarton:supplied,edition,fixedPacking:edition===2}:null,
    invitation:{id:request.invitationId,rfq_id:request.rfqId,factory_id:request.factoryId,edition:request.edition,
      invitation_sent_at:exerciseNow,responded_at:waiting?null:exerciseNow,rfq_email_receipts:{status:'accepted'}},
  }
  const item=caseGuidance(sales,request.dealId,reading)
  if (item.kind!==(example==='failed'?'reload':example))
    throw Error('表示例と案件の確認結果が異なります。担当と回答を確認してください。')
  return item
}

// Selecting a stage changes only what is being read. Never move the case.
const notes:Record<number,string> = {
  1:'営業担当がコーヒースタンドの希望納期と必要な数量を聞き取ります。',
  2:'顧客が図面 D1 と紙カップの仕様、1箱あたりの希望数を確認します。',
  4:'営業担当が入数と送料を確認してから、顧客に価格を提示します。',
  5:'営業担当と顧客が請求額と契約条件を確認します。',
  6:'顧客と工場が最新の印刷データと校正内容を確認します。',
  7:'工場が製造の開始条件と仕上がりを確認します。',
  8:'配送担当が届け先と実際の箱数を確認します。',
  9:'顧客が届いた数量と商品の状態を確認します。',
}

function Packing({ units, label }: { units:number; label:string }) {
  const count = quantity / units
  return <div>
    <dt>{label}</dt>
    <dd>
      <span className="hq-case-boxes" aria-hidden="true">
        {Array.from({length:count}, (_,i)=><Package size={24} strokeWidth={1.55} key={i}/>)}
      </span>
      <strong>{units}</strong>個入 × <strong>{count}</strong>箱
    </dd>
  </div>
}

export default function Cases() {
  const [example, setExample] = useState<Example>('mismatch')
  const [stage, setStage] = useState(current)
  const retry = useRef<Exclude<Example,'failed'>>('mismatch')
  const [expanded, expand] = useState(false)
  const [dialog, openDialog] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const focusTitle = useRef(false)
  useLayoutEffect(() => {
    if (focusTitle.current) {
      focusTitle.current = false
      heading.current?.focus()
    }
  })
  const viewing = stage !== current
  const item = exampleCheck(example)
  const reply = item.kind==='mismatch' || item.kind==='revised' || item.kind==='waiting'
  const revised = item.kind==='revised'

  function show(next:Example, selected = current, focus = true) {
    openDialog(false)
    expand(false)
    setStage(selected)
    if (next === 'failed' && example !== 'failed') retry.current = example
    setExample(next)
    focusTitle.current = focus
  }

  function proceed() {
    if (viewing) show(example)
    else if (item.kind==='waiting') show('revised')
    else if (item.kind==='reload') show(retry.current)
    else if (item.kind==='empty') show('mismatch')
    else if (item.kind==='mismatch'||item.kind==='revised') openDialog(true)
  }

  return <section className="hq-case" aria-label="案件の進行">
    <style>{css}</style>
    <header className="hq-case-head">
      <span className="hq-case-icon"><Coffee size={23} aria-hidden="true"/></span>
      <div><p>コーヒースタンド</p><h1>{paperCup.name} <small>図面 {drawing}</small></h1></div>
      <div className="hq-case-total"><p>希望総数</p><strong>{quantity}</strong>個</div>
    </header>
    <div className="hq-case-paper">
      <div className="hq-case-route">
        <button type="button" className="route-switch" aria-expanded={expanded}
          aria-controls="hq-case-stages" onClick={()=>expand(!expanded)}>
          <span className="route-name"><strong>{current}/{PROCESS_STAGES.length}　{stageLabel(current)}</strong>
            <ChevronDown size={16} aria-hidden="true"/></span>
          {!expanded && <span className="route-track" aria-hidden="true">
            {PROCESS_STAGES.map(({n})=><span key={n} data-stage={n===current?'now':n<current?'past':'future'}/>)}
          </span>}
        </button>
        <div className="hq-case-dates" aria-label="納期">
          <span>希望納期 <time dateTime="2027-02-19">2/19</time></span>
          <span>到着見込み {reply?<time dateTime="2027-02-22">2/22</time>:'未確認'}</span>
          {reply && <b>希望＋3日</b>}
        </div>
      </div>
      <div id="hq-case-stages" hidden={!expanded}>
        <ProcessBar stage={current} selected={stage} onSelect={n=>show(example,n)}/>
      </div>
      <div className="hq-case-body">
        <div className="hq-case-status">
          <span>{viewing?'閲覧中':item.owner}</span>
          {viewing ? '現在の工程は変わりません' : reply ? '再注文は保留中' : '入数・納期は未確認'}
        </div>
        <h2 ref={heading} tabIndex={-1} aria-live="polite">
          {viewing?stageLabel(stage):item.title}
        </h2>
        <p role={example==='failed'&&!viewing?'alert':undefined}>{viewing?notes[stage]:item.help}</p>
        {!viewing && (reply ? <dl className="hq-case-compare" aria-label="総数100個の箱分け">
          <Packing label="顧客希望" units={requested}/>
          <Packing label={revised?'工場回答 第2版':'工場回答 第1版'} units={supplied}/>
        </dl> : <div className="hq-case-empty">
          {example==='empty'?<Clock3 aria-hidden="true"/>:<TriangleAlert aria-hidden="true"/>}
          顧客希望　{requested}個入 × 1箱
        </div>)}
        <div className="hq-case-next">
          <span>{viewing?'工程の説明のみ':example==='waiting'?'第1版は参考情報です':reply?'納期はまだ確定していません':'再注文は保留中'}</span>
          <button type="button" className="work-primary" onClick={proceed}>
            {viewing?'今の作業に戻る':item.action}<ArrowRight size={16} aria-hidden="true"/>
          </button>
        </div>
      </div>
    </div>

    <footer className="hq-case-demo">
      <span>デモ用 · 送信・保存なし</span>
      <label>表示例 <select value={example} onChange={e=>show(e.target.value as Example,current,false)}>
        {Object.entries(examples).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </select></label>
    </footer>
    {dialog && <WorkDialog title={revised?'工場回答の変更点':'工場への再確認'} close={()=>openDialog(false)}>
      <div className="work-review">
        <strong>{paperCup.name}　図面 {drawing}・全{quantity}個</strong>
        {revised ? <>
          <p>第1版　20個入 × 5箱。1箱での納品可否は未回答。</p>
          <p>第2版　20個入 × 5箱のみ。到着見込みは2/22のままです。</p>
          <p>営業担当が顧客に箱数と納期を確認するまで、再注文は保留です。</p>
        </> : <>
          <p>工場回答 第1版は20個入 × 5箱です。顧客の希望は100個入 × 1箱です。</p>
          <p>100個を1箱にまとめられますか。希望納期の2/19に到着できるかも教えてください。</p>
          <p>回答待ちの表示を試します。工場への送信はありません。</p>
        </>}
        <button type="button" className="work-primary" onClick={()=>revised?openDialog(false):show('waiting')}>
          {revised?'案件に戻る':'回答待ちを試す'}
        </button>
      </div>
    </WorkDialog>}
  </section>
}

const css = `
.hq-case{max-width:880px;margin:0 auto;padding:32px 20px;color:var(--ink);container:case/inline-size}
.hq-case button{border:0}
.hq-case :is(.hq-case-head,.hq-case-route,.hq-case-next,.hq-case-demo,.hq-case-dates,.hq-case-status,.hq-case-demo label){display:flex;align-items:center;gap:12px}
.hq-case :is(.hq-case-route,.hq-case-next,.hq-case-demo){justify-content:space-between;flex-wrap:wrap}
.hq-case .hq-case-head{margin:0 0 20px}
.hq-case .hq-case-icon{flex:none;width:44px;height:44px;display:grid;place-items:center;background:var(--tint);color:var(--accent);border-radius:12px}
.hq-case h1,.hq-case h2,.hq-case .hq-case-total strong{font-size:23px;line-height:1.4;letter-spacing:-.02em;font-weight:650}
.hq-case h1 small{font-size:13px;font-weight:500;vertical-align:middle;margin-left:8px;letter-spacing:0;color:var(--muted)}
.hq-case .hq-case-total{text-align:right;margin-left:auto;white-space:nowrap}
.hq-case .hq-case-head p,.hq-case .hq-case-status,.hq-case .hq-case-next span,.hq-case .hq-case-demo{font-size:13px;color:var(--muted)}
.hq-case .hq-case-total strong{margin-right:3px}
.hq-case .hq-case-paper{border:var(--rule);border-radius:12px;background:white;padding:0 26px}
.hq-case .hq-case-route{min-height:76px;border-bottom:var(--rule)}
.hq-case .route-switch,.hq-case .work-dialog header button{background:transparent}
.hq-case .route-switch[aria-expanded=true] svg{transform:rotate(180deg)}
.hq-case .route-switch:hover,.hq-case .work-dialog header button:hover{background:var(--row)}
.hq-case .hq-case-dates{font-size:13px;color:var(--muted);flex-wrap:wrap;gap:8px 20px}
.hq-case .hq-case-dates time{font-weight:600;font-size:16px;color:var(--ink)}
.hq-case .hq-case-dates b{border-radius:6px;color:var(--amber);background:var(--alert);padding:3px 8px;font-size:12px;font-weight:550}
.hq-case .work-progress{padding:12px 0 8px;list-style:none}
.hq-case .work-progress button{background:white;border:var(--rule)}
.hq-case .work-progress [aria-current] button{background:var(--tint)}
.hq-case .work-progress button:hover,.hq-case .work-progress button[aria-pressed=true]{border-color:var(--active)}
.hq-case .hq-case-body{padding:26px 0}
.hq-case .hq-case-status span{padding:4px 9px;background:var(--tint);color:var(--accent);border-radius:6px;font-weight:600}
.hq-case h2{margin:12px 0 6px;text-wrap:pretty}
.hq-case .work-dialog h2{font-size:16px;margin:0}
.hq-case .hq-case-body h2:focus{outline:0}
.hq-case .hq-case-body p{color:var(--muted);line-height:1.7;text-wrap:pretty}
.hq-case .hq-case-compare,.hq-case .hq-case-empty{margin:22px 0;border-radius:10px;background:var(--row);padding:18px 0}
.hq-case .hq-case-compare{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));text-align:center}
.hq-case .hq-case-compare>div+div{border-left:var(--rule)}
.hq-case .hq-case-compare dt{font-size:13px;color:var(--muted)}
.hq-case .hq-case-compare dd{font-size:14px}
.hq-case .hq-case-compare strong{font-size:23px;font-weight:600;margin-right:2px}
.hq-case .hq-case-boxes,.hq-case .hq-case-empty{display:flex;align-items:center;justify-content:center;gap:5px}
.hq-case .hq-case-boxes{margin:12px 0 8px;color:var(--accent)}
.hq-case .hq-case-empty{gap:12px}
.hq-case .hq-case-next{margin-top:20px}
.hq-case .work-primary{min-height:44px;gap:10px;padding:0 18px;font-size:14px}
.hq-case .hq-case-demo{margin:12px 0}
.hq-case .hq-case-demo label{gap:6px}
.hq-case .hq-case-demo select{padding:5px 8px;min-height:36px}
@container case (max-width:640px){
  .hq-case .hq-case-route{padding:8px 0;gap:4px}
  .hq-case .hq-case-dates{width:100%;gap:5px 12px;font-size:12px;padding-bottom:6px}
  .hq-case .hq-case-dates time{font-size:14px}
  .hq-case .hq-case-paper{padding:0 16px}
  .hq-case .hq-case-body{padding:20px 0}
  .hq-case h1,.hq-case h2,.hq-case .hq-case-total strong{font-size:19px}
  .hq-case .hq-case-head{gap:8px;margin-bottom:14px}
  .hq-case .hq-case-icon{width:36px;height:36px}
  .hq-case .hq-case-next{gap:10px}
  .hq-case .work-primary{width:100%}
  .hq-case .hq-case-demo select{min-height:44px}
}
@container case (max-width:400px){
  .hq-case .hq-case-paper{padding:0 12px}
  .hq-case h1 small{margin-left:3px;font-size:12px;white-space:nowrap}
  .hq-case .hq-case-icon{display:none}
  .hq-case .hq-case-head p,.hq-case .hq-case-demo,.hq-case .hq-case-status,.hq-case .hq-case-compare dt,.hq-case .hq-case-compare dd{font-size:12px}
  .hq-case .hq-case-compare strong{font-size:18px}
  .hq-case .hq-case-compare{margin:18px 0;padding:14px 0}
  .hq-case .hq-case-boxes{gap:2px}
  .hq-case .hq-case-boxes svg{width:18px;height:18px}
  .hq-case .hq-case-demo{gap:4px}
  .hq-case .hq-case-demo select{padding:4px}
  .hq-case .hq-case-dates{justify-content:space-between;gap:4px}
  .hq-case .hq-case-dates b{padding-inline:6px}
  .hq-case .hq-case-body p{text-wrap:balance}
}
@media(max-width:640px){.hq-case{padding:18px 12px}}
`
