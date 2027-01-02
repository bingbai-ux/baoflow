import {loadHandoffSummaries} from '@/lib/handoffs/load'
import {financeNextAction,type FinanceEvidence} from '@/lib/deals/finance-next-action'
import { presentWorkspace } from '@/components/shell/present-workspace'
import { createClient } from '@/lib/supabase/server'
import { redirect, notFound } from 'next/navigation'
import Link from 'next/link'
import { WaitingOnBadge } from '@/components/deals/waiting-on-badge'
import { DealFlow, type FlowDocument, type FlowHistoryRow } from '@/components/deals/deal-flow'
import { listDesignFiles } from '@/lib/actions/designs'
import { listFactoryOrders } from '@/lib/actions/factory-orders'
import { listFactoriesForRfq } from '@/lib/actions/rfq'
import { listCatalog } from '@/lib/actions/catalog'
import { listOptionItems } from '@/lib/actions/product-master'
import { getConfirmationState } from '@/lib/actions/customer-confirmation'
import { getFactoryExtras, listPriceOffers } from '@/lib/actions/price-offer'
import { listOrderAgreements } from '@/lib/actions/order-agreement'
import { listIssuerChoices } from '@/lib/actions/issuer-companies'
import { getDealIntake } from '@/lib/actions/deal-intake'
import { getDealProduction } from '@/lib/actions/deal-production'
import { getDealShipment } from '@/lib/actions/deal-shipment'
import { listDealReceipts } from '@/lib/actions/deal-receipt'
import { getTalkContext } from '@/lib/actions/deal-talk'
import { conversationRow } from '@/lib/process/talk-content'
import type { DealCommunication } from '@/lib/types'
import { approvedAmount, waitingLabel } from '@/lib/deals/case-workspace'
import { readPages } from '@/lib/supabase/read-pages'
import { completedNotes, type DeliveryNoteRow } from '@/lib/shipping/completed-notes'
import { inventoryProgress, invoiceTotal, rfqProgress, type RfqEvidence } from '@/lib/process/work'
import { formatJPY } from '@/lib/utils/format'
import { todayInJapan } from '@/lib/process/stages'

// Sprint 10 (#18): 案件詳細 =「一本の線」。
// 問い合わせ→仕様→RFQ→工場回答→原価→売値→見積書→入金→入稿→製作→輸送→到着→完了 の
// 13ステップから1工程を選び、その場で開いて入力する。

interface Props {
  params: Promise<{ id: string }>
}

export default function DealDetailPage(props: Props) {
  return presentWorkspace(content(props))
}

