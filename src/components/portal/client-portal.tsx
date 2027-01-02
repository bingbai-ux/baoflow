'use client'
import Link from 'next/link'

// Sprint 12: クライアントポータル。
// 自社の在庫をリアルタイム閲覧 / 発注 (出荷依頼) / 出荷依頼履歴 / 入庫予定 / 発送履歴。

import { useEffect, useMemo, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { SectionNavigation, useSectionNavigation } from '@/components/ui/section-navigation'
import { createShipmentRequest } from '@/lib/actions/shipment-requests'
import { REQUEST_STATUS_LABEL, REQUEST_STATUS_BADGE } from '@/lib/utils/shipment-status'
import type { OutboundHistoryRow } from '@/lib/actions/inventory'
import type { CustomerInbound, CustomerRequest, CustomerStock } from '@/lib/portal/customer-workspace'
import type { PortalDeal } from '@/lib/actions/portal-data'
import type { HandoffSummary } from '@/lib/handoffs/types'
import { CustomerDates } from '@/components/handoffs/handoff-panel'
import { ShippingHistory } from '@/components/inventory/shipping-history'
import { formatDate } from '@/lib/utils/format'
import {SearchField,matchesSearch} from '@/components/ui/search-field'
import {useUi} from '@/components/ui/ui-store'
import type { SimpleStatus } from '@/lib/types'
import { PROCESS_STAGES } from '@/lib/process/stages'
import { customerRank, customerMilestone, needsShipmentReview } from '@/lib/portal/customer-progress'
import type { CustomerShipment } from '@/lib/portal/customer-shipping'

interface Props {
  actorId:string
  companyId:string
  clientName: string
  items: CustomerStock[]
  requests: CustomerRequest[]
  inbound: CustomerInbound[]
  outbound: OutboundHistoryRow[]
  deals: PortalDeal[]
  dates: { rows: Record<string,HandoffSummary>; error: string | null }
  today: string
  asOf:number
}

type Tab = 'stock' | 'order' | 'history' | 'shipping' | 'deals'

const inputCls =
  'bg-[#EFEFEA] rounded-[12px] px-3 py-2 text-[13px] font-body text-[#351E28] border border-transparent outline-none focus:border-[#B03616] w-full'

export function ClientPortal({ actorId, companyId, clientName, items, requests, inbound, outbound, deals, dates, today, asOf }: Props) {
  const {toast}=useUi()
  const [startOrder, setStartOrder] = useState<string | null>(null)
  const offers=deals.filter(d=>dates.rows[d.id]?.proposedOn)
  const quotations=deals.filter(d=>d.document?.stage==='reply')
  const answers=deals.filter(d=>dates.rows[d.id]?.proposedOn||d.document?.stage==='reply').length
  const reviews=deals.filter(needsShipmentReview)
  const shipmentCount=reviews.filter(d=>!dates.rows[d.id]?.proposedOn&&d.document?.stage!=='reply').length
  const shipmentFirst=!dates.error&&!offers.length&&!!reviews.length
  const quoteFirst=!dates.error&&!offers.length&&!shipmentFirst&&!!quotations.length
  const caseFirst=!dates.error&&!offers.length&&(shipmentFirst||quoteFirst||(!items.length&&deals.some(d=>d.jobs?.length)))
  const [tab, setTab] = useSectionNavigation<Tab>(['stock', 'order', 'history', 'shipping', 'deals'],caseFirst?'deals':'stock')
  const awaiting=offers.length
  const offer=awaiting===1&&!dates.error?offers[0]:null
  const stockHint=dates.error?'日程を読み込めない案件があります。':offer?
    `「${offer.deal_name||offer.deal_code}」に納品日の提案が届いています。ご回答をお願いします。`:
    awaiting?'回答待ちの納品日があります。案件ごとに内容をご確認ください。':
    shipmentFirst?'校正や検収について、お客様の確認が必要です。':
    quoteFirst?quotations.length===1?'「'+(quotations[0].deal_name||quotations[0].deal_code)+'」の見積が届いています。':
      '回答待ちの見積が'+quotations.length+'件あります。':
    !items.length&&deals.length?'案件の進み具合と到着見込みをご確認いただけます。':'倉庫にお預かりしている商品です。'
  const jump=useRef<string|null>(null)
  useEffect(()=>{
    if(!jump.current||tab!=='deals')return
    const item=document.getElementById(jump.current)
    jump.current=null
    if(item instanceof HTMLDetailsElement){
      item.open=true
      item.querySelector('summary')?.focus({preventScroll:true})
      item.scrollIntoView({block:'center'})
    }else item?.focus()
  },[tab])
  // The active case takes priority. Keep the full dispatch menu on Stock and
  // when opened by a saved URL. Do not invite an order for an empty stockroom.
  const noStock=tab==='deals' && !items.length && !inbound.length
  const TABS: Array<{ id: Tab; label: string }> = [
    { id: 'deals', label: `案件の進捗 (${deals.length})` + (shipmentCount ? ` ・ 要確認 ${shipmentCount+answers}件` : answers ? ` ・ 要回答 ${answers}件` : '') },
    { id: 'stock', label: noStock?'在庫 ・ 出荷':`在庫 (${items.length})` },
    { id: 'order', label: '出荷を依頼' },
    { id: 'history', label: `出荷依頼履歴 (${requests.length})` },
    { id: 'shipping', label: `発送履歴 (${outbound.length})` },
  ]
  const visibleTabs=tab==='deals'?TABS.filter(({id})=>{
    if(id==='history')return requests.length>0
    if(id==='shipping')return outbound.length>0
    return id!=='order'||items.length>0
  }):TABS

  return (
    <div className="space-y-4">
      <div>
        <h1 className="font-display text-[20px] font-bold">{clientName} さま</h1>
        <p className="text-[13px] text-[var(--muted)] mt-1 [overflow-wrap:anywhere]">
          {tab === 'order' ? '商品ごとの出荷数とお届け先を入力してください。' : tab === 'stock' ? stockHint : tab === 'deals' ? (awaiting?'提案に合意するか、再調整を依頼してください。':reviews.length?'確認が必要な商品・便を先に表示しています。':answers?'見積を開いて金額と条件をご確認ください。':'納品日の履歴と到着見込みを案件ごとに確認できます。')
            : tab === 'history' ? '依頼ごとの承認と出荷の状況を確認できます。' : '発送済みの便を選び、数量と追跡番号を確認します。'}
          {tab === 'stock' && inbound.length > 0 && (
            <span className="inline-block ml-2 rounded-full bg-[#D7EFFF] text-[#33566F] text-[10.5px] font-bold px-2 py-[2px]">
              入庫予定 {inbound.length}件 輸送中
            </span>
          )}
        </p>
      </div>

      {tab==='stock'&&quoteFirst&&<Link className="work-primary" prefetch={false}
        href={quotations.length===1?'/portal/documents/'+quotations[0].document!.id:'/portal/documents'}>
        {quotations.length===1?'見積を確認して回答':'回答待ちの見積を確認'} →</Link>}
      {tab==='stock'&&!quoteFirst&&(shipmentFirst||awaiting>0||dates.error||(!items.length&&deals.length>0))&&
        <button type="button" className="work-primary" onClick={()=>{
          jump.current=dates.error?'retry-customer-dates':awaiting===1?'delivery-'+offers[0].id:'customer-deals'
          setTab('deals')
        }}>
          {dates.error?'案件を開いて日程を再確認':awaiting?
            `納品日の提案を確認する（${awaiting}件）`:shipmentFirst?'確認が必要な案件を開く':'案件の進捗を確認する'}
        </button>}
      <SectionNavigation label="お客様の表示" items={visibleTabs} value={tab} onChange={setTab} />

      {tab === 'stock' && <StockTab today={today} items={items} inbound={inbound} request={id => {setStartOrder(id);setTab('order')}} />}
      <div hidden={tab !== 'order'}>
        <OrderTab actorId={actorId} companyId={companyId} requests={requests} items={items} focus={tab === 'order' ? startOrder : null}
          onDone={() => {setStartOrder(null);setTab('history');toast('出荷依頼を保存しました。営業の承認をお待ちください。')}} />
      </div>
      {tab === 'history' && <HistoryTab requests={requests} />}
      {tab === 'shipping' && <ShippingHistory txs={outbound} />}
      {tab === 'deals' && <DealsTab asOf={asOf} deals={deals} dates={dates} inbound={inbound} today={today} />}
      <details className="partner-extras"><summary>保管料・サンプルの請求書</summary>
        <Link href="/portal/invoices">保管料請求書を確認</Link>
        <Link href="/portal/samples">サンプル請求を確認</Link>
      </details>
    </div>
  )
}

function customerDocumentTask(d:PortalDeal){
  const doc=d.document
  if(!doc)return null
  if(doc.stage!=='reply'&&!['quoting','quote_confirmed'].includes(d.simple_status))return null
  const [hint,label]={
    reply:['お客様の回答待ちです。金額と支払条件をご確認ください。','見積を確認して回答'],
    pending:['運営が入金申告を確認中です。同じ振込を再申告する必要はありません。','申告状況を見る'],
    invoice:['請求書が届いています。入金を申告する前に履歴をご確認ください。','請求と申告履歴を確認'],
    revision:['修正依頼を受け付けました。運営の回答をお待ちください。','修正依頼を確認'],
    hold:['価格や条件を再確認中です。運営からのご案内をお待ちください。','共有された版を見る'],
    approved:['見積への承認を受け付けました。運営からのご案内をお待ちください。','回答状況を見る'],
    settled:['運営が全額の着金を確認しました。','入金状況を見る'],
  }[doc.stage]
  return {hint,label,href:'/portal/documents/'+doc.id,reply:doc.stage==='reply'}
}

// 顧客に公開済みの状況だけを使う。希望納期・倉庫到着予定から顧客への配達日は推定しない。
const clientSteps: Record<SimpleStatus,{hint:string; href:string; label:string}> = {
  quoting:{hint:'仕様や数量の確認依頼が届いたら、専用リンクからご回答ください。',href:'/portal/documents',label:'見積を確認'},
  quote_confirmed:{hint:'請求のご案内が届いたら、明細とお支払い条件をご確認ください。',href:'/portal/documents',label:'請求を確認'},
  paid:{hint:'入稿のご案内に沿って、印刷データをご用意ください。',href:'/portal/messages',label:'入稿について連絡'},
  data_confirmed:{hint:'製作に進む前に、変更があれば運営にお知らせください。',href:'/portal/messages',label:'運営に連絡'},
  in_production:{hint:'製作状況や日程は運営にお問い合わせください。',href:'/portal/messages',label:'日程を確認する'},
  shipped:{hint:'配送中の便をご確認ください。商品が届いたら受領をお知らせください。',href:'/portal/shipments',label:'配送・受領を確認'},
  delivered:{hint:'納品内容についてのお問い合わせや、再注文のご相談ができます。',href:'/portal/messages',label:'運営に連絡'},
}
function WarehouseDate({date,today}:{date:string;today:string}) {
  return <span>{date < today ? '倉庫到着予定を経過' : '倉庫到着予定'} <time dateTime={date}>{formatDate(date)}</time></span>
}

function ShipmentAction({job,primary=false}:{job:CustomerShipment;primary?:boolean}){
  return <div className="journey-next">
    <div className="flex-1 min-w-44"><h3 className="font-semibold">{job.product}</h3><p>{job.hint}</p></div>
    <Link href={job.href} prefetch={false} className={primary?'work-primary':undefined}>{job.label} →</Link>
  </div>
}

function DealsTab({ deals, dates, inbound, today, asOf }: Pick<Props,'deals'|'dates'|'inbound'|'today'|'asOf'>) {
  const router = useRouter()
  const [refreshing,refresh] = useTransition()
  const [search,searchFor] = useState('')
  const [urgent,onlyUrgent] = useState(false)
  if (!deals.length) return <p className="client-journey">表示できる案件はありません。<Link href="/portal/messages">運営に連絡する</Link></p>
  const shipments = new Map<string,CustomerInbound[]>()
  for (const item of inbound) {
    if (!item.deal_id) continue
    const list=shipments.get(item.deal_id) || []
    list.push(item)
    shipments.set(item.deal_id,list)
  }
  const rank=(d:PortalDeal)=>customerRank(d,!!dates.rows[d.id]?.proposedOn)
  const ordered=[...deals].sort((a,b)=>rank(a)-rank(b))
  const needsReview=(d:PortalDeal)=>needsShipmentReview(d)||!!dates.rows[d.id]?.proposedOn||d.document?.stage==='reply'
  const queueSize=ordered.filter(needsReview).length
  const match=(d:PortalDeal)=>matchesSearch(search,[
    d.deal_name,d.deal_code,...(d.jobs??[]).map(j=>j.product),
    ...(shipments.get(d.id)??[]).map(s=>s.shipment_no),
  ])
  const visible=new Set(ordered.filter(d=>(!urgent||needsReview(d))&&match(d)).map(d=>d.id))
  return <>
    {dates.error && <div role="alert">一部の日程を取得できませんでした。
      <button id="retry-customer-dates" className="min-h-11 underline" type="button" disabled={refreshing} onClick={()=>refresh(()=>router.refresh())}>
        {refreshing ? '読み込み中…' : '日程を再取得'}
      </button>
    </div>}
    {(deals.length>6||search||urgent)&&<section aria-label="案件の絞り込み">
      <SearchField label="案件名・番号・商品・便で検索" value={search} onChange={searchFor} count={visible.size}/>
      {(queueSize>0||urgent)&&<button type="button" className="min-h-11 rounded-input border border-[var(--line)] px-3 text-[13px] font-semibold text-[var(--accent)] aria-pressed:bg-[var(--tint)]"
        aria-pressed={urgent} aria-controls="customer-deals" onClick={()=>onlyUrgent(!urgent)}>
        {urgent?'すべての案件に戻る':'要確認の案件だけ表示（'+queueSize+'件）'}
      </button>}
      {!visible.size&&<p>該当する案件はありません。
        <button className="min-h-11 underline" onClick={()=>{onlyUrgent(false);searchFor('')}}>絞り込みを解除</button>
      </p>}
    </section>}
    <ul id="customer-deals" tabIndex={-1} className="space-y-3" aria-label="案件の進捗">
    {ordered.map(d => {
      const status = d.simple_status as SimpleStatus
      const {step,label}=customerMilestone(d)
      const proposed=!!dates.rows[d.id]?.proposedOn
      const task=customerDocumentTask(d)
      const [job,...more]=d.jobs??[]
      const review=needsShipmentReview(d)
      const next=task??(Object.hasOwn(clientSteps,status)?clientSteps[status]:null)
      const pending = shipments.get(d.id) || []
      const agreement = dates.rows[d.id]?.agreedOn
      return <li className="client-journey" key={d.id} hidden={!visible.has(d.id)}>
        <div><small>{d.deal_code}</small><h2>{d.deal_name || '案件名未設定'}</h2>
          <b>{step?step+' / '+PROCESS_STAGES.length+'　'+label:label}</b></div>
        {step&&<div role="img" aria-label={`お客様向けの進捗 ${step} / ${PROCESS_STAGES.length} ${label}`}>
          {PROCESS_STAGES.map(s=><span key={s.n} data-stage={s.n===step?'now':s.n<step?'past':'future'} />)}
        </div>}
        {agreement
          ? <div><span>合意済みの納品日　<time dateTime={agreement}>{formatDate(agreement)}</time></span></div>
          : <div><span>希望納期　{d.desired_delivery_date ? <time dateTime={d.desired_delivery_date}>{formatDate(d.desired_delivery_date)}</time> : '未設定'}</span></div>}
        {review&&job&&<ShipmentAction job={job} primary/>}
        {task?.reply&&!proposed&&!review&&<div className="journey-next">
          <p>{task.hint}</p>
          <Link href={task.href} prefetch={false} className="work-primary">{task.label} →</Link>
        </div>}
        <CustomerDates asOf={asOf} dealId={d.id} initial={dates.rows[d.id]} />
        {pending.length > 0 && <details>
          <summary>倉庫への入庫予定 {pending.length}件</summary>
          <p>倉庫に届く便の予定です。ご指定先へのお届け日は別途ご確認ください。</p>
          {pending.map(s=><div key={s.id}><span>{s.shipment_no}</span>{s.eta_date ? <WarehouseDate date={s.eta_date} today={today}/> : <span>倉庫到着予定は未設定</span>}</div>)}
        </details>}
        {job&&!review&&<ShipmentAction job={job}/>}
        {!!more.length&&<details>
          <summary>ほかの商品・便 {more.length}件{more.some(j=>j.priority!=='information')?' ・ 要確認あり':''}</summary>
          {more.map(j=><ShipmentAction key={j.href} job={j}/>)}
        </details>}
        {(task?.reply?(proposed||review):!job&&(!proposed||status==='shipped'||status==='delivered'))&&
          <div className="journey-next"><p>{next?.hint || '最新の状況を運営にご確認ください。'}</p>
            <Link href={next?.href || '/portal/messages'} prefetch={false}>{next?.label || '運営に連絡'} →</Link>
          </div>}
        {task?.reply&&!job&&status==='shipped'&&<Link className="inline-flex min-h-11 items-center underline" href={clientSteps.shipped.href} prefetch={false}>
          {clientSteps.shipped.label} →
        </Link>}
      </li>
    })}
  </ul></>
}

function available(item:CustomerStock) {
  return Math.max(0,item.quantity_on_hand-item.reserved_quantity)
}

function StockTab({ items, inbound, request, today }: { today:string; items: CustomerStock[]; inbound: CustomerInbound[]; request: (id:string) => void }) {
  const [search,setSearch]=useState('')
  const visible=items.filter(i=>matchesSearch(search,[i.item_name,i.item_code,i.warehouse_name,i.location_note]))
  return (
    <div className="space-y-3">
      {items.length>0&&<SearchField label="商品・品番・保管場所で検索" value={search} onChange={setSearch} count={visible.length}/>}
      {items.length>0&&visible.length===0&&<p className="text-[12px]">一致する在庫がありません。検索を解除してください。</p>}
      {items.length === 0 ? (
        <p className="text-[12.5px] text-[#84787D] bg-white rounded-[16px] border border-[#E2E1DA] px-4 py-6">
          お預かり中の在庫はまだありません。
        </p>
      ) : (
        <ul aria-label="お預かり中の在庫" className="kept-stock">
          {visible.map(i => (
            <li key={i.id}>
              <div>
                {i.thumbnail_url && (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={i.thumbnail_url} alt="" width="42" height="42" />
                )}
                <div><strong>{i.item_name}</strong>
                  <small>{[i.item_code,i.warehouse_name,i.location_note].filter(Boolean).join(' ・ ')}</small>
                </div>
              </div>
              <div className="stock-units"><strong>{i.quantity_on_hand.toLocaleString('ja-JP')}</strong> {i.unit}
                {i.reserved_quantity > 0 && <small>うち確保済み {i.reserved_quantity.toLocaleString('ja-JP')} {i.unit} ・ 依頼可能 {available(i).toLocaleString('ja-JP')} {i.unit}</small>}
                {i.cartons_verified === true && i.cartons_on_hand != null && <small>{i.cartons_on_hand.toLocaleString('ja-JP')} 箱</small>}
              </div>
              {available(i) > 0
                ? <button type="button" onClick={() => request(i.id)} aria-label={i.item_name + ' の出荷を依頼'}>出荷依頼 →</button>
                : <span>{i.reserved_quantity > 0 ? '確保済み' : '在庫なし'}</span>}
            </li>
          ))}
        </ul>
      )}

      {inbound.length > 0 && (
        <div className="bg-white rounded-[16px] border border-[#E2E1DA] p-4">
          <p className="text-[12px] font-bold text-[#351E28] mb-2">入庫予定(輸送中)</p>
          <ul className="space-y-1.5">
            {inbound.map((s) => (
              <li key={s.id} className="text-[11.5px] flex items-center gap-2 flex-wrap">
                <span className="fc-num text-[#84787D]">{s.shipment_no}</span>
                <span>{s.lines.map((l) => `${l.item_name} ×${l.expected_quantity.toLocaleString()} ${l.quantity_unit || "単位未確認"}`).join(' / ')}</span>
                {s.eta_date && <WarehouseDate date={s.eta_date} today={today} />}
                {s.tracking_number && (
                  <a
                    href={`https://t.17track.net/ja#nums=${encodeURIComponent(s.tracking_number)}`}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded-full bg-[#D7EFFF] text-[#33566F] text-[10px] font-bold px-2 py-[2px] no-underline"
                  >
                    追跡 →
                  </a>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

function OrderTab({ items, requests, actorId, companyId, focus, onDone }: Pick<Props,'items'|'requests'|'actorId'|'companyId'> & { focus: string | null; onDone: () => void }) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const inFlight = useRef(false)
  const receiptKey = 'bao:shipment:'+actorId+':'+companyId
  const [qty, setQty] = useState<Record<string, string>>({})
  const [destName, setDestName] = useState('')
  const [destAddr, setDestAddr] = useState('')
  const [desired, setDesired] = useState('')
  const [note, setNote] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)

  useEffect(() => {
    if (focus) document.getElementById('order-' + focus)?.focus()
  }, [focus])

  const selected = useMemo(
    () =>
      items
        .map((i) => ({ item: i, q: Number(qty[i.id] || 0) }))
        .filter((x) => x.q > 0),
    [items, qty]
  )

  const errors = items.flatMap(item => {
    const value = qty[item.id]
    if (!value) return []
    const reason = !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))
      ? '出荷数は0以上の整数で入力してください。'
      : Number(value) > item.quantity_on_hand ? '現在庫を超えています。'
      : Number(value) > available(item) ? '確保済み分を除いた依頼可能数を超えています。' : null
    return reason ? [{id:item.id, name:item.item_name, reason}] : []
  })
  const submit = () =>
    startTransition(async () => {
      if (errors.length || !selected.length || !destName.trim() || inFlight.current) return
      inFlight.current=true
      setMsg(null)
      try {
        // Only keep an opaque key in this tab. Never store shipping addresses or lines.
        const pendingId=sessionStorage.getItem(receiptKey)
        const previous=pendingId && requests.find(r=>r.request_no==='SR-'+pendingId.replaceAll('-',''))
        if (previous) {
          sessionStorage.removeItem(receiptKey)
          setMsg({ok:false,text:'前回の依頼は履歴にあります。重複しないよう、履歴で内容を確認してください。'})
          setQty({})
          return
        }
        const requestId=pendingId || crypto.randomUUID()
        sessionStorage.setItem(receiptKey,requestId)
        const r = await createShipmentRequest({
          client_id:companyId,
          destination_name: destName,
          destination_address: destAddr,
          desired_date: desired || null,
          note,
          items: selected.map((s) => ({ item_id: s.item.id, quantity: s.q })),
        },requestId,actorId)
        if (!r.success) {
          setMsg({ ok: false, text: r.error || '受付結果が不明です。履歴を確認してください。' })
          router.refresh()
          return
        }
        sessionStorage.removeItem(receiptKey)
        setQty({})
        setDestName('')
        setDestAddr('')
        setDesired('')
        setNote('')
        router.refresh()
        onDone()
      } catch {
        setMsg({ok:false,text:'受付を確認できません。履歴にない場合は、同じタブから同じ内容で再度お試しください。'})
        router.refresh()
      } finally {
        inFlight.current=false
      }
    })

  if (items.length === 0)
    return (
      <p className="text-[12.5px] text-[#84787D] bg-white rounded-[16px] border border-[#E2E1DA] px-4 py-6">
        出荷できる在庫がまだありません。
      </p>
    )

  return (
    <div className="space-y-3">
      <div className="stock-order bg-white rounded-[16px] border border-[#E2E1DA] overflow-x-auto">
        <table className="w-full text-[12px]" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead>
            <tr className="bg-[#FBFAF6] text-[#84787D] text-[10.5px] font-bold border-b border-[#E2E1DA]">
              <th className="text-left px-4 py-2">商品</th>
              <th className="text-right px-3 py-2">依頼可能数</th>
              <th className="text-right px-4 py-2 w-[140px]">出荷数</th>
            </tr>
          </thead>
          <tbody>
            {items.map((i) => (
              <tr key={i.id} className="border-b border-[#EFEFEA] last:border-b-0">
                <td className="px-4 py-2 font-bold text-[#351E28]">{i.item_name}
                  {i.item_code && <small className="block">{i.item_code}</small>}
                </td>
                <td className="px-3 py-2 text-right fc-num">
                  {available(i).toLocaleString('ja-JP')} {i.unit}
                  {i.reserved_quantity>0 && <small className="block">確保済み {i.reserved_quantity.toLocaleString('ja-JP')} {i.unit}</small>}
                </td>
                <td className="px-4 py-2 text-right">
                  <input
                    type="number" inputMode="numeric" step={1}
                    id={'order-' + i.id} aria-label={i.item_name + ' の出荷数'}
                    aria-invalid={errors.some(e => e.id === i.id)}
                    aria-describedby={errors.some(e => e.id === i.id) ? 'limit-' + i.id : undefined}
                    disabled={pending || (available(i) <= 0 && !qty[i.id])}
                    min={0}
                    max={available(i)}
                    value={qty[i.id] || ''}
                    onChange={(e) => setQty((q) => ({ ...q, [i.id]: e.target.value }))}
                    className="w-[100px] text-right fc-num bg-[#EFEFEA] rounded-[10px] px-2.5 py-1.5 border border-transparent outline-none focus:border-[#B03616]"
                    placeholder="0"
                  />
                  {errors.some(e=>e.id===i.id) && <small className="block text-[var(--red)]" id={'limit-'+i.id}>
                    0〜{available(i).toLocaleString('ja-JP')} {i.unit}の整数
                  </small>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="bg-white rounded-[16px] border border-[#E2E1DA] p-4 space-y-3">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="text-[11px] text-[#84787D]">
            お届け先(店舗名・宛名) <span className="text-[#B03616]">*</span>
            <input value={destName} onChange={(e) => setDestName(e.target.value)} className={inputCls} placeholder="例: 渋谷店" />
          </label>
          <label className="text-[11px] text-[#84787D]">
            希望日
            <input type="date" value={desired} onChange={(e) => setDesired(e.target.value)} className={inputCls} />
          </label>
        </div>
        <label className="block text-[11px] text-[#84787D]">
          お届け先住所
          <input value={destAddr} onChange={(e) => setDestAddr(e.target.value)} className={inputCls} placeholder="都道府県から番地・建物名まで" />
        </label>
        <label className="block text-[11px] text-[#84787D]">
          備考
          <input value={note} onChange={(e) => setNote(e.target.value)} className={inputCls} placeholder="任意" />
        </label>

        {msg && (
          <p role={msg.ok?'status':'alert'} className={`text-[12px] rounded-[12px] px-3 py-2 ${msg.ok ? 'bg-[#E9F056] text-[#666C14]' : 'bg-[#FFD8C2] text-[#B03616]'}`}>
            {msg.text}
          </p>
        )}

        {errors.length > 0 && <div role="alert" id="shipment-errors">
          {errors.map(e => <a key={e.id} href={'#order-' + e.id}>{e.name}　{e.reason}</a>)}
        </div>}
        <p id="shipment-requirement" hidden={errors.length > 0} role="status" className="text-[12px] text-[#84787D]">{selected.length===0?'商品ごとの出荷数量を入力してください。':!destName.trim()?'届け先名を入力してください。':'営業の承認で在庫を確保し、倉庫が出荷します。'}</p>
        <button
          type="button"
          aria-describedby="shipment-requirement"
          onClick={submit}
          disabled={pending || errors.length > 0 || selected.length === 0 || !destName.trim()}
          className="w-full rounded-full bg-[#E9F056] text-[#666C14] text-[13px] font-extrabold py-2.5 disabled:opacity-40 hover:brightness-95"
        >
          {pending
            ? '送信中…'
            : errors.length > 0 ? '出荷数を確認してください' : selected.length === 0
              ? '出荷数量を入力してください'
              : `${selected.length}品目をこの内容で出荷を依頼`}
        </button>
      </div>
    </div>
  )
}

function HistoryTab({ requests }: { requests: CustomerRequest[] }) {
  const [search,setSearch]=useState('')
  const visible=requests.filter(r=>matchesSearch(search,[r.request_no,r.destination_name,...r.items.map(i=>i.item?.item_name)]))
  if (requests.length === 0)
    return (
      <p className="text-[12.5px] text-[#84787D] bg-white rounded-[16px] border border-[#E2E1DA] px-4 py-6">
        まだ出荷依頼履歴がありません。
      </p>
    )
  return (
    <div className="space-y-2">
      <SearchField label="依頼番号・商品・届け先で検索" value={search} onChange={setSearch} count={visible.length}/>
      {visible.length===0&&<p className="text-[12px]">一致する依頼がありません。検索を解除してください。</p>}
      {visible.map((r) => (
        <div key={r.id} className="bg-white rounded-[16px] border border-[#E2E1DA] px-4 py-3">
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="fc-num break-all text-[11px] text-[#84787D]">{r.request_no}</span>
            <span className={`rounded-full text-[10px] font-bold px-2 py-[2px] ${REQUEST_STATUS_BADGE[r.status]}`}>
              {REQUEST_STATUS_LABEL[r.status]}
            </span>
            <span className="text-[12px] font-bold text-[#351E28]">{r.destination_name}</span>
            <span className="flex-1" />
            <span className="fc-num text-[10.5px] text-[#84787D]">
              {formatDate(r.created_at)}
              {r.desired_date && ` · 希望 ${formatDate(r.desired_date)}`}
            </span>
          </div>
          <p className="text-[11.5px] text-[#351E28] mt-1.5">
            {r.items.map((i) => `${i.item?.item_name || '—'} ×${i.quantity.toLocaleString()} ${i.item.unit || '単位未確認'}`).join(' / ')}
          </p>
        </div>
      ))}
    </div>
  )
}
