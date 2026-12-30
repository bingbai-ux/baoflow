'use client'

import dynamic from 'next/dynamic'
import type { ReactNode } from 'react'

import { supplyState, supplySummary } from '@/lib/process/supply-terms'
import { quoteContext } from '@/lib/process/offer-format'

// 9工程のうち、記録から分かった「今やる作業」を開く。
// 旧URLの13ステップは表示の切り替えにだけ使い、閲覧で保存済みの工程は変更しない。

import { useCallback, useEffect, useMemo, useRef, useState, useTransition } from 'react'
import Link from 'next/link'
import { hasFactoryPrice, hasCarton, hasFactoryReplies } from '@/lib/deals/readiness'
import { useRouter, useSearchParams } from 'next/navigation'
import { ArrowRight, ChevronDown, MessagesSquare, X } from 'lucide-react'
import { isComplete, nextWork, PARTY, partnerTask, type Progress } from '@/lib/process/work'
import { hasInvoiceAmounts } from '@/lib/process/invoice-format'
import { needsScheduleReview } from '@/lib/process/delivery'
import { readPendingRequest, workflowRequestKey } from '@/lib/utils/request-key'
import { CaseStepLink, showCaseStep } from '@/components/process/case-step-link'
import { CaseReturnLink } from './case-return-link'
import { StageHeader } from '@/components/process/stage-header'
import { STAGE_STEPS, stageOfStep, stageLabel } from '@/lib/process/stages'
import { InlineCell } from '@/components/deals/inline-cell'
import {
  type BuilderQuote,
  type DealHead,
  type VariantHead,
} from '@/components/deals/quote-builder'
import {
  updateDealField,
  updateProductField,
  updateVariantField,
  updateQuoteField,
} from '@/lib/actions/inline-edit'
import { updateDealStatus } from '@/lib/actions/deal-status'
import { createQuote } from '@/lib/actions/quotes'
import { createFactoryOrder, createInboundForFactoryOrder, type FactoryOrderRow } from '@/lib/actions/factory-orders'
import { WorkLog } from '@/components/operations/work-log-trigger'
import type { PreparedTalk } from '@/lib/handoffs/correspondence'
import { HandoffPanel } from '@/components/handoffs/handoff-panel'
import { orderWork,type OrderFact } from '@/lib/process/order-work'
import type {HandoffSummary} from '@/lib/handoffs/types'
import {workspaceAgenda, workspaceOutlook} from '@/lib/handoffs/workspace'
import {schedulePriority} from '@/lib/handoffs/priority'
import {japanTime} from '@/lib/handoffs/domain'
import {shippingPath,signalEvidence} from '@/lib/handoffs/signals'
import { reviewForOrder, type ChoosingFactory } from '@/lib/process/factory-review'
import { quantityUnit, specIssues, type SpecKind } from '@/lib/process/package-spec'
import { ProductRegistry } from '@/components/process/product-registry'
import { WorkDetails, TaskChecklist } from '@/components/process/task-checklist'
import { CustomerConfirmPanel } from '@/components/process/customer-confirm-panel'
import { PriceOfferPanel } from '@/components/process/price-offer-panel'
import type { FactoryExtras, OfferRow } from '@/lib/actions/price-offer'
import type { AgreementRow } from '@/lib/actions/order-agreement'
import type { IssuerChoice } from '@/lib/actions/issuer-companies'
import type { DealIntake } from '@/lib/actions/deal-intake'
import type { DealProduction } from '@/lib/actions/deal-production'
import type { DealShipment } from '@/lib/actions/deal-shipment'
import type { ReceiptRow } from '@/lib/actions/deal-receipt'
import type { CompletedNote } from '@/lib/shipping/completed-notes'
import type { TalkContext } from '@/lib/actions/deal-talk'
import type { ConfirmationState } from '@/lib/actions/customer-confirmation'
import type { OptionItem } from '@/lib/actions/product-master'
import { caseAction, approvedAmount, invalidDocumentQuotes } from '@/lib/deals/case-workspace'
import type { CatalogNode } from '@/lib/actions/catalog'
import { archiveDeal } from '@/lib/actions/deals'
import { useUi } from '@/components/ui/ui-store'
import { formatJPY, formatDate } from '@/lib/utils/format'
import {
  type SimpleStatus,
  SIMPLE_STATUS_ORDER,
  SIMPLE_STATUS_CONFIG,
  type DealProduct,
  type DealProductVariant,
  type DealCommunication,
} from '@/lib/types'
import type { DesignFileRow } from '@/lib/actions/designs'
import type { ProductRow } from '@/components/deals/deals-nested-table'

// The first action should not download all the later production and
// settlement steps, PDF tools or two contact editors.
function LoadingStep() {
  return <p className="ux-callout" role="status" data-case-loading>操作を読み込んでいます…</p>
}
const FreightPanel = dynamic(() => import('@/components/freight/panel').then(m => m.FreightPanel), { loading: LoadingStep })
const CaseChat = dynamic(() => import('@/components/chat/case-chat').then(m => m.CaseChat), { loading: LoadingStep })
const PendingRfqAnswers = dynamic(() => import('@/components/deals/pending-rfq-answers').then(m => m.PendingRfqAnswers), { loading: LoadingStep })
const RfqCreateModal = dynamic(() => import('@/components/deals/rfq-create-modal').then(m => m.RfqCreateModal), { loading: LoadingStep })
const RfqHistory = dynamic(() => import('@/components/deals/rfq-history').then(m => m.RfqHistory), { loading: LoadingStep })
const DocumentModal = dynamic(() => import('@/components/documents/document-modal').then(m => m.DocumentModal), { loading: LoadingStep })
const AttachmentGallery = dynamic(() => import('@/components/deals/attachment-gallery').then(m => m.AttachmentGallery), { loading: LoadingStep })
const RepeatDealButton = dynamic(() => import('@/components/deals/repeat-deal-button').then(m => m.RepeatDealButton), { loading: LoadingStep })
const OrderRelease = dynamic(() => import('@/components/process/order-release').then(m => m.OrderRelease), { loading: LoadingStep })
const InvoicePanel = dynamic(() => import('@/components/process/invoice-panel').then(m => m.InvoicePanel), { loading: LoadingStep })
const IntakePanel = dynamic(() => import('@/components/process/intake-panel').then(m => m.IntakePanel), { loading: LoadingStep })
const ProductionPanel = dynamic(() => import('@/components/process/production-panel').then(m => m.ProductionPanel), { loading: LoadingStep })
const ShippingPanel = dynamic(() => import('@/components/process/shipping-panel').then(m => m.ShippingPanel), { loading: LoadingStep })
const ReceiptPanel = dynamic(() => import('@/components/process/receipt-panel').then(m => m.ReceiptPanel), { loading: LoadingStep })
const TalkPanel = dynamic(() => import('@/components/process/talk-panel').then(m => m.TalkPanel), { loading: LoadingStep })
const QuoteTable = dynamic(() => import('@/components/deals/quote-builder').then(m => m.QuoteTable), { loading: LoadingStep })
const VariantQuoteTable = dynamic(() => import('@/components/deals/quote-builder').then(m => m.VariantQuoteTable), { loading: LoadingStep })

// Retain drafts when closing or switching tabs. Reading a case never opens
// either editor. The visibility prop separately guards chat read receipts.
function ContactEditor({active,children}:{active:boolean;children:ReactNode}) {
  const [visited,setVisited]=useState(false)
  useEffect(()=>{ if(active)setVisited(true) },[active])
  return active||visited ? children : null
}


// ---------------------------------------------------------------------------
// 型
// ---------------------------------------------------------------------------

export interface FlowDeal {
  id: string
  deal_code: string
  deal_name: string | null
  contact_id?: string | null
  client_name_text: string | null
  desired_delivery_date: string | null
  memo: string | null
  simple_status: SimpleStatus
  waiting_on: string | null
  created_at: string
  last_activity_at: string
  sales_user?: { display_name: string | null } | null
}

export interface FlowDocument {
  id: string
  document_type: string
  document_number: string | null
  file_url: string | null
  created_at: string
}

export interface FlowHistoryRow {
  id: string
  from_simple_status: SimpleStatus | null
  to_simple_status: SimpleStatus | null
  changed_at: string
  note: string | null
  kind: string | null
  changer?: { display_name: string | null } | null
}

interface DealFlowProps {
  asOf:number
  orderFacts:OrderFact[]
  deliveryNotes?:CompletedNote[]|null
  handoff?:HandoffSummary
  handoffError?:string|null
  actorId: string
  title: React.ReactNode
  caseInfo: React.ReactNode
  inbound: {pending: number; received: number}
  financeHold?:{label:string;reason:string;step:number}

  deal: FlowDeal
  products: DealProduct[]
  // Sprint 14: 仕様ウィザード用の分類カタログ
  catalog: CatalogNode[]
  variants: DealProductVariant[]
  quotes: BuilderQuote[]
  designFiles: DesignFileRow[]
  documents: FlowDocument[]
  rfqCount: number
  rfqState: Progress['rfq']
  factoryOrders: FactoryOrderRow[]
  factories: ChoosingFactory[]
  statusHistory: FlowHistoryRow[]
  communications: DealCommunication[]
  /** 再設計 工程3: 顧客の商品内容確認の状態 */
  confirmation: ConfirmationState
  /** 再設計 工程4: お見積の履歴・工場回答の追加情報・為替などの初期値 */
  offers: OfferRow[]
  factoryExtras: FactoryExtras[]
  pricingDefaults: { fx: number; tax: number; ratio: number | null }
  /** 再設計 工程5: 請求書（契約）の履歴と、発行元として選べる会社 */
  agreements: AgreementRow[]
  issuers: IssuerChoice[]
  /** 再設計 工程6: 入稿の受け渡し記録と工場への前払い */
  intake: DealIntake
  /** 再設計 工程7: サンプルの回と本製造の予定 */
  production: DealProduction
  /** 再設計 工程8: 発送の記録 */
  shipment: DealShipment
  /** 再設計 工程9: 受領の確認（検収）の履歴 */
  receipts: ReceiptRow[]
  /** トーク欄: 顧客の宛先と、メール・AIが使える状態か */
  talkContext: TalkContext
  /** 再設計 工程2: 素材・印刷の色数・付属品の選択肢 */
  options: OptionItem[]
  /** 再設計: 9工程（保存値）・希望納期・今日（日本時間）・アーカイブ済みか */
  processStage: number
  dueDate: string | null
  today: string
  archived?: boolean
}


// ---------------------------------------------------------------------------
// 本体
// ---------------------------------------------------------------------------

