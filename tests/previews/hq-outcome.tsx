import { useRef, useState } from 'react'
import { ArrowRight, CalendarDays, ChevronRight, CircleCheck, Coffee, FileClock, LockKeyhole, ShieldCheck } from 'lucide-react'
import { WorkDialog } from '../../src/components/ui/work-dialog'

// Offline design review only. previewHtml supplies two small, verified
// examples from a synthetic case. This selector is not an access check.
type Figures=Readonly<{
  observedOn:string;visits:number;discussions:number;bookedJpy:number;grossProfitJpy:number
  acquisitionJpy:number;contributionJpy:number;productionJpy:number;additionalProductionJpy:number
  mediaJpy:number;additionalMediaJpy:number
}>
type Sample={current:Figures;original:Figures;pending:null;hidden:null}
const states={current:'費用の訂正後',original:'費用の訂正前',pending:'記録の照合待ち',hidden:'営業担当の表示'}
const yen=(value:number)=>value.toLocaleString('ja-JP')+'円'
const date=(iso:string)=>iso.replace(/^(\d{4})-0?(\d+)-0?(\d+)$/,'$1年$2月$3日')

function Totals({data}:{data:Figures}){
  const included=data.productionJpy-data.additionalProductionJpy
  return <div className="impact-lines">
    <p className="impact-muted">{date(data.observedOn)}　Web広告</p>
    <dl>
      <div><dt>売上（税別）</dt><dd>{yen(data.bookedJpy)}</dd></div>
      <div><dt>原価</dt><dd>−{yen(data.bookedJpy-data.grossProfitJpy)}</dd></div>
      <div className="impact-sub"><dt>粗利</dt><dd>{yen(data.grossProfitJpy)}</dd></div>
      <div><dt>広告費</dt><dd>−{yen(data.additionalMediaJpy)}</dd></div>
      <div><dt>追加の制作費</dt><dd>{data.additionalProductionJpy>0?'−':''}{yen(data.additionalProductionJpy)}</dd></div>
      <div className="impact-sub impact-final"><dt>集客費を引いた粗利</dt><dd>{yen(data.contributionJpy)}</dd></div>
    </dl>
    <p className="impact-tips">{data.additionalProductionJpy===0
      ?<>制作費{yen(data.productionJpy)}は全額、原価に含まれています。追加の制作費はありません。</>
      :<>制作費{yen(data.productionJpy)}のうち{yen(included)}は原価に含まれています。残りの{yen(data.additionalProductionJpy)}を集客費に含めます。</>}</p>
    <p className="impact-muted">この案件の集計です。広告で売上がどれだけ増えたかは未確認です。</p>
  </div>
}

function Matched({data}:{data:Figures}){
  const [open,setOpen]=useState(false)
  const action=useRef<HTMLButtonElement>(null)
  return <>
    <header className="impact-period">
      <span><CalendarDays size={16} aria-hidden/>{date(data.observedOn)}　Web広告</span>
      <span><CircleCheck size={16} aria-hidden/>照合済み</span>
    </header>
    <dl className="impact-metrics">
      <div><dt>訪問</dt><dd>{data.visits}<small>回</small></dd></div>
      <div><dt>商談</dt><dd>{data.discussions}<small>件</small></dd></div>
      <div><dt>売上（税別）</dt><dd>{data.bookedJpy.toLocaleString('ja-JP')}<small>円</small></dd></div>
    </dl>
    <section className="impact-result" aria-labelledby="impact-title">
      <h2 id="impact-title">集客費を引いた粗利</h2>
      <p className="impact-value">{data.contributionJpy.toLocaleString('ja-JP')}<small>円</small></p>
      <div className="impact-track" aria-hidden><i style={{width:(100*data.contributionJpy/data.grossProfitJpy)+'%'}}/></div>
      <p className="impact-formula"><span>粗利 <b>{yen(data.grossProfitJpy)}</b></span><span>−</span><span>集客費 <b>{yen(data.acquisitionJpy)}</b></span></p>
    </section>
    <div className="impact-action">
      <button ref={action} className="work-primary" aria-haspopup="dialog" onClick={()=>setOpen(true)}>金額の内訳を見る<ArrowRight size={16} aria-hidden/></button>
    </div>
    {open&&<WorkDialog title="金額の内訳" close={()=>{setOpen(false);requestAnimationFrame(()=>action.current?.focus())}}>
      <Totals data={data}/>
    </WorkDialog>}
  </>
}

export default function Outcome({sample}:{sample:Sample}){
  const [example,choose]=useState<keyof Sample>('current')
  const facts=sample[example]
  const hidden=example==='hidden'
  return <main className="impact-case">
    <style>{css}</style>
    <div className="impact-head">
      <p>案件<ChevronRight size={13} aria-hidden/>業務台帳</p>
      <label>見本の表示
        <select value={example} onChange={e=>choose(e.target.value as keyof Sample)}>
          {Object.entries(states).map(([key,title])=><option key={key} value={key}>{title}</option>)}
        </select>
      </label>
    </div>
    <div className="impact-product"><span><Coffee size={23} aria-hidden/></span>
      <div><h1>紙カップ 350ml</h1><p>新店向けのご提案</p></div>
    </div>
    <div aria-live="polite" aria-atomic="true">
      {hidden?<div className="impact-wait"><LockKeyhole size={22} aria-hidden/>
        <div><h2>営業担当の案件画面</h2><p>この見本では、管理者だけが確認できる項目を非表示にしています。</p></div>
      </div>:<>
        <div className="impact-label"><h2>集客と採算</h2><span><ShieldCheck size={15} aria-hidden/>担当管理者のみ</span></div>
        <article className="impact-card">{facts?<Matched key={example} data={facts}/>:<div className="impact-wait">
          <FileClock size={23} aria-hidden/><div><h2>金額を確認できません</h2>
            <p>広告と受注の記録、または費用の照合が完了していません。</p>
            <p><strong>担当管理者</strong>は、掲載と受注の対応、費用の訂正状況を確認してください。</p>
          </div></div>}
        </article>
      </>}
    </div>
  </main>
}

