'use client'

import {useDocumentDialog} from './use-document-dialog'

// 再設計 工程4: 原価 → 提示単価（原価率と相互に計算）→ お見積を送る → 承認 / 差し戻し。全ての回を残す。

import { copyLink } from '@/lib/process/copy-link'
import { useLayoutEffect, useMemo, useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { recordOfferDecision, saveOfferPrices, sendPriceOffer, type FactoryExtras, type OfferRow } from '@/lib/actions/price-offer'
import { groupPricesByUnit, offerIsOutdated, optionLine, positiveAmount, quantityLabel, selectedOfferGross, validQuantity, yen, type QuoteContext } from '@/lib/process/offer-format'
import { WorkDialog } from '@/components/ui/work-dialog'
import { WorkDetails, TaskChecklist, focusTask, type TaskCheck } from './task-checklist'
import { useUi } from '@/components/ui/ui-store'

export interface OfferLine extends Partial<QuoteContext> {
  preparation?:string[]; needsFactory?:boolean; needsReview?:boolean
  quoteId: string; productId: string; variantId: string|null; variantName: string|null; supplier: string|null; terms?:string|null
  quantity: number; unitUsd: number | null; feesUsd: number; freightUsd: number; sellJpy: number | null; netJpy: number | null; taxJpy: number | null; status: string | null; locked: boolean
}
export interface OfferProduct { id: string; name: string; productionDays: number | null }
interface Draft { unit: string; fees: string; freight: string; sell: string }
const byUnit = (lines: OfferLine[]) => groupPricesByUnit(lines, line => line.quantityUnit === undefined ? '個' : line.quantityUnit)
const isCurrent = (line: OfferLine) => line.current !== false && line.quantityUnit !== null && validQuantity(line.quantity)
const EMPTY: Draft = { unit: '', fees: '', freight: '', sell: '' }

const ghost = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#E2E1DA] bg-white px-4 text-[12px] font-bold text-[#351E28] hover:bg-[#FBFAF6] disabled:opacity-40'
const dark = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#351E28] px-4 text-[12px] font-bold text-[#C9A2B8] hover:brightness-95 disabled:opacity-40'
const main = 'min-h-[44px] inline-flex items-center justify-center rounded-full bg-[#E9F056] px-5 text-[12.5px] font-extrabold text-[#666C14] hover:brightness-95 disabled:opacity-40'
const danger = 'min-h-[44px] inline-flex items-center justify-center rounded-full border border-[#FF5C34] bg-white px-4 text-[12px] font-bold text-[#B03616] disabled:opacity-40'
const pill = 'rounded-full px-2.5 py-1 text-[11px] font-bold whitespace-nowrap'
const cell = 'h-[36px] w-full min-w-[72px] rounded-[12px] border border-transparent bg-[#EFEFEA] px-2 text-right text-[12.5px] tabular-nums text-[#351E28] outline-none focus:border-[#351E28] disabled:opacity-60'
const num = (s: string) => {
  const n = Number(s)
  return /^(?:\d+\.?\d*|\.\d+)$/.test(s.trim()) && Number.isFinite(n) ? n : null
}
const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric' }) : ''
const str = (n: number | null) => n == null ? '' : String(Number(n))

/** 1行ぶんの計算（表示用。保存時はDB側で同じ式で計算し直す） */
export function calcLine(quantity: number, d: Draft, fx: number | null, tax: number) {
  const unit = num(d.unit), sell = num(d.sell)
  const fees = d.fees.trim() ? num(d.fees) : 0, freight = d.freight.trim() ? num(d.freight) : 0
  if (!unit || !fx || !validQuantity(quantity) || fees == null || freight == null) return { costJpy: null, ratio: null, net: null, taxIn: null, profit: null }
  const costJpy = (quantity * unit + fees + freight) / quantity * fx
  if (!sell) return { costJpy, ratio: null, net: null, taxIn: null, profit: null }
  const net = Math.ceil(sell * quantity - 1e-9)
  return { costJpy, ratio: costJpy / sell, net, taxIn: Math.ceil(net * (1 + tax / 100) - 1e-9), profit: net - Math.ceil(costJpy * quantity - 1e-9) }
}


// 請求全体の金額とは分け、既存の calcLine が返した1案の数字をそのまま表示する。
function PriceExplanation({ name, line, value, fx, tax, close, locked }: {
  name: string; line: OfferLine; value: Draft; fx: number | null; tax: number; close: () => void; locked: boolean
}) {
  const q = line.quantity, quantity = quantityLabel(q, line.quantityUnit)
  const c = calcLine(q, value, fx, tax)
  const dollars = (n: number) => '$' + n.toLocaleString('ja-JP', { maximumFractionDigits: 8 })
  const fees = value.fees.trim() ? num(value.fees) : 0
  const freight = value.freight.trim() ? num(value.freight) : 0
  const unit = num(value.unit)
  const total = unit && fees != null && freight != null ? q * unit + fees + freight : null
  return <WorkDialog title="見積の計算根拠" close={close}>
    <div className="ux-prompt price-explain">
      <h3>{name}　{quantity}</h3>
      {(line.variantName || line.supplier) && <p>{[line.variantName, line.supplier].filter(Boolean).join(' ・ ')}</p>}
      {line.terms && <small className="offer-supplier">{line.terms}</small>}
      <p>この数量を選んだ場合の試算です。諸費用と送料は各行の総額で、空欄は $0 として計算します。別の数量や商品には配分しません。</p>
      {locked && <p>現在の入力欄からの試算です。提示時の金額は見積履歴・発行済みの帳票で確認してください。</p>}
      <dl>
        <div><dt>原価総額（米ドル）</dt>
          <dd>{total != null && unit && fees != null && freight != null ?
            <>{quantity} × {dollars(unit)} ＋ 諸費用 {dollars(fees)} ＋ 送料 {dollars(freight)} ＝ <b>{dollars(total)}</b></>
            : '工場単価・諸費用・送料の入力を確認してください。'}</dd>
        </div>
        <div><dt>1{line.quantityUnit ?? '個'}あたり原価（円）</dt>
          <dd>{total != null && c.costJpy != null ? <>{dollars(total)} ÷ {quantity} × {fx}円/$ ≈ <b>{yen(Math.round(c.costJpy * 100) / 100)}</b></> : '原価と為替が必要です。'}</dd>
          <dd>表示は小数第2位までです。以降の計算には丸める前の原価を使います。</dd>
        </div>
        <div><dt>原価率と提示単価</dt>
          <dd>1{line.quantityUnit ?? '個'}あたり原価 ÷ 税別の提示単価 × 100{c.ratio != null && <> ≈ <b>{Math.round(c.ratio * 1000) / 10}%</b></>}</dd>
          <dd>原価率を入力した場合、原価 ÷（原価率 ÷ 100）を0.01円単位で切り上げ、提示単価を出します。</dd>
        </div>
        <div><dt>提示総額（税別 → 税込）</dt>
          <dd>{c.net != null && c.taxIn != null ?
            <>{value.sell}円 × {quantity} → <b>{yen(c.net)}</b><br />{yen(c.net)} ×（1 ＋ {tax}%）→ <b>{yen(c.taxIn)}</b></> : '提示単価と原価の入力後に計算します。'}</dd>
          <dd>税別・税込ともに1円未満を切り上げます。請求書は全行の税別小計に課税するため、税込額の合計と端数が異なる場合があります。</dd>
        </div>
        <div><dt>想定利益（この行の総額）</dt>
          <dd>{c.profit != null && c.net != null ? <>{yen(c.net)} − {yen(c.net - c.profit)} ＝ <b>{yen(c.profit)}</b></> : '税別総額と原価が必要です。'}</dd>
          <dd>税別総額から、原価の円換算総額を1円単位で切り上げた額を引きます。</dd>
        </div>
      </dl>
      <div className="ux-actions"><button type="button" className="ux-secondary" onClick={close}>価格表に戻る</button></div>
    </div>
  </WorkDialog>
}

function priceProblem(line: OfferLine, d: Draft, fx: number | null, tax: number) {
  const field = (['unit', 'fees', 'freight', 'sell'] as const).find(key => d[key].trim() && num(d[key]) == null)
  if (field) return { field, message: '価格と費用には0以上の半角数字を入力してください。' }
  if (!line.sellJpy && !d.sell && !d.unit && !d.fees && !d.freight) return null
  if (!num(d.unit) || !num(d.sell)) return {
    field: !num(d.unit) ? 'unit' : 'sell', message: '入力した行は工場単価と提示単価を両方とも0より大きい値にしてください。'
  }
  if (String(num(d.sell)).split('.')[1]?.length > 2) return { field: 'sell', message: '提示単価の小数は2桁までです。' }
  const cost = calcLine(line.quantity, d, fx, tax).costJpy
  if (cost != null && Number(d.sell) < cost - 1e-9) return { field: 'sell', message: '提示単価が原価を下回っています。' }
  return null
}

export function PriceOfferPanel({ dealId, products, lines, offers, extras, defaults, readOnly, viewStep, invoiceIsCurrent }: {
  dealId: string; products: OfferProduct[]; lines: OfferLine[]; offers: OfferRow[]; extras: FactoryExtras[]
  invoiceIsCurrent: boolean
  viewStep: (i: number) => void; defaults: { fx: number; tax: number; ratio: number | null }; readOnly?: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [fx, setFx] = useState(defaults.fx > 0 ? String(defaults.fx) : '')
  const [draft, setDraft] = useState<Record<string, Draft>>(() => Object.fromEntries(lines.map(l => [l.quoteId, { unit: str(l.unitUsd), fees: str(l.feesUsd || null), freight: str(l.freightUsd || null), sell: str(l.sellJpy) }])))
  const [days, setDays] = useState<Record<string, string>>(() => Object.fromEntries(products.map(p => [p.id, str(p.productionDays)])))
  const [ratioInput, setRatioInput] = useState<{ id:string; value:string } | null>(null)
  const [dirty, setDirty] = useState(false)
  const [editing, setEditing] = useState(false)
  // 表を開いた直後に別の欄を選んでも、次の描画で為替欄へフォーカスを奪い返さない。
  useLayoutEffect(() => {
    if (editing) focusTask('offer-fx')
  }, [editing])
  const [error, setError] = useState<string | null>(null)
  const [link, setLink] = useState<string | null>(null)
  const [choices, setChoices] = useState<Record<string, string>>({})
  const [comment, setComment] = useState('')

  const open = offers.find(o => o.status === 'sent') || null
  const {ask,setAsk,reviewKey,reviewError,reviewNote,linkOnly,documentId}=useDocumentDialog<'send' | 'approve' | 'return' | 'cancel'>(dealId,open?.id)
  const approved = offers.find(o => o.status === 'approved') || null
  const lastReturned = !open && !approved && offers.find(o => o.status !== 'cancelled')?.status === 'returned' ? offers.find(o => o.status === 'returned')! : null
  const stale = lines.filter(l => !isCurrent(l))
  const staleOffer = open ? offerIsOutdated(open.snapshot, lines) : approved ? offerIsOutdated(approved.snapshot, lines, approved.choices) : false
  const approvedTotal = open ? selectedOfferGross(open.snapshot.items, choices, open.snapshot.tax_rate) : null
  const hasLegacy = lines.some(l => isCurrent(l) && l.locked)
  const frozen = pending || readOnly || !!open || !!approved || hasLegacy
  const fxN = num(fx)
  const active = useMemo(() => {
    const rows=lines.filter(l => isCurrent(l) && l.status !== 'rejected')
    // 工場から同じ仕様・数量の回答があれば、依頼前の空欄だけを省く。回答・費用・履歴は残す。
    const answered=new Set(rows.filter(l => l.supplier && l.unitUsd && l.unitUsd>0 && l.status!=='rejected')
      .map(l=>l.variantId+'/'+l.quantity))
    return rows.filter(l => l.supplier || l.locked || l.unitUsd!=null || l.sellJpy!=null || l.feesUsd || l.freightUsd ||
      !l.variantId || !answered.has(l.variantId+'/'+l.quantity))
  }, [lines])
  const [explainId, setExplainId] = useState<string | null>(null)
  const explainLine = active.find(l => l.quoteId === explainId)
  const at = (id: string) => draft[id] || EMPTY
  const saved = (line: OfferLine): line is OfferLine & {sellJpy:number; netJpy:number} => positiveAmount(line.sellJpy) && positiveAmount(line.netJpy) && line.status != null
  // A price can be drafted while factory details are pending. The customer
  // must not be asked to commit to a line that cannot become a formal PO.
  const priced=active.filter(saved)
  const materials=Array.from(new Set(priced.filter(l=>l.preparation?.length).map(l=>
    [products.find(p=>p.id===l.productId)?.name,l.variantName].filter(Boolean).join(' ・ ')+'　'+l.preparation!.join('、'))))
  const needsFactory=priced.some(l=>l.needsFactory)
  const needsReview=priced.some(l=>l.needsReview)
  const complete = products.length > 0 && products.every(p => active.some(l => l.productId === p.id && saved(l)))
  // 提示に使うのは保存済みの金額。現在の設定や試算で上書きしない。
  const sendable=complete&&!materials.length&&!needsFactory&&!needsReview
  const review = complete && !dirty && !editing && !lastReturned && !readOnly && !open && !approved && !hasLegacy
  const missing = products.filter(p => !active.some(l => l.productId === p.id))
  const unsold = products.filter(p => active.some(l => l.productId === p.id) &&
    !active.some(l => l.productId === p.id && (dirty ? !!num(at(l.quoteId).sell) : saved(l))))
  const issues = active.flatMap(line => {
    const problem = priceProblem(line, at(line.quoteId), fxN, defaults.tax)
    if (!problem) return []
    const name = products.find(p => p.id === line.productId)?.name
    return [{ ...problem, productId: line.productId, target: `offer-${problem.field}-${line.quoteId}`, label: [name, line.variantName, line.supplier, quantityLabel(line.quantity, line.quantityUnit)].filter(Boolean).join(' ・ ') }]
  })
  for (const product of unsold) {
    if (issues.some(issue => issue.productId === product.id)) continue
    const line = active.find(l => l.productId === product.id)
    if (!line) continue
    const field = num(at(line.quoteId).unit) ? 'sell' : 'unit'
    issues.push({ field, productId:product.id, target:`offer-${field}-${line.quoteId}`, label:product.name,
      message:'工場単価と提示単価の両方を入力してください。使わない行はすべて空欄にできます。' })
  }
  const badDays = products.find(p => days[p.id]?.trim() && !/^[1-9]\d{0,2}$/.test(days[p.id].trim()))
  const needsEdit = dirty || !complete
  const checks: TaskCheck[] = [
    {
      label: '商品ごとの見積数量', done: !!products.length && !missing.length,
      detail: !products.length ? '工程2で商品と見積数量を登録してください。' : `価格を入力できる数量がありません。${missing.map(p => p.name).join('、')}の仕様と数量を確認してください。`,
      fix: { name: '商品登録を開く', run: () => viewStep(1) },
    },
    ...(needsEdit && !!active.length ? [
      { label: '為替（1ドルあたりの円）', done: !!fxN && fxN <= 1000, detail: '0より大きく1,000以下の値を入力してください。', fix: { name: '為替を入力', target: 'offer-fx' } },
      { label: '消費税率', done: defaults.tax >= 0 && defaults.tax <= 100, detail: '設定の消費税率を0〜100%にしてください。', fix: { name: '設定を開く', href: '/settings' } },
      ...(badDays ? [{ label: '製造日数', done: false, detail: `${badDays.name}の日数は1〜999の整数で入力するか、未定なら空欄にします。`, fix: { name: '日数を直す', target: 'offer-days-' + badDays.id } }] : []),
      {
        label: '各商品に1案以上の価格', done: !issues.length && !unsold.length,
        detail: issues.length ? <>
          <span>{issues[0].label}　{issues[0].message}</span>
          {issues.length > 1 && <details><summary>他の要確認行（{issues.length - 1}）</summary>
            {issues.slice(1).map(i => <button type="button" key={i.target} onClick={() => focusTask(i.target)}>{i.label}　{i.message}</button>)}
          </details>}
        </> : null,
        fix: issues.length ? { name: '価格を確認', target: issues[0].target } : undefined,
      },
    ] : []),
    ...(dirty || complete ? [{
      label: '入力した価格の保存', done: !dirty,
      detail: '変更は未保存です。保存後に見積を送れます。', fix: { name: '保存欄に移動', target: 'offer-save' },
    }] : []),
  ]
  if(materials.length)checks.push({label:'製造仕様と図面',done:false,
    detail:<>{materials[0]}{materials.length>1&&<details><summary>ほかの仕様（{materials.length-1}件）</summary>
      {materials.slice(1).map(m=><p key={m}>{m}</p>)}</details>}</>,
    fix:{name:'商品仕様を確認',run:()=>viewStep(1)}})
  else if(needsReview)checks.push({label:'現在の仕様を顧客と確認',done:false,detail:'承認する仕様と数量を顧客と確認してください。',
    fix:{name:'顧客確認を開く',run:()=>viewStep(2)}})
  if(needsFactory)checks.push({label:'発注先と工場単価',done:false,detail:'工場ごとの回答から、発注先と単価を確認してください。',
    fix:{name:'工場回答を開く',run:()=>viewStep(3)}})
  const nextRound = Math.max(0, ...offers.map(o => o.round)) + 1

  const edit = (id: string, patch: Partial<Draft>) => { setError(null); setDraft(d => ({ ...d, [id]: { ...(d[id] || EMPTY), ...patch } })); setDirty(true) }
  // 原価率（%）を入れたら提示単価を出す。提示単価を入れたら原価率は表示側で出る。
  const setRatio = (l: OfferLine, percent: string) => {
    const p = num(percent), c = calcLine(l.quantity, draft[l.quoteId] || EMPTY, fxN, defaults.tax).costJpy
    setRatioInput({ id: l.quoteId, value: percent })
    if (!p || p > 100 || !c) {
      edit(l.quoteId, { sell: '' })
      setError(percent ? '原価率は0より大きく100以下で入力してください。' : null)
      return
    }
    setError(null)
    edit(l.quoteId, { sell: String(Math.ceil(c / (p / 100) * 100 - 1e-6) / 100) })
  }
  const run = (work: () => Promise<{ error: string | null }>, done: string) => { setAsk(null); setError(null); startTransition(async () => {
    const r = await work()
    if (r.error) { setError(r.error); return }
    setLink(null); toast(done); router.refresh()
  }) }
  const save = () => {
    if (!fxN) { setError('為替を入力してください'); return }
    if (Object.values(days).some(value=>value.trim() && !/^[1-9]\d{0,2}$/.test(value.trim()))) {
      setError('製造日数は1〜999の整数で入力してください。')
      return
    }
    for (const line of active) {
      const d = at(line.quoteId)
      if ([d.unit,d.fees,d.freight,d.sell].some(s => s.trim() && num(s) == null)) {
        setError('価格と費用には0以上の半角数字を入力してください。')
        return
      }
      if ((line.sellJpy || d.sell || d.unit || d.fees || d.freight) && (!num(d.unit) || !num(d.sell))) {
        setError('入力した行は工場単価と提示単価を両方とも0より大きい値にしてください。')
        return
      }
    }
    const filled = active.flatMap(l => {
      const d = at(l.quoteId)
      const unit = num(d.unit), sell = num(d.sell)
      if (!unit || !sell) return []
      return [{ quote_id: l.quoteId, factory_unit_price_usd: unit, fees_usd: num(d.fees) ?? 0,
        freight_usd: num(d.freight) ?? 0, selling_price_jpy: sell }]
    })
    if (!filled.length) { setError('工場単価と提示単価を入力してください'); return }
    run(async () => {
      const r = await saveOfferPrices(dealId, {
        exchangeRate: fxN, taxRate: defaults.tax,
        lines: filled,
        productionDays: Object.fromEntries(products.map(p => [p.id, num(days[p.id] || '') || null])),
      })
      if (!r.error) { setDirty(false); setEditing(false) }
      return r
    }, '価格を保存しました')
  }
  const send = () => { setAsk(null); setError(null); startTransition(async () => {
    const r = await sendPriceOffer(dealId,reviewKey)
    setLink(r.link); setError(r.error)
    if (r.sent) toast(`${r.to} 宛てのメール送信を受け付けました`)
    router.refresh()
  }) }

  const exchangeRate = <label className="flex items-center gap-2 text-[11px] text-[#84787D]">為替（円 / $）
    <input id="offer-fx" inputMode="decimal" aria-label="為替（円 / $）" value={fx} disabled={frozen} onChange={e => { setFx(e.target.value); setError(null); setDirty(true) }} className={cell + ' !w-[88px]'} />
    <span className="tabular-nums">消費税 {defaults.tax}%</span></label>
  const waiting = open?.sendStatus === 'accepted' && !open.expired && !staleOffer
  const badge = approved ? <span className={pill + ' bg-[#D7EFFF] text-[#33566F]'}>第{approved.round}回 承認済み {day(approved.decidedAt)}{approved.decidedVia === 'staff' ? '（営業が記録）' : ''}</span>
    : open ? <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>第{open.round}回 {open.expired ? '回答リンクの期限切れ' : open.sendStatus === 'accepted' ? `${day(open.sentAt)} メール送信受付` : open.sendStatus === 'unknown' ? '送信結果不明・再送保留' : 'メール受付の記録なし・共有を確認'}</span>
    : lastReturned ? <span className={pill + ' bg-[#FFD8C2] text-[#B03616]'}>第{lastReturned.round}回 差し戻し</span>
    : <span className={pill + ' border border-[#E2E1DA] bg-[#EFEFEA] text-[#351E28]'}>未提示</span>

  return (
    <section data-case-unsaved={dirty || undefined} aria-label="価格の提示" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex flex-wrap items-center gap-2 text-[15px] font-bold"><span className="sr-only">価格を決めて提示</span>{badge}</h3>
        {review ? <button type="button" className="ux-text-action" disabled={pending} onClick={() => setEditing(true)}>原価・提示価格の確認と編集</button> : !waiting && exchangeRate}
      </div>
      {lastReturned?.returnComment && <p className="ux-callout"><b>顧客の要望: </b>{lastReturned.returnComment}</p>}
      {!readOnly && !open && !approved && !hasLegacy &&
        <TaskChecklist title="お見積の送付" items={checks} ready="保存済みの数量と価格を確認し、見積を送ります。顧客は商品ごとに数量を1つ選びます。" />}
      {staleOffer && <p role="alert" className="ux-callout">{open ? '送付後に仕様・価格が変わりました。提示を取り消し、見積を送り直してください。' : '承認時の仕様・価格と一致しません。請求の前に見積の履歴を確認してください。'}</p>}
      {!readOnly && !staleOffer && approved && !invoiceIsCurrent && <div className="ux-callout">
        <p>承認された数量を確認して、請求書を発行します。</p>
        <button type="button" className="ux-text-action" onClick={() => viewStep(7)}>請求・契約を開く</button>
      </div>}
      {open && !staleOffer && !waiting && !readOnly && <div className="ux-callout">
        {open.expired ? 'リンクの期限が切れました。回答の有無を確認し、必要なら提示を取り消して再発行してください。'
          : '見積の共有状況を確認してください。'}
        別途回答を受けた場合のみ承認・差し戻しを記録します。
      </div>}
      {hasLegacy && <div className="ux-callout">
        この案件は以前の画面で価格を確定しています。
        <Link href={`/deals/${dealId}/quote-builder`} className="ux-text-action">以前の見積を確認</Link>
      </div>}
      {error && <p role="alert" className="rounded-[16px] border-[1.5px] border-[#FF5C34] bg-[#FFD8C2] p-3 text-[12.5px] text-[#B03616]">{error}</p>}
      {link && <p className="flex flex-wrap items-center gap-2 text-[12.5px]"><span className="text-[#84787D]">お見積ページ</span><a href={link} target="_blank" rel="noreferrer" className="break-all underline">{link}</a>
        <button type="button" className={ghost} onClick={() => copyLink(link, toast)}>コピー</button></p>}

      {review ? <div className="offer-review" role="group" aria-label="提示する見積の金額">
        {products.map(p => <section key={p.id}>
          <h4>{p.name}</h4>
          {byUnit(active.filter(l => l.productId === p.id).filter(saved)).map(({unit, rows}) => (
          <ul key={unit} aria-label={p.name + ' ・ ' + unit}>{rows.sort((a,b) => a.quantity - b.quantity).map(l =>
            <li key={l.quoteId}>
              <span>{quantityLabel(l.quantity, unit)}
                {(l.variantName || l.supplier) &&
                  <small className="offer-supplier">{[l.variantName, l.supplier].filter(Boolean).join(' ・ ')}</small>}
                {l.terms && <small className="offer-supplier">{l.terms}</small>}
              </span>
              <span>単価 {yen(l.sellJpy)}（税別）/ {unit}</span>
              <strong>{l.taxJpy == null ? '税込額未登録' : `税込 ${yen(l.taxJpy)}`}</strong>
            </li>)}
          </ul>))}
        </section>)}
        <p>顧客は商品ごとに数量を1つ選びます。</p>
      </div> : <WorkDetails title="原価・為替と現在の価格表" fold={waiting}>
        {waiting && exchangeRate}
        {extras.length > 0 && (
          <details className="rounded-[16px] border border-[#E2E1DA] bg-[#FBFAF6] p-3 text-[12.5px]">
            <summary className="min-h-[32px] cursor-pointer font-bold">工場の費用・送料・日数（過去の回答を含む）</summary>
            <ul className="mt-2 space-y-2">{extras.map((x, i) => (
              <li key={i} className="tabular-nums"><span className="font-bold">{x.factory}</span>
                {[...x.fees, ...x.shipping.map(s => ({ label: `送料 ${s.label}`, usd: s.usd }))].map(f => <span key={f.label} className="ml-3 inline-block">{f.label} ${f.usd}</span>)}
                {x.leadDays.map(l => <span key={l.label} className="ml-3 inline-block text-[#84787D]">{l.label} {l.text}</span>)}
              </li>))}</ul>
          </details>
        )}

        {!!active.length && <p className="price-note">
          <b>工場単価は表示単位あたり、諸費用と送料は行全体の米ドル額です。</b> 税別の提示単価を円で入力するか、原価率から逆算します。
          {(open || approved || hasLegacy) && ' 表は現在の条件での試算です。提示時の金額は履歴・帳票をご覧ください。'}
        </p>}
        {readOnly && products.length === 0 && <p className="text-[13px] text-[#84787D]">商品はまだありません</p>}
        {products.map(p => {
          const groups = byUnit(active.filter(l => l.productId === p.id).sort((a, b) => a.quantity - b.quantity))
          return (
            <div key={p.id} className="rounded-[16px] border border-[#E2E1DA] bg-white">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E1DA] px-4 py-2">
                <p className="min-w-0 break-words text-[13px] font-bold">{p.name}</p>
                <label className="flex items-center gap-2 text-[11px] text-[#84787D]">製造日数
                  <input id={`offer-days-${p.id}`} inputMode="numeric" aria-label={`${p.name} の製造日数`} value={days[p.id] || ''} disabled={frozen} onChange={e => { setError(null); setDays(d => ({ ...d, [p.id]: e.target.value.replace(/\D/g, '').slice(0, 3) })); setDirty(true) }} className={cell + ' !w-[64px] !min-w-0'} />日</label>
              </div>
              {groups.map(({unit, rows}) => <div key={unit} className="overflow-x-auto" tabIndex={0} role="region" aria-label={p.name + ' ・ ' + unit + 'の価格入力'}>
                <table aria-label={p.name + 'の価格表' + (groups.length > 1 ? '（' + unit + '）' : '')} className="price-input w-full min-w-[820px] text-[12.5px] tabular-nums">
                  <thead><tr className="bg-[#FBFAF6] text-[11px] text-[#84787D]">
                    {['数量', '工場単価|$/' + unit, '諸費用|$/行', '送料|$/行', '原価|円/' + unit, '原価率|%', '提示単価|円/' + unit + '・税別', '総額（円）|税別（税込）', '想定利益|円/行'].map((h, i) => <th key={h} className={`whitespace-nowrap px-2 py-2 font-normal ${i === 0 ? 'pl-4 text-left' : 'text-right'} ${i === 8 ? 'pr-4' : ''}`}>{h.split('|')[0]}<span className="block">{h.split('|')[1]}</span></th>)}
                  </tr></thead>
                  <tbody>
                    {rows.map((l, i) => {
                      const d = draft[l.quoteId] || EMPTY, c = calcLine(l.quantity, d, fxN, defaults.tax), below = c.ratio != null && c.ratio > 1
                      const multiple=rows.some(r=>r.quantity===l.quantity && r.quoteId!==l.quoteId)
                      const caption=[l.variantName,l.supplier].filter(Boolean).join(' ・ ')
                      const label = `${p.name} ${quantityLabel(l.quantity, unit)}` + (multiple && caption ? ' '+caption : '')
                      return (
                        <tr key={l.quoteId} className={`border-t border-[#E2E1DA] ${approved?.choices?.includes(l.quoteId) ? 'bg-[#D7EFFF]' : i % 2 ? 'bg-[#FBFAF6]' : 'bg-white'}`}>
                          <th scope="row" className="whitespace-nowrap py-2 pl-4 pr-2 text-left font-bold">{quantityLabel(l.quantity, unit)}{approved?.choices?.includes(l.quoteId) && <span className="ml-2 text-[11px] text-[#33566F]">承認</span>}
                            {caption && <small className="offer-supplier">{caption}</small>}
                {l.terms && <small className="offer-supplier">{l.terms}</small>}
                            <button type="button" className="price-how" aria-label={label + ' の計算根拠'} onClick={() => setExplainId(l.quoteId)}>計算根拠</button>
                          </th>
                          <td data-label={'工場単価 $/' + unit} className="px-1 py-1"><input inputMode="decimal" aria-label={`${label} 工場単価`} id={`offer-unit-${l.quoteId}`} value={d.unit} disabled={frozen} onChange={e => edit(l.quoteId, { unit: e.target.value })} className={cell} /></td>
                          <td data-label="諸費用 $/行" className="px-1 py-1"><input inputMode="decimal" aria-label={`${label} 諸費用`} id={`offer-fees-${l.quoteId}`} value={d.fees} placeholder="0" disabled={frozen} onChange={e => edit(l.quoteId, { fees: e.target.value })} className={cell} /></td>
                          <td data-label="送料 $/行" className="px-1 py-1"><input inputMode="decimal" aria-label={`${label} 送料`} id={`offer-freight-${l.quoteId}`} value={d.freight} placeholder="0" disabled={frozen} onChange={e => edit(l.quoteId, { freight: e.target.value })} className={cell} /></td>
                          <td data-label={'原価 円/' + unit} className="whitespace-nowrap px-2 py-2 text-right">{c.costJpy != null ? yen(Math.round(c.costJpy * 100) / 100) : '—'}</td>
                          <td data-label="原価率 %" className="px-1 py-1"><input type="number" min={0.01} max={100} step="any" aria-label={`${label} 原価率`} onBlur={() => setRatioInput(null)} disabled={frozen || c.costJpy == null}
                            value={ratioInput?.id === l.quoteId ? ratioInput.value : c.ratio != null ? String(Math.round(c.ratio * 1000) / 10) : ''} placeholder={defaults.ratio ? String(Math.round(defaults.ratio * 100)) : ''} onChange={e => setRatio(l, e.target.value)} className={cell + (below ? ' !border-[#FF5C34]' : '')} /></td>
                          <td data-label={'提示単価 円/' + unit + '・税別'} className="px-1 py-1"><input inputMode="decimal" aria-label={`${label} 提示単価`} id={`offer-sell-${l.quoteId}`} value={d.sell} disabled={frozen} onChange={e => edit(l.quoteId, { sell: e.target.value })} className={cell + ' font-bold' + (below ? ' !border-[#FF5C34]' : '')} /></td>
                          <td data-label="総額 円・税別（税込）" className="whitespace-nowrap px-2 py-2 text-right">{c.net != null ? <>{yen(c.net)}<span className="ml-1 text-[11px] text-[#84787D]">（{yen(c.taxIn!)}）</span></> : '—'}</td>
                          <td data-label="想定利益 円/行" className={`whitespace-nowrap py-2 pl-2 pr-4 text-right font-bold ${below ? 'text-[#B03616]' : ''}`}>{c.profit != null ? yen(c.profit) : '—'}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>)}
            </div>
          )
        })}
      </WorkDetails>}

      {!readOnly && !approved && !hasLegacy && (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {open ? <WorkDetails title="電話などでの回答を記録・提示を取り消す" fold={waiting}>
            <div className="ux-actions">
              <button type="button" disabled={pending} className={danger} onClick={() => setAsk('cancel')}>提示を取り消す</button>
              <button type="button" disabled={pending} className={ghost} onClick={() => { setComment(''); setAsk('return') }}>差し戻しとして記録</button>
              <button type="button" disabled={pending || staleOffer || (open.expired && !!open.snapshot.revision)} className={ghost} onClick={() => { setChoices(Object.fromEntries(open.snapshot.items.filter(i => i.options.length === 1).map(i => [i.product_id, i.options[0].quote_id]))); setAsk('approve') }}>承認として記録</button>
            </div>
          </WorkDetails> : <>
            {!review && <button type="button" id="offer-save" disabled={pending || !dirty} className={dirty ? dark : ghost} onClick={save}>価格を保存する</button>}
            <button type="button" disabled={pending || dirty || !sendable} className={dirty || !sendable ? ghost : main} onClick={() => setAsk('send',{
                kind:'offer',latestId:offers[0]?.id??null,
                lines:priced.map(l=>({id:l.quoteId,quantity:l.quantity,unit:l.sellJpy,net:l.netJpy}))
              })}>第{nextRound}回お見積を送る</button>
          </>}
        </div>
      )}

      {!!stale.length && <details className="rounded-[16px] border border-[#E2E1DA] bg-white p-3 text-[12.5px]">
        <summary className="cursor-pointer min-h-11">以前の仕様・数量条件外の見積（{stale.length}件）</summary>
        {stale.map(l => <p key={l.quoteId} className="[overflow-wrap:anywhere] tabular-nums">
          {[products.find(p => p.id === l.productId)?.name, l.variantName, l.supplier, quantityLabel(l.quantity, l.quantityUnit)].filter(Boolean).join(' ・ ')}
          {'　'}単価 {yen(l.sellJpy)} ・ 税込 {yen(l.taxJpy)}
        </p>)}
      </details>}
      {offers.length > 0 && <WorkDetails title="見積の履歴・送付時の金額" fold={waiting}>
        <div className="rounded-[16px] border border-[#E2E1DA] bg-white">
          <h4 className="border-b border-[#E2E1DA] px-4 py-2 text-[12.5px] font-bold">お見積の履歴 <span className="font-normal text-[#84787D] tabular-nums">{offers.length}回</span></h4>
          <ul aria-label="お見積の履歴">
            {offers.map(o => (
              <li key={o.id} className="border-b border-[#E2E1DA] last:border-b-0">
                <details>
                  <summary className="flex min-h-[44px] cursor-pointer flex-wrap items-center gap-2 px-4 py-2 text-[12.5px] tabular-nums">
                    <span className="font-bold">第{o.round}回</span><span className="text-[#84787D]">{day(o.createdAt)}</span>
                    <span className={pill + (o.status === 'approved' ? ' bg-[#D7EFFF] text-[#33566F]' : o.status === 'cancelled' ? ' bg-[#AEB8A0] text-[#4C5544]' : ' bg-[#FFD8C2] text-[#B03616]')}>{o.status === 'approved' ? '承認' : o.status === 'returned' ? '差し戻し' : o.status === 'cancelled' ? '取り消し' : o.expired ? '期限切れ' : o.sendStatus === 'accepted' ? '返事待ち' : '送付を確認'}</span>
                    {o.contactName && <span className="text-[#84787D]">{o.contactName}</span>}
                  </summary>
                  <div className="px-4 pb-3 text-[12.5px]">
                    {o.returnComment && <p className="mb-2 break-words"><span className="text-[#84787D]">要望: </span>{o.returnComment}</p>}
                    {o.snapshot.items.map(i => (
                      <div key={i.product_id} className="mb-2"><p className="font-bold break-words">{i.name}{i.production_days ? <span className="ml-2 font-normal text-[#84787D]">製造 約{i.production_days}日</span> : null}</p>
                        {i.options.map(x => <p key={x.quote_id} className={`tabular-nums ${o.choices?.includes(x.quote_id) ? 'font-bold text-[#33566F]' : ''}`}>{optionLine(x)}{o.choices?.includes(x.quote_id) ? ' ・ 承認' : ''}</p>)}
                      </div>
                    ))}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </div>
      </WorkDetails>}

      {explainLine && <PriceExplanation line={explainLine} name={products.find(p => p.id === explainLine.productId)?.name || '商品'}
        value={at(explainLine.quoteId)} fx={fxN} tax={defaults.tax} close={() => setExplainId(null)} locked={!!open || !!approved || hasLegacy} />}
      {ask && (
        <WorkDialog title={{ send: 'お見積を送る', approve: '承認として記録', return: '差し戻しとして記録', cancel: '提示を取り消す' }[ask]}
          closeLabel="確認画面を閉じる" close={() => setAsk(null)}>
          <div className="ux-prompt">
            <p className="text-[15px] font-bold">{{ send: `第${nextRound}回お見積を送りますか？`, approve: '顧客の承認が取れましたか？', return: '顧客から変更の要望がありましたか？', cancel: '提示を取り消しますか？' }[ask]}</p>
            {ask === 'send' && reviewKey && !linkOnly && <p className="mt-1 text-[12.5px] text-[#84787D]">お見積書PDFとページのリンクを送ります。</p>}
            {ask === 'cancel' && <p className="mt-1 text-[12.5px] text-[#84787D]">送ったリンクは使えなくなります。</p>}
            {ask === 'approve' && open && open.snapshot.items.map(i => (
              <fieldset key={i.product_id} className="mt-3 min-w-0 [overflow-wrap:anywhere]"><legend className="text-[12.5px] font-bold break-words">{i.name}</legend>
                {i.options.map(x => <label key={x.quote_id} className="flex min-h-[44px] cursor-pointer items-center gap-2 text-[12.5px] tabular-nums">
                  <input type="radio" name={`choice-${i.product_id}`} checked={choices[i.product_id] === x.quote_id} onChange={() => setChoices(c => ({ ...c, [i.product_id]: x.quote_id }))} className="accent-[#351E28]" />
                  {optionLine(x)}</label>)}
              </fieldset>))}
            {ask === 'approve' && open && <p aria-live="polite">{approvedTotal == null ? '各商品の仕様・数量と金額を確認してください。' : '合計（税込） ' + yen(approvedTotal)}</p>}
            {ask === 'return' && <label className="mt-3 block text-[11px] text-[#84787D]">要望の内容
              <textarea value={comment} onChange={e => setComment(e.target.value)} rows={3} maxLength={2000} className="mt-1 w-full rounded-[12px] border border-transparent bg-[#EFEFEA] p-3 text-[14px] text-[#351E28] outline-none focus:border-[#351E28]" /></label>}
            {reviewNote && <p role="status" className="ux-callout [overflow-wrap:anywhere]">{reviewNote}</p>}
            {reviewError && <p role="alert" className="ux-callout">{reviewError}</p>}
            <div className="ux-actions">
              <button type="button" className={ghost} onClick={() => setAsk(null)}>やめる</button>
              {ask === 'send' && <button type="button" className={dark} disabled={!reviewKey} onClick={send}>{linkOnly?'リンクを発行する':'送る'}</button>}
              {ask === 'approve' && <button type="button" className={dark} disabled={!open || staleOffer || approvedTotal == null} onClick={() => run(() => recordOfferDecision(dealId, documentId, 'approve', choices), '承認として記録しました')}>記録する</button>}
              {ask === 'return' && <button type="button" className={dark} disabled={!comment.trim()} onClick={() => run(() => recordOfferDecision(dealId, documentId, 'return', {}, comment), '差し戻しとして記録しました')}>記録する</button>}
              {ask === 'cancel' && <button type="button" className={danger} onClick={() => run(() => recordOfferDecision(dealId, documentId, 'cancel'), '提示を取り消しました')}>取り消す</button>}
            </div>
          </div>
        </WorkDialog>
      )}
    </section>
  )
}
