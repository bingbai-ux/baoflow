import { useEffect, useRef, useState } from 'react'
import { ArrowRight, CircleAlert, CircleCheck, FileSearch, Landmark, RotateCw } from 'lucide-react'
import { buyer, exerciseNow, order100, paperCup } from '../fixtures/standard-cup'
import { confirmed, exerciseSettlement, paidAttempt, reported, type Phase } from '../../src/lib/finance/exercise'
import { mockSources, prepareCollection, reconcileCollections } from '../../src/lib/finance/collections'

const examples = {
  pending:'前受金の確認', mismatch:'金額の不一致', settled:'前受金の入金後',
  balance:'全額の入金後', empty:'対象注文なし', error:'読取エラー',
}
type Example = keyof typeof examples
const yen = (amount:number) => amount.toLocaleString('ja-JP')+'円'
const {invoice}=order100
const openedMs=Date.parse(exerciseNow)
const fee=42 // Synthetic example shared with the existing settlement screen.

function readExample(phase:Phase) {
  if (phase!=='mismatch') {
    return {review:exerciseSettlement(order100,buyer,phase,openedMs,fee),conflict:null}
  }
  // Reconstruct the two private reads in exerciseSettlement('mismatch') so the
  // discrepancy is visible. Neither amount is a reconciled bank receipt.
  const first=prepareCollection(buyer,order100,order100,[],mockSources(),{
    requestId:'DEMO-ADV',method:'checkout',openedMs,expiresMs:openedMs+3600000,
  })
  const notice=first.expectedJpy-fee
  const latest=notice-1
  const charge=paidAttempt(first,{merchantFeeJpy:fee,bankNetJpy:notice})
  const source=mockSources([reported(charge)],[{...charge,bankNetJpy:latest}],[confirmed(charge)])
  const review=reconcileCollections(order100,[first],source)
  if(!review.holds.includes('unverified'))throw Error('照合の見本と記録が一致しません。')
  return {review,conflict:{notice,latest}}
}

function amounts(example:Example) {
  if(example==='empty')return null
  const result=example==='error'?null:readExample(example)
  const r=result?.review
  const verified=r && !r.holds.includes('unverified')
  const complete=verified && r.funded && !r.holds.length
  const upfront=Number(invoice.payment_conditions.upfront_jpy)
  return {
    upfront,contractBalance:invoice.total_jpy-upfront,conflict:result?.conflict,
    fee:verified?yen(r.merchantFeeJpy):'未確認',
    expected:verified?yen(r.collectedJpy-r.merchantFeeJpy):'未確認',
    credited:complete?yen(r.bankNetJpy):'未確認',
    difference:complete?yen(Math.abs(r.collectedJpy-r.merchantFeeJpy-r.bankNetJpy)):'未照合',
    outstanding:complete?yen(r.remainingJpy):'未照合',
  }
}

