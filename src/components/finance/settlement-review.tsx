import { useEffect, useRef, type ReactNode } from 'react'
import type { ApprovedOrder } from '../../lib/contracts/operations'
import { contractNotes } from '../../lib/process/contract-terms'
import type { reconcileCollections } from '../../lib/finance/collections'
import './settlement-review.css'

type Props = {
  order: ApprovedOrder
  review: ReturnType<typeof reconcileCollections>
  product: string
  onRecheck: () => void
  children?: ReactNode
}
const yen = (n:number) => n.toLocaleString('ja-JP')+'円'

// The presentation cannot issue a charge, start production, or sync a posting.
export function SettlementReview({order,review:r,product,onRecheck,children}:Props) {
  const uncertain=r.holds.includes('unverified')
  const pending=r.holds.includes('payout')
  const waiting=r.holds.length>0 || !r.funded
  const result=useRef<HTMLDivElement>(null)
  const initiated=useRef(false)
  useEffect(()=>{
    if(!waiting && initiated.current){
      initiated.current=false
      result.current?.focus()
    }
  },[waiting])
  const status = !waiting ? '前受金を確認済み' :
    uncertain ? '不一致のため保留' : pending ? '銀行明細を照合' : '入金記録を確認'
  const instruction = !waiting ? '工場の着金と校正承認を確認します。' :
    uncertain ? '決済会社の通知と明細が一致しません。再請求せず、最新の記録で照合してください。' :
    pending ? '決済会社で受付済みです。手数料を引いた金額が銀行に届いたか確認してください。' :
      '返金や不足額の有無を確認してください。'
  return <main className="settlement-review">
    <header className="hub-title">
      <div><h1>前受金の照合</h1><p>{contractNotes(order.invoice)[0]}</p></div>
    </header>
    <section aria-labelledby="settlement-product">
      <div className="settlement-line">
        <div><h2 id="settlement-product">{product}</h2><small>契約 第{order.seq}版　合計 {yen(order.invoice.total_jpy)}</small></div>
        <div><small>必要な前受金</small><strong>{yen(r.upfrontJpy)}</strong></div>
      </div>
      <div role="status" tabIndex={-1} ref={result} className="settlement-next"
        data-tone={uncertain ? 'hold' : waiting ? 'check' : 'ready'}>
        <div><b>{waiting ? '経理' : '運営'}</b><h3>{status}</h3></div>
        <p>{instruction}</p>
      </div>
      <dl>
        <div><dt>顧客の決済額</dt><dd>{uncertain ? '照合待ち' : yen(r.collectedJpy)}</dd></div>
        <div><dt>決済手数料 <small>BAO負担</small></dt><dd>{uncertain ? '照合待ち' : yen(r.merchantFeeJpy)}</dd></div>
        <div><dt>BAO口座の着金額</dt><dd>{uncertain || pending ? '未確認' : yen(r.bankNetJpy)}</dd></div>
      </dl>
      {!waiting && <p className="settlement-due">{order.invoice.payment_conditions.balance_due==='after_delivery'?'納品後':'出荷前'}の残額 <strong>{yen(r.remainingJpy)}</strong></p>}
      <details>
        <summary>照合の根拠</summary>
        <p>契約の顧客と版、通知、決済会社の記録、銀行明細を照らし合わせます。</p>
        <p>{uncertain ? '金額に差があるため、前受に反映していません。' :
          '決済手数料は顧客の前受金から差し引きません。'}</p>
        <p>製造開始や仕訳の登録は行いません。</p>
      </details>
      {waiting && <div className="ux-actions">
        <button type="button" className="ux-primary" onClick={()=>{initiated.current=true;onRecheck()}}>{uncertain ? '最新の記録で再照合' : '銀行明細と照合する'}</button>
      </div>}
    </section>
    {children}
  </main>
}
