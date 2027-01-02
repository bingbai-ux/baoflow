'use client'

import React, { useEffect, useId, useState, type ReactNode, type RefObject } from 'react'
import type { Product } from '../../lib/contracts/catalog'
import { ArrowLeft, Check, ChevronDown } from 'lucide-react'
import { comparePeriod, priceRows, reviewCart, selectLine, type CartLine, type Comparison, type Payment, type Shop } from '../../lib/commerce/checkout'
import { validDeadline } from '../../lib/commerce/period'
import { cartonTotals, coverage, displayRate, sum, usageRate, type Jpy, type Period, type StoragePlan, type Usage } from '../../lib/commerce/forecast'
import { validQuantity } from '../../lib/process/offer-format'

export const number = (n: number, digits = 2) => n.toLocaleString('ja-JP', { maximumFractionDigits: digits })
export const yen = (n: Jpy) => n == null ? '要見積' : `¥${number(n, 6)}`

export function Cup() {
  const key = useId()
  const fill = (id: string) => `url(#${key}-${id})`
  return <svg role="img" aria-label="カップの形状イメージ" viewBox="0 0 300 254">
    <defs>
      <linearGradient id={key + '-paper'}>
        <stop stopColor="var(--line)" />
        <stop offset=".24" stopColor="white" />
        <stop offset=".53" stopColor="var(--row)" />
        <stop offset=".97" stopColor="var(--muted)" stopOpacity=".32" />
        <stop offset="1" stopColor="var(--line)" />
      </linearGradient>
      <linearGradient id={key + '-inside'} x1="0" y1="0" x2=".9" y2=".6">
        <stop stopColor="var(--muted)" stopOpacity=".52" />
        <stop offset="1" stopColor="var(--line)" />
      </linearGradient>
      <radialGradient id={key + '-shadow'}>
        <stop stopColor="var(--ink)" stopOpacity=".26" />
        <stop offset="1" stopColor="var(--accent)" stopOpacity="0" />
      </radialGradient>
    </defs>
    <ellipse cx="171" cy="219" rx="100" ry="18" fill={fill('shadow')} />
    <ellipse cx="150" cy="219" rx="56" ry="10" fill={fill('shadow')} />
    <path d="M78 53 Q150 76 222 53 L194 213 C191 229 109 229 106 213 Z" fill="white" />
    <path d="M78 53 Q150 76 222 53 L194 213 C191 229 109 229 106 213 Z" fill={fill('paper')} />
    <path d="M106 210 C110 225 190 225 194 210" fill="none" stroke="var(--muted)" opacity=".16" />
    <ellipse cx="150" cy="55" rx="76" ry="22" fill="var(--ink)" opacity=".12" />
    <ellipse cx="150" cy="51" rx="76" ry="22" fill="white" />
    <ellipse cx="150" cy="52" rx="71" ry="17.5" fill={fill('inside')} />
    <path d="M84 59 Q150 84 216 59" fill="none" stroke="white" strokeWidth="1.6" />
  </svg>
}

function periodText(n: number, unit: string) {
  return n < .1 ? '0.1' + unit + '未満' : number(n, 1) + unit
}

