'use client'

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, Check, ChevronRight, Plus, ShoppingCart } from 'lucide-react'
import type { CheckoutIntent, LineSelection } from '../../lib/contracts/operations'
import type { Product } from '../../lib/contracts/catalog'
import { confirmCheckout, designIssue, lineKey, priceRows, putLine, reviewCart, selectLine, selectionKey, shopFor,
  type Comparison, type Payment, type Shop } from '../../lib/commerce/checkout'
import { checkoutEntry, sameShop, type ApprovedEntry, type QuoteEntry } from '../../lib/commerce/entry'
import { emptyBasket, readBasket, repeatSelection, saveBasket, storageMessage, type Basket } from '../../lib/commerce/cart-store'
import { reviewFingerprint, type DraftClient } from '../../lib/commerce/draft'
import type { UsageExercise, UsageStatement, UsageView } from '../../lib/commerce/usage'
import { CartItem, Costs } from './cart'
import { choices, number, planLabel, PriceTiming, Quantity, type ForecastDraft } from './quantity'
import './checkout.css'

type Step = 'product' | 'cart' | 'review' | 'done' | 'estimate'

// about:blank in the isolated browser is not always a secure context for randomUUID().
function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (n,i) => ([4,6,8,10].includes(i) ? '-' : '') + n.toString(16).padStart(2, '0')).join('')
}

// For an approved repeat the only editable field is the quantity. The
// original agreement is held by the recipient, never taken from IndexedDB.
export type RepeatReview = {
  sourceId: string
  agreementTag: string
  resuming: boolean
  line: LineSelection
  check: (line: LineSelection, total: number) => Promise<boolean>
  prepareRecovery: (requestId:string, fingerprint:string) => Promise<string|null>
  reload: () => void
}
type PurchaseTools = {
  repeat?: RepeatReview
  visible?: boolean
  resume?: boolean
  onReview?: (intent: CheckoutIntent) => void | Promise<void>
  draftClient?: DraftClient
  usageFor?: (shop: Shop) => UsageExercise | undefined
  onUsage?: (value: UsageStatement | null) => void
}
type Shape = { shape?: (product: Product) => ReactNode }

export function Checkout(props: Shape & (QuoteEntry | (ApprovedEntry & PurchaseTools))) {
  const entry = checkoutEntry(props)
  if (!entry || (props.mode === 'approved' &&
      ((props.draftClient && (!props.resume || props.onReview)) || (props.repeat &&
        (!props.draftClient || !props.repeat.sourceId?.trim() || typeof props.repeat.agreementTag!=='string' ||
          !/^[a-f0-9]{64}$/.test(props.repeat.agreementTag))))))
    return <p className="co-warning" role="alert">購入前に取引先と担当者を確認してください。</p>
  const {scope,offer,design} = entry.shop
  const key = JSON.stringify([props.mode,scope.clientId,scope.actorId,offer.product.sku,offer.product.specRevision,
    design?.id,design?.revision,props.mode === 'approved' && !!props.resume,
    props.mode === 'approved' && props.repeat?.sourceId,props.mode === 'approved' && props.repeat?.agreementTag])
  // A quote never mounts the recipient, usage directory or storage, even
  // when a caller passes purchase-only props at runtime.
  if (props.mode === 'quote') return <Session key={key} {...entry} shape={props.shape} />
  const {shape,visible,resume,onReview,draftClient,usageFor,onUsage,repeat} = props
  return <Session key={key} {...entry} shape={shape} visible={visible} resume={resume} onReview={onReview}
    draftClient={draftClient} usageFor={usageFor} onUsage={onUsage} repeat={repeat} />
}

export function ReceiptCheck({ requestId, saving, resolve, notice }: {
  requestId?: string; saving: boolean; resolve?: () => void; notice?: ReactNode
}) {
  return <section className="hub-section co-end co-recovery">
    <h1>下書きの受付を確認中です</h1>
    <p role="alert">結果が不明なため、同じ内容は再送しません。</p>
    {requestId && <p className="co-reference">受付番号 {requestId}</p>}
    {notice}
    {resolve ? <button type="button" className="ux-primary" disabled={saving} onClick={() => resolve()}>受付記録を確認</button> :
      <p>{requestId?'受付番号を担当者に伝えてください。':'案件の担当者に受付状況をご確認ください。'}</p>}
  </section>
}

