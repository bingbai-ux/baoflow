import { useState } from 'react'
import { SettlementReview } from '../../src/components/finance/settlement-review'
import { buyer,cupOffer,exerciseNow,order100,paperCup } from '../fixtures/standard-cup'
import { exerciseSettlement, type Phase } from '../../src/lib/finance/exercise'
import { reviewWarehouseBill } from '../../src/lib/finance/warehouse'
import { balance, bill, plan, statement, terms } from '../fixtures/finance-warehouse'
import { declaration, sampleForecast } from '../fixtures/finance-usage'
import type { UsageStatement } from '../../src/lib/finance/usage'

const available=balance.counted-balance.stock.reserved_quantity
const {unit}=balance.stock
const warehouse=reviewWarehouseBill({role:'admin',actorId:'demo-reviewer'},cupOffer,terms,statement,bill)
const {fees}=warehouse
const date=(iso:string)=>new Date(iso).toLocaleDateString('ja-JP',{month:'long',day:'numeric',timeZone:'UTC'})

type Props={usage?:UsageStatement|null; readUsage?:()=>UsageStatement|null}
const original=structuredClone(declaration)
export default function View(props:Props={}) {
  const [phase,setPhase]=useState<Phase>('pending')
  const [example,setExample]=useState('observed')
  const integrated=Object.hasOwn(props,'usage') || Object.hasOwn(props,'readUsage')
  const sample=example==='observed'?'pos':example==='reported'?declaration:example==='proxy'?'dispatch':null
  const latest=props.usage?.source==='declared-estimate' ? props.usage : null
  const outlook=integrated ? sampleForecast(latest,props.readUsage) : sampleForecast(sample,()=>original)
  const stock=outlook.state==='forecast'?outlook.projection:null
  const review=exerciseSettlement(order100,buyer,phase,Date.parse(exerciseNow),42)
  const next=!stock?'使用量が不明です':stock.action==='watch'?'在庫を見守る':
    stock.reorderBy && stock.reorderBy>=stock.asOf?date(stock.reorderBy)+'までに補充を相談':'納期を至急確認'
  const description=outlook.confidence==='observed'?'販売記録で確認':outlook.confidence==='reported'?
    'お客様の申告による目安':outlook.confidence==='proxy'?'出庫からの推定':'予測を保留'
  return <SettlementReview order={order100} product={paperCup.name} review={review}
    onRecheck={()=>setPhase(phase==='pending'?'mismatch':'settled')}>
    <section aria-labelledby="warehouse-title">
      <div className="settlement-line">
        <div><h2 id="warehouse-title">在庫と保管料</h2><small>別の確認例 · 前受金には含みません</small></div>
        <div><small>利用可能</small><strong>{available}{unit}</strong></div>
      </div>
      <div className="settlement-next" data-tone={stock?'check':'hold'} aria-live="polite">
        <div><b>運営</b><h3>{next}</h3></div>
        <p>{description}。{stock ? <>
          {stock.stockoutOn ? date(stock.stockoutOn)+'から不足する見込みです。' : '予測期間内に欠品の見込みはありません。'}
          {stock.quantity>0 && <><span className="stock-units">{stock.quantity}{unit}</span>追加するか、お客様に確認してください。</>}
        </> : '使用量の共有は任意です。補充が必要なときはお客様に確認してください。'}</p>
      </div>
      <details>
        <summary>補充案の根拠</summary>
        {!integrated && <label className="settlement-sample">根拠の確認例
          <select value={example} onChange={event=>setExample(event.target.value)}>
            <option value="observed">販売記録</option>
            <option value="reported">お客様の申告</option>
            <option value="proxy">出庫からの推定</option>
            <option value="withdrawn">同意の撤回</option>
          </select>
        </label>}
        <p>{plan.asOf.slice(0,4)}年{date(plan.asOf)}の在庫{balance.counted}{unit}から、出荷用に確保した{balance.stock.reserved_quantity}{unit}を除いています。</p>
        {outlook.state==='unknown'? <p>{outlook.reason} 欠品日、発注期限、補充量は不明です。</p> : <>
          {outlook.confidence==='observed' && <p>直近{outlook.projection.days}日間の実消費は{outlook.projection.total}{unit}です。出庫数は消費に含めません。</p>}
          {outlook.confidence==='reported' && <p>同意済みの全拠点合計は{outlook.projection.days}日あたり{outlook.projection.total}{unit}です。実消費は未確認です。</p>}
          {outlook.confidence==='proxy' && <p>移動・返品を除いた直近{outlook.projection.days}日間の出庫{outlook.projection.total}{unit}と同じペースを想定しています。実消費は未確認です。</p>}
          {outlook.reorderBy && outlook.reorderBy<plan.asOf && <p>発注の目安は{date(outlook.reorderBy)}でした。間に合うか確認してください。</p>}
          <p>納品までの目安は余裕を含めて{outlook.projection.lead}日です。自動発注はしません。</p>
        </>}
      </details>
      <details>
        <summary>保管料の照合　{fees.total}円</summary>
        <p>{warehouse.month.replace('-','年')}月の倉庫月報とお客様への請求額が一致しました。月末の{warehouse.units}{unit}は実測の{warehouse.cartons}箱で計算しています。</p>
        <p>保管{fees.storage}円、入庫{fees.inbound}円、出庫{fees.outbound}円、<span className="stock-units">税{fees.tax}円。</span></p>
      </details>
    </section>
  </SettlementReview>
}
