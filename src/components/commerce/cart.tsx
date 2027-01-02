'use client'

import { ChevronDown, Package } from 'lucide-react'
import { selectLine, type CartLine, type Payment, type Shop, type Summary } from '../../lib/commerce/checkout'
import { sum } from '../../lib/commerce/forecast'
import { handoverNote, number, PaymentPicker, planLabel, yen } from './quantity'

// Match each candidate against this quantity, packing, tariff and allocation,
// just as the quantity picker does. A box rate cannot replace a missing tariff.
function storageChoices(shop: Shop, line: CartLine) {
  return shop.plans.map(plan => {
    const candidate = selectLine(shop, line.selection.quantity, plan.planId)
    return { plan, fees: candidate.state === 'line' ? candidate.fees : null }
  })
}

function Breakdown({ shop, line, options }: { shop: Pick<Shop,'rates'>; line: Pick<CartLine,'plan'|'fees'|'totals'>; options?: ReturnType<typeof storageChoices> }) {
  const { plan, fees, totals } = line
  const rates = shop.rates
  return <>
    {plan && options && <details>
      <summary>期間別の保管料を比較 <ChevronDown size={16} /></summary>
      <table>
        <thead><tr><th>期間</th><th>月平均</th><th>合計（税別）</th></tr></thead>
        <tbody>{options.map(({plan:p, fees:f}) =>
          p.dispatch === plan.dispatch && f && <tr key={p.planId} aria-current={p.planId === plan.planId}>
            <th>{p.months}か月</th><td>{f.monthly == null ? '要見積' : yen(Math.round(f.monthly))}</td><td>{yen(f.storage)}</td>
          </tr>)}</tbody>
      </table>
      <p className="hub-note">{fees.estimate
        ? `月初の${fees.estimate.basis === 'pallet' ? 'パレット数' : '箱の総容積（m³）'}に応じて、最低料金と無料期間を反映。`
        : `月初の箱数 × ${yen(rates.cartonMonth)}。`}月平均は円単位に四捨五入。</p>
    </details>}
    {plan && <details>
      <summary>月ごとの出庫予定 <ChevronDown size={16} /></summary>
      <table>
        <thead><tr><th>月</th><th>月初</th><th>月末出庫</th><th>保管料（税別）</th></tr></thead>
        <tbody>{fees.schedule.map((m,i) => <tr key={i}><th>{i+1}</th>
          <td>{number(m.opening)}箱</td><td>{number(m.released)}箱</td><td>{yen(m.storage)}</td></tr>)}</tbody>
      </table>
      <p className="hub-note">出庫は使用量と別に計画します。</p>
    </details>}
    <details>
      <summary>納品・保管費の内訳 <ChevronDown size={16} /></summary>
      <dl className="co-values">
        {plan && <>
          <div><dt>入庫（1回）</dt><dd>{yen(fees.inbound)}</dd></div>
          <div><dt>保管（{plan.months}か月）</dt><dd>{yen(fees.storage)}</dd></div>
          <div><dt>出庫（{yen(rates.perDispatch)} × {fees.dispatches}回）</dt><dd>{yen(fees.dispatch)}</dd></div>
          <div><dt>作業（{yen(rates.perCarton)} × {number(totals.cartons)}箱）</dt><dd>{yen(fees.work)}</dd></div>
        </>}
        <div><dt>配送{plan && `（${yen(rates.perDelivery)} × ${fees.dispatches}回）`}</dt><dd>{yen(fees.shipping)}</dd></div>
        <div><dt>消費税{rates.taxPercent != null && `（${rates.taxPercent}%）`}</dt><dd>{yen(fees.tax)}</dd></div>
        <div><dt>合計（税込）</dt><dd>{yen(fees.gross)}</dd></div>
      </dl>
      <p className="hub-note">この商品の納品・保管費の合計に課税し、1円未満を切り捨てます。</p>
    </details>
  </>
}