export function PurchaseSteps({steps,current,done=false}:{steps:string[];current:number;done?:boolean}){
  return <ol className="co-steps" aria-label="購入の流れ">
    {steps.map((label,i)=><li key={label} aria-current={current===i?'step':undefined}>
      {i>0 && <ChevronRight size={14} aria-hidden/>}
      <span>{i<current||done?<Check size={14}/>:i+1}</span>{label}
    </li>)}
  </ol>
}

export function ReviewActions({saving,blocked,back,confirm}:{
  saving:boolean;blocked:boolean;back:()=>void;confirm:()=>void
}){
  return <>
    <p className="hub-note">注文・決済は発生しません。</p>
    <div className="co-actions">
      <button type="button" className="ux-secondary" disabled={saving} onClick={back}>カートに戻る</button>
      <button type="button" className="ux-primary" disabled={blocked||saving} onClick={confirm}>{saving?'確認中…':'確認を完了'}</button>
    </div>
  </>
}

const blankForecast: ForecastDraft = { usage: { text: '', period: 'day' }, period: 'day', months: 3 }
function Session({ shop: root, choices: catalog, visible = true, resume, onReview, draftClient, usageFor, onUsage, shape, repeat }:
  Shape & PurchaseTools & { shop: Shop; choices: readonly Shop[] }) {
  const [step, setStep] = useState<Step>('product')
  const [selection, setSelected] = useState<Shop>()
  const selected = selection && catalog.find(s => sameShop(s,selection))
  const shop = selected ?? root
  const [basket, setBasket] = useState<Basket>(emptyBasket)
  const { lines: cart, payment } = basket
  const [restoring, setRestoring] = useState(!!resume)
  const [restoredRevision, setRestoredRevision] = useState<number>()
  const [failure, setFailure] = useState('')
  const [saving, setSaving] = useState(false)
  const writing = useRef(false)
  // Hiding the purchase screen ends the visit, even if the parent keeps the
  // cart mounted and the buyer returns before the reservation finishes.
  const visit = useRef(0)
  const active = useRef<Pick<PurchaseTools,'draftClient'|'onReview'> & {
    root: Shop; catalog: readonly Shop[]
  } | null>(null)
  useLayoutEffect(() => {
    if (visible !== true) {
      visit.current++
      return
    }
    active.current = {root,catalog,draftClient,onReview}
    return () => { active.current = null }
  }, [visible,root,catalog,draftClient,onReview])
  const [quantity, setQuantity] = useState<number | null>(null)
  const [forecasts, setForecasts] = useState(new Map<string, ForecastDraft>())
  const forecast = forecasts.get(shop.offer.product.sku) ?? blankForecast
  const book = usageFor?.(shop)
  const [shared, setShared] = useState<{book: UsageExercise; expected: UsageView['expected']}>()
  const [usageNotice, setUsageNotice] = useState('')
  const [editing, setEditing] = useState<number>()
  const [comparison, setComparison] = useState<Comparison>({ planId: null, payment: 'transfer' })
  const deliveryField = useRef<HTMLSelectElement>(null)
  const [message, setMessage] = useState('')
  const [estimate, setEstimate] = useState<{ from: 'product' | 'cart'; reason: string }>()
  const [reviewed, setReviewed] = useState('')
  // Read once per keyed session. Re-rendering a still-open cart is not a
  // restore. reviewCart and confirmCheckout always use the current catalog.
  const [initial] = useState(() => ({root,catalog,sourceId:repeat?.sourceId}))
  useEffect(() => {
    if (!resume) return
    let active = true
    readBasket(initial.root, initial.catalog,initial.sourceId).then(value => {
      if (!active) return
      setBasket(value)
      setRestoredRevision(value.revision)
      if (value.lines.length) setStep('cart')
      setRestoring(false)
    }).catch(error => { if (active) setFailure(storageMessage(error)) })
    return () => { active = false }
  }, [resume, initial])
  const panel = useRef<HTMLElement>(null)
  const last = useRef(step)
  const focusAfterSave = useRef<HTMLElement | null>(null)
  // Restore keyboard focus before the next key, without stealing a new selection.
  useLayoutEffect(() => {
    if (saving || restoring) return
    if (last.current !== step) {
      panel.current?.focus({ preventScroll: true })
      panel.current?.scrollIntoView({ block: 'start' })
      last.current = step
    } else if (document.activeElement === document.body && focusAfterSave.current && panel.current?.contains(focusAfterSave.current)) {
      focusAfterSave.current.focus({ preventScroll:true })
    }
    focusAfterSave.current = null
  }, [step, saving, restoring])

  if (selection && !selected && !basket.pending) return <section className="hub-section co-end co-recovery">
    <p role="alert">取り扱い条件が変わりました。商品を選び直してください。</p>
    <button type="button" className="ux-primary" onClick={() => {
      chooseShop(undefined)
      setQuantity(null)
      setEditing(undefined)
      setComparison({planId:null, payment})
      go(cart.length ? 'cart' : 'product')
    }}>条件を確認する</button>
  </section>
  if (failure) return <section className="hub-section co-end co-recovery">
    <p role="alert">{failure}</p>
    <button className="ux-primary" type="button" onClick={() => location.reload()}>最新のカートを読み直す</button>
  </section>
  if (restoring) return <p role="status">カートを読み込んでいます。</p>
  const selectedPlan = comparison.planId === null ? null : shop.plans.find(p => p.planId === comparison.planId)
  const issue = designIssue(shop)
  const choice = quantity == null || step !== 'product' ? null : selectLine(shop, quantity, comparison.planId)
  const directQuote = step === 'estimate' ? estimate?.from === 'product' :
    step === 'product' && (!!issue || (choice?.state === 'quote' && !choice.changeDelivery))
  const steps = directQuote ? ['数量', '見積確認'] :
    ['数量', 'カート', step === 'estimate' ? '見積確認' : '注文確認']
  const current = step === 'product' ? 0 : step === 'cart' ? 1 : steps.length - 1
  const deliveryIssue = choice?.state === 'quote' && choice.changeDelivery ? choice.reason : ''
  const summary = reviewCart(root, cart, payment, catalog)
  const restored = (!repeat || repeat.resuming) && step === 'cart' && !saving && cart.length > 0 && basket.revision === restoredRevision
  const changed = step === 'review' && (summary.state !== 'summary' || summary.stamp !== reviewed)
  const alert = message && <p role="alert" className="co-warning">{message}</p>

  // The estimate is deliberately separate from the cart and its receipt.
  // Changing the displayed period never edits the user's original rate.
  function withdraw(note: string) {
    if (!shared) return
    try {
      shared.book.change(shared.expected,{kind:'withdraw'})
      setUsageNotice(note)
    } catch {
      setUsageNotice('利用条件を確認できないため、補充への利用を停止しました。')
    }
    setShared(undefined)
    onUsage?.(null)
  }
  function share(agreed: boolean) {
    if (!agreed) return withdraw('補充への利用を取り消しました。')
    if (!book || shared) return
    let next: UsageView
    try {
      next = book.change(book.read().expected,{kind:'share',agreed:true,usage:forecast.usage})
      if (!next.current) throw Error('missing usage')
    } catch {
      return setUsageNotice('利用条件を確認できません。使用量は補充に使いません。')
    }
    setShared({book,expected:next.expected})
    setUsageNotice('補充の目安に使用中です。チェックを外すと取り消せます。')
    onUsage?.(next.current)
  }
  function chooseShop(next?: Shop) {
    if (shared && shared.book !== usageFor?.(next ?? root))
      withdraw('商品や仕様が変わったため、補充への利用を取り消しました。')
    else if (!shared) setUsageNotice('')
    setSelected(next)
  }
  function go(next: Step) {
    setMessage('')
    setStep(next)
  }
  async function commit(value: Basket) {
    const next = { ...value, revision: value.revision + 1 }
    if (resume) await saveBasket(root, next, undefined,initial.sourceId)
    setBasket(next)
    return next
  }
  async function write(operation: () => Promise<void>) {
    if (writing.current) return
    writing.current = true
    focusAfterSave.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSaving(true)
    try { await operation() }
    catch (error) { setFailure(storageMessage(error)) }
    finally { writing.current = false; setSaving(false) }
  }
  function changeCart(lines: Basket['lines'], method = payment) {
    // No storage is involved in the in-memory preview. Toggling an inert form
    // even for a microtask can discard the very next keyboard action.
    if (!resume) {
      setBasket({ ...basket, lines, payment: method })
      return go('cart')
    }
    return write(async () => {
      await commit({ ...basket, lines, payment: method })
      go('cart')
    })
  }
  function pick(index?: number) {
    const line = index === undefined ? null : cart[index]
    const source = line && shopFor(root, line.selection, catalog)
    setEditing(index)
    chooseShop(source || (line ? undefined : selected))
    setQuantity(source && line ? line.selection.quantity : null)
    setComparison({
      planId: line?.selection.delivery.kind === 'store' ? line.selection.delivery.planId : null,
      payment: cart.length ? payment : 'transfer',
    })
    go('product')
    if (line && !source) setMessage('以前と同じ条件が見つかりません。商品・デザインと数量を選び直してください。')
  }
  function quote(from: 'product' | 'cart', reason: string) {
    setEstimate({ from, reason })
    go('estimate')
  }
  function apply(line: ReturnType<typeof selectLine>, index?: number) {
    if (line.state === 'quote') return setMessage(line.reason)
    const result = putLine(cart, line, index)
    if (result.state === 'quote') return setMessage(result.reason)
    return changeCart(result.lines, step === 'product' ? comparison.payment : payment)
  }
  async function complete(saved: Basket) {
    if (!saved.pending) return
    await commit({ ...emptyBasket, revision: saved.revision, accepted: [...saved.accepted, saved.pending.selection] })
    go('done')
  }
  async function finish() {
    if (!active.current) return
    const started = visit.current
    const result = confirmCheckout(root, cart, payment, reviewed, requestId(), catalog)
    if (result.state === 'quote') return setMessage(result.reason)
    const { intent } = result
    const recipient = () => {
      const screen = active.current
      if (!screen || visit.current !== started ||
          (repeat && screen.draftClient!==draftClient) ||
          !!screen.draftClient !== !!draftClient || !!screen.onReview !== !!onReview) return null
      const current = confirmCheckout(screen.root,cart,payment,reviewed,intent.requestId,screen.catalog)
      return current.state === 'review' ? screen : null
    }
    const key = selectionKey(intent.lines)
    const selection = repeat ? await repeatSelection(repeat.sourceId,intent.lines,repeat.agreementTag)
      : resume ? await reviewFingerprint({stamp: key}) : key
    if (basket.accepted.includes(selection)) return setMessage('この内容は確認済みです')
    if (!draftClient && !onReview) {
      if (!recipient()) return
      await commit({ ...emptyBasket, revision:basket.revision, accepted:[...basket.accepted, selection] })
      return go('done')
    }
    const fingerprint = resume ? await reviewFingerprint({stamp: reviewed}) : reviewed
    if (!recipient()) return
    const pending:NonNullable<Basket['pending']>={requestId:intent.requestId,selection,fingerprint}
    if(repeat){
      const message='受付の照合情報を準備できません。送信せずに、履歴から条件を確認してください。'
      let proof
      try { proof=await repeat.prepareRecovery(intent.requestId,fingerprint) }
      catch { return setMessage(message) }
      if(typeof proof!=='string' || !/^[a-f0-9]{64}$/.test(proof))return setMessage(message)
      if(!recipient())return
      pending.proof=proof
      pending.agreementTag=repeat.agreementTag
    }
    const saved = await commit({ ...basket, pending })
    const screen = recipient()
    if (!screen) {
      // No handoff took place. Release only this unsent reservation using
      // the saved revision. A conflicting write must never be overwritten.
      await commit({ ...saved, pending: null })
      return
    }
    // Reserve the request first. If the response is lost leave it pending,
    // including across navigation. Only the original receipt can clear it.
    if (screen.draftClient) {
      let reply
      try { reply = await screen.draftClient.accept(intent, { payment, fingerprint }) }
      catch { return } // The pending branch below shows the reason and recovery action.
      if (reply && (reply.state === 'blocked' || reply.state === 'quote') &&
        typeof reply.reason === 'string' && reply.reason.trim()) {
        await commit({ ...saved, pending: null })
        if (repeat) return repeat.reload()
        return setMessage(reply.reason)
      }
      if (!reply || reply.state !== 'review' || reply.requestId !== intent.requestId ||
          reply.fingerprint !== fingerprint || !reply.dealId) return
    } else if (screen.onReview) {
      try { await screen.onReview(intent) } catch { return }
    }
    await complete(saved)
  }
  async function resolvePending() {
    const { pending } = basket
    if (!pending || !draftClient) return
    let receipt
    try { receipt = await draftClient.status(pending.requestId) }
    catch { return setMessage('受付記録を読み取れません。後ほど確認してください。') }
    if (!receipt || receipt.state !== 'review' || receipt.requestId !== pending.requestId ||
        receipt.fingerprint !== pending.fingerprint || !receipt.dealId)
      return setMessage('一致する受付記録がありません。再送せず担当者へ確認してください。')
    await complete(basket)
  }
  if (basket.pending && (!saving || step !== 'review')) return <ReceiptCheck requestId={basket.pending.requestId}
    saving={saving} resolve={draftClient ? () => write(resolvePending) : undefined} notice={alert} />

  if (repeat && step !== 'done' && (payment !== 'transfer' || cart.length !== 1 ||
      lineKey(cart[0].selection)!==lineKey({...repeat.line,quantity:cart[0].selection.quantity}) ||
      summary.state!=='summary' || summary.reason || summary.total===null || changed)) {
    return <section className="hub-section co-end co-recovery">
      <p role="alert">カートか見積条件が変わりました。注文履歴で最新の条件を確認してください。</p>
      <button type="button" className="ux-primary" onClick={repeat.reload}>履歴を読み直す</button>
    </section>
  }
  function checkRepeat(quantity:number,edit:boolean) {
    if (!repeat) return
    return write(async()=>{
      const row=selectLine(root,quantity,null)
      if (row.state!=='line') return repeat.reload()
      const next=reviewCart(root,[row],'transfer',catalog)
      if (next.state!=='summary' || next.reason || next.total===null ||
          !await repeat.check(row.selection,next.total)) return repeat.reload()
      if (!active.current) return
      if (edit) {
        await commit({...basket,lines:[{selection:row.selection,stamp:row.stamp}]})
        go('cart')
      } else {
        if (summary.state!=='summary' || next.stamp!==summary.stamp) return repeat.reload()
        setReviewed(next.stamp)
        go('review')
      }
    })
  }
  return <main className="client-hub co-shop" data-reorder={repeat ? true : undefined} tabIndex={-1} ref={panel} aria-label={repeat?'再注文の確認':'購入の試作'} aria-busy={saving} inert={saving}>
    <PurchaseSteps steps={steps} current={current} done={step==='done'}/>
    {step === 'product' && issue && <p className="co-warning" role="status">
      見積のみ。標準品の価格を参考に数量をお選びください。</p>}
    {step === 'product' && <Quantity shop={shop} catalog={catalog} shape={shape}
      switchShop={next => {
        chooseShop(next)
        setQuantity(null)
        setComparison({ ...comparison, planId:null })
        setMessage('')
      }} quantity={quantity} select={n => { setMessage(''); setQuantity(n) }}
      draft={forecast} estimate={book ? {agreed:shared?.book === book, change:share, notice:usageNotice} : undefined}
      update={next => {
        if (next.usage !== forecast.usage) {
          if (shared) withdraw('使用量を変えたため、補充への利用を取り消しました。')
          else setUsageNotice('')
        }
        setForecasts(current => new Map(current).set(shop.offer.product.sku, next))
      }}
      comparison={comparison} change={value => { setMessage(''); setComparison(value) }}
      current={choice?.state === 'line' ? choice : undefined}
      previous={editing != null && summary.state === 'summary' && summary.sources[editing] === shop &&
        comparison.payment === payment ? summary.lines[editing] : undefined}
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
      {estimate.from === 'product' ? <>
        <p>{shop.offer.product.name}{!issue && shop.design && ' · デザイン ' + shop.design.revision}
          {' · '}{quantity != null && number(quantity) + shop.offer.product.unit}</p>
        <p>{selectedPlan === undefined ? '保管条件の確認が必要です' : planLabel(selectedPlan)} · {choices[comparison.payment]}</p>
      </> : summary.state === 'summary' && <>
        {summary.lines.map((line,i) => <p key={i}>{summary.sources[i].offer.product.name} · デザイン {line.selection.design?.revision}
          {' · '}{number(line.selection.quantity)}{line.selection.unit} · {planLabel(line.plan)}</p>)}
        <p>{choices[payment]}</p>
      </>}
      <p className="co-warning">{estimate.reason}</p>
      <p>この画面から依頼は送信されません。</p>
      <button type="button" className="ux-primary" onClick={() => go(estimate.from)}><ArrowLeft size={16} />条件を見直す</button>
    </section>}
    {(step === 'cart' || step === 'review') && <>
      <div className="co-heading"><h1>{step === 'cart' ? 'カート' : '注文内容の確認'}</h1>
        {!repeat && step === 'cart' && !!cart.length && <button type="button" className="co-link" onClick={() => pick()}>
          <Plus size={16} />商品・数量を追加</button>}</div>
      {restored && <p className="hub-note co-restored" role="status">カートを復元しました。まだ注文していません。</p>}
      {summary.state === 'quote' ? <section className="hub-section co-end">
        <p role="alert">{summary.reason}</p>
        {cart.map((line,i) => <div className="co-row" key={i}>
          <span>{shopFor(root, line.selection, catalog)?.offer.product.name ?? '規格の再確認が必要です'}
            {' · '}{number(line.selection.quantity)}{line.selection.unit} · {line.selection.design?.revision}</span>
          <button type="button" className="ux-secondary" onClick={() => pick(i)}>選び直す</button>
          <button type="button" className="co-link" onClick={() => changeCart(cart.filter((_,j) => i !== j))}>削除</button>
        </div>)}
        <button type="button" className="ux-primary" onClick={() => pick()}><ArrowLeft size={16} />数量を選ぶ</button>
      </section> : <div className="co-grid co-cart">
        <div>
          {repeat && step==='cart' && <label className="co-plan">数量変更
            <select value={cart[0].selection.quantity} disabled={saving}
              onChange={event=>void checkRepeat(Number(event.currentTarget.value),true)}>
              {priceRows(root).filter(row=>row.state==='review').map(({quantity:q})=>
                <option key={q} value={q}>{number(q)}{root.offer.product.unit}</option>)}
            </select>
          </label>}
          {summary.lines.map((line, i) => <CartItem key={step + i} shop={summary.sources[i]} line={line}
            compact={cart.length > 1}
            controls={!repeat && step === 'cart' ? {
              edit: () => pick(i),
              remove: () => changeCart(cart.filter((_,j) => i !== j)),
              change: id => apply(selectLine(summary.sources[i], line.selection.quantity, id), i),
            } : undefined} />)}
        </div>
        <aside className="hub-section">
          <Costs shop={root} summary={summary} select={!repeat && step === 'cart' ? value => changeCart(cart, value) : undefined} />
          <PriceTiming shops={summary.sources} />
          {step === 'cart' && !restored && <p className="hub-note" role="status">{saving ? '保存中です…' :
            resume ? 'この端末にカートを保存しました。' : 'この画面では閉じるとカートが消えます。'}</p>}
          {alert}
          {changed && <p className="co-warning" role="alert">条件が変わりました。カートで再確認してください。</p>}
          {step === 'cart' ? <button type="button" className="ux-primary" onClick={() => {
            if (summary.reason) return quote('cart', summary.reason)
            if (repeat) return checkRepeat(cart[0].selection.quantity,false)
            setReviewed(summary.stamp)
            go('review')
          }}>{summary.reason ? '見積条件を確認' : '注文内容を確認'} <ArrowRight size={16} /></button> :
            <ReviewActions saving={saving} blocked={changed||!!message} back={()=>go('cart')} confirm={()=>write(finish)}/>}
        </aside>
      </div>}
    </>}
    {step === 'done' && <section className="hub-section co-end">
      <h1>注文内容を確認しました</h1>
      {draftClient && <p>演習用の案件に下書きを保存しました。</p>}
      <p>この試作では、注文・在庫の確保・決済は行いません。</p>
      {!repeat && <button type="button" className="ux-secondary" onClick={() => pick()}>商品に戻る</button>}
    </section>}
  </main>
}
