import {useState,type ComponentType} from 'react'
import {ArrowRight, Blend, Boxes, BriefcaseBusiness, ChartNoAxesCombined, ChevronRight,
  CircleCheck, ClipboardList, GalleryVerticalEnd, LayoutGrid, PackageOpen, Palette, ReceiptText,
  ShoppingBag, Store, TriangleAlert} from 'lucide-react'
import {WorkDialog} from '../../src/components/ui/work-dialog'

// One switcher for the isolated review. It is not an application role switch.
const entries={
  design:['共通デザイン','主操作と状態の見分け方',Palette],
  product:['商品・入稿','紙カップの寸法、質感、デザイン',PackageOpen],
  materials:['素材比較','パウチの光沢と折り目を見比べる',Blend],
  commerce:['購入','数量別の価格、保管と分納、カート',ShoppingBag],
  cases:['案件進行','工場の回答と希望の違いを確認',ClipboardList],
  portal:['マイページ','お届け状況をお客様の立場で確認',Store],
  growth:['営業','相談から下書きと独立した審査へ',BriefcaseBusiness],
  stock:['在庫','使用量と到着日の違いを試算',Boxes],
  overview:['経営','入金の差額と帳簿を確認',ChartNoAxesCombined],
  finance:['入金','前受金と銀行の記録を照合',ReceiptText],
  sites:['法人','社内承認から2拠点の分納と返品へ',GalleryVerticalEnd],
} as const
export type Route=keyof typeof entries
type Visit=(next:Route)=>void
const groups=[
  ['基本',['design']],
  ['商品とお届け',['product','materials','commerce','cases','portal']],
  ['運営と経営',['growth','stock','overview','finance','sites']],
] as const

const css=`
  .demo-nav{background:white;border-bottom:var(--rule)}
  .demo-nav>div,.demo-nav .demo-brand,.demo-switch,.demo-link,.demo-guide>header,.demo-example-label{display:flex;align-items:center}
  .demo-nav>div{max-width:1160px;margin:auto;min-height:52px;padding-inline:20px;gap:18px}
  .demo-nav .demo-brand{gap:8px;font-weight:650;font-size:15px;letter-spacing:-.02em}
  .demo-nav strong{font-size:13px;border-left:var(--rule);padding:1px 0 1px 18px;font-weight:550}
  .demo-nav p{color:var(--muted);font-size:12px;margin-left:auto}
  .demo-switch{gap:7px;min-height:44px;font-size:14px;font-weight:600;padding:0 8px;border:none;background:transparent;border-radius:8px}
  .demo-switch:hover,.demo-link:hover{background:var(--row);color:var(--accent)}
  .demo-switch svg{color:var(--accent)}
  .demo-catalog{padding:0 12px 16px}
  .demo-catalog h3{font-size:12px;font-weight:500;margin:20px 12px 5px;color:var(--muted)}
  .demo-link{width:100%;gap:12px;text-align:left;border:0;border-radius:8px;background:transparent;padding:11px 12px}
  .demo-link span{flex:1;display:grid;gap:2px}.demo-link b{font-size:14px;font-weight:600}
  .demo-link small{font-size:12px;color:var(--muted)}
  .demo-link[aria-current]{background:var(--tint);color:var(--accent)}
  .demo-catalog>p{border-top:var(--rule);margin:16px 12px 0;padding:16px 0 8px;font-size:12px;color:var(--muted)}
  .demo-catalog>p b{display:block;color:var(--ink);font-weight:600;margin-bottom:5px}
  .demo-guide{max-width:676px;margin:clamp(20px,6vh,72px) auto;padding:0 16px}
  .demo-guide>header{justify-content:space-between;margin-bottom:22px}
  .demo-guide h1{font-size:24px;letter-spacing:-.02em}
  .demo-guide header p,.demo-guide>p,.demo-guide details p{font-size:13px;color:var(--muted)}
  .demo-guide>section{background:white;border:var(--rule);padding:clamp(16px,4vw,28px);border-radius:12px}
  .demo-example-label{justify-content:space-between;gap:10px;font-weight:600}
  .demo-example-label select{background:white;border:var(--rule);border-radius:8px;min-height:44px;padding:0 14px;font-size:14px;font-weight:500}
  .demo-guide h2{display:flex;align-items:center;gap:8px;font-size:17px;font-weight:600}
  .demo-state{margin:20px 0 12px;padding:18px;border-radius:9px;background:var(--row)}
  .demo-state p{font-size:14px;line-height:1.65;margin:6px 0 0}
  .demo-state[data-state="ready"]{background:var(--tint)}
  .demo-state[data-state="ready"] h2{color:var(--accent)}
  .demo-state[data-state="failed"]{background:var(--alert)}
  .demo-state[data-state="failed"] h2{color:var(--amber)}
  .demo-state[data-state="waiting"] h2::before{content:"";width:12px;height:12px;border:2px solid var(--line);border-top-color:var(--accent);border-radius:50%}
  .demo-guide summary{line-height:44px;color:var(--accent);font-size:13px;font-weight:550}
  .demo-guide .work-primary{font-size:14px;min-height:44px;margin-top:18px;border:0;gap:8px;padding:0 16px}
  .demo-guide>p{margin:16px 2px}
  .exercise-title{text-align:center;background:white;border-bottom:var(--rule);padding:8px 12px;font-size:13px;color:var(--muted);text-wrap:pretty}
  .exercise-title b{color:var(--ink);font-weight:600}
  .exercise-title button{border:0;background:none;color:var(--accent);font-size:inherit;min-height:44px;padding-inline:8px}
  .exercise-panel:focus{outline:none}
  .exercise-panel>[hidden]{display:none!important}
  .demo-nav .login-mark{font-size:12px}
  @media(max-width:590px){
    .demo-nav>div{padding-inline:10px;gap:8px;min-height:44px}
    .demo-nav .demo-brand{gap:0}.demo-brand>span+span{display:none}
    .demo-nav strong{font-size:13px;border:0;padding:0}
    .demo-nav p{font-size:11px;white-space:nowrap}
    .demo-switch{font-size:13px;gap:5px;padding:0 2px}.exercise-title{font-size:12px}
    .demo-guide h1{font-size:21px}.demo-guide .work-primary{width:100%}
    .demo-guide>header{margin-bottom:14px}.demo-state{padding:14px}
  }
  @media(prefers-reduced-motion:no-preference){
    @keyframes demo-open{from{transform:translateX(18px);opacity:.2}to{transform:none;opacity:1}}
    @keyframes demo-spin{to{transform:rotate(360deg)}}
    dialog:has(.demo-catalog)[open]{animation:demo-open .16s ease-out}
    .demo-state[data-state="waiting"] h2::before{animation:demo-spin .8s linear infinite}
  }
`