export const choices = { transfer: '銀行振込', card: 'カード一括', split: 'カード分割' }
export function PaymentPicker({ payment, select }: { payment: Payment; select?: (p: Payment) => void }) {
  return select ? <label className="co-plan">支払い方法
    <select value={payment} onChange={e => select(e.target.value as Payment)}>
      {Object.entries(choices).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </select>
  </label> : <h2>{choices[payment]}</h2>
}

export function planLabel(plan: StoragePlan | null, compact = false) {
  if (!plan) return '一括納品'
  if (compact) return `${plan.months}か月・${plan.dispatch === 'monthly' ? '毎月分納' : '保管後一括'}`
  return `${plan.months}か月保管 · ${plan.dispatch === 'monthly' ? '毎月末に分納' : '最終月に一括'}`
}

export function handoverNote(plan: StoragePlan) {
  return `見本では${plan.months}か月目の末までに全量を納品。 受取後はお客様が保管します。`
}

function difference(amount: number) {
  return amount ? (amount > 0 ? '+' : '−') + yen(Math.abs(amount)) : '変更なし'
}

function TierCosts({ shop, quantity, comparison, brief }: {
  shop: Shop; quantity: number; comparison: Comparison; brief?: string
}) {
  // Read the same single-line review as the cart. A fee must never be
  // inferred by subtracting the visible costs from the final amount.
  const line = selectLine(shop, quantity, comparison.planId)
  const review = line.state === 'line' ? reviewCart(shop, [line], comparison.payment) : null
  const summary = review?.state === 'summary' ? review : null
  const totals = line.state === 'line' ? line.totals : cartonTotals(shop.offer.product, shop.offer.packing, quantity)
  const fees = summary?.lines[0].fees
  const tax = summary?.comparison ? sum(summary.goodsTax, summary.serviceTax) : null
  const total = summary?.total ?? null
  const fee = summary?.fee ?? null
  return <span className="co-costs" data-brief={!!brief}>
    <span>{brief ?? (totals ? `${number(totals.cartons)}箱 · ${number(totals.kg, 3)} kg · ${number(totals.cubicMetres, 6)} m³` : '梱包未確認')}</span>
    {line.state === 'quote' && line.changeDelivery ? <b>受け取り方を変更</b> : <>
      {!brief && fees && <>
        <span className="co-addends">
          <span>保管 {yen(fees.storage)}</span><span>送料 {yen(fees.shipping)}</span>
          {comparison.planId !== null && <>
            <span>入庫 {yen(fees.inbound)}</span><span>出庫 {yen(fees.dispatch)}</span>
            <span>作業 {yen(fees.work)}</span>
          </>}
          <span>消費税 {yen(tax)}</span>
          {comparison.payment === 'split' && <span>分割料 {yen(fee)}</span>}
        </span>
        {summary?.comparison && <span className="co-tax-note">税の内訳　商品 {yen(summary.goodsTax)}・納品保管 {yen(summary.serviceTax)}</span>}
      </>}
      <strong>支払見込 {yen(total)}{total != null && '（税込）'}
        {brief && comparison.payment === 'split' && tax != null && fee == null && '（分割料未確定）'}</strong>
      {!brief && total != null && <span>1{shop.offer.product.unit}あたり ¥{number(total / quantity)}</span>}
    </>}
  </span>
}

export type ForecastDraft = { usage: Usage; period: Period; months: number }

const japan = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit',
  hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
})
function timestamp(ms: number) {
  const fraction = new Date(ms).getUTCMilliseconds()
  return japan.format(ms) + (fraction ? '.' + String(fraction).padStart(3,'0') : '')
}

// The cart must be reviewed before the first of its product prices expires.
export function PriceTiming(props: { shops: readonly Shop[] } | {expiresAt:string}) {
  if('expiresAt' in props)return <span className="hub-note co-timing">
    {validDeadline(props.expiresAt)?'価格期限 '+timestamp(Date.parse(props.expiresAt))+'（日本時間）':'価格期限を確認してください。'}
  </span>
  const {shops}=props
  const now = shops[0]?.nowMs
  const limits = shops.map(({ offer }) => {
    const value = offer.price?.expiresAt
    return value && validDeadline(value) ? Date.parse(value) : NaN
  })
  const expiry = Math.min(...limits)
  if (!Number.isFinite(new Date(now).getTime()) || !Number.isFinite(expiry))
    return <span className="hub-note">価格期限を確認してください。</span>
  const label = expiry <= now ? '価格期限切れ' : limits.some(t => t !== expiry) ? '最短の価格期限' : '価格期限'
  return <span className="hub-note co-timing">見本の{label} {timestamp(expiry)}（日本時間）<br />
    見本の判定日時 {timestamp(now)}（固定）</span>
}

