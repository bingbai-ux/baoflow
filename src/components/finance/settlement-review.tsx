import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { ApprovedOrder } from '../../lib/contracts/operations'
import { contractNotes } from '../../lib/process/contract-terms'
import { collectionAccess, readCollections, UnresolvedCollection, type CollectionReader, type Hold } from '../../lib/finance/collections'
import './settlement-review.css'

type Props = {
  order: ApprovedOrder
  reader: CollectionReader
  product: string
  examples?: ReactNode
  children?: ReactNode
}
const yen = (n:number) => n.toLocaleString('ja-JP')+'円'

const guidance:Record<Hold,[string,string]>={
  unverified:['不一致のため保留','再請求せず、入金依頼と最新の記録に差や重複がないか確認してください。'],
  payout:['銀行明細を照合','手数料を引いた金額と銀行の着金額を照合してください。'],
  dispute:['異議申し立て','異議の対象額と審査結果を決済記録で確認してください。'],
  reversed:['返金あり','返金額と返金日を元の入金記録と照合してください。'],
  overpaid:['過入金','入金依頼額と入金の合計を照合し、重複や振込先の取り違えを確認してください。'],
}
type Snapshot=Awaited<ReturnType<typeof readCollections>>

function Restricted({denied}:{denied:boolean}) {
  return <main className="settlement-review"><div role="status" className="settlement-next" data-tone="hold">
    <h3>{denied?'閲覧権限を確認できません':'照合担当を確認できません'}</h3>
    <p>管理者に経理担当の割り当てを確認してください。</p>
  </div></main>
}

// The presentation cannot issue a charge, start production, or sync a posting.
export function SettlementReview(props:Props) {
  const access=collectionAccess(props.order,props.reader)
  return access.state==='ready'?<Review key={access.key} {...props} binding={access.key}/>:
    <Restricted denied={access.state==='denied'}/>
}

function Review({order,reader,binding,product,examples,children}:Props & {binding:string}) {
  const [{snapshot,busy,failed,unresolved},set]=useState<{
    snapshot?:Snapshot;busy:boolean;failed?:boolean;unresolved?:Hold[]
  }>({busy:true})
  const result=useRef<HTMLDivElement>(null)
  const action=useRef<HTMLButtonElement>(null)
  const initiated=useRef(false)
  useEffect(()=>{
    if(!busy)return
    let active=true
    readCollections(order,reader,binding,snapshot).then(
      next=>{if(active)set({snapshot:next,busy:false})},
      error=>{if(active)set({snapshot,busy:false,failed:true,
        unresolved:error instanceof UnresolvedCollection?error.holds:undefined})},
    )
    return ()=>{active=false}
  },[order,reader,binding,busy,snapshot])
  const r=snapshot?.review
  const holds=unresolved??r?.holds??[]
  const waiting=busy || !!failed || !r?.funded || holds.length>0
  useEffect(()=>{
    if(!busy && initiated.current){
      initiated.current=false
      const target=waiting?action.current:result.current
      target?.focus()
    }
  },[busy,waiting])
  const access=collectionAccess(order,reader)
  if(access.state!=='ready'||access.key!==binding)return <Restricted denied={access.state==='denied'}/>
  const uncertain=busy || !!failed || !r || holds.includes('unverified')
  const pending=holds.includes('payout')
  const status=busy?'入金記録を照合中':failed?'再照合を保留':!waiting?'前受金を確認済み':
    holds.length>1?'複数の理由で保留':holds.length?guidance[holds[0]][0]+(uncertain||pending?'':'で保留'):'前受金が不足'
  const instruction=busy?'同じ注文の最新の記録を確認しています。':
    unresolved?'解消の記録を確認できません。再請求せず、元の入金依頼と対応の記録を確認してください。':
    failed?'最新の記録を確認できません。再請求せず、担当と注文版を確認してから読み直してください。':
    !waiting?'工場の着金と校正承認を確認します。':
    !holds.length?'必要な前受金と入金済みの金額を確認してください。':null
  return <main className="settlement-review">
    <header className="hub-title">
      <div><h1>前受金の照合</h1><p>{contractNotes(order.invoice)[0]}</p></div>
    </header>
    <section aria-labelledby="settlement-product">
      <div className="settlement-line">
        <div><h2 id="settlement-product">{product}</h2><small>契約 第{order.seq}版　合計 {yen(order.invoice.total_jpy)}</small></div>
        <div><small>必要な前受金</small><strong>{yen(Number(order.invoice.payment_conditions.upfront_jpy))}</strong></div>
      </div>
      <div role="status" tabIndex={-1} ref={result} className="settlement-next"
        data-tone={failed || holds.some(h=>h!=='payout') ? 'hold' : waiting ? 'check' : 'ready'}>
        <div><b>{waiting ? '経理' : '運営'}</b><h3>{status}</h3></div>
        {instruction && <p>{instruction}</p>}
        {!uncertain && r.adjustments.map((a,i)=><p key={i}>
          <span className="stock-units">入金 {yen(a.paidJpy)}</span>{a.paidJpy>a.expectedJpy &&
            <>（<span className="stock-units">依頼 {yen(a.expectedJpy)}</span>を<span className="stock-units">{yen(a.paidJpy-a.expectedJpy)}超過</span>）</>}
          {a.refundJpy>0 && <>、<span className="stock-units">返金 {yen(a.refundJpy)}</span></>}
          {a.disputedJpy>0 && <>、<span className="stock-units">異議 {yen(a.disputedJpy)}</span></>}。
        </p>)}
        {!uncertain && r.creditedJpy>order.invoice.total_jpy &&
          <p>確認済みの入金合計 {yen(r.creditedJpy)} が契約額 {yen(order.invoice.total_jpy)} を超えています。</p>}
        {!busy && holds.map(h=><p key={h}>{(failed || holds.length>1) && <strong>{guidance[h][0]}　</strong>}{guidance[h][1]}</p>)}
      </div>
      <dl>
        <div><dt>{holds.includes('dispute')||holds.includes('reversed')?'返金・異議分を除く金額':'顧客の決済額'}</dt><dd>{uncertain ? '照合待ち' : yen(r.collectedJpy)}</dd></div>
        <div><dt>決済手数料 <small>BAO負担</small></dt><dd>{uncertain ? '照合待ち' : yen(r.merchantFeeJpy)}</dd></div>
        <div><dt>BAO口座の着金額</dt><dd>{uncertain || pending ? '未確認' : yen(r.bankNetJpy)}</dd></div>
      </dl>
      {!waiting && r && <p className="settlement-due">{order.invoice.payment_conditions.balance_due==='after_delivery'?'納品後':'出荷前'}の残額 <strong>{yen(r.remainingJpy)}</strong></p>}
      <details>
        <summary>照合の根拠</summary>
        <p>契約の顧客と版、通知、決済会社の記録、銀行明細を照らし合わせます。</p>
        <p>{uncertain ? '照合が終わるまで前受金の判断を保留します。' :
          '決済手数料は顧客の前受金から差し引きません。'}</p>
        <p>製造開始や仕訳の登録は行いません。</p>
        {examples}
      </details>
      {waiting && <div className="ux-actions">
        <button type="button" className="ux-primary" ref={action} disabled={busy} onClick={()=>{
          if(initiated.current||busy)return
          initiated.current=true
          set({snapshot,busy:true})
        }}>{busy?'照合中…':!failed && pending && holds.length===1?'銀行明細と照合する':'最新の記録で再照合'}</button>
      </div>}
    </section>
    {children}
  </main>
}
