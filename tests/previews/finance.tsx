import { useState } from 'react'
import { SettlementReview } from '../../src/components/finance/settlement-review'
import { buyer,cupOffer,exerciseNow,order100,paperCup } from '../fixtures/standard-cup'
import { exerciseSettlement, type Phase } from '../../src/lib/finance/exercise'
import { forecastReplenishment, reviewWarehouseBill } from '../../src/lib/finance/warehouse'
import { balance, bill, plan, statement, terms } from '../fixtures/finance-warehouse'

const stock=forecastReplenishment(buyer,cupOffer,balance,plan)
const warehouse=reviewWarehouseBill({role:'admin',actorId:'demo-reviewer'},cupOffer,terms,statement,bill)
const {fees}=warehouse
const date=(iso:string)=>new Date(iso).toLocaleDateString('ja-JP',{month:'long',day:'numeric',timeZone:'UTC'})

export default function View() {
  const [phase,setPhase]=useState<Phase>('pending')
  const review=exerciseSettlement(order100,buyer,phase,Date.parse(exerciseNow),42)
  if(stock.action!=='propose' || !stock.stockoutOn || !stock.reorderBy)
    throw Error('補充案の検証条件を確認してください')
  return <SettlementReview order={order100} product={paperCup.name} review={review}
    onRecheck={()=>setPhase(phase==='pending'?'mismatch':'settled')}>
    <section aria-labelledby="warehouse-title">
      <div className="settlement-line">
        <div><h2 id="warehouse-title">在庫と保管料</h2><small>別の確認例 · 前受金には含みません</small></div>
        <div><small>利用可能</small><strong>{stock.available}{stock.unit}</strong></div>
      </div>
      <div className="settlement-next" data-tone="check">
        <div><b>運営</b><h3>{date(stock.reorderBy)}までに補充を相談</h3></div>
        <p>{date(stock.stockoutOn)}から不足する見込みです。<span className="stock-units">{stock.quantity}{stock.unit}</span>追加するか、お客様に確認してください。</p>
      </div>
      <details>
        <summary>補充案の根拠</summary>
        <p>{stock.asOf.slice(0,4)}年{date(stock.asOf)}の在庫{balance.counted}{stock.unit}から、出荷用に確保した{balance.stock.reserved_quantity}{stock.unit}を除いています。</p>
        <p>直近{stock.days}日間の実消費は{stock.total}{stock.unit}です。出庫数は消費に含めません。</p>
        <p>納品までの目安は余裕を含めて{stock.lead}日です。自動発注はしません。</p>
      </details>
      <details>
        <summary>保管料の照合　{fees.total}円</summary>
        <p>{warehouse.month.replace('-','年')}月の倉庫月報とお客様への請求額が一致しました。月末の{warehouse.units}{stock.unit}は実測の{warehouse.cartons}箱で計算しています。</p>
        <p>保管{fees.storage}円、入庫{fees.inbound}円、出庫{fees.outbound}円、<span className="stock-units">税{fees.tax}円。</span></p>
      </details>
    </section>
  </SettlementReview>
}