const css = `
.impact-case{max-width:744px;padding:32px 24px 64px;margin:auto}
.impact-case :is(.impact-head,.impact-head p,.impact-head label,.impact-product,.impact-label,.impact-label span,.impact-period,.impact-period span,.impact-sub,.impact-formula,.impact-lines dl div,.impact-wait){display:flex;align-items:center;gap:8px}
.impact-case :is(.impact-head,.impact-label,.impact-period,.impact-lines dl div){justify-content:space-between}
.impact-case :is(.impact-head,.impact-product p,.impact-label span,.impact-muted,.impact-metrics dt,.impact-period,.impact-formula){color:var(--muted);font-size:13px}
.impact-case .impact-head{flex-wrap:wrap}
.impact-case .impact-head select{background:var(--fc-surface-card);border:var(--rule);min-height:44px;border-radius:8px;padding:0 10px;color:var(--ink);font-weight:500}
.impact-case .impact-product{margin:32px 0 36px;gap:16px}
.impact-case .impact-product>span{display:grid;place-items:center;width:52px;aspect-ratio:1;border-radius:var(--fc-r-input);background:var(--tint);color:var(--accent)}
.impact-case h1{font-size:22px;font-weight:650;letter-spacing:-.025em}
.impact-case .impact-label{padding-bottom:12px}
.impact-case h2{font-size:16px;font-weight:600}
.impact-case .impact-card,.impact-case .impact-wait{border:var(--rule);background:var(--fc-surface-card);border-radius:12px;padding:24px}
.impact-case .impact-period{flex-wrap:wrap;gap:4px 12px;margin-bottom:24px}
.impact-case .impact-period span:last-child{color:var(--green);font-weight:600;gap:5px}
.impact-case .impact-metrics{display:grid;grid-template-columns:1fr 1fr 1.1fr;margin:0 0 24px}
.impact-case .impact-metrics>div+div{border-left:var(--rule);padding-left:24px}
.impact-case .impact-metrics dd{font-size:24px;font-weight:600;margin-top:4px}
.impact-case small{font-size:14px;margin-left:4px}
.impact-case .impact-result{background:var(--row);padding:20px 24px;border-radius:10px}
.impact-case .impact-result h2{font-size:14px}
.impact-case .impact-value{font-size:42px;font-weight:650;line-height:1.15;margin:6px 0 18px;letter-spacing:-.04em}
.impact-case .impact-value small{font-size:18px}
.impact-case .impact-track{background:var(--line);height:10px;border-radius:var(--fc-r-pill);overflow:hidden;display:flex}
.impact-case .impact-track i{background:var(--active);display:block;border-right:2px solid var(--row)}
.impact-case .impact-formula{margin-top:10px;gap:12px;flex-wrap:wrap}
.impact-case .impact-formula b{color:var(--ink);font-weight:600}
.impact-case .impact-action{text-align:right;margin-top:20px}
.impact-case .impact-action button{border:0;min-height:44px;padding-inline:18px;gap:12px}
.impact-case .impact-card .impact-wait,.impact-case div.impact-wait{gap:12px;align-items:flex-start}
.impact-case .impact-card .impact-wait{border:0;padding:0}
.impact-case .impact-wait svg{flex:none;color:var(--amber);margin-top:2px}
.impact-case .impact-wait p{color:var(--muted);margin-top:8px;line-height:1.7}
.impact-case .work-dialog header button{min-height:44px;min-width:44px;background:none;border:0}
.impact-case .impact-lines{padding:20px 24px 24px}
.impact-case .impact-lines dl{margin:12px 0 16px}
.impact-case .impact-lines dl div{padding:9px 0}
.impact-case .impact-lines dd{font-weight:550;white-space:nowrap}
.impact-case .impact-lines .impact-sub{border-top:var(--rule);font-weight:600}
.impact-case .impact-lines .impact-final{font-size:16px;color:var(--accent);margin-top:4px}
.impact-case .impact-tips{padding:14px 16px;border-radius:8px;background:var(--tint);font-size:13px;line-height:1.75;margin-bottom:16px}
@media(max-width:540px){
.impact-case{padding:16px 14px 36px}
.impact-case .impact-head p{gap:3px}
.impact-case .impact-head label{gap:4px;font-size:12px}
.impact-case .impact-product{margin:22px 0 28px;gap:12px}
.impact-case .impact-product>span{width:44px}
.impact-case h1{font-size:19px}
.impact-case .impact-card,.impact-case .impact-wait{padding:16px}
.impact-case .impact-period{margin-bottom:20px;font-size:12px}
.impact-case .impact-metrics{grid-template-columns:.9fr .9fr 1.2fr;margin-bottom:20px}
.impact-case .impact-metrics dt{font-size:12px}
.impact-case .impact-metrics dd{font-size:21px}
.impact-case .impact-metrics>div+div{padding-left:12px}
.impact-case .impact-result{padding:16px}
.impact-case .impact-formula{gap:6px;font-size:12px}
.impact-case .impact-action button{width:100%}
.impact-case .impact-lines{padding:16px}
}
`
