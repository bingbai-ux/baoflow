'use client'

import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, ChevronRight, Plus, ShoppingCart } from 'lucide-react'
import type { CheckoutIntent } from '../../lib/contracts/operations'
import { designIssue, putLine, reviewCart, reviewSession, selectLine, type CartLine, type Comparison, type Payment, type Shop } from '../../lib/commerce/checkout'
import { CartItem, Costs } from './cart'
import { choices, number, planLabel, Quantity, type ForecastDraft } from './quantity'
import './checkout.css'

type Step = 'product' | 'cart' | 'review' | 'done' | 'estimate'

// about:blank in the isolated browser is not always a secure context for randomUUID().
function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (n,i) => ([4,6,8,10].includes(i) ? '-' : '') + n.toString(16).padStart(2, '0')).join('')
}

type Props = { shop: Shop; onReview?: (intent: CheckoutIntent) => void | Promise<void> }
export function Checkout(props: Props) {
  const {role,clientId,actorId} = props.shop.scope
  if (role !== 'client' || !clientId?.trim() || !actorId?.trim())
    return <p className="co-warning" role="alert">購入前に取引先と担当者を確認してください。</p>
  return <Session key={JSON.stringify([clientId,actorId])} {...props} />
}

function Session({ shop, onReview }: Props) {
  const [step, setStep] = useState<Step>('product')
  const [quantity, setQuantity] = useState<number | null>(null)
  const [draft, setDraft] = useState<ForecastDraft>({
    usage: { text: '', period: 'day' }, period: 'day', months: 3,
  })
  const [cart, setCart] = useState<CartLine[]>([])
  const [editing, setEditing] = useState<number>()
  const [payment, setPayment] = useState<Payment>('transfer')
  const [comparison, setComparison] = useState<Comparison>({ planId: null, payment: 'transfer' })
  const deliveryField = useRef<HTMLSelectElement>(null)
  const [message, setMessage] = useState('')
  const [estimate, setEstimate] = useState<{ from: 'product' | 'cart'; reason: string }>()
  const [reviewed, setReviewed] = useState('')
  const [confirm] = useState(reviewSession)
  const panel = useRef<HTMLElement>(null)
  const last = useRef(step)
  useEffect(() => {
    if (last.current !== step) {
      panel.current?.focus({ preventScroll: true })
      panel.current?.scrollIntoView({ block: 'start' })
      last.current = step
    }
  }, [step])

  const [passing,setPassing] = useState(false)
  const selectedPlan = comparison.planId === null ? null : shop.plans.find(p => p.planId === comparison.planId)
  const issue = designIssue(shop)
  const choice = quantity == null || step !== 'product' ? null : selectLine(shop, quantity, comparison.planId)
  const directQuote = step === 'estimate' ? estimate?.from === 'product' :
    step === 'product' && (!!issue || (choice?.state === 'quote' && !choice.changeDelivery))
  const steps = directQuote ? ['数量', '見積確認'] :
    ['数量', 'カート', step === 'estimate' ? '見積確認' : '注文確認']
  const current = step === 'product' ? 0 : step === 'cart' ? 1 : steps.length - 1
  const deliveryIssue = choice?.state === 'quote' && choice.changeDelivery ? choice.reason : ''
  const summary = reviewCart(shop, cart, payment)
  const changed = step === 'review' && (summary.state !== 'summary' || summary.stamp !== reviewed)
  const alert = message && <p role="alert" className="co-warning">{message}</p>

  function go(next: Step) {
    setMessage('')
    setStep(next)
  }
  function pick(index?: number) {
    const line = index === undefined ? null : cart[index]
    setEditing(index)
    setQuantity(line?.selection.quantity ?? null)
    setComparison({ planId: line?.plan?.planId ?? null, payment: cart.length ? payment : 'transfer' })
    go('product')
  }
  function quote(from: 'product' | 'cart', reason: string) {
    setEstimate({ from, reason })
    go('estimate')
  }
  function apply(line: ReturnType<typeof selectLine>, index?: number) {
    if (line.state === 'quote') return setMessage(line.reason)
    const result = putLine(cart, line, index)
    if (result.state === 'quote') return setMessage(result.reason)
    if (step === 'product') setPayment(comparison.payment)
    setCart(result.lines)
    go('cart')
  }
  async function finish() {
    if (passing) return
    const result = confirm(shop, cart, payment, reviewed, requestId())
    if (result.state === 'quote') return setMessage(result.reason)
    try {
      setPassing(true)
      await onReview?.(result.intent)
      go('done')
    } catch {
      setMessage('引き渡し結果が不明です。重複を防ぐため、同じ内容は再送できません。')
    } finally { setPassing(false) }
  }

  return <main className="client-hub co-shop" tabIndex={-1} ref={panel} aria-label="購入の試作">
    <ol className="co-steps" aria-label="購入の流れ">
      {steps.map((label, i) =>
        <li key={label} aria-current={current === i ? 'step' : undefined}>
          {i > 0 && <ChevronRight size={14} aria-hidden />}
          <span>{i < current || step === 'done' ? <Check size={14} /> : i + 1}</span>{label}
        </li>)}
    </ol>
    {step === 'product' && issue && <p className="co-warning" role="status">
      見積のみ。標準品の価格を参考に数量をお選びください。</p>}
    {step === 'product' && <Quantity shop={shop} quantity={quantity} select={n => { setMessage(''); setQuantity(n) }}
      draft={draft} update={setDraft} comparison={comparison} change={value => { setMessage(''); setComparison(value) }}
      deliveryField={deliveryField} deliveryIssue={deliveryIssue} hasOthers={cart.length > (editing == null ? 0 : 1)}>
      {choice?.state === 'quote' && !deliveryIssue && <p className="co-warning" role="status">{choice.reason}</p>}
      {alert}
      <div className="co-actions">
        {!!cart.length && <button type="button" className="ux-secondary" onClick={() => go('cart')}>
          カートへ（{cart.length}）</button>}
        <button type="button" className="ux-primary" disabled={!choice} onClick={() => {
          if (deliveryIssue) return deliveryField.current?.focus()
          if (choice?.state === 'quote') quote('product', choice.reason)
          else if (choice) apply(choice, editing)
        }}>
          {deliveryIssue ? '受け取り方を選び直す' : directQuote ? '見積条件を確認' : <><ShoppingCart size={16} />{editing !== undefined ? '変更を反映' : 'カートに入れる'}</>}
        </button>
      </div>
    </Quantity>}
    {step === 'estimate' && estimate && <section className="hub-section co-end">
      <h1>見積依頼の下書き</h1>
      <p>{shop.offer.product.name} · {estimate.from === 'product' && quantity != null ?
        number(quantity) + shop.offer.product.unit : cart.map(l => number(l.selection.quantity) + l.selection.unit).join('、')}</p>
      {estimate.from === 'product' ?
        <p>{selectedPlan === undefined ? '保管条件の確認が必要です' : planLabel(selectedPlan)} · {choices[comparison.payment]}</p> :
        <p>{cart.map(l => planLabel(l.plan)).join('、')} · {choices[payment]}</p>}
      <p className="co-warning">{estimate.reason}</p>
      <p>この画面から依頼は送信されません。</p>
      <button type="button" className="ux-primary" onClick={() => go(estimate.from)}><ArrowLeft size={16} />条件を見直す</button>
    </section>}
    {(step === 'cart' || step === 'review') && <>
      <div className="co-heading"><h1>{step === 'cart' ? 'カート' : '注文内容の確認'}</h1>
        {step === 'cart' && !!cart.length && <button type="button" className="co-link" onClick={() => pick()}>
          <Plus size={16} />別の数量を追加</button>}</div>
      {summary.state === 'quote' ? <section className="hub-section co-end">
        <p role="alert">{summary.reason}</p>
        {cart.map((line,i) => <div className="co-row" key={i}>
          <span>{number(line.selection.quantity)}{line.selection.unit}</span>
          <button type="button" className="ux-secondary" onClick={() => pick(i)}>選び直す</button>
          <button type="button" className="co-link" onClick={() => { setCart(cart.filter((_,j) => i !== j)); go('cart') }}>削除</button>
        </div>)}
        <button type="button" className="ux-primary" onClick={() => pick()}><ArrowLeft size={16} />数量を選ぶ</button>
      </section> : <div className="co-grid co-cart">
        <div>
          {summary.lines.map((line, i) => <CartItem key={step + i} shop={shop} line={line}
            controls={step === 'cart' ? {
              edit: () => pick(i),
              remove: () => { setMessage(''); setCart(cart.filter((_,j) => i !== j)) },
              change: id => apply(selectLine(shop, line.selection.quantity, id), i),
            } : undefined} />)}
        </div>
        <aside className="hub-section">
          <Costs shop={shop} summary={summary} select={step === 'cart' ? value => { setMessage(''); setPayment(value) } : undefined} />
          {alert}
          {changed && <p className="co-warning" role="alert">条件が変わりました。カートで再確認してください。</p>}
          {step === 'cart' ? <button type="button" className="ux-primary" onClick={() => {
            if (summary.reason) return quote('cart', summary.reason)
            setReviewed(summary.stamp)
            go('review')
          }}>{summary.reason ? '見積条件を確認' : '注文内容を確認'} <ArrowRight size={16} /></button> : <>
            <p className="hub-note">注文・決済は発生しません。</p>
            <div className="co-actions">
              <button type="button" className="ux-secondary" disabled={passing} onClick={() => go('cart')}>カートに戻る</button>
              <button type="button" className="ux-primary" disabled={changed || !!message || passing} onClick={finish}>{passing ? '確認中…' : '確認を完了'}</button>
            </div>
          </>}
        </aside>
      </div>}
    </>}
    {step === 'done' && <section className="hub-section co-end">
      <h1>注文内容を確認しました</h1>
      <p>この試作では、注文・在庫の確保・決済は行いません。</p>
      <button type="button" className="ux-secondary" onClick={() => { setCart([]); setPayment('transfer'); pick() }}>商品に戻る</button>
    </section>}
  </main>
}