const styles=`
.finance-overview{max-width:960px;margin:clamp(16px,4vh,44px) auto;padding:0 clamp(12px,3vw,28px) 24px;
  container-type:inline-size;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.finance-overview .hub-title{margin-bottom:18px}
.finance-overview label{display:flex;align-items:center;gap:10px;color:var(--muted);font-size:13px}
.finance-overview select{font:inherit;padding:6px 10px;min-height:38px}
.finance-overview .hub-section{padding:clamp(16px,3vw,28px)}
.finance-overview .fo-decision,.finance-overview .fo-title{display:flex;align-items:center;gap:12px}
.finance-overview .fo-decision{justify-content:space-between;gap:18px}
.finance-overview .fo-title{gap:8px}
.finance-overview .fo-title svg{flex:none;color:var(--accent)}
.finance-overview [data-tone=hold] .fo-title svg{color:var(--amber)}
.finance-overview [data-tone=ready] .fo-title svg{color:var(--green)}
.finance-overview .fo-title h2{font-size:19px;line-height:1.45;font-weight:650}
.finance-overview .fo-decision p,.finance-overview details p{font-size:13px;color:var(--muted);line-height:1.7;margin-top:6px}
.finance-overview .ux-primary{flex:none;min-height:44px;gap:8px}
.finance-overview .fo-compare{margin-top:22px;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));
  border:var(--rule);border-radius:9px;background:var(--row);padding:18px 0}
.finance-overview .fo-compare>div{padding:0 22px}
.finance-overview .fo-compare>div+div{border-left:var(--rule)}
.finance-overview dt{color:var(--muted);font-size:13px}
.finance-overview .fo-compare dd{font-weight:600;line-height:1.35;margin:5px 0 0;font-size:24px}
.finance-overview .fo-compare dd[data-unknown=true]{font-size:19px;line-height:1.7;color:var(--muted)}
.finance-overview .fo-ledger{display:grid;grid-template-columns:1fr 1fr;gap:clamp(28px,6vw,64px);margin:24px 0 16px}
.finance-overview .fo-ledger h3{font-size:15px;font-weight:600;margin:0}
.finance-overview .hub-values>div{grid-template-columns:1fr auto;align-items:baseline;padding:9px 0}
.finance-overview .hub-values dd{font-size:14px;font-weight:600;margin:0;text-align:right}
.finance-overview details{border-top:var(--rule)}
.finance-overview summary{display:flex;align-items:center;justify-content:space-between;list-style:none;
  cursor:pointer;color:var(--accent);font-size:13px;font-weight:600;min-height:44px}
.finance-overview summary::-webkit-details-marker{display:none}
.finance-overview summary::after{content:'＋';font-size:16px}
.finance-overview details[open] summary::after{content:'－'}
.finance-overview .fo-note{margin-top:12px;font-size:12px;color:var(--muted);text-align:right}
@container (max-width:680px){
  .finance-overview .fo-decision{flex-direction:column;align-items:stretch;gap:14px}
  .finance-overview .fo-compare{display:block;padding:5px 14px;margin-top:16px}
  .finance-overview .fo-compare>div{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 0}
  .finance-overview .fo-compare>div+div{border-left:0;border-top:var(--rule)}
  .finance-overview .fo-compare dd,.finance-overview .fo-compare dd[data-unknown=true]{font-size:16px;line-height:1.45;margin:0}
  .finance-overview .fo-ledger{grid-template-columns:1fr;gap:15px;margin:18px 0 12px}
  .finance-overview .hub-values{margin-top:2px}
  .finance-overview .hub-values>div{padding:7px 0}
  .finance-overview select{font-size:16px;min-height:44px}
  .finance-overview .fo-title h2{font-size:17px}
}
@container (max-width:410px){
  .finance-overview .hub-title{align-items:stretch;gap:10px;margin-bottom:12px}
  .finance-overview label{width:100%;justify-content:space-between}
  .finance-overview select{flex:1}
}
`