export function Quantity({ shop, catalog, shape, switchShop, quantity, select, draft, update, estimate, children, comparison, change,
  deliveryField, deliveryIssue, hasOthers, current, previous }: {
  shop: Shop; catalog: readonly Shop[]; switchShop: (s: Shop) => void
  shape?: (product: Product) => ReactNode
  quantity: number | null; select: (value: number | null) => void
  estimate?: { agreed: boolean; change: (agreed: boolean) => void; notice: string }
  draft: ForecastDraft; update: (input: ForecastDraft) => void; children: ReactNode
  comparison: Comparison; change: (input: Comparison) => void; hasOthers: boolean
  current?: CartLine; previous?: CartLine
  deliveryField: RefObject<HTMLSelectElement | null>; deliveryIssue: string
}) {
  const { product, packing } = shop.offer
  const model = shape?.(product)
  const box = cartonTotals(product, packing, 1)
  const selectedTotals = quantity && cartonTotals(product, packing, quantity)
  const fields = product.specification.fields
  const rows = priceRows(shop)
  const { usage, period, months } = draft
  const { planId, payment } = comparison
  const [open, setOpen] = useState(planId !== null || payment !== 'transfer')
  const expanded = open || !!deliveryIssue
  const selectedPlan = shop.plans.find(p => p.planId === planId)
  const deliveryLabel = planId && !selectedPlan ? '保管条件を再確認' : planLabel(selectedPlan ?? null, true)
  const compareId = useId()
  const deliveryAlert = useId()
  useEffect(() => {
    if (deliveryIssue) {
      setOpen(true)
      deliveryField.current?.focus()
    }
  }, [deliveryField, deliveryIssue])
  const [custom, setCustom] = useState<string | null>(() => {
    if (quantity != null && !rows.some(row => row.quantity === quantity)) return String(quantity)
    return rows.length ? null : ''
  })
  // A customer's edit, even an empty field, takes priority over a later estimate.
  const [typed, setTyped] = useState<string | null>(custom)
  function editQuantity(text: string) {
    setCustom(text)
    select(/^\d+$/.test(text) && validQuantity(Number(text)) ? Number(text) : null)
  }
  // Typed quantities may match a listed tier. Keep the input editable and
  // display the same comparison, without rounding to a different lot.
  const visibleRows = custom === null ? rows : rows.filter(row => row.quantity === quantity)
  const selectedRow = quantity !== null && visibleRows.length > 0
  const compareEdit = current && previous && previous.selection.quantity !== quantity &&
    previous.plan?.planId === current.plan?.planId && previous.fees.gross != null && current.fees.gross != null
    ? <small>変更前の{number(previous.selection.quantity)}{product.unit}との差（税込）
      <span>商品 {difference(current.grossJpy - previous.grossJpy)} · 納品・保管 {difference(current.fees.gross - previous.fees.gross)}</span>
    </small> : null
  const rate = usageRate(usage)
  const estimateForPeriod = comparePeriod(shop, usage, {length:months,period:'month'}, comparison)
  const required = 'required' in estimateForPeriod ? estimateForPeriod.required : null
  // The period comparison rounds demand up. Only offer an exact, unlisted
  // quantity and copy it once, when the customer opens the quote editor.
  const suggested = typed === null && validQuantity(required) && rate.state === 'ready' &&
    rate.count * months % rate.scale === 0 && !rows.some(row => row.quantity === required) ? required : null
  const demandId = useId()
  const enough = estimateForPeriod.state === 'candidate' ? estimateForPeriod.line.selection.quantity : null
  const invalid = rate.state === 'invalid' || rate.state === 'unknown'
  const notice = useId()
  const quantityId = useId()
  const useNotice = useId()
  return <div className="co-grid">
    <section className="hub-section co-product">
      <figure>{model ?? <Cup />}
        <figcaption>{model == null ? '形状イメージ（2D）' : '無地の形状見本'}</figcaption>
      </figure>
      <div>
        <h1>{product.name}</h1>
        <p className="hub-note">口径 {fields.rim} mm · 高さ {fields.height} mm</p>
        {catalog.length > 1 && <label className="co-plan co-variant">商品・デザイン
          <select value={catalog.indexOf(shop)} onChange={e => {
            const next = catalog[Number(e.target.value)]
            if (next === shop) return
            setCustom(priceRows(next).length ? null : '')
            setTyped(null)
            setOpen(payment !== 'transfer')
            switchShop(next)
          }}>
            {catalog.map((item,i) => <option key={i} value={i}>
              {item.offer.product.name} · {item.design?.revision ?? '未確認'}
            </option>)}
          </select>
        </label>}
        <details>
          <summary>商品の仕様 <ChevronDown size={16} /></summary>
          <dl className="hub-values">
            <div><dt>材質</dt><dd>{product.material} · {fields.coating}</dd></div>
            <div><dt>紙厚</dt><dd>{fields.thickness} mm</dd></div>
            <div><dt>印刷</dt><dd>{fields.printing}</dd></div>
            <div><dt>図面</dt><dd>{product.specification.drawing?.version ?? '未確認'}</dd></div>
          </dl>
        </details>
        {packing && box ? <div className="co-carton">
          <p>1箱 {number(packing.unitsPerCarton)}{packing.unit}入り · {number(box.kg, 3)} kg · <span>{number(box.cubicMetres, 6)} m³</span></p>
          <p>外寸 {packing.outerMm.length} × {packing.outerMm.width} × {packing.outerMm.height} mm</p>
        </div> : <p className="hub-note">梱包条件は確認中です。</p>}
      </div>
    </section>
    <section className="hub-section co-pick" data-compare={expanded}>
      <div className="co-row"><h2>数量を選ぶ</h2>
        <PriceTiming shops={[shop]} />
      </div>
      <div className="co-usage">
        <label htmlFor={quantityId}>全拠点の使用量 <small>任意</small></label>
        <div>
          <select aria-label="使用量の期間" value={period} onChange={e => update({ ...draft, period: e.target.value as Period })}>
            <option value="day">1日あたり</option><option value="month">月間</option>
          </select>
          <input id={quantityId} type="text" inputMode="decimal" autoComplete="off" maxLength={20}
            aria-invalid={invalid} aria-describedby={notice}
            placeholder={period === 'day' ? '例 100' : '例 3000'} value={displayRate(usage, period)}
            onChange={e => update({ ...draft, usage: { text: e.target.value, period } })} />
          <span>{product.unit}</span>
        </div>
        <div id={notice} role="status" className={invalid ? 'co-warning' : 'hub-note'}>
          {invalid ? '期間を予測できません。正の数を入力するか、空欄にしてください。' :
            rate.state === 'empty' ? '入力すると使い切るまでの目安がわかります。' :
            '暦日で換算します（1か月は30日）。'}
        </div>
        {required != null && <div className="co-demand">
          <select aria-label="必要な期間" value={months} onChange={e => update({ ...draft, months: Number(e.target.value) })}>
            {[1,2,3,6,12].map(m => <option key={m} value={m}>{m}か月分</option>)}
          </select>
          <span id={demandId}>必要量 <b>{number(required)}{product.unit}</b>
            {custom === null && estimateForPeriod.state === 'shortage' &&
              <small>一覧の最大数量では{number(estimateForPeriod.missing)}{product.unit}不足します</small>}
            {custom === null && estimateForPeriod.state === 'quote' &&
              <small>候補は要見積。{estimateForPeriod.reason}</small>}</span>
        </div>}
        {estimate && (rate.state === 'ready' || estimate.notice) && <>
          {rate.state === 'ready' && <label className="co-consent">
            <input type="checkbox" checked={estimate.agreed} aria-describedby={useNotice}
              onChange={e => estimate.change(e.target.checked)} />
            この使用量を補充の目安にも使う
          </label>}
          <p id={useNotice} role="status" className="hub-note">
            {estimate.notice || '見本で試せます。使用量は端末に保存しません。'}
          </p>
        </>}
      </div>
      {selectedTotals && <p role="status" className="co-totals">
        概算 {number(selectedTotals.cartons)}箱 · {number(selectedTotals.kg,3)} kg · {number(selectedTotals.cubicMetres,6)} m³
      </p>}
      <div className="co-compare">
        <button className="co-link" type="button" aria-expanded={expanded} aria-controls={compareId}
          disabled={!!deliveryIssue} onClick={() => setOpen(!open)}>納品・保管費も比較 <ChevronDown size={16} /></button>
        {!expanded && (selectedRow || planId || payment !== 'transfer') && <p className="hub-note">
          {selectedRow ? '支払見込は納品・保管費込み' : deliveryLabel} · {choices[payment]}
          {selectedRow && payment === 'transfer' && '（手数料別）'}
          {payment === 'split' && '（条件は要確認）'}</p>}
        <div id={compareId} hidden={!expanded}>
          <div className="co-selectors">
            <label className="co-plan">受け取り方
              <select ref={deliveryField} aria-describedby={deliveryIssue ? deliveryAlert : undefined}
                value={planId ?? ''} onChange={e => change({ ...comparison, planId: e.target.value || null })}>
                <option value="">一括納品</option>
                {planId && !selectedPlan && <option value={planId} disabled>選び直してください</option>}
                {shop.plans.map(p => <option key={p.planId} value={p.planId}>{planLabel(p, true)}</option>)}
              </select>
            </label>
            <PaymentPicker payment={payment} select={value => change({ ...comparison, payment: value })} />
          </div>
          {deliveryIssue && <p role="alert" className="co-warning" id={deliveryAlert}>{deliveryIssue}</p>}
          <p className="hub-note">税別の商品計に各費用と消費税を加えた支払見込みです。
            {payment === 'split' && '分割料は仮の例です。実際の条件は金融会社の確認が必要です。'}
            {payment === 'transfer' && '振込手数料は別途です。'}</p>
        </div>
      </div>
      {hasOthers && <p className="co-scope">各数量を単独で試算しています。反映後は同じ支払い方法でカート全体を再計算します。</p>}
      {custom !== null && <label className="co-custom">希望数量（{product.unit}）
        <input inputMode="numeric" type="text" value={custom} maxLength={16}
          aria-invalid={!!custom && quantity == null} onChange={e => {
            const text = e.target.value
            setTyped(text)
            editQuantity(text)
          }} />
        {!!custom && quantity == null && <small role="alert">1以上の整数を入力してください。</small>}
      </label>}
      {!!visibleRows.length && <>
        <div className="co-tier co-columns"><span>数量</span><span>単価（税別）</span><span>商品計（{expanded ? '税別' : '税込'}）</span></div>
        {visibleRows.map(row => {
          const n = row.quantity
          const span = coverage(usage, n)
          const details = <>
            <b>{custom === null && <i>{quantity === n && <Check size={12} strokeWidth={3} />}</i>}{number(n)}{product.unit}</b>
            {row.state === 'review' ? <><span>{yen(row.tier.unitJpy)}</span><strong>{yen(expanded ? row.tier.netJpy : row.tier.grossJpy)}</strong></> :
              <span className="co-unknown">要見積</span>}
            {(expanded || quantity === n) && <TierCosts shop={shop} quantity={n} comparison={comparison}
              brief={expanded ? undefined : deliveryLabel} />}
            {span && <small>{quantity === n && '使い切る目安 '}{span.days < .1 ? '0.1日分未満' : '約' + periodText(span.days, '日') + '分'}（{periodText(span.months, 'か月')}）
              {enough === n && <b>一覧で必要量に届く最少量</b>}
              {quantity === n && required != null && n > required &&
                <span>{months}か月分の必要量より{number(n - required)}{product.unit}多い</span>}
            </small>}
            {quantity === n && current?.plan && <small className="co-handover">{handoverNote(current.plan)}</small>}
            {quantity === n && compareEdit}
          </>
          return custom !== null ? <div key={n} className="co-tier co-match" role="status">{details}</div> :
            <button key={n} type="button" className="co-tier" aria-pressed={quantity === n}
              onClick={() => select(n)}>{details}</button>
        })}
      </>}
      {!!rows.length && <button type="button" className="co-link"
        aria-describedby={custom === null && suggested !== null ? demandId : undefined}
        onClick={() => {
          if (custom === null) return editQuantity(typed ?? String(suggested ?? ''))
          setCustom(null)
          select(null)
        }}>{custom === null ? <>一覧にない数量で見積
          {suggested !== null && <span aria-hidden="true">（{number(suggested)}{product.unit}）</span>}
        </> : <><ArrowLeft size={14} />数量一覧に戻る</>}</button>}
      {children}
    </section>
  </div>
}