async function content({ params }: Props) {
  const { id } = await params
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: deal, error: dealError } = await supabase
    .from('deals')
    .select(
      `
      id,
      deal_code,
      deal_name,
      client_name_text,
      client_id,
      contact_id,
      brand_text,
      desired_delivery_date,
      memo,
      simple_status,
      process_stage,
      archived_at,
      waiting_on,
      created_at,
      last_activity_at,
      sales_user:profiles!deals_sales_user_id_fkey(display_name)
    `
    )
    .eq('id', id)
    .single()

  if (dealError && dealError.code !== 'PGRST116') throw new Error('Deal could not be loaded')
  if (!deal) notFound()

  // 認証と案件へのアクセスを確認してから、互いに依存しない読み込みを同時に開始する。
  const [
    factoryOrderResult, factories, options, confirmation, offers, factoryExtras, agreements, issuers, intake, production, shipment, receipts, talkContext, settings, finance, schedule,
    { rows: products, error: productsError },
    { rows: variantsRaw, error: variantsError },
    { rows: quotes, error: quotesError },
    designFiles,
    catalog,
    { rows: statusHistory, error: historyError },
    { rows: communications, error: communicationsError },
    { rows: documents, error: documentsError },
    { rows: requests, error: rfqError },
    inbound,
  ] = await Promise.all([
    listFactoryOrders(id), listFactoriesForRfq(), listOptionItems(), getConfirmationState(id), listPriceOffers(id), getFactoryExtras(id), listOrderAgreements(id), listIssuerChoices(), getDealIntake(id), getDealProduction(id), getDealShipment(id), listDealReceipts(id), getTalkContext(id),
    supabase.from('system_settings').select('default_exchange_rate, default_tax_rate, default_cost_ratio').limit(1).maybeSingle(),
    supabase.rpc('staff_client_finance_summary',{p_deal_id:id}), loadHandoffSummaries(supabase,[id]),
    readPages((from,to)=>supabase
      .from('deal_products')
      .select('*', { count: 'exact' })
      .eq('deal_id', id)
      .order('sort_order', { ascending: true, nullsFirst: false })
      .order('product_no', { ascending: true })
      .order('id').range(from,to)),
    readPages((from,to)=>supabase
      .from('deal_product_variants')
      .select('*, deal_products!inner(deal_id)', { count: 'exact' })
      .eq('deal_products.deal_id', id)
      .order('variant_order', { ascending: true })
      .order('created_at', { ascending: true })
      .order('id').range(from,to)),
    readPages((from,to)=>supabase
      .from('deal_quotes')
      .select('*,factory:factories(factory_name)', { count: 'exact' })
      .eq('deal_id', id)
      .order('quantity', { ascending: true })
      .order('id').range(from,to)),
    listDesignFiles(id),
    listCatalog(),
    readPages((from,to)=>supabase
      .from('deal_status_history')
      .select(
        'id, from_simple_status, to_simple_status, changed_at, note, kind, changer:profiles!deal_status_history_changed_by_fkey(display_name)', { count: 'exact' })
      .eq('deal_id', id)
      .order('changed_at', { ascending: false })
      .order('id').range(from,to)),
    readPages((from,to)=>supabase
      .from('deal_communications')
      .select('*, delivery:phase1_talk_receipts!communication_id(deal_id,communication_id,status,party,factory_id,created_by,handoff_source)', { count: 'exact' })
      .eq('deal_id', id)
      .order('occurred_at', { ascending: false })
      .order('id').range(from,to)),
    readPages((from,to)=>supabase
      .from('documents')
      .select('id, document_type, document_number, file_url, created_at', { count: 'exact' })
      .eq('deal_id', id)
      .order('created_at', { ascending: false })
      .order('id').range(from,to)),
    readPages<RfqEvidence>((from, to) => supabase
      .from('rfq_requests')
      .select('id,status,rfq_factory_invitations(invitation_sent_at,responded_at,rfq_email_receipts(status))', { count: 'exact' })
      .eq('deal_id', id).order('id').range(from, to).returns<RfqEvidence[]>()),
    readPages((from,to)=>supabase.from('inbound_shipments').select('id,status',{count:'exact'})
      .eq('deal_id',id).order('id').range(from,to)),
  ])

  if (settings.error || !settings.data || settings.data.default_tax_rate == null) throw new Error('Settings could not be loaded')
  if (factoryOrderResult.error) throw new Error('Factory orders could not be loaded')
  const rfqCount = requests.length
  if ([productsError, variantsError, quotesError, historyError, communicationsError, documentsError, rfqError, inbound.error].some(Boolean)) throw new Error('Deal workflow data could not be loaded')

  const hasLegacyQuotes=(quotes||[]).some(q=>!q.variant_id)
  const legacy=hasLegacyQuotes?await readPages((from,to)=>supabase
    .from('deal_specifications').select('id,product_name,product_category,height_mm,width_mm,depth_mm,material_category,printing_method,print_colors,processing_list',{count:'exact'})
    .eq('deal_id',id).order('id').range(from,to)):{rows:[],error:null}
  if(legacy.error)throw new Error('Legacy specifications could not be loaded')
  if(finance.error)throw new Error('Financial workflow facts could not be loaded')
  const signed=agreements.find(a=>a.status==='agreed'&&a.snapshot.settlement==='portal')
  const financeHold=financeNextAction((finance.data||[]) as FinanceEvidence[],
    signed&&deal.simple_status==='delivered'?signed.snapshot.total_jpy??null:undefined)
  const activePOs=factoryOrderResult.orders.filter(o=>o.status==='ordered'&&o.snapshot.spec_revision)
  const needsNotes=!!signed && deal.simple_status==='delivered'
  const [readiness,issued]=await Promise.all([
    activePOs.length?supabase.rpc('phase1_order_readiness',{p_deal_id:id}):{data:[],error:null},
    needsNotes && activePOs.length ? readPages<DeliveryNoteRow>((from,to)=>supabase
      .from('shipment_plans')
      .select(`id,deal_id,client_id,order_id,quantity,fulfillment_loads!inner(shipping_ref),
        shipment_delivery_documents(id,document_number,client:snapshot->>client_id,plan:snapshot->>plan_id,
          units:snapshot->>quantity_unit,qty:snapshot->>quantity,ref:snapshot->>shipping_ref)`,{count:'exact'})
      .eq('deal_id',id).order('created_at').order('id').range(from,to).returns<DeliveryNoteRow[]>()) : null,
  ])
  const notes=needsNotes ? issued && !issued.error ? completedNotes(id,deal.client_id,activePOs,issued.rows) : null : undefined
  if(readiness.error||!Array.isArray(readiness.data)||readiness.data.length!==activePOs.length||
    activePOs.some(o=>!readiness.data.some((r:{id:string})=>r?.id===o.id)))throw new Error('発注が更新されました。再読込してください。')

  // strip the joined deal_products from variants
  const variants = (variantsRaw || []).map((v) => {
    const { deal_products: _omit, ...rest } = v as Record<string, unknown>
    return rest
  })

  const flowDeal = {
    ...deal,
    sales_user: Array.isArray(deal.sales_user) ? deal.sales_user[0] : deal.sales_user,
  }

  const historyLite: FlowHistoryRow[] = (statusHistory || []).map((h) => ({
    ...h,
    changer: Array.isArray(h.changer) ? h.changer[0] : h.changer,
  }))

  const amount = approvedAmount(quotes || [])
  const invoice = agreements.find(a => a.status !== 'cancelled')
  const billed = invoiceTotal(invoice?.snapshot?.total_jpy)

  return (
    <DealFlow
      actorId={user.id}
      title={<>
        <h1>{deal.deal_name || '案件名未設定'}</h1>
        <span>{deal.client_name_text || '取引先未設定'}{deal.brand_text && ' ・ ' + deal.brand_text}</span>
        {!invoice && amount.missing > 0 && <p role="alert">金額未登録 {amount.missing}件 · 登録済み分 {formatJPY(amount.total)}</p>}
        {hasLegacyQuotes&&<details className="mb-3 rounded-card border border-[#E2E1DA] p-3"><summary className="min-h-11 cursor-pointer font-bold">旧仕様・見積との対応を確認</summary><p className="text-xs mb-3">出自と採用見積との対応は未確認です。旧仕様を閲覧しても新商品へ自動紐付けしません。新発注の前に原仕様・工場見積と照合し、確認した商品・仕様で新価格版を作成してください。旧履歴・金額は保持します。</p>{legacy.rows?.length?legacy.rows.map(spec=><div key={spec.id} className="border-t border-[#E2E1DA] py-3 text-xs"><p className="font-bold">{spec.product_name||'名称未登録'} · 旧仕様 {spec.id.slice(0,8)}</p><p>分類 {spec.product_category||'未登録'} ／ 高さ {spec.height_mm??'未登録'}・幅 {spec.width_mm??'未登録'}・奥行 {spec.depth_mm??'未登録'} mm</p><p>素材 {spec.material_category||'未登録'} ／ 印刷 {spec.printing_method||'未登録'} ／ 色 {spec.print_colors||'未登録'}</p><p>加工 {spec.processing_list?.join('・')||'未登録'}</p></div>):<p className="text-xs">旧仕様の記録はありません。原資料から確認が必要です。</p>}</details>}
      </>}
      caseInfo={
        <div className="deal-facts" role="group" aria-label="案件の状況">
          <dl>
            <div><dt>運営担当</dt><dd>{flowDeal.sales_user?.display_name || <Link href={`/deals/${id}/edit`}>担当を設定</Link>}</dd></div>
            <div><dt>{invoice ? '請求額（税込）' : '採用額（税込）'}</dt>
              <dd>{invoice ? billed == null ? '金額を確認できません' : formatJPY(billed) : amount.label || formatJPY(amount.total)}</dd></div>
          </dl>
          <div className="case-settings">
            <Link href={`/deals/${id}/edit`}>案件を編集</Link>
            <details><summary>連絡待ちの設定</summary>
              <div className="manual-wait">{deal.archived_at ? waitingLabel(deal.waiting_on) : <WaitingOnBadge dealId={deal.id} value={deal.waiting_on} />}
              <p>連絡のための手動メモです。次の担当は工程の記録から表示します。</p></div>
            </details>
          </div>
          <details className="deal-ledger"><summary>業務台帳を開く</summary>
            <nav aria-label="案件の業務台帳">
              <Link href={`/deals/${id}/samples`}>サンプル手配・未請求費用を確認</Link>
              <Link href={`/deals/${id}/settlement`}>顧客承認・実着金を確認</Link>
              <Link href={`/deals/${id}/shipping`}>発送・物流・顧客受領を確認</Link>
              <Link href={`/deals/${id}/production`}>工場条件・支払・製造開始を確認</Link>
              <Link href={`/deals/${id}/documents`}>帳票履歴を開く</Link>
            </nav>
          </details>
        </div>
      }
      deliveryNotes={notes} financeHold={financeHold} asOf={Date.now()} orderFacts={readiness.data} handoff={schedule.rows[id]} handoffError={schedule.error}
      inbound={inventoryProgress(inbound.rows)}
      processStage={deal.process_stage}
      options={options}
      confirmation={confirmation}
      offers={offers}
      agreements={agreements}
      issuers={issuers}
      intake={intake}
      production={production}
      shipment={shipment}
      receipts={receipts}
      talkContext={talkContext}
      factoryExtras={factoryExtras}
      pricingDefaults={{ fx: Number(settings.data.default_exchange_rate) || 0, tax: Number(settings.data.default_tax_rate), ratio: Number(settings.data.default_cost_ratio) || null }}
      dueDate={deal.desired_delivery_date}
      today={todayInJapan()}
      archived={!!deal.archived_at}
      deal={flowDeal as never}
      products={(products || []) as never}
      catalog={catalog}
      variants={variants as never}
      quotes={(quotes || []) as never}
      designFiles={designFiles}
      documents={(documents || []) as FlowDocument[]}
      rfqCount={rfqCount}
      rfqState={rfqProgress(requests)}
      factoryOrders={factoryOrderResult.orders}
      factories={factories}
      statusHistory={historyLite}
      communications={(communications as unknown as DealCommunication[]).map(conversationRow)}
    />
  )
}