type LineControls = { edit: () => void; remove: () => void; change: (id: string | null) => void }
// A server-reviewed repeat can render the existing read-only item with no
// private product, design, quotation or address keys in the browser.
type ReadOnlyItem = {
  shop:Pick<Shop,'rates'|'storage'> & {offer:{
    product:{name:string;specification:{drawing:{version:string}|null}};packing?:Shop['offer']['packing']}}
  line:Pick<CartLine,'unitJpy'|'grossJpy'|'totals'|'fees'|'plan'> & {
    selection:{quantity:number;unit:string;design:{revision:string}|null}}
  controls?:never
}
export function CartItem(props:({shop:Shop;line:CartLine;controls?:LineControls}|ReadOnlyItem)&{compact?:boolean}) {
  const {shop,line,controls,compact=false}=props
  const { plan, fees, totals, selection } = line
  const { product, packing } = shop.offer
  const options = props.controls && storageChoices(props.shop, props.line)
  const first = plan ?? options?.find(({plan:p, fees}) => fees && (shop.storage
    ? p.planId === shop.storage.planId : p.dispatch === 'last' && p.months === 3))?.plan
  const outer = packing?.outerMm
  const dimensions = packing && outer && <>
    <p>1箱 {number(packing.unitsPerCarton)}{packing.unit}入り · {number(packing.grossGrams / 1000, 3)} kg</p>
    <p>外寸 {outer.length} × {outer.width} × {outer.height} mm</p>
    {selection.quantity % packing.unitsPerCarton !== 0 && <p>端数は1箱として重量・容積を見積もります。</p>}
  </>
  const packed = <strong><Package size={16} />{number(totals.cartons)}箱 · {number(totals.kg, 3)} kg · {number(totals.cubicMetres, 6)} m³</strong>
  return <section className="hub-section co-item">
    <div className="hub-heading">
      <h2>{product.name}</h2>
      {controls && <div className="co-buttons">
        <button type="button" className="co-link" onClick={controls.edit}>数量変更</button>
        <button type="button" className="co-link" onClick={controls.remove}>削除</button>
      </div>}
    </div>
    <p className="hub-note">図面 {product.specification.drawing?.version ?? '未確認'} · デザイン {selection.design?.revision}</p>
    <p className="co-row"><b>{number(selection.quantity)}{selection.unit}</b>
      <span>{yen(line.unitJpy)} / {selection.unit}（税別）</span><b>{yen(line.grossJpy)} 税込</b></p>
    {controls && (compact ? <details className="co-pack co-compact">
      <summary>{packed} <ChevronDown size={16} /></summary>{dimensions}
    </details> : <div className="co-pack">{packed}{dimensions}</div>)}
    {controls ? <>
      {!compact && <h3>受け取り方</h3>}
      <div className="co-options" role="group" aria-label="受け取り方">
        <button type="button" aria-pressed={!plan} onClick={() => controls.change(null)}>一括納品</button>
        {first && <button type="button" aria-pressed={!!plan} onClick={() => controls.change(first.planId)}>倉庫で保管</button>}
      </div>
      {plan && <label className="co-plan">保管期間と受け取り
        <select value={plan.planId} onChange={e => controls.change(e.target.value)}>
          {options?.map(({plan:p,fees}) => <option key={p.planId} value={p.planId}
            disabled={!fees}>{planLabel(p)}</option>)}
        </select>
      </label>}
      {plan && totals.cartons === 1 && <p className="hub-note">1箱のため分納は選べません。</p>}
    </> : <h3>{planLabel(plan)}</h3>}
    <p className="hub-note">登録の納品先へ {fees.dispatches}回配送
      {!controls && ` · ${number(totals.cartons)}箱 · ${number(totals.kg, 3)} kg · ${number(totals.cubicMetres, 6)} m³`}</p>
    {plan && <p className="hub-note co-handover">{handoverNote(plan)}</p>}
    {plan && <p className="co-row"><b>保管料の見込み（税別）</b><span>{yen(fees.storage)}
      {fees.monthly != null && `（月平均 ${yen(Math.round(fees.monthly))}）`}</span></p>}
    <Breakdown shop={shop} line={line} options={options} />
  </section>
}

export function Costs({ summary, shop, select }: {
  summary: Pick<Summary,'payment'|'goods'|'services'|'goodsTax'|'serviceTax'|'fee'|'total'|'reason'|'comparison'>
  shop?: Pick<Shop,'financing'>; select?: (payment: Payment) => void
}) {
  const { payment, goods, services, goodsTax, serviceTax, fee, total, reason, comparison } = summary
  const financing = shop?.financing
  return <>
    <PaymentPicker payment={payment} select={select} />
    <dl className="co-values">
      <div><dt>商品（税込）</dt><dd>{yen(goods)}</dd></div>
      <div><dt>納品・保管（税込）</dt><dd>{yen(services)}</dd></div>
      <div><dt>うち消費税</dt><dd>{yen(comparison ? sum(goodsTax, serviceTax) : null)}</dd></div>
      {payment === 'split' && <div><dt>分割手数料</dt><dd>{yen(fee)}</dd></div>}
    </dl>
    <div className="co-row co-total"><b>支払い見込み</b><strong>{yen(total)}</strong></div>
    {comparison && comparison.difference !== 0 && <div className="co-warning co-tax" role="status">
      <b>商品代金に{number(Math.abs(comparison.difference))}円の差があります</b>
      <p>見積の明細計 {yen(goods)}（うち税 {yen(goodsTax)}）</p>
      <p>まとめた場合 {yen(comparison.total)}（うち税 {yen(comparison.tax)}）</p>
      <p>商品全体で税の端数を処理するため、請求前に金額を再確認します。納品・保管費は別計算です。</p>
    </div>}
    {payment === 'split' && fee != null && financing && <details>
      <summary>金融会社の提示額の例（{financing.instalments.length}回） <ChevronDown size={16} /></summary>
      <dl className="co-values">{financing.instalments.map((n,i) =>
        <div key={i}><dt>{i+1}回目 · {financing.dueDates?.[i]}</dt><dd>{yen(n)}</dd></div>)}</dl>
    </details>}
    {reason && <p className="co-warning" role="status">{reason}</p>}
    <p className="hub-note">請求前の試算です。{payment === 'transfer' && '振込手数料は含みません。'}</p>
  </>
}
