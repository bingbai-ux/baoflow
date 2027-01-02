import {useState} from 'react'

type Site = {siteId:string;label:string;quantity:number;cartons:number;dueOn:string}
type Progress = {accepted:number;returned:number;pending:number;retained:number
  sites:(Site & {accepted:number;returned:number;pending:number;shipped:number})[]}
type Application = {product:string;amountJpy:number;quantity:number;cartons:number;contractVersion:number
  sites:Site[];approve:()=>Progress[]}

const css=`
  .hq-sites{max-width:864px;margin:clamp(18px,5vh,54px) auto;padding:0 20px 32px}
  .hq-sites h1{font-size:24px;letter-spacing:-.02em;margin:4px 0 20px}
  .hq-sites :is(p,summary,small,th){font-size:13px;color:var(--muted);font-weight:400}
  .hq-sites section{background:white;border:var(--rule);border-radius:12px;padding:22px 26px}
  .hq-sites .hq-sum,.hq-sites .hq-help{display:flex;align-items:center;justify-content:space-between;gap:14px}
  .hq-sites .hq-sum b{font-size:22px;font-weight:600}.hq-sites h2{font-size:17px;font-weight:600}
  .hq-sites .hq-sum>div:last-child{text-align:right;white-space:nowrap}
  .hq-sites table{width:100%;border-collapse:collapse;text-align:right;margin:22px auto 16px}
  .hq-sites :is(td,th){padding:12px 8px;border-bottom:var(--rule);white-space:nowrap}
  .hq-sites thead th{background:var(--row);padding-block:8px}
  .hq-sites th:first-child{text-align:left}.hq-sites tbody th{color:var(--ink);font-weight:600}
  .hq-sites .hq-help{margin-top:18px;border-radius:9px;background:var(--tint);padding:16px;min-height:88px}
  .hq-sites .hq-help[data-warning=true]{background:var(--alert)}
  .hq-sites .hq-help p{color:var(--ink);margin-top:3px}
  .hq-sites .work-primary{border:0;min-height:44px;font-size:14px;padding-inline:16px}
  .hq-sites summary{padding:12px 0;color:var(--accent)}
  .hq-sites details p+p{margin-top:4px}.hq-sites .hq-totals{display:flex;flex-wrap:wrap;gap:4px 18px}
  .hq-sites .hq-totals b{font-weight:600;color:var(--ink)}.hq-sites .hq-totals b:last-child{color:var(--accent)}
  .hq-sites .hq-alert{color:var(--amber);font-weight:600}
  .hq-sites .hq-line{display:block;height:4px;border-radius:4px;background:var(--line);margin:12px auto}
  .hq-sites .hq-line span{display:block;border-radius:4px;height:100%;background:var(--active)}
  @media(max-width:600px){
    .hq-sites{padding-inline:10px}.hq-sites section{padding:15px 13px}.hq-sites h1{font-size:21px;margin-bottom:12px}
    .hq-sites .hq-help{align-items:stretch;flex-direction:column;padding:14px}
    .hq-sites .hq-sum{gap:7px}.hq-sites h2{font-size:15px}.hq-sites .hq-sum b{font-size:18px}
    .hq-sites :is(p,summary,small,th,td){font-size:12px}.hq-sites :is(td,th){padding-inline:3px}
    .hq-sites table{margin:17px auto 14px}.hq-sites .hq-totals{gap:5px 11px}
  }`

const actions=['承認担当の画面へ','社内承認を試す','分納の記録を見る','残りの検収を見る','返品の記録を見る','最初から見る']

// Isolated exercise only. The last four steps read an independent history.
// No event in this preview issues an instruction or creates a purchase.
export function Enterprise({prepare}:{prepare:()=>Application}) {
  const [request,setRequest]=useState(prepare)
  const [stage,show]=useState(0)
  const [history,read]=useState<Progress[]>([])
  const [error,stop]=useState<string>()
  function advance(){
    if(error)return
    try {
      if(stage===1)read(request.approve())
      if(stage===5){setRequest(prepare());read([]);show(0)}
      else show(stage+1)
    }catch(e){stop(e instanceof Error?e.message:'申請内容の再確認が必要です')}
  }
  const record=history[stage-2]
  const pending=record?.sites.find(s=>s.pending>0)
  const returned=record?.sites.find(s=>s.returned>0)
  const [title,details]=[
    ['本部で申請内容を確認','担当者から承認担当に、配分と契約条件を引き継ぎます。'],
    ['承認担当が判断','申請者とは別の担当です。納品先と合計を確認してください。'],
    ['社内承認済み','購買担当が正式な発注を確認します。この操作で発注はされません。'],
    [pending?.label+'で'+record?.pending+'個が未検収','拠点の担当者が納品数を確認します。二重に手配しないでください。'],
    ['全拠点で検収済み','経理担当が検収記録と請求を照合します。'],
    [returned?.label+'から'+record?.returned+'個を返品','購買担当が代替品や返金の扱いを確認します。'],
  ][stage]
  return <main className="hq-sites">
    <style>{css}</style>
    <p>法人購買　／　2拠点への分納　·　演習</p>
    <h1>まとめて申請、拠点ごとに受取</h1>
    <section aria-label="法人の購入申請">
      <div className="hq-sum">
        <div><h2>{request.product}</h2><p>{request.quantity}個 · {request.cartons}箱　保管・分納込み</p></div>
        <div><small>合計（税込）</small><div><b>{request.amountJpy.toLocaleString('ja-JP')}円</b></div></div>
      </div>
      <table aria-label="拠点ごとの数量">
        <thead><tr><th>届け先</th><th>希望日</th><th>申請</th><th>検収</th><th>返品</th></tr></thead>
        <tbody>{request.sites.map(s=>{
          const line=record?.sites.find(r=>s.siteId===r.siteId)
          return <tr key={s.siteId}><th scope="row">{s.label}</th>
            <td><time dateTime={s.dueOn}>{s.dueOn.slice(5).replace('-','/')}</time></td>
            <td>{s.quantity}個</td><td className={line?.pending && line.shipped?'hq-alert':''}>{line?line.accepted+'個':'—'}</td>
            <td className={line?.returned?'hq-alert':''}>{line?line.returned+'個':'—'}</td></tr>
        })}</tbody>
      </table>
      {record?<><p className="hq-totals"><b>検収 {record.accepted}個</b><span>返品 {record.returned}個</span>
        <b>受取数（返品後） {record.retained}個</b></p>
        <div className="hq-line" role="progressbar" aria-label="検収済みの数量" aria-valuenow={record.accepted}
          aria-valuemin={0} aria-valuemax={request.quantity}><span style={{width:100*record.accepted/request.quantity+'%'}}/></div>
        <p>分納・返品は発注後の記録例です。検収数は返品前の累計です。</p></>:
        <p>法人契約 第{request.contractVersion}版　·　年間の残数、予算と与信枠を確認済み</p>}
      <div className="hq-help" data-warning={!!error||stage===3||stage===5}>
        <div role="status" aria-atomic="true"><b>{error?'申請を保留':title}</b><p>{error||details}</p></div>
        <button type="button" className="work-primary" disabled={!!error} onClick={advance}>{actions[stage]}</button>
      </div>
      <details><summary>この演習で確認できること</summary>
        <p>2027年1月の架空の購入申請です。契約に含まれる保管・分納費は追加しません。</p>
        <p>操作はこの画面内に限られます。実際の発注、出荷、支払い、返金は行いません。</p>
      </details>
    </section>
  </main>
}