// All states live only while this example is mounted. The parent may supply
// one navigation callback to open the independent, read-only settlement sample.
export default function Overview({onSettlement}:{onSettlement?:()=>void}) {
  const [example,setExample]=useState<Example>('pending')
  const [next,setNext]=useState<Phase|null>(null)
  const action=useRef<HTMLButtonElement>(null)
  const restoreFocus=useRef(false)
  useEffect(()=>{
    if(next){
      const timer=window.setTimeout(()=>{setExample(next);setNext(null)},500)
      return ()=>window.clearTimeout(timer)
    }
    if(restoreFocus.current){
      restoreFocus.current=false
      const button=action.current
      if(button && !button.closest('[hidden]') && document.activeElement===document.body)button.focus()
    }
  },[next])
  const totals=amounts(example)
  const conflict=totals?.conflict
  const paid=example==='balance'
  const failed=example==='error'
  const title=next?'明細を照合しています':!totals?'対象の注文がありません':failed?'明細を読み取れません':
    conflict?yen(Math.abs(conflict.notice-conflict.latest))+'の差があります':
    paid?'全額の入金を確認しました':example==='settled'?'前受金が一致しました':'前受金の着金が未確認です'
  const note=next?'経理が同じ注文の記録を確認しています。':!totals?'注文の見本に戻ると、入金の流れを確認できます。':
    failed?'経理が明細を読み直すまで金額は保留です。':
    conflict?'決済会社の通知と取得額が不一致です。再請求せず、経理が確認します。':
    paid?'会計上の売上は、経理が帳簿で確認します。':
    example==='settled'?'全便の検収後、経理が残額の入金を確認。':'決済は受付済みです。経理が手数料を引いた額を確認します。'
  const button=next?'照合中…':!totals?'注文の見本に戻る':failed?'明細を読み直す':
    conflict?'最新の記録で再照合':paid?onSettlement?'前受金の見本を開く':'最初の状態に戻る':
    example==='settled'?'納品後の入金を照合':'銀行明細と照合'
  function advance(){
    if(next)return
    if(paid&&onSettlement){onSettlement();return}
    if(paid||!totals){setExample('pending');return}
    restoreFocus.current=true
    setNext(failed?'pending':conflict?'settled':example==='settled'?'balance':'mismatch')
  }
  const hold=!!conflict||failed
  const ready=paid||example==='settled'
  const Status=next?RotateCw:!totals?FileSearch:hold?CircleAlert:ready?CircleCheck:Landmark
  const compare=totals&&(conflict?[
    ['決済会社の通知',yen(conflict.notice)],['再取得した額',yen(conflict.latest)],['銀行着金','照合保留'],
  ]:[
    [paid?'着金予定の合計':'着金予定',totals.expected],[paid?'銀行着金の合計':'銀行着金',totals.credited],['差額',totals.difference],
  ])
  return <section className="finance-overview" aria-labelledby="fo-title">
    <style>{styles}</style>
    <header className="hub-title">
      <div><h1 id="fo-title">入金と売上</h1>
        <p>{totals?paperCup.name+'　契約 第'+order100.seq+'版':'対象注文なし'}</p>
      </div>
      <label>表示例
        <select value={example} disabled={!!next} onChange={e=>setExample(e.target.value as Example)}>
          {Object.entries(examples).map(([key,value])=><option key={key} value={key}>{value}</option>)}
        </select>
      </label>
    </header>
    <div className="hub-section">
      <div className="fo-decision" data-tone={hold?'hold':ready?'ready':'check'}>
        <div role={hold&&!next?'alert':'status'} aria-atomic="true">
          <div className="fo-title"><Status size={21} aria-hidden/><h2>{title}</h2></div>
          <p>{note}</p>
        </div>
        <button type="button" className="ux-primary" disabled={!!next} onClick={advance} ref={action}>
          {button}{!next&&<ArrowRight size={16} aria-hidden/>}
        </button>
      </div>
      {totals&&compare&&<>
        <dl className="fo-compare" aria-label="着金の照合" aria-busy={!!next}>
          {compare.map(([label,value])=><div key={label}><dt>{label}</dt>
            <dd data-unknown={!value.endsWith('円')}>{value}</dd></div>)}
        </dl>
        <div className="fo-ledger">
          <div>
            <h3>契約</h3>
            <dl className="hub-values">
              <div><dt>税込注文額</dt><dd>{yen(invoice.total_jpy)}</dd></div>
              <div><dt>前受金</dt><dd>{yen(totals.upfront)}</dd></div>
              <div><dt>納品後の支払分</dt><dd>{yen(totals.contractBalance)}</dd></div>
            </dl>
          </div>
          <div>
            <h3>入金・会計</h3>
            <dl className="hub-values">
              <div><dt>決済手数料</dt><dd>{totals.fee}</dd></div>
              <div><dt>未入金の残額</dt><dd>{totals.outstanding}</dd></div>
              <div><dt>会計上の売上</dt><dd>帳簿未確認</dd></div>
            </dl>
          </div>
        </div>
        <details key={example}>
          <summary>照合の根拠</summary>
          <p>注文額は税別{yen(invoice.subtotal_jpy)}と税{yen(invoice.tax_jpy)}の合計です。決済手数料はBAOが負担します。</p>
          <p>{failed?'明細を読み取れないため、着金額や残額は確認できません。':
            conflict?'決済会社が通知した振込額と、再取得した振込額が違うため、着金額を保留しています。':
            paid?'全便の検収後に受け取った残額を含みます。入金の合計から決済手数料を引いた額が銀行着金です。':
            '前受金から手数料を引いた額を、銀行明細と照合します。納品後の支払分は含みません。'}</p>
        </details>
      </>}
    </div>
    <p className="fo-note">操作見本 · 保存や取引、帳簿への登録は行いません</p>
  </section>
}