export function DealFlow({
  title, caseInfo, actorId,
  deal,
  products,
  catalog,
  variants,
  quotes,
  designFiles,
  documents,
  rfqCount,
  rfqState,
  factoryOrders,
  factories,
  statusHistory,
  communications,
  financeHold,
  orderFacts, deliveryNotes, handoff, handoffError, asOf,
  processStage,
  dueDate,
  today,
  archived,
  options,
  confirmation,
  offers,
  factoryExtras,
  pricingDefaults,
  agreements,
  issuers,
  intake,
  production,
  shipment,
  inbound,
  receipts,
  talkContext,
}: DealFlowProps) {
  const statusIdx = SIMPLE_STATUS_ORDER.indexOf(deal.simple_status)

  const pricedQuotes = quotes.filter(hasFactoryPrice).length
  const cartonReady = variants.filter(hasCarton).length
  const factoryReady = hasFactoryReplies(variants, quotes)
  const approvedQuotes = quotes.filter((q) => q.status === 'approved')
  const quoteDocs = documents.filter((d) => d.document_type === 'quotation')
  const invoiceDocs = documents.filter((d) => d.document_type === 'invoice')

  const dealHead: DealHead = {
    id: deal.id,
    deal_code: deal.deal_code,
    deal_name: deal.deal_name,
    client_name_text: deal.client_name_text,
  }

  const amount = approvedAmount(quotes)
  const documentReady = amount.count > 0 && amount.missing === 0 && invalidDocumentQuotes(quotes) === 0
  const legacy = caseAction(deal.simple_status, { products: products.length, variants: variants.length, incompleteProducts: products.filter(p => !variants.some(v => v.product_id === p.id)).length, missingQuantities: variants.filter(v => !quotes.some(q => q.variant_id === v.id && Number.isInteger(Number(q.quantity)) && Number(q.quantity) > 0)).length, rfqs: rfqCount, pricedQuotes, approvedQuotes: amount.count, missingAmounts: amount.missing, invalidApprovedQuotes: invalidDocumentQuotes(quotes), quotationDocs: quoteDocs.length, invoiceDocs: invoiceDocs.length })
  const facts = {
    inbound, intake, hasInvoiceAmounts: hasInvoiceAmounts(quotes), rfq:rfqState, sample: production.rounds.at(-1),
    sampleRequired: products.some(p => (p as {sample_required?:boolean}).sample_required),
    completionReported: !!shipment.completionAt, addressed: !!shipment.cartonCount, packed: !!shipment.packedAt,
    confirmation: confirmation.stale || confirmation.unavailable || confirmation.status === 'none' ? undefined : confirmation,
    offer: offers.find(o => o.status !== 'cancelled'),
    invoice: agreements.find(a => a.status !== 'cancelled'),
    started: !!intake.startedAt, producing: !!production.startedOn, finished: !!production.finishedAt,
    requested: !!shipment.requestedAt, shipped: !!shipment.shippedOn,
    receipt: receipts.find(r => r.status !== 'cancelled'),
  }
  // 納品書は請求書の発行元を優先し、IDがなければ既定の会社を使う（検収のSQLと同じ）。
  const invoiceIssuerId = agreements.find(a => a.status === 'agreed')?.snapshot.issuer?.id
  const defaultIssuer = !invoiceIssuerId ? issuers.find(i => i.isDefault) : undefined
  const typed=variants.some(v=>v.specification!=null||quantityUnit(v.quantity_unit)!=='個')
  const contracted=agreements.find(a=>a.status==='agreed'&&a.snapshot.settlement==='portal')
  const regular=nextWork(deal.simple_status,legacy,facts)
  const received=contracted?deal.simple_status==='delivered':isComplete(deal.simple_status,facts)
  const work=contracted?orderWork(deal.simple_status,approvedQuotes.length,orderFacts,regular,facts):regular
  const {focus,signal,primary,reviewReceipts,complete}=workspaceAgenda(handoff,asOf,!!financeHold,received)
  const followUp=archived?null:focus?{...work,label:focus.action,party:focus.party,reason:focus.reason}
    :primary?{...work,label:primary.action,party:primary.party,reason:(primary.noticeStatus==='draft'?'通知未送信 ・ ':'')+'回答期限　'+japanTime(primary.dueAt)}
    :reviewReceipts?{...work,label:handoff?.awaitingPlan?'残りの出荷予定を確認':'残りの便の受領を確認',party:'us' as const,
      reason:handoff?.awaitingPlan?'配送計画がない発注があります。':'まだ受領を確認できていない便があります。'}:null
  const action = followUp || financeHold || work
  const party = followUp?.party || (financeHold ? 'us' : work.party)
  const currentIdx = action.step - 1
  const partner = contracted||followUp?null:partnerTask(party,action.step,facts)
  const customerContact = action.step === 3 ? confirmation.contactName : action.step === 6 ? facts.offer?.contactName
    : action.step === 8 ? facts.invoice?.contactName : action.step === 12 ? facts.receipt?.contactName : null
  const ordered = new Set(factoryOrders.filter(o => o.status === 'ordered').map(o => o.factory_id))
  const responsible = signal?.owner || (primary ? primary.owner || (party === 'us' ? '担当未定' : null) : party === 'us' ? deal.sales_user?.display_name
    : party === 'client' ? customerContact || deal.client_name_text
    : party === 'carrier' ? shipment.carrier
    : party === 'factory' && action.step >= 9 && ordered.size === 1
      ? factories.find(f => ordered.has(f.id))?.factory_name : null)
  const delivery = {
    dueOn: production.dueOn, transitDays: production.transitDays,
    shipped: facts.shipped || deal.simple_status === 'shipped', shippedOn: shipment.shippedOn,
    inspectionDays: shipment.inspectionDays, inspectionRequired: products.some(p => (p as {food_inspection_required?:boolean}).food_inspection_required),
    arrived: !!facts.receipt, receiptConfirmed:facts.receipt?.status==='received', arrivedOn: facts.receipt?.arrivedOn, complete:received,
  }
  const outlook = workspaceOutlook({delivery,desired_delivery_date:dueDate},handoff,today,asOf)
  const {indicator}=schedulePriority(handoff,outlook,dueDate,today)
  const etaFrom=outlook.kind!=='actual'&&outlook.date===handoff?.etaOn ? handoff?.etaFrom : null
  // 全工程の中で、作業を分けて選べるのは見積依頼と検収だけ。
  const subStepDone: Record<number, boolean> = {
    2: rfqCount > 0, 3: factoryReady,
    11: facts.offer?.status === 'approved' ? complete : statusIdx >= 6,
  }
  const [infoOpen, setInfoOpen] = useState(false)
  const params = useSearchParams()
  const [contactsOpen, setContactsOpen] = useState(()=>params.get('panel')==='talk')
  const [preparedMail,setPreparedMail]=useState<PreparedTalk|null>(null)
  const [contactChannel, setContactChannel] = useState<'record' | 'chat'>('record')
  const chatRef = useRef<HTMLElement>(null)
  const chatButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!contactsOpen) return
    chatRef.current?.focus({ preventScroll: true })
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) {
        setContactsOpen(false)
        chatButton.current?.focus()
      }
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [contactsOpen])

  // URLで工程を指定されたら、同じ案件内のリンク・進む・戻るにも追従する。
  // 保存結果を読んでいる最中に別のフォームへ切り替わらないよう初期表示を保持する。
  const requested = Number(params.get('step'))
  const [initial] = useState(currentIdx)
  const selected = Number.isInteger(requested) && requested >= 1 && requested <= 13 ? requested - 1 : initial
  const previousStep = useRef(selected)
  useEffect(() => {
    if (previousStep.current === selected) return
    previousStep.current = selected
    document.getElementById('case-step-work')?.focus({ preventScroll: true })
    document.getElementById('main-content')?.scrollTo({ top:0 })
  }, [selected])
  const viewStep = (value: number) => {
    if (value === selected) {
      const work = document.getElementById('case-step-work')
      work?.focus({preventScroll:true})
      work?.scrollIntoView({block:'start'})
      return true
    }
    if (document.querySelector('[data-case-unsaved="true"]') && !window.confirm('未保存の入力を閉じて別の工程を表示しますか？')) return false
    showCaseStep(value + 1)
    return true
  }
  const pinSpecStep = useCallback((editing: boolean) => {
    if (!editing) return
    const url = new URL(window.location.href)
    if (url.searchParams.has('step')) return
    url.searchParams.set('step', '2')
    window.history.replaceState(null, '', url)
  }, [])

  const warehouseHref = '/inventory?tab=inbound&forDeal=' + deal.id
  const warehouseLink = inbound.pending || inbound.received
    ? <Link href={warehouseHref}>入庫予定 {inbound.pending}件・入庫済み {inbound.received}件 →</Link>
    : !archived && <Link href={'/inventory?tab=inbound&deal=' + deal.id}>倉庫に預ける分の入庫予定を作成 →</Link>
  const arrangements = new Set(products.map(p => (p as {shipping_arranger?:string}).shipping_arranger))
  const showLegacy = !offers.some(o => o.status === 'approved')
  const legacyCurrent = showLegacy && !facts.offer && !facts.invoice && !intake.pattern &&
    !facts.started && !facts.producing && !facts.finished && !shipment.completionAt && !facts.shipped && !facts.receipt &&
    statusIdx >= 1 && (legacy.step > selected || (selected === 10 && statusIdx >= 4)) && !financeHold
  const byPartner = arrangements.has('partner')
  const steps: Array<{
    title: string
    body: React.ReactNode
  }> = [
    {
      title: '案件の基本情報',
      body: <div className="space-y-3">
        {!archived && <div className="ux-callout">
          <p>取引先と希望納期を確認します。担当を変更する場合は<Link href={`/deals/${deal.id}/edit`} className="underline">案件を編集</Link>してください。</p>
          <button type="button" className="ux-text-action" onClick={() => viewStep(1)}>商品登録を開く</button>
        </div>}
        <StepDealInfo deal={deal} />
      </div>,
    },
    {
      title: '商品と数量を登録',
      body: (
        <StepSpecs
          confirmedItems={confirmation.items}
          deal={deal}
          products={products}
          variants={variants}
          quotes={quotes}
          designFiles={designFiles}
          catalog={catalog}
          options={options}
          archived={archived}
          onEditorChange={pinSpecStep}
          onContinue={currentIdx === 2 ? undefined : () => viewStep(2)}
        />
      ),
    },
    {
      title: '顧客の確認と工場への見積依頼',
      body: <StepRfq actorId={actorId} deal={deal} quotes={quotes} rfqState={rfqState} viewStep={viewStep} products={products} variants={variants} rfqCount={rfqCount} confirmation={confirmation} archived={archived} />,
    },
    {
      title: '工場からの回答',
      body: (
        <StepFactoryReply
          deal={deal}
          waiting={rfqState === 'waiting'}
          products={products}
          variants={variants}
          quotes={quotes}
          viewStep={viewStep}
          archived={archived}
        />
      ),
    },
    {
      title: '原価を計算(単価+型代+送料+手数料)',
      body: (
        <StepCost
          products={products}
          variants={variants}
          quotes={quotes}
          cartonReady={cartonReady}
        />
      ),
    },
    {
      title: '数量ごとの価格',
      body: (
        <PriceOfferPanel invoiceIsCurrent={currentIdx === 7} viewStep={viewStep} dealId={deal.id} offers={offers} extras={factoryExtras} readOnly={archived}
          products={products.map(p => ({ id: p.id, name: p.description || '商品', productionDays: (p as { production_days?: number | null }).production_days ?? null }))}
          lines={quotes.flatMap(q => {
            const variant = variants.find(v => v.id === q.variant_id)
            const productId = variant?.product_id
            if (!productId || !q.quantity || q.quantity <= 0) return []
            const sum = (...v: Array<number | null | undefined>) => v.reduce<number>((a, b) => a + (Number(b) || 0), 0)
            const context=quoteContext(q,variant)
            const material=confirmation.items.find(i=>i.variant_id===q.variant_id&&i.spec_revision===q.spec_revision)
            const preparation=typed&&variant?.specification?specIssues(variant.specification):[]
            if(typed&&(!variant?.specification||!variant.spec_revision))preparation.push('保存済みの製造仕様')
            if(typed&&variant?.specification?.drawing&&!material?.diagram)preparation.push('図面ファイル')
            const supply=q.factory_response?.line?.supply_terms
            const state=supplyState(supply,today)
            return [{ quoteId: q.id, productId, quantity: q.quantity, variantId:q.variant_id, ...context,
              current:context.current&&state!=='invalid'&&state!=='expired',
              preparation, needsFactory:typed&&(!q.factory_id||!(Number(q.factory_unit_price_usd)>0)),
              needsReview:typed&&(!confirmation.current||!material),
              terms:q.factory_id?supplySummary(supply,today):null,
              supplier:q.factory?.factory_name || factories.find(f=>f.id===q.factory_id)?.factory_name || (q.factory_id ? '工場名未取得' : null),
              unitUsd: q.factory_unit_price_usd == null ? null : Number(q.factory_unit_price_usd),
              feesUsd: sum(q.plate_fee_usd, q.other_fees_usd, q.pantone_color_fee_usd), freightUsd: sum(q.china_freight_usd, q.domestic_china_freight_usd, q.factory_calculated_freight_usd),
              netJpy: q.total_billing_jpy == null ? null : Number(q.total_billing_jpy),
              taxJpy: q.total_billing_tax_jpy == null ? null : Number(q.total_billing_tax_jpy),
              sellJpy: q.selling_price_jpy == null ? null : Number(q.selling_price_jpy), status: q.status, locked: q.pricing_snapshot != null }]
          })}
          defaults={{ ...pricingDefaults, fx: Number(quotes.find(q => Number(q.exchange_rate) > 0)?.exchange_rate) || pricingDefaults.fx }} />
      ),
    },
    {
      title: '以前の方式で見積書を発行',
      body: <StepQuoteDoc deal={deal} docs={quoteDocs} statusIdx={statusIdx} canIssue={documentReady} />,
    },
    {
      title: '請求書を発行 → 承認で契約成立',
      body: (
        <div className="space-y-4">
          <WorkDetails title="請求書を顧客に送り、承認を記録する方式" fold={legacyCurrent}>
            <InvoicePanel typed={typed} dealId={deal.id} agreements={agreements} issuers={issuers} taxRate={pricingDefaults.tax} today={today} readOnly={archived}
              showPrices={() => viewStep(5)} legacyMissing={!offers.some(o => o.status === 'approved') && !documentReady}
              lines={approvedQuotes.map(q => {
                const at = products.findIndex(p => p.id === variants.find(v => v.id === q.variant_id)?.product_id) // products は並び順どおり
                return { at: at < 0 ? products.length : at, name: products[at]?.description || '商品', ...quoteContext(q,variants.find(v=>v.id===q.variant_id)),
                  quantity:q.quantity==null?null:Number(q.quantity),unitJpy:q.selling_price_jpy==null?null:Number(q.selling_price_jpy),netJpy:q.total_billing_jpy==null?null:Number(q.total_billing_jpy) }
              }).sort((a, b) => a.at - b.at || (a.quantity ?? Infinity) - (b.quantity ?? Infinity))} />
          </WorkDetails>
          {/* 新しい流れ（お見積の承認）を通っていない案件だけ、従来の帳票操作を残す */}
          {showLegacy && <WorkDetails title="以前の方式の請求書・支払条件" fold={!legacyCurrent}>
            <StepInvoice deal={deal} docs={invoiceDocs} statusIdx={statusIdx} canIssue={documentReady} />
          </WorkDetails>}
        </div>
      ),
    },
    {
      title: '入稿 → 工場へ前払い → 製作開始へ',
      body: (
        <div className="space-y-4">
          <WorkDetails title="契約の承認から進める入稿と前払い" fold={legacyCurrent}>
            <IntakePanel dealId={deal.id} intake={intake} today={today} readOnly={archived} agreed={agreements.some(a => a.status === 'agreed')}
              costUsd={approvedQuotes.length > 0 && approvedQuotes.every(q => Number(q.total_cost_usd) > 0) ? approvedQuotes.reduce((s, q) => s + Number(q.total_cost_usd), 0) : null}
              files={designFiles.filter(f => f.category === 'intake_template' || f.category === 'intake_artwork').map(f => ({ id: f.id, kind: f.category === 'intake_template' ? 'template' as const : 'artwork' as const,
                name: f.file_name || 'ファイル', url: f.file_url, version:f.version_number, sizeBytes: f.file_size_bytes, createdAt: f.created_at })).sort((a, b) => a.createdAt.localeCompare(b.createdAt))} />
          </WorkDetails>
          {/* 新しい流れ（お見積の承認）を通っていない案件だけ、従来の操作を残す */}
          {showLegacy && <WorkDetails title="以前の方式の入稿確認" fold={!legacyCurrent}>
            <StepDataCheck deal={deal} designFiles={designFiles} statusIdx={statusIdx} />
          </WorkDetails>}
        </div>
      ),
    },
    {
      title: 'サンプル → 本製造',
      body: (
        <div className="space-y-4">
          <WorkDetails title="入稿と前払いから進める製造" fold={legacyCurrent}>
            <ProductionPanel dealId={deal.id} production={production} outlook={outlook} today={today} readOnly={archived} intakeStarted={!!intake.startedAt} desiredDate={dueDate}
              sampleRequired={products.some(p => (p as { sample_required?: boolean }).sample_required === true)}
              files={designFiles.filter(f => /^sample(_fix)?_r\d+$/.test(f.category || '')).map(f => ({ id: f.id, category: f.category!, name: f.file_name || 'ファイル', url: f.file_url, version:f.version_number, sizeBytes: f.file_size_bytes, createdAt: f.created_at })).sort((a, b) => a.createdAt.localeCompare(b.createdAt))} />
          </WorkDetails>
          {/* 新しい流れ（お見積の承認）を通っていない案件だけ、従来の操作を残す */}
          {showLegacy && <WorkDetails title="以前の方式の工場発注・製作開始" fold={!legacyCurrent}>
            <StepProduction deal={deal} statusIdx={statusIdx} quotes={quotes} orders={factoryOrders} factories={factories} />
            {statusIdx === 4 && !archived && <button type="button" className="ux-text-action" onClick={() => viewStep(10)}>発送の記録を開く</button>}
          </WorkDetails>}
        </div>
      ),
    },
    {
      title: '完了報告 → ラベル → 発送',
      body: (
        <div className="space-y-4">
          {byPartner && <div className="shipment-info">
            <span>{arrangements.size > 1 ? '一部の商品は提携業者が配送します。商品ごとの手配先を確認してください。' : '提携配送業者の手配です。箱数・届け先・追跡番号を照合してください。'}</span>
            {factoryOrders.length > 0 && <Link href={`/deals/${deal.id}/shipping`}>発注ごとの輸送・検査を確認 →</Link>}
          </div>}
          <WorkDetails title="完成写真とラベルを使う発送" fold={legacyCurrent}>
            <ShippingPanel dealId={deal.id} shipment={shipment} outlook={outlook} desiredDate={dueDate} today={today} readOnly={archived} productionFinished={!!production.finishedAt} transitDays={production.transitDays} defaultName={deal.client_name_text || ''}
              foodInspection={products.some(p => (p as { food_inspection_required?: boolean }).food_inspection_required === true)}
              files={designFiles.filter(f => /^ship_(done|pack|label)$/.test(f.category || '')).map(f => ({ id: f.id, category: f.category!, name: f.file_name || 'ファイル', url: f.file_url, version:f.version_number, sizeBytes: f.file_size_bytes, createdAt: f.created_at })).sort((a, b) => a.createdAt.localeCompare(b.createdAt))} />
          </WorkDetails>
          {/* 新しい流れ（お見積の承認）を通っていない案件だけ、従来の操作を残す */}
          {!showLegacy && !archived && factoryOrders.filter(o => o.status === 'ordered').map(o => <OrderInboundButton key={o.id} order={o} />)}
          {showLegacy && <WorkDetails title="以前の方式の発送・入庫" fold={!legacyCurrent}>
            <StepShipping deal={deal} statusIdx={statusIdx} orders={factoryOrders} />
          </WorkDetails>}
        </div>
      ),
    },
    {
      title: '到着 → 受領の確認 → 納品書',
      body: (
        <div className="space-y-4">
          {shipment.shippedOn && !facts.receipt && <ShipmentTracking shipment={shipment} carrierShown={!archived && party === 'carrier'} />}
          {shipment.shippedOn && !!(inbound.pending || inbound.received) && <div className="shipment-info">
            {party !== 'warehouse' && warehouseLink}
            <p>倉庫への入庫と顧客への納品は別の記録です。顧客に届いた分だけ受領を確認してください。</p>
          </div>}
          <WorkDetails title="到着を記録して受領を依頼する方式" fold={legacyCurrent}>
            <ReceiptPanel hasIssuer={!!(invoiceIssuerId || defaultIssuer)} defaultIssuer={defaultIssuer?.name}
              dealId={deal.id} receipts={receipts} shippedOn={shipment.shippedOn} today={today} readOnly={archived}
              lines={approvedQuotes.filter(q => Number(q.quantity) > 0).map(q => {
                const at = products.findIndex(p => p.id === variants.find(v => v.id === q.variant_id)?.product_id)
                return { at: at < 0 ? products.length : at, name: products[at]?.description || '商品', quantity: Number(q.quantity) }
              }).sort((a, b) => a.at - b.at || (a.quantity ?? Infinity) - (b.quantity ?? Infinity))} />
            {shipment.shippedOn && !archived && !inbound.pending && !inbound.received &&
              <WorkDetails title="倉庫にも届ける場合"><div className="shipment-info">{warehouseLink}</div></WorkDetails>}
            {shipment.shippedOn && facts.receipt && <WorkDetails title="配送記録"><ShipmentTracking shipment={shipment} /></WorkDetails>}
          </WorkDetails>
          {/* 新しい流れ（お見積の承認）を通っていない案件だけ、従来の操作を残す */}
          {showLegacy && <WorkDetails title="以前の方式の到着・検品・入庫" fold={!legacyCurrent}>
            <StepArrival deal={deal} statusIdx={statusIdx} />
          </WorkDetails>}
        </div>
      ),
    },
    {
      title: '納品完了 → アーカイブ / リピート',
      body: archived ? <p className="text-sm">完了の記録は「関連記録・履歴と書類」から確認できます。</p>
        : received&&!complete ? <p className="text-sm">検収後の対応を確認すると、案件を完了できます。</p> : <StepDone deal={deal} />,
    },
  ]

  if(typed){
    const purchase=factoryOrders.filter(o=>o.status==='ordered'&&o.snapshot.spec_revision)
    const awaiting=approvedQuotes.filter(q=>!purchase.some(o=>o.source_quote_id===q.id))
    const release={dealId:deal.id,orders:purchase,facts:orderFacts,expected:approvedQuotes.length,status:deal.simple_status,
      revision:contracted?.snapshot.revision,readOnly:!!archived}
    const accounting=<Link className="ux-text-action inline-flex items-center min-h-11" href={`/deals/${deal.id}/settlement`}>支払条件・実着金を確認 →</Link>
    steps[8]={title:'工場発注と校正の承認',body:<div className="space-y-3 text-sm">
      {!contracted?<p className="ux-callout">先に顧客の承認と契約を確認してください。<button type="button" className="ux-text-action" onClick={()=>viewStep(7)}>請求・契約へ</button></p>:
        deal.simple_status==='quote_confirmed'||financeHold?<div className="ux-callout"><p>{financeHold?.reason||'精算画面で入金確認の結果を工程に反映してください。'}</p>{accounting}</div>:
        !archived&&awaiting.length>0&&deal.simple_status==='paid'&&<>
          <p>採用した仕様・数量・単価で工場に発注します。確定後は工場の画面に表示されます。メールの送信や送金は行いません。</p>
          {awaiting.map(q=>{
            const variant=variants.find(v=>v.id===q.variant_id)
            return <div className="space-y-1" key={q.id}>
              <p className="font-bold">{products.find(p=>p.id===variant?.product_id)?.description} · {variant?.variant_label}</p>
              {q.factory_id?<FactoryOrderLine quote={q} factories={factories} kind={variant?.specification?.template} confirmPO/>:
                <p role="alert">工場が未確定の採用明細です。見積の発注先を確認してください。</p>}
            </div>
          })}
        </>}
      <OrderRelease {...release} mode="art"/>
    </div>}
    steps[9]={title:'サンプルと工場の製造報告',body:<div className="space-y-3">
      {facts.sampleRequired&&<ProductionPanel dealId={deal.id} production={production} outlook={outlook} today={today}
        intakeStarted={!!intake.startedAt} desiredDate={dueDate} sampleRequired sampleOnly readOnly={archived||deal.simple_status!=='data_confirmed'}
        files={designFiles.filter(f=>/^sample(_fix)?_r\d+$/.test(f.category||'')).map(f=>({id:f.id,category:f.category!,name:f.file_name||'ファイル',url:f.file_url,version:f.version_number,sizeBytes:f.file_size_bytes,createdAt:f.created_at})).sort((a,b)=>a.createdAt.localeCompare(b.createdAt))}/>}
      <OrderRelease {...release} mode="start"/>
    </div>}
    const dispatch=<div className="space-y-2">
      {!purchase.length&&<p className="ux-callout">採用見積の工場発注を先に確認してください。</p>}
      {purchase.map(o=><article className="rounded-card border border-[#E2E1DA] bg-white p-4 text-sm" key={o.id}>
        <b>{o.order_no} · {o.snapshot.item_name}</b>
        <p>{o.quantity.toLocaleString('ja-JP')}{o.snapshot.quantity_unit} · {o.factory?.factory_name}</p>
        <div className="mt-2 flex flex-wrap gap-3">
          <Link className="ux-text-action min-h-11 inline-flex items-center" href={`/deals/${deal.id}/production?order=${o.id}`}>製造・検品を確認</Link>
          <Link className="ux-secondary min-h-11" href={`/deals/${deal.id}/shipping?order=${o.id}`}>出荷条件・便・検収を開く</Link>
        </div>
      </article>)}
    </div>
    steps[10]={title:'発注ごとに検品・出荷を確認',body:dispatch}
    steps[11]={title:'便ごとの検収・納品書',body:dispatch}
  }
  const receiptLinks = deliveryNotes?.map(doc=><li key={doc.id} className="flex gap-3 items-center flex-wrap">
    <a className="ux-text-action inline-flex items-center min-h-11" href={`/api/delivery-notes/${encodeURIComponent(doc.id)}/pdf`}
      target="_blank" rel="noreferrer">納品書 {doc.number} ↗</a>
    <span className="text-[13px]">{doc.reference} ・ {doc.quantity.toLocaleString('ja-JP')}{doc.unit}</span>
  </li>)
  const sel = selected
  const step = steps[sel]
  const derivedStage = stageOfStep(work.step - 1)
  const shownStage = Math.max(processStage, derivedStage)
  const selStage = stageOfStep(sel)
  const pills = (n: number) => n === 4 ? (currentIdx === 6 ? [6] : [5]) : n === 9 && (!complete || facts.receipt?.status === 'received') ? [11] : STAGE_STEPS[n - 1]
  const viewStage = (n: number) => { const group = pills(n); return viewStep(group.includes(currentIdx) ? currentIdx : group[0]) }
  const selCurrent = sel === currentIdx
  const subSteps: Record<number,string> = {2:'確認・依頼', 3:'工場回答', 11:'到着・検収', 12:'完了・再注文'}
  const late = needsScheduleReview(outlook)
  const inTransit = party === 'carrier' && !!shipment.shippedOn
  const inProduction = party === 'factory' && currentIdx === 9 && facts.producing
  const taskTitle = inTransit ? '配送中' : party === 'warehouse' ? '入庫待ち' : action.label
  let advice = partner ? `${PARTY[party]}が${partner}します。` : null
  if (followUp) advice = signal ? signalEvidence(signal) : followUp.reason
  else if (financeHold) advice = financeHold.reason
  else if (contracted) advice = action.reason
  else if ((inTransit || inProduction) && outlook.kind === 'missing') advice = outlook.basis
  else if (inTransit) advice = late ? '配送業者に到着予定を確認してください。' : '配達が確認できるまで、受領依頼は不要です。'
  else if (inProduction) advice = late ? '工場に完成予定日を確認してください。' : '工場から完成の連絡が来るまで、操作は不要です。'
  else if (party === 'client' && [2,5,7,11].includes(currentIdx)) advice = 'リンクからの回答を待ちます。'
  else if (deal.simple_status === 'quote_confirmed' && currentIdx === 5) advice = action.reason
  return (
    <div className="deal-work">
      <header className="case-head">
        <div className="case-trail">
          <CaseReturnLink />
          <span>{deal.deal_code}</span>
          <button type="button" aria-expanded={infoOpen} aria-controls="case-info" onClick={() => setInfoOpen(v => !v)}>
            案件情報<ChevronDown size={14} aria-hidden="true" />
          </button>
          <button ref={chatButton} type="button" aria-expanded={contactsOpen} aria-controls="case-contact-records"
            aria-label={contactsOpen ? '会話・連絡記録を閉じる' : '会話・連絡記録を開く'} onClick={() => setContactsOpen(v => !v)}>
            <MessagesSquare size={16}/>トーク{communications.length > 0 ? ' ' + communications.length : ''}
          </button>
        </div>
        <div className="deal-identity">{title}</div>
        <div id="case-info" hidden={!infoOpen}>{caseInfo}</div>
      </header>
      <StageHeader delivery={delivery} indicator={indicator} confirmedArrival={!!handoff?.actualOn || !!delivery.receiptConfirmed} etaFrom={etaFrom} agreedOn={handoff?.agreedOn}
        complete={complete} dealId={deal.id} stage={shownStage} dueDate={dueDate} today={today} outlook={outlook}
        archived={archived} selected={selStage} onSelect={viewStage} minStage={derivedStage}>
        {close => pills(selStage).length > 1 &&
          <div role="group" aria-label="この工程の作業" className="stage-sub">
            {pills(selStage).map(i => <button type="button" key={i} aria-pressed={i === sel} onClick={() => { if (viewStep(i)) close() }}>
              {subSteps[i]}{subStepDone[i] ? ' ✓' : ''}
            </button>)}
          </div>}
      </StageHeader>
      <section aria-label="次の対応" className="case-focus" data-away={!selCurrent} aria-live="polite">
        <div className="case-focus-main">
          <span className="case-owner" data-party={archived ? 'none' : party}>
            {archived ? 'アーカイブ済み' : party === 'none' ? '対応完了' :
              <><span className="sr-only">いまの担当　</span>{PARTY[party]}{responsible && <strong>{responsible}</strong>}</>}
          </span>
          <h2>{archived ? '案件の記録' : followUp?signal?<Link className="ux-primary" href={shippingPath(deal.id,signal)}>{action.label}<ArrowRight size={15}/></Link>
            :reviewReceipts?<Link className="ux-primary" href={`/deals/${deal.id}/shipping`}>{action.label}<ArrowRight size={15}/></Link>
            :<a className="ux-primary" href={'#handoff-'+deal.id} onClick={()=>{
              const section=document.getElementById('handoff-'+deal.id)
              if(section instanceof HTMLDetailsElement) {section.open=true;section.querySelector('summary')?.focus()}
            }}>{action.label}<ArrowRight size={15}/></a>:financeHold ? <Link className="ux-primary" href={`/deals/${deal.id}/settlement`}>{action.label}<ArrowRight size={15} /></Link> : taskTitle}</h2>
          {!archived && !followUp && party === 'warehouse' && <Link className="ux-primary" href={warehouseHref}>{action.label}<ArrowRight size={15} /></Link>}
          {!archived && <CurrentWorkButton key={sel} current={currentIdx} selected={sel} onSelect={viewStep} />}
        </div>
        {!archived && advice && selCurrent && <p>{advice}</p>}
      </section>
      {handoffError&&<p className="ux-callout" role="alert">{handoffError}</p>}
      <HandoffPanel key={deal.id} initial={handoff}
        correspondence={{focusId:params.get('replyTask'),records:communications,context:talkContext,orders:factoryOrders,contactBound:!!deal.contact_id,
          prepare:draft=>{setPreparedMail(draft);setContactChannel('record');setContactsOpen(true)},
          open:(channel)=>{setContactChannel(channel);setContactsOpen(true)}}} dealId={deal.id} readOnly={archived}/>
      <div className="deal-split">
      <div className="min-w-0 flex-1">
      {approvedQuotes.some(q => !q.variant_id) && products.length === 0 && <p role="status" className="mb-3 rounded-[12px] border border-[#E2E1DA] bg-[#FFD8C2] p-3 text-[12px] text-[#351E28]">過去の採用見積には商品・仕様の紐付けがありません。元の見積と帳票は保持しています。閲覧・再発行はできますが、新しい工場発注の前に元資料で仕様を確認し、新しい商品・仕様と見積を登録してください。過去の見積を推測で紐付けないでください。</p>}
      <div id="case-step-work" role="group" aria-label={step.title} tabIndex={-1} className="deal-step">
        {(!selCurrent || archived || selStage !== shownStage) && <div className="case-view">
          <span>表示中　{selStage} {stageLabel(selStage)}</span>
          <h2>{step.title}</h2>
        </div>}
        <div key={sel} className="step-fields">
          <WorkDetails fold={!!financeHold && selCurrent && !archived} title="この工程の明細と操作">
            {sel===12 && deliveryNotes!==undefined && <section aria-label="便ごとの納品書" className="mb-4">
              {receiptLinks?.length ? <>
                <h3 className="font-bold text-sm">納品書　{receiptLinks.length}便</h3>
                <ul>{receiptLinks.slice(0,3)}</ul>
                {receiptLinks.length>3 && <details><summary className="min-h-11 content-center cursor-pointer">ほかの{receiptLinks.length-3}便を表示</summary>
                  <ul>{receiptLinks.slice(3)}</ul></details>}
              </> : <p role="alert" className="ux-callout">発注内容と全便の納品書を照合できません。配送と検収の記録を確認してください。</p>}
              <Link className="ux-text-action inline-flex items-center min-h-11" href={`/deals/${deal.id}/shipping`}>便ごとの検収・送付履歴を確認 →</Link>
            </section>}
            {step.body}
          </WorkDetails>
        </div>
      </div>
      {(selStage===4||selStage===9)&&quotes.length>0&&<FreightPanel dealId={deal.id}/>}
      {selStage === 4 && !facts.offer && <WorkDetails title="以前の方式の原価・見積書">
        <div className="flex gap-4 text-xs underline"><button onClick={() => viewStep(4)}>原価計算</button><button onClick={() => viewStep(6)}>見積書の発行</button></div>
      </WorkDetails>}
      <WorkDetails title="関連記録・履歴と書類">
        <WorkLog key={deal.id} deal={deal.id} code={deal.deal_code} />
        {(offers.length > 0 || agreements.length > 0 || shipment.requestedAt || shipment.shippedOn || inbound.pending || inbound.received) ?
          <nav className="record-links" aria-label="この案件の関連記録">
            {offers.length > 0 && <button type="button" onClick={() => viewStep(5)} aria-current={sel === 5 ? 'page' : undefined}>見積履歴 <span>{offers.length}</span></button>}
            {agreements.length > 0 && <button type="button" onClick={() => viewStep(7)} aria-current={sel === 7 ? 'page' : undefined}>請求・契約 <span>{agreements.length}</span></button>}
            {(shipment.requestedAt || shipment.shippedOn) && <button type="button" onClick={() => viewStep(10)} aria-current={sel === 10 ? 'page' : undefined}>{shipment.shippedOn ? '発送記録' : '発送依頼'}</button>}
            {facts.receipt?.status === 'received' && <a href={`/deals/${deal.id}/delivery-note`} target="_blank" rel="noreferrer">納品書 ↗</a>}
            {inbound.pending + inbound.received > 0 && <Link href={warehouseHref}>倉庫の入庫記録</Link>}
          </nav> : null}
        <h3>変更履歴（{statusHistory.length}）</h3>
        <HistoryList rows={statusHistory} />
        <h3>過去書類（{documents.length}）</h3>
        <DocList docs={documents} />
        <Link href={`/deals/${deal.id}/documents`} className="ux-text-action">帳票履歴を開く</Link>
      </WorkDetails>
      </div>
      <aside ref={chatRef} id="case-contact-records" tabIndex={-1} hidden={!contactsOpen} aria-label="案件の連絡記録">
        <div className="contact-switch">
          <div role="group" aria-label="連絡方法">
            <button type="button" aria-pressed={contactChannel === 'record'} onClick={() => setContactChannel('record')}>メール・記録</button>
            <button type="button" aria-pressed={contactChannel === 'chat'} onClick={() => setContactChannel('chat')}>個別チャット</button>
          </div>
          <button type="button" aria-label="トークを閉じる" className="close-talk" onClick={() => {setContactsOpen(false); chatButton.current?.focus()}}><X size={17}/></button>
        </div>
        <div hidden={contactChannel !== 'record'}>
          <ContactEditor key={deal.id} active={contactsOpen && contactChannel === 'record'}>
            <TalkPanel key={deal.id} dealId={deal.id} talks={communications} context={talkContext} readOnly={archived}
              prepared={preparedMail} closePrepared={()=>setPreparedMail(null)}
              requestedFactory={params.get('panel')==='talk'?params.get('forFactory'):null} />
          </ContactEditor>
        </div>
        <div hidden={contactChannel !== 'chat'}>
          <ContactEditor key={deal.id} active={contactsOpen && contactChannel === 'chat'}>
            <CaseChat key={deal.id} dealId={deal.id} visible={contactsOpen && contactChannel === 'chat'} />
          </ContactEditor>
        </div>
      </aside>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 共通部品
// ---------------------------------------------------------------------------

// 入力や保存結果を勝手に閉じない。今の作業から先へ進んだ場合と、他の工程を参照中の場合を分ける。
function CurrentWorkButton({ selected, current, onSelect }: {
  selected: number; current: number; onSelect: (i: number) => void
}) {
  const [entry] = useState(current)
  const button = useRef<HTMLButtonElement>(null)
  const advanced = selected === entry && current > selected
  useEffect(() => {
    if (!advanced || document.querySelector('dialog[open], [data-case-unsaved="true"]')) return
    button.current?.focus({ preventScroll: true })
    button.current?.closest('section')?.scrollIntoView({ block: 'nearest' })
  }, [advanced])
  if (current === selected) return null
  return <button type="button" ref={button} className={advanced ? 'ux-primary ml-auto' : 'case-return'} onClick={() => onSelect(current)}>
    {advanced ? '次の作業へ' : '今の作業に戻る'}<ArrowRight size={15} />
  </button>
}

function ShipmentTracking({ shipment, carrierShown }: { shipment: DealShipment; carrierShown?: boolean }) {
  const { toast } = useUi()
  const number = shipment.trackingNumber
  async function copyNumber() {
    if (!number) return
    try {
      await navigator.clipboard.writeText(number)
      toast('追跡番号をコピーしました')
    } catch {
      toast('コピーできません。追跡番号を選択してコピーしてください。', 'warn')
    }
  }
  return <div className="case-tracking" role="group" aria-label="配送の確認">
    <span>追跡番号</span><strong>{number || '未登録'}</strong>
    {number && <button type="button" className="ux-secondary" onClick={copyNumber}>番号をコピー</button>}
    {shipment.trackingUrl && /^https:\/\//i.test(shipment.trackingUrl) &&
      <a className="ux-primary" target="_blank" rel="noreferrer" href={shipment.trackingUrl}>荷物を追跡 ↗</a>}
    <span>{(!carrierShown || !shipment.carrier) && (shipment.carrier || '配送業者未登録') + '　'}{shipment.shippedOn?.replaceAll('-', '/')} 発送</span>
  </div>
}

/** ステータスを進めるボタン(dark ピル。今のステップの主ボタンのみ Wasabi) */
function AdvanceButton({
  dealId,
  expected,
  to,
  label,
  primary = false,
  disabled = false,
}: {
  dealId: string
  to: SimpleStatus
  expected: SimpleStatus
  label: string
  primary?: boolean
  disabled?: boolean
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const run = () =>
    startTransition(async () => {
      const r = await updateDealStatus(dealId, to, undefined, expected)
      if (r.success) {
        toast(`ステータスを「${SIMPLE_STATUS_CONFIG[to].label}」に進めました`)
        router.refresh()
      } else {
        toast(r.error || '更新に失敗しました', 'warn')
      }
    })
  return (
    <button
      type="button"
      onClick={run}
      disabled={pending || disabled}
      className={`rounded-full text-[12px] font-bold px-4 py-2 disabled:opacity-40 transition-[filter] hover:brightness-95 ${
        primary ? 'bg-[#E9F056] text-[#666C14] font-extrabold' : 'bg-[#351E28] text-[#C9A2B8]'
      }`}
    >
      {pending ? '…' : label}
    </button>
  )
}

/** ボール(待ち先)を切り替える小ボタン */
function BallButton({ dealId, to, label }: { dealId: string; to: string; label: string }) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const run = () =>
    startTransition(async () => {
      const r = await updateDealField(dealId, 'waiting_on', to)
      if (r.success) {
        toast('待ち先を切り替えました')
        router.refresh()
      } else {
        toast(r.error || '更新に失敗しました', 'warn')
      }
    })
  return (
    <button
      type="button"
      onClick={run}
      disabled={pending}
      className="rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[11px] font-bold px-3 py-1.5 disabled:opacity-40 hover:bg-[#FBFAF6]"
    >
      {pending ? '…' : label}
    </button>
  )
}

function FieldGrid({ children }: { children: React.ReactNode }) {
  return <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6">{children}</div>
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[110px_1fr] gap-2 py-1.5 border-b border-[#EFEFEA] items-center">
      <span className="text-[10.5px] text-[#84787D] font-body">{label}</span>
      <div className="text-[12.5px] min-w-0">{children}</div>
    </div>
  )
}

function Hint({ children, warn = false }: { children: React.ReactNode; warn?: boolean }) {
  return (
    <p
      className={`mt-2.5 text-[11px] leading-relaxed rounded-[12px] px-3 py-2 ${
        warn ? 'bg-[#FFD8C2] text-[#B03616]' : 'bg-[#FBFAF6] text-[#84787D]'
      }`}
    >
      {children}
    </p>
  )
}

const numFmt = (v: number | null | undefined, digits = 2) =>
  v == null
    ? '—'
    : Number(v).toLocaleString(undefined, {
        maximumFractionDigits: digits,
        minimumFractionDigits: 0,
      })

// ---------------------------------------------------------------------------
// ① 案件情報
// ---------------------------------------------------------------------------

function StepDealInfo({ deal }: { deal: FlowDeal }) {
  const save = (field: string) => async (val: string) =>
    updateDealField(deal.id, field, val || null)
  return (
    <div>
      <FieldGrid>
        <Field label="案件名">
          <InlineCell value={deal.deal_name} onSave={save('deal_name')} placeholder="案件名を入力" />
        </Field>
        <Field label="クライアント">
          <InlineCell
            value={deal.client_name_text}
            onSave={save('client_name_text')}
            placeholder="クライアント名"
          />
        </Field>
        <Field label="希望納期">
          <InlineCell
            type="date"
            value={deal.desired_delivery_date}
            onSave={save('desired_delivery_date')}
          />
        </Field>
        <Field label="担当">
          <span className="font-body text-[#351E28]">
            {deal.sales_user?.display_name || '—'}
          </span>
        </Field>
      </FieldGrid>
      <div className="mt-2">
        <p className="text-[10.5px] text-[#84787D] font-body mb-1">メモ</p>
        <InlineCell value={deal.memo} onSave={save('memo')} placeholder="メモ — クリックで編集" />
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ② 仕様
// ---------------------------------------------------------------------------

function StepSpecs({
  confirmedItems,
  deal,
  products,
  variants,
  quotes,
  designFiles,
  catalog,
  options,
  archived,
  onEditorChange,
  onContinue,
}: {
  deal: FlowDeal
  products: DealProduct[]
  variants: DealProductVariant[]
  quotes: BuilderQuote[]
  designFiles: DesignFileRow[]
  catalog: CatalogNode[]
  options: OptionItem[]
  archived?: boolean
  onContinue?: () => void
  confirmedItems: ConfirmationState['items']
  onEditorChange: (editing: boolean) => void
}) {
  return (
    <div className="space-y-4">
      <ProductRegistry confirmedItems={confirmedItems} onContinue={onContinue} dealId={deal.id} products={products} variants={variants} quotes={quotes} catalog={catalog} options={options} readOnly={archived} onEditorChange={onEditorChange} />
      <details className="rounded-card border border-[#E2E1DA] p-3">
        <summary className="min-h-[44px] flex items-center text-[12px] font-bold cursor-pointer">補足メモ・参考資料</summary>
        <InlineCell value={deal.memo} onSave={async v => updateDealField(deal.id, 'memo', v || null)} placeholder="補足メモを入力" />
        <AttachmentGallery dealId={deal.id} initial={designFiles} />
      </details>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ③ RFQ
// ---------------------------------------------------------------------------

function StepRfq({
  actorId,
  deal,
  products,
  variants,
  rfqCount,
  rfqState,
  quotes,
  viewStep,
  confirmation,
  archived,
}: {
  actorId: string
  deal: FlowDeal
  products: DealProduct[]
  variants: DealProductVariant[]
  rfqCount: number
  rfqState: Progress['rfq']
  quotes: BuilderQuote[]
  viewStep: (i: number) => void
  confirmation: ConfirmationState
  archived?: boolean
}) {
  const [modalOpen, setModalOpen] = useState(false)
  // このタブで本人がこの案件の処理を中断したかだけを読む。保存結果は既存の画面で権限を確認して復元。
  const [interrupted, setInterrupted] = useState<'check'|'error'|null>(null)
  useEffect(() => {
    if (modalOpen || archived) return
    try {
      const key = workflowRequestKey(actorId, `rfq/${deal.id}`)
      setInterrupted(readPendingRequest(sessionStorage, key) ? 'check' : null)
    } catch {
      setInterrupted('error')
    }
  }, [actorId, deal.id, archived, modalOpen])
  const unlocked = confirmation.current
  const hasAlternatives = new Set(variants.map(v => v.product_id)).size !== variants.length
  const items = confirmation.items.map((item,i) => ({...item,id:String(i), name:item.name||'商品'}))
  const missing = items.filter(item => !item.quantities.length)
  const canRequest = products.length > 0 && items.length>0 && !missing.length && !confirmation.unavailable
  const confirmPanel = <CustomerConfirmPanel dealId={deal.id} state={confirmation} items={items} canRequest={canRequest} readOnly={archived} />
  const verify = rfqState === 'verify'
  return (
    <div className="space-y-3">
      {!archived && !canRequest && !confirmation.unavailable && <TaskChecklist title="工場への見積依頼" items={[
        {
          label: '商品と見積数量',
          done: canRequest,
          detail: missing.length ? `見積数量がない仕様があります。対象は ${missing.map(p => p.name).join('、')} です。` : '先に商品を登録してください。',
          fix: { name: products.length ? '仕様と数量を直す' : '商品を登録する', run: () => viewStep(1) },
        },
        {
          label: '顧客の確認', done: unlocked,
          detail: '仕様と数量が揃ったら、顧客に確認を依頼します。',
          fix: confirmation.status === 'pending' ? { name: '確認方法を見る', target: 'customer-confirm' } : undefined,
        },
      ]} ready="数量と確認記録が揃いました。" />}
      {!archived && interrupted === 'check' && <div className="ux-callout" role="status">
        <p>前回の見積依頼が保存されたか確認してください。</p>
        <button type="button" className="ux-primary" onClick={() => setModalOpen(true)}>前回の作成結果を確認</button>
      </div>}
      {!archived && interrupted === 'error' && <p role="alert">前回の保存結果をこのタブで読み取れません。重複を防ぐため、見積依頼の作成を止めています。</p>}
      {!archived && unlocked && rfqCount > 0 && !interrupted && (verify ?
        <p className="text-[13px]">工場ごとの送信状態と、別途リンクを渡したかを確認してください。</p>
        : <div className="ux-callout">
          <p>{rfqState === 'waiting' ? '工場の回答待ちです。' : '依頼履歴と届いた単価・梱包条件を照合します。'}</p>
          <button type="button" className="ux-text-action" onClick={() => viewStep(3)}>回答を確認する</button>
        </div>)}
      {hasAlternatives && <p className="text-[13px]">すべての仕様と数量候補を確認します。<CaseStepLink className="underline min-h-11 inline-flex items-center" dealId={deal.id} step={2}>仕様案を見比べる</CaseStepLink></p>}
      {!unlocked && confirmPanel}
      {!archived && unlocked && rfqCount > 0 && <PendingRfqAnswers dealId={deal.id} />}
      {rfqCount > 0 && <RfqHistory dealId={deal.id} />}
      <WorkDetails fold={!unlocked || rfqCount > 0 || !!interrupted}
        title={rfqCount || interrupted ? '工場への追加の依頼・連絡待ちの設定' : '工場への見積は、顧客の確認後に依頼できます'}>
      <section aria-label="工場への見積依頼" className="rounded-[16px] border border-[#E2E1DA] bg-white p-4">
      <div className="flex items-center justify-between gap-2.5 flex-wrap">
        <h3 className="flex flex-wrap items-center gap-2 text-[15px] font-bold">
          {rfqCount || !unlocked ? '工場見積' : `登録商品　${products.length}件`}
        {rfqCount > 0 && (
          <span className="rounded-full bg-[#D7EFFF] text-[#33566F] text-[11px] font-bold px-2.5 py-1">
            {rfqCount}件 作成済み
          </span>
        )}
        </h3>
        <span className="flex flex-wrap gap-2">
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          disabled={archived || products.length===0 || !unlocked || !!interrupted}
          className="min-h-[44px] rounded-full bg-[#E9F056] text-[#666C14] text-[12px] font-bold px-4 py-2 disabled:opacity-40 hover:brightness-95"
        >
          工場に見積を依頼する
        </button>

        </span>
      </div>
      {unlocked && !rfqCount && canRequest && <p className="mt-1 text-[13px] text-[var(--muted)]">
        依頼先の工場、仕様、見積数量を選びます。</p>}
      {!archived && <WorkDetails title="送付後の連絡待ちを手で設定">
        <BallButton dealId={deal.id} to="factory" label="送付済み・連絡待ちを工場に変更" />
      </WorkDetails>}
      </section>
      </WorkDetails>
      {unlocked && confirmPanel}
      {modalOpen && (
        <RfqCreateModal
          dealId={deal.id}
          products={products as unknown as ProductRow[]}
          onClose={() => setModalOpen(false)}
        />
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ④ 工場回答の記録
// ---------------------------------------------------------------------------

function StepFactoryReply({
  deal,
  waiting,
  products,
  variants,
  quotes,
  viewStep,
  archived,
}: {
  waiting: boolean
  deal: FlowDeal
  products: DealProduct[]
  variants: DealProductVariant[]
  quotes: BuilderQuote[]
  viewStep: (i: number) => void
  archived?: boolean
}) {
  const productName = (pid: string) =>
    products.find((p) => p.id === pid)?.description || '商品'

  const unpriced = variants.filter(v => !quotes.some(q => q.variant_id === v.id && hasFactoryPrice(q)))
  const unpacked = variants.filter(v => !unpriced.includes(v) && !hasFactoryReplies([v], quotes))
  return (
    <div className="space-y-3">
      {waiting && <RfqHistory dealId={deal.id} />}
      <WorkDetails fold={waiting} title="工場から回答が届いたら、単価と箱の情報を確認">
        {!archived && <TaskChecklist title="工場回答の照合" items={[
          { label: '商品と仕様', done: !!variants.length, detail: '先に商品・仕様と数量を登録してください。',
            fix: { name: '商品登録を開く', run: () => viewStep(1) } },
          ...(variants.length ? [
            { label: '各仕様の工場単価', done: !unpriced.length,
              detail: `${unpriced.length}案の単価が未入力です。依頼履歴と工場の回答を照合してください。`,
              fix: { name: '単価を確認', target: 'factory-reply-' + unpriced[0]?.id } },
            { label: '単価に対応する梱包条件', done: !unpriced.length && !unpacked.length,
              detail: '送料の確認には、同じ仕様の1箱入数・箱の寸法・総重量を使います。',
              fix: { name: '箱の情報を確認', target: 'factory-reply-' + (unpacked[0] ?? unpriced[0])?.id } },
          ] : []),
        ]} ready={<>回答と梱包条件が揃いました。<button type="button" onClick={() => viewStep(5)}>価格提示を開く</button></>} />}
        {variants.map((v) => (
          <VariantReplyCard
            key={v.id}
            deal={deal}
            label={`${productName(v.product_id)} / ${v.variant_label || 'バリエ'}`}
            variant={v}
            quotes={quotes.filter((q) => q.variant_id === v.id)}
          />
        ))}
        {!archived && <WorkDetails title="回答後の連絡待ちを手で設定"><BallButton dealId={deal.id} to="us" label="回答を記録済み・連絡待ちを運営に変更" /></WorkDetails>}
      </WorkDetails>
    </div>
  )
}

function VariantReplyCard({
  deal,
  label,
  variant,
  quotes,
}: {
  deal: FlowDeal
  label: string
  variant: DealProductVariant
  quotes: BuilderQuote[]
}) {
  const router = useRouter()
  const { toast } = useUi()
  const [pending, startTransition] = useTransition()
  const [qty, setQty] = useState('')
  const [price, setPrice] = useState('')

  const saveVariant = (field: string) => async (val: string) =>
    updateVariantField(variant.id, field, val || null)
  const saveQuote = (quoteId: string, field: string) => async (val: string) =>
    updateQuoteField(quoteId, field, val || null)

  const addPattern = () => {
    if (!hasFactoryPrice({ quantity: Number(qty), factory_unit_price_usd: Number(price) })) {
      toast('数量は正の整数、工場単価は0より大きい数を入力してください', 'warn')
      return
    }
    startTransition(async () => {
      const r = await createQuote({
        deal_id: deal.id,
        variant_id: variant.id,
        quantity: Number(qty),
        factory_unit_price_usd: Number(price),
      })
      if (r.error) toast(r.error, 'warn')
      else {
        toast('数量パターンを追加しました')
        setQty('')
        setPrice('')
        router.refresh()
      }
    })
  }

  return (
    <div id={`factory-reply-${variant.id}`} tabIndex={-1} className="rounded-[12px] border border-[#E2E1DA]">
      <div className="px-3 py-2 bg-[#FBFAF6] rounded-t-[12px] text-[12px] font-bold text-[#351E28]">
        {label}
      </div>

      {/* カートン情報(送料計算の前提) */}
      <div className="px-3 py-2 border-b border-[#EFEFEA]">
        <p className="text-[10px] font-bold text-[#84787D] mb-1">
          カートン情報(工場に確認 — 送料計算に必須)
        </p>
        <div className="flex items-center gap-1.5 flex-wrap text-[11.5px]">
          <span className="text-[#84787D]">PCS/CTN</span>
          <span className="w-[72px]">
            <InlineCell type="number" align="right" value={variant.pcs_per_carton}
              onSave={saveVariant('pcs_per_carton')} />
          </span>
          <span className="text-[#84787D] ml-2">箱 巾×高×奥(cm)</span>
          <span className="w-[56px]">
            <InlineCell type="number" align="right" value={variant.carton_width_cm}
              onSave={saveVariant('carton_width_cm')} />
          </span>
          <span className="text-[#84787D]">×</span>
          <span className="w-[56px]">
            <InlineCell type="number" align="right" value={variant.carton_height_cm}
              onSave={saveVariant('carton_height_cm')} />
          </span>
          <span className="text-[#84787D]">×</span>
          <span className="w-[56px]">
            <InlineCell type="number" align="right" value={variant.carton_depth_cm}
              onSave={saveVariant('carton_depth_cm')} />
          </span>
          <span className="text-[#84787D] ml-2">G.W(kg)</span>
          <span className="w-[64px]">
            <InlineCell type="number" align="right" value={variant.gross_weight_kg}
              onSave={saveVariant('gross_weight_kg')} />
          </span>
        </div>
      </div>

      {/* 数量パターン(単価・型代・MOQ) */}
      <div className="overflow-x-auto">
        <table className="w-full text-[11.5px] font-body" style={{ fontVariantNumeric: 'tabular-nums' }}>
          <thead>
            <tr className="text-[#84787D] text-[10px] font-bold border-b border-[#EFEFEA]">
              <th className="text-right px-3 py-1.5">数量</th>
              <th className="text-right px-2 py-1.5">工場単価$</th>
              <th className="text-right px-2 py-1.5">型代$</th>
              <th className="text-right px-2 py-1.5">MOQ</th>
              <th className="text-right px-2 py-1.5">工場提示送料$</th>
            </tr>
          </thead>
          <tbody>
            {quotes.map((q) => (
              <tr key={q.id} className="border-b border-[#EFEFEA] last:border-b-0">
                <td className="px-3 py-1 text-right font-bold">
                  <InlineCell type="number" align="right" value={q.quantity}
                    onSave={saveQuote(q.id, 'quantity')} />
                </td>
                <td className="px-2 py-1 text-right">
                  <InlineCell type="number" align="right" value={q.factory_unit_price_usd}
                    onSave={saveQuote(q.id, 'factory_unit_price_usd')} />
                </td>
                <td className="px-2 py-1 text-right">
                  <InlineCell type="number" align="right" value={q.plate_fee_usd}
                    onSave={saveQuote(q.id, 'plate_fee_usd')} />
                </td>
                <td className="px-2 py-1 text-right">
                  <InlineCell type="number" align="right" value={q.moq}
                    onSave={saveQuote(q.id, 'moq')} />
                </td>
                <td className="px-2 py-1 text-right">
                  <InlineCell type="number" align="right" value={q.factory_calculated_freight_usd}
                    onSave={saveQuote(q.id, 'factory_calculated_freight_usd')} />
                </td>
              </tr>
            ))}
            {quotes.length === 0 && (
              <tr>
                <td colSpan={5} className="px-3 py-2 text-[#84787D]">
                  数量パターンがまだありません — 下の欄から追加
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* パターン追加 */}
      <div className="px-3 py-2 border-t border-[#EFEFEA] flex items-center gap-2 flex-wrap">
        <input
          type="number"
          aria-label="追加する見積の数量"
          min="1"
          step="1"
          value={qty}
          onChange={(e) => setQty(e.target.value)}
          placeholder="数量"
          className="w-[90px] text-right fc-num bg-[#EFEFEA] rounded-[12px] px-2.5 py-1.5 text-[11.5px] border border-transparent outline-none focus:border-[#351E28]"
        />
        <input
          type="number"
          step="0.001"
          aria-label="追加する見積の工場単価（米ドル）"
          min="0.001"
          value={price}
          onChange={(e) => setPrice(e.target.value)}
          placeholder="工場単価$"
          className="w-[100px] text-right fc-num bg-[#EFEFEA] rounded-[12px] px-2.5 py-1.5 text-[11.5px] border border-transparent outline-none focus:border-[#351E28]"
        />
        <button
          type="button"
          onClick={addPattern}
          disabled={pending || !qty || !price}
          className="rounded-full bg-[#351E28] text-[#C9A2B8] text-[11px] font-bold px-3 py-1.5 disabled:opacity-40 hover:brightness-95"
        >
          {pending ? '…' : '+ 数量パターンを追加'}
        </button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ⑤ 原価(自動計算の確認)
// ---------------------------------------------------------------------------

function StepCost({
  products,
  variants,
  quotes,
  cartonReady,
}: {
  products: DealProduct[]
  variants: DealProductVariant[]
  quotes: BuilderQuote[]
  cartonReady: number
}) {
  const rows = useMemo(
    () =>
      quotes
        .filter((q) => q.quantity != null && q.factory_unit_price_usd != null)
        .map((q) => {
          const v = variants.find((x) => x.id === q.variant_id)
          const p = v ? products.find((x) => x.id === v.product_id) : null
          const freight =
            (Number(q.factory_calculated_freight_usd) || 0) +
            (Number(q.domestic_china_freight_usd) || 0) +
            (Number(q.china_freight_usd) || 0)
          return { q, freight, name: [p?.description, v?.variant_label].filter(Boolean).join(' / ') || '案件全体' }
        }),
    [quotes, variants, products]
  )

  return (
    <div>
      <p className="text-[12px] font-body text-[#351E28]">
        単価とカートン情報が入ると、容積重量→中国運賃→原価合計まで自動で計算されます。ここは確認だけです。
      </p>
      {rows.length === 0 ? (
        <Hint>④で数量と工場単価を入力すると、ここに原価が並びます。</Hint>
      ) : (
        <div className="mt-2 overflow-x-auto rounded-[12px] border border-[#E2E1DA]">
          <table className="w-full text-[11.5px] font-body" style={{ fontVariantNumeric: 'tabular-nums' }}>
            <thead>
              <tr className="bg-[#FBFAF6] text-[#84787D] text-[10px] font-bold border-b border-[#E2E1DA]">
                <th className="text-left px-3 py-1.5">対象</th>
                <th className="text-right px-2 py-1.5">数量</th>
                <th className="text-right px-2 py-1.5">単価$</th>
                <th className="text-right px-2 py-1.5">型代$</th>
                <th className="text-right px-2 py-1.5">送料計$</th>
                <th className="text-right px-2 py-1.5">原価合計$</th>
                <th className="text-right px-3 py-1.5">原価単価$</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(({ q, freight, name }, i) => (
                <tr key={q.id} className={`border-b border-[#EFEFEA] last:border-b-0 ${i % 2 ? 'bg-[#FBFAF6]' : 'bg-white'}`}>
                  <td className="px-3 py-1.5">{name}</td>
                  <td className="px-2 py-1.5 text-right fc-num font-bold">{numFmt(q.quantity, 0)}</td>
                  <td className="px-2 py-1.5 text-right fc-num">{numFmt(q.factory_unit_price_usd, 3)}</td>
                  <td className="px-2 py-1.5 text-right fc-num">{numFmt(q.plate_fee_usd)}</td>
                  <td className="px-2 py-1.5 text-right fc-num">{freight > 0 ? numFmt(freight) : '—'}</td>
                  <td className="px-2 py-1.5 text-right fc-num font-bold">{numFmt(q.total_cost_usd)}</td>
                  <td className="px-3 py-1.5 text-right fc-num">{numFmt(q.unit_cost_usd, 4)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {variants.length > 0 && cartonReady < variants.length && (
        <Hint warn>
          カートン情報が入っていないバリエは送料 0 のまま計算されています。④に戻って入力してください。
        </Hint>
      )}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ⑥ 売値(掛率→粗利)
// ---------------------------------------------------------------------------

function StepPricing({
  dealHead,
  products,
  variants,
  quotes,
}: {
  dealHead: DealHead
  products: DealProduct[]
  variants: DealProductVariant[]
  quotes: BuilderQuote[]
}) {
  const dealLevel = quotes.filter((q) => !q.variant_id)
  const byVariant = new Map<string, BuilderQuote[]>()
  for (const q of quotes) {
    if (!q.variant_id) continue
    const list = byVariant.get(q.variant_id) || []
    list.push(q)
    byVariant.set(q.variant_id, list)
  }
  return (
    <div>
      <p className="text-[12px] font-body text-[#351E28] mb-2">
        掛率(原価÷売値)を入れると売単価と粗利率が出ます。よければ「この価格で採用」。
      </p>
      {dealLevel.length > 0 && <QuoteTable deal={dealHead} quotes={dealLevel} />}
      {variants.map((v) => (
        <VariantQuoteTable
          key={v.id}
          deal={dealHead}
          variant={v as unknown as VariantHead}
          quotes={byVariant.get(v.id) || []}
        />
      ))}
      {quotes.length === 0 && <Hint>④⑤で原価ができると、ここで売値を組み立てられます。</Hint>}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ⑦ 見積書 / ⑧ 請求書
// ---------------------------------------------------------------------------

function DocList({ docs }: { docs: FlowDocument[] }) {
  if (docs.length === 0) return null
  return (
    <ul className="mb-2 space-y-1">
      {docs.map((d) => (
        <li key={d.id} className="text-[11.5px] font-body flex items-center gap-2">
          <span className="fc-num text-[#351E28] font-bold">{d.document_number || '—'}</span>
          <span className="text-[#84787D] fc-num">{formatDate(d.created_at)}</span>
          {d.file_url && (
            <a
              href={d.file_url}
              target="_blank"
              rel="noreferrer"
              className="text-[#33566F] font-bold no-underline hover:underline"
            >
              開く →
            </a>
          )}
        </li>
      ))}
    </ul>
  )
}

function StepQuoteDoc({
  deal,
  docs,
  statusIdx,
  canIssue,
}: {
  deal: FlowDeal
  docs: FlowDocument[]
  statusIdx: number
  canIssue: boolean
}) {
  const [modalOpen, setModalOpen] = useState(false)
  return (
    <div>
      <DocList docs={docs} />
      <div className="flex items-center gap-2.5 flex-wrap">
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          disabled={!canIssue}
          className="disabled:opacity-40 min-h-[44px] rounded-full bg-[#E9F056] text-[#666C14] text-[12px] font-bold px-4 py-2 hover:brightness-95"
        >
          見積書をつくる
        </button>
        <BallButton dealId={deal.id} to="client" label="送った → クライアント待ちに" />
        {statusIdx < 1 && (
          <AdvanceButton expected={deal.simple_status} dealId={deal.id} to="quote_confirmed" label="承認された → 見積確定へ" disabled={!canIssue || docs.length === 0} />
        )}
      </div>
      <Hint>
        修正依頼が来たら ④工場回答〜⑦見積書 をもう一周します(サンプル製作もこのループの中)。承認をもらえたら「見積確定」へ。
      </Hint>
      {modalOpen && <DocumentModal dealId={deal.id} onClose={() => setModalOpen(false)} />}
    </div>
  )
}

function StepInvoice({
  deal,
  docs,
  statusIdx,
  canIssue,
}: {
  deal: FlowDeal
  docs: FlowDocument[]
  statusIdx: number
  canIssue: boolean
}) {
  const [modalOpen, setModalOpen] = useState(false)
  return (
    <div>
      <h3 className="mb-2 border-t pt-3 text-sm font-semibold">旧方式の帳票・支払記録</h3>
      <DocList docs={docs} />
      <div className="flex items-center gap-2.5 flex-wrap">
        <button
          type="button"
          onClick={() => setModalOpen(true)}
          disabled={!canIssue}
          className="disabled:opacity-40 min-h-[44px] rounded-full bg-[#E9F056] text-[#666C14] text-[12px] font-bold px-4 py-2 hover:brightness-95"
        >
          請求書をつくる
        </button>
        <BallButton dealId={deal.id} to="client" label="送った → クライアント待ちに" />
        {statusIdx === 1 && (
          <AdvanceButton expected={deal.simple_status} dealId={deal.id} to="paid" label="支払条件を確認した → 発注準備へ" disabled={!canIssue || docs.length === 0} />
        )}
      </div>
      {modalOpen && <DocumentModal dealId={deal.id} initialType="invoice" onClose={() => setModalOpen(false)} />}
    </div>
  )
}

// ---------------------------------------------------------------------------
// ⑨ 前払い・入稿データ
// ---------------------------------------------------------------------------

function StepDataCheck({
  deal,
  designFiles,
  statusIdx,
}: {
  deal: FlowDeal
  designFiles: DesignFileRow[]
  statusIdx: number
}) {
  return (
    <div>
      <p className="text-[12px] font-body text-[#351E28] mb-2">
        顧客との支払条件と必要な実着金を確認したら、工場との合意条件に従って手動支払を行います。並行して最終入稿データをここに集め、工場と最終確認します。
      </p>
      <AttachmentGallery dealId={deal.id} initial={designFiles} />
      <div className="mt-2.5 flex items-center gap-2.5 flex-wrap">
        <BallButton dealId={deal.id} to="client" label="データ待ち → クライアント待ちに" />
        {statusIdx === 2 && (
          <AdvanceButton
            expected={deal.simple_status}
            dealId={deal.id}
            to="data_confirmed"
            label="最終確認できた → 入稿データ確認完了へ"
            primary
          />
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ⑩〜⑫ 製作・輸送・到着
// ---------------------------------------------------------------------------

function StepProduction({ deal, statusIdx, quotes, orders, factories }: { deal: FlowDeal; statusIdx: number; quotes: BuilderQuote[]; orders: FactoryOrderRow[]; factories: ChoosingFactory[] }) {
  const approved = quotes.filter(q => q.status === 'approved')
  const allOrdered = approved.length > 0 && approved.every(q => orders.some(o => o.source_quote_id === q.id && o.status === 'ordered'))
  return <div className="space-y-3">
    <p className="text-[12px] text-[#351E28]">採用見積の数量・工場単価・仕様を保存して発注します。発注内容は選択した工場のポータルへ表示されます。メールは送信しません。</p>
    {approved.length === 0 && <Link href={`/deals/${deal.id}/quote-builder`} className="text-[13px] underline">先に見積を採用する →</Link>}
    {approved.map(q => <FactoryOrderLine key={q.id} quote={q} order={orders.find(o => o.source_quote_id === q.id && o.status === 'ordered')} factories={factories} />)}
    <div className="flex gap-2 flex-wrap">
      {statusIdx === 3 && <AdvanceButton expected={deal.simple_status} dealId={deal.id} to="in_production" label="発注内容を確認した → 製作中へ" disabled={!allOrdered} primary />}
      <BallButton dealId={deal.id} to="factory" label="ボールを工場待ちに" />
    </div>
    {!allOrdered && <p className="text-[11px] text-[#84787D]">採用した各見積の発注を保存すると製作へ進めます。</p>}
  </div>
}

function FactoryOrderLine({ quote, order, factories, kind, confirmPO=false }: { kind?:SpecKind;confirmPO?:boolean;quote: BuilderQuote; order?: FactoryOrderRow; factories: ChoosingFactory[] }) {
  const [confirmed,check]=useState(false)
  const [factoryId, setFactoryId] = useState(quote.factory_id || '')
  const chosen = factories.find(item => item.id === factoryId)
  const eligibility = chosen ? reviewForOrder(chosen.marks, kind, quantityUnit(quote.quantity_unit)) : null
  const held = !chosen || !!eligibility?.blocked
  const [pending, start] = useTransition()
  const router = useRouter(); const { toast } = useUi()
  if (order) return <div className="rounded-[12px] border border-[#AEB8A0] bg-[#FBFAF6] p-3 text-[12px]" role="status">発注済み {order.order_no} · {order.factory?.factory_name || factories.find(f => f.id === order.factory_id)?.factory_name} · {order.quantity.toLocaleString()} {quantityUnit(order.snapshot.quantity_unit)} · 工場単価 ${Number(order.unit_price_usd).toFixed(4)}
    <Link href={`/deals/${order.deal_id}/production?order=${order.id}`} prefetch={false}
      className="ux-text-action flex w-fit items-center min-h-11" aria-label={`発注 ${order.order_no} の条件・着金・製造を確認`}>
      この発注の条件・着金・製造を確認 →
    </Link>
  </div>
  return <div className="rounded-[12px] border border-[#E2E1DA] p-3 flex gap-2 flex-wrap items-center">
    <span className="text-[12px]">見積 v{quote.version} · {quote.quantity?.toLocaleString()} {quantityUnit(quote.quantity_unit)} · 工場単価 ${Number(quote.factory_unit_price_usd).toFixed(4)}</span>
    <select aria-label={`見積v${quote.version}の発注先工場`} value={factoryId} disabled={pending || !!quote.factory_id} onChange={e => setFactoryId(e.target.value)} className="min-h-11 rounded-[10px] border border-[#E2E1DA] px-3 text-[12px]"><option value="">発注先工場を選ぶ</option>{factories.map(f => <option key={f.id} value={f.id}>{f.factory_name}</option>)}</select>
    {eligibility&&<div role="status" className="basis-full text-sm">{eligibility.text}
      {eligibility.blocked&&<Link href={'/master?tab=factories&id='+factoryId+'&review=1'} className="ux-text-action inline-flex items-center min-h-11 ml-2">工場の評価を確認 →</Link>}
    </div>}
    {confirmPO&&!held&&<label className="inline-flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" checked={confirmed} onChange={e=>check(e.target.checked)}/>仕様・数量・発注先を確認しました</label>}
    <button type="button" disabled={pending || held || !factoryId || !quote.variant_id || (confirmPO&&!confirmed)} className="min-h-11 rounded-full bg-[#351E28] text-[#C9A2B8] px-4 text-[12px] font-bold disabled:opacity-50" onClick={() => start(async () => { const r = await createFactoryOrder(quote.id, factoryId); if (r.success) { toast('工場発注を保存しました'); router.refresh() } else toast(r.error || '発注を保存できませんでした', 'warn') })}>{pending ? '保存中…' : 'この内容で工場に発注する'}</button>
  </div>
}

function StepShipping({ deal, statusIdx, orders }: { deal: FlowDeal; statusIdx: number; orders: FactoryOrderRow[] }) {
  return (
    <div className="flex items-center gap-2.5 flex-wrap">
      {orders.filter(o => o.status === 'ordered').map(o => <OrderInboundButton key={o.id} order={o} />)}
      {statusIdx === 4 && (
        <AdvanceButton expected={deal.simple_status} dealId={deal.id} to="shipped" label="工場が発送した → 工場発送完了へ" primary />
      )}
      <Link
        href={`/inventory?tab=inbound&deal=${deal.id}`}
        className="rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[11px] font-bold px-3 py-1.5 no-underline hover:bg-[#FBFAF6]"
      >
        追跡番号つきの入庫予定をつくる →
      </Link>
      <span className="text-[11px] text-[#84787D] font-body">
        入庫予定にするとロジ会社が追跡→着荷検収まで引き継げます
      </span>
    </div>
  )
}

function OrderInboundButton({ order }: { order: FactoryOrderRow }) {
  const [pending, start] = useTransition(); const [saved, setSaved] = useState(false)
  const { toast } = useUi(); const router = useRouter()
  const register = () => start(async () => {
    const result = await createInboundForFactoryOrder(order.id)
    if (!result.success) return toast(result.error || '入庫予定を保存できませんでした','warn')
    setSaved(true)
    toast('発注の数量・仕様で入庫予定を保存しました')
    router.refresh()
  })
  return <div>
    <button type="button" disabled={pending || saved}
      className="min-h-11 rounded-full border border-[#351E28] px-4 text-[12px] disabled:opacity-50" onClick={register}>
      {pending ? '保存中…' : saved ? '入庫予定を保存済み' : `${order.order_no} を入庫予定にする`}
    </button>
    {order.expected_delivery_date && !saved && <p className="hub-note">入庫予定日は発注時の希望納期（{formatDate(order.expected_delivery_date)}）から転記されます。</p>}
  </div>
}

function StepArrival({ deal, statusIdx }: { deal: FlowDeal; statusIdx: number }) {
  return (
    <div>
      <p className="text-[12px] font-body text-[#351E28]">
        到着したら検品。直接納品する分はそのまま納品、倉庫に保管する分は在庫に入庫を記録します。
      </p>
      <div className="mt-2 flex items-center gap-2.5 flex-wrap">
        <Link
          href={`/inventory?tab=inbound&deal=${deal.id}`}
          className="rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[11.5px] font-bold px-3.5 py-2 no-underline hover:bg-[#FBFAF6]"
        >
          この案件の入庫予定・入庫を記録 →
        </Link>
        {statusIdx === 5 && (
          <AdvanceButton expected={deal.simple_status} dealId={deal.id} to="delivered" label="納品できた → 納品完了へ" primary />
        )}
      </div>
    </div>
  )
}

// ---------------------------------------------------------------------------
// ⑬ 完了
// ---------------------------------------------------------------------------

function StepDone({ deal }: { deal: FlowDeal }) {
  const router = useRouter()
  const { toast } = useUi()
  const [confirming, setConfirming] = useState(false)
  const [pending, startTransition] = useTransition()

  const archive = () =>
    startTransition(async () => {
      const r = await archiveDeal(deal.id, 'completed', null)
      if (r.success) {
        toast('案件をアーカイブしました')
        router.push('/deals')
      } else {
        toast(r.error || 'アーカイブに失敗しました', 'warn')
        setConfirming(false)
      }
    })

  if (deal.simple_status !== 'delivered') {
    return <Hint>納品を確認して「納品完了」に進めてから、完了としてアーカイブできます。</Hint>
  }
  return (
    <div className="flex items-center gap-2.5 flex-wrap">
      <RepeatDealButton dealId={deal.id} dealName={deal.deal_name} />
      {confirming ? (
        <>
          <button
            type="button"
            onClick={archive}
            disabled={pending}
            className="rounded-full bg-[#351E28] text-[#C9A2B8] text-[11.5px] font-bold px-3.5 py-2 disabled:opacity-40"
          >
            {pending ? '…' : '本当にアーカイブする'}
          </button>
          <button
            type="button"
            onClick={() => setConfirming(false)}
            className="rounded-full bg-white border border-[#E2E1DA] text-[#84787D] text-[11.5px] font-bold px-3 py-2"
          >
            やめる
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[11.5px] font-bold px-3.5 py-2 hover:bg-[#FBFAF6]"
        >
          完了としてアーカイブ
        </button>
      )}
      <span className="text-[11px] text-[#84787D] font-body">
        同じ仕様の再注文は「リピート注文」で新しい案件がすぐできます
      </span>
    </div>
  )
}

// ---------------------------------------------------------------------------
// 履歴(簡易タイムライン)
// ---------------------------------------------------------------------------

const HISTORY_KIND_LABEL: Record<string, string> = {
  status: 'ステータス',
  edit: '編集',
  variant: 'バリエ',
  attachment: '添付',
  comm: '通信',
  fee: '費用',
}

function HistoryList({ rows }: { rows: FlowHistoryRow[] }) {
  if (rows.length === 0)
    return <p className="text-[11.5px] text-[#84787D] font-body py-2">まだ履歴がありません</p>
  return (
    <ul className="space-y-1.5 border-l-2 border-[#E2E1DA] pl-3">
      {rows.map((h) => {
        const from = h.from_simple_status ? SIMPLE_STATUS_CONFIG[h.from_simple_status]?.label : null
        const to = h.to_simple_status ? SIMPLE_STATUS_CONFIG[h.to_simple_status]?.label : null
        return (
          <li key={h.id} className="text-[11px] font-body flex items-baseline gap-2 flex-wrap">
            <span className="fc-num text-[#84787D]">{formatDate(h.changed_at)}</span>
            <span className="text-[9.5px] uppercase tracking-wider text-[#84787D]">
              {HISTORY_KIND_LABEL[h.kind || 'status'] || h.kind}
            </span>
            <span className="text-[#351E28]">
              {from && to ? `${from} → ${to}` : to || h.note || '—'}
            </span>
            {h.changer?.display_name && (
              <span className="text-[10px] text-[#84787D]">by {h.changer.display_name}</span>
            )}
          </li>
        )
      })}
    </ul>
  )
}