export function Navigation({active,visit}:{active:Route;visit:Visit}) {
  const [open,setOpen]=useState(false)
  return <>
    <style>{css}</style>
    <header className="demo-nav"><div>
      <div className="demo-brand"><span className="login-mark" aria-hidden>B</span><span>BAO Connect</span></div>
      <strong>{entries[active][0]}</strong>
      <p>操作見本 · 送信なし</p>
      <button type="button" className="demo-switch" aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}>
        <LayoutGrid size={16} aria-hidden/>画面一覧
      </button>
    </div></header>
    {open&&<WorkDialog title="画面一覧" side close={()=>setOpen(false)}>
      <nav className="demo-catalog" aria-label="操作見本">
        {groups.map(([title,items])=><section key={title}>
          <h3>{title}</h3>
          {items.map(id=>{
            const [label,detail,Icon]=entries[id]
            return <button type="button" key={id} className="demo-link" aria-label={label}
              aria-current={id===active?'page':undefined} onClick={()=>{setOpen(false);visit(id)}}>
              <Icon size={18} aria-hidden/><span><b>{label}</b><small>{detail}</small></span>
              {id===active?<CircleCheck size={16} aria-hidden/>:<ChevronRight size={16} aria-hidden/>}
            </button>
          })}
        </section>)}
        <p><b>画面ごとに別の状況を再現しています。</b>購入時に共有した使用量は、この見本の在庫に反映します。実際の発注・送金・公開はできません。</p>
      </nav>
    </WorkDialog>}
  </>
}

const examples={
  ready:['通常','数量を選べます','紙カップの仕様を開いて、必要な数を選びます。','商品を開く'],
  empty:['未登録','画像はまだありません','画像がなくても、希望の数量と納品条件で見積を相談できます。','画像なしで始める'],
  waiting:['読み込み中','最新の内容を確認中','確認が終わるまで操作を止めます。','確認中'],
  failed:['読み込み失敗','内容を確認できません','新しい情報を確認できるまで、前の見積は使いません。','読み直す'],
}
type State=keyof typeof examples|'unknown'
export type ReceiptExample=ComponentType<{requestId:string;saving:boolean;resolve:()=>void}>
export function DesignGuide({visit,ReceiptCheck}:{visit:Visit;ReceiptCheck:ReceiptExample}) {
  const [state,select]=useState<State>('ready')
  const [details,expand]=useState(false)
  const [checked,check]=useState(false)
  const example=state==='unknown'?null:examples[state]
  const receipt='DEMO-001'
  return <main className="demo-guide">
    <header><div><h1>共通デザイン</h1><p>表示例を選ぶと、案内と操作が変わります。</p></div></header>
    <section>
      <label className="demo-example-label">表示例<select value={state} onChange={e=>{check(false);select(e.target.value as State)}}>
        {Object.entries(examples).map(([k,[name]])=><option value={k} key={k}>{name}</option>)}
        <option value="unknown">受付結果が不明</option>
      </select></label>
      {example===null ? <>
        <p>通信が途切れた時の例です。見本の受付記録だけを使い、カートには影響しません。</p>
        {checked ? <div className="demo-state" role="status">
          <h2>下書きの受付記録が1件あります</h2>
          <p>受付番号 {receipt}。注文・契約・支払いは発生していません。</p>
        </div> : <ReceiptCheck requestId={receipt} saving={false} resolve={()=>check(true)}/>}
      </> : <>
        <div className="demo-state" data-state={state} role="status">
          <h2>{state==='failed'?<TriangleAlert size={18} aria-hidden/>:null}{example[1]}</h2>
          <p>{example[2]}</p>
        </div>
        <details open={details} onToggle={e=>expand(e.currentTarget.open)}><summary>表示の決まり</summary>
          <p>次の操作は一つに絞り、理由や内訳は開いて読めます。色だけに頼らず、状態と次にすることを言葉で伝えます。</p>
        </details>
        <button className="work-primary" disabled={state==='waiting'} onClick={()=>state==='failed'?select('ready'):visit('product')}>
          {example[3]}<ArrowRight size={16} aria-hidden/>
        </button>
      </>}
    </section>
    <p>別の例を見る時は「表示例」を切り替えてください。</p>
  </main>
}
