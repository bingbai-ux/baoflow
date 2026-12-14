import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import Link from 'next/link'
import { readPages } from '@/lib/supabase/read-pages'
import { daysLeft } from '@/lib/process/stages'
import { DealsNestedTable, GridLoadError, type DealRow, type ProductRow, type VariantRow, type QuoteRow } from '@/components/deals/deals-nested-table'
import { DealPaneHost } from '@/components/deals/deal-pane-host'
import { getDealPaneData } from '@/lib/actions/deal-pane'
import { getUserPreferences } from '@/lib/actions/user-preferences'
import { type SimpleStatus, SIMPLE_STATUS_ORDER } from '@/lib/types'

// 商品グリッドは、案件・商品・仕様・数量別の見積をまとめて確認する表示。
type SourceDeal = Omit<DealRow, 'activityDay' | 'remaining' | 'stale'> & { last_activity_at: string | null }

const NO_CLIENT = '__none__'

interface Props {
  searchParams: Promise<{
    status?: string
    q?: string
    selected?: string
    client?: string
  }>
}

function isValidStatus(value: string): value is SimpleStatus {
  return (SIMPLE_STATUS_ORDER as string[]).includes(value)
}

export default async function DealsPage({ searchParams }: Props) {
  const params = await searchParams
  const supabase = await createClient()

  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const clientParam = params.client || null

  const { rows, error } = await readPages<SourceDeal>((from, to) => {
    let query = supabase.from('deals')
      .select('id, deal_code, deal_name, client_name_text, desired_delivery_date, simple_status, waiting_on, last_activity_at', {count:'exact'})
      .is('archived_at', null)
    if (clientParam === NO_CLIENT) query = query.is('client_name_text', null)
    else if (clientParam) query = query.eq('client_name_text', clientParam)
    if (params.status && isValidStatus(params.status)) query = query.eq('simple_status', params.status)
    if (params.q) {
      const term = params.q.replace(/[\\%_"*]/g, m => '\\' + m)
      query = query.or(['deal_name','client_name_text','deal_code'].map(key => key + '.ilike."%' + term + '%"').join(','))
    }
    return query.order('last_activity_at', {ascending:false, nullsFirst:false}).order('id').range(from,to).returns<SourceDeal[]>()
  })
  if (error) return <GridLoadError subject="案件"/>

  // 日本の営業日と取引先の表示順をサーバーで一度だけ決定する。各社の中は最終更新順。
  const loadedAt = new Date()
  const japanDate = new Intl.DateTimeFormat('sv-SE', {timeZone:'Asia/Tokyo'})
  const today = japanDate.format(loadedAt)
  const byName = new Intl.Collator('ja')
  const deals: DealRow[] = rows.map(({last_activity_at, ...deal}) => {
    const last = last_activity_at ? Date.parse(last_activity_at) : NaN
    const closed = deal.simple_status === 'delivered'
    return {
      ...deal,
      remaining: daysLeft(deal.desired_delivery_date, today, closed).days,
      activityDay: Number.isFinite(last) ? japanDate.format(last) : null,
      stale: !closed && Number.isFinite(last) && loadedAt.getTime() - last >= 5 * 86400000,
    }
  }).sort((a,b) => byName.compare(a.client_name_text || '(クライアント未設定)', b.client_name_text || '(クライアント未設定)'))

  // APIの取得上限やURLの長さで、古い案件や後ろの見積が欠けないようにする。
  const products: ProductRow[] = [], variants: VariantRow[] = [], quotes: QuoteRow[] = []
  const batchSize = 80
  for (let offset = 0; offset < deals.length; offset += batchSize) {
    const ids = deals.slice(offset, offset + batchSize).map(d => d.id)
    const [items, prices] = await Promise.all([
      readPages<ProductRow>((from,to) => supabase.from('deal_products')
        .select('id, deal_id, product_no, description, factory_staff_code, production_process, food_grade_status, food_inspection_status, product_memo, is_selected, shipping_address_label, shipping_address_full, shipping_recipient_name, shipping_phone, shipping_address_id, thumbnail_url', {count:'exact'})
        .in('deal_id',ids).order('product_no').order('id').range(from,to).returns<ProductRow[]>()),
      readPages<QuoteRow>((from,to) => supabase.from('deal_quotes')
        .select('id, deal_id, variant_id, spec_id, version, quantity, moq, factory_unit_price_usd, plate_fee_usd, pantone_color_fee_usd, sample_cost_usd, sample_shipping_usd, other_fees_usd, domestic_china_freight_usd, factory_calculated_freight_usd, food_inspection_fee_yuan, china_freight_yuan, china_freight_usd, exchange_rate, cost_ratio, selling_price_usd, selling_price_jpy, unit_cost_usd, total_cost_usd, total_billing_jpy, total_billing_tax_jpy, shipping_weight_kg, incoterm, packing_info_text, sample_production_days, sample_shipping_days, status, factory_id', {count:'exact'})
        .in('deal_id',ids).order('version',{ascending:false}).order('id').range(from,to).returns<QuoteRow[]>()),
    ])
    if (items.error || prices.error) return <GridLoadError subject={items.error ? '商品' : '見積'}/>
    products.push(...items.rows)
    quotes.push(...prices.rows)
  }
  for (let offset = 0; offset < products.length; offset += batchSize) {
    const ids = products.slice(offset, offset + batchSize).map(p => p.id)
    const specs = await readPages<VariantRow>((from,to) => supabase.from('deal_product_variants')
      .select('id, product_id, variant_label, width_mm, height_mm, depth_mm, material, color_description, pantone_colors, processing, other_notes, print_color_count, print_method, pcs_per_carton, carton_width_cm, carton_height_cm, carton_depth_cm, gross_weight_kg, production_lead_days, shipping_lead_days, food_inspection_days, shipping_address, is_selected', {count:'exact'})
      .in('product_id',ids).order('variant_order').order('id').range(from,to).returns<VariantRow[]>())
    if (specs.error) return <GridLoadError subject="商品の仕様"/>
    variants.push(...specs.rows)
  }

  // Right pane data — fetched only when ?selected=X is present
  const paneData = params.selected ? await getDealPaneData(params.selected) : null

  // Sprint 7-3-3: 列幅をユーザーごとに DB 永続化
  const userPrefs = await getUserPreferences()

  const clientTitle =
    clientParam === NO_CLIENT ? 'クライアント未設定' : clientParam

  return (
    <div className="flex flex-col lg:flex-row min-h-[calc(100vh-100px)]">
      <div className="flex-1 flex flex-col min-w-0 overflow-auto">
        <div className="flex items-center gap-2.5 flex-wrap pt-3 pb-2">
          <Link
            href="/deals"
            className="inline-flex items-center gap-1 text-[12px] text-[#84787D] font-bold no-underline hover:text-[#351E28]"
          >
            ← 案件一覧
          </Link>
          {clientTitle && (
            <>
              <span className="w-px h-5 bg-[#E2E1DA]" />
              <span className="w-6 h-6 rounded-full bg-[#D7EFFF] text-[#33566F] flex items-center justify-center text-[11px] font-bold">
                {(clientTitle || '?').charAt(0)}
              </span>
              <h2 className="text-[15px] font-extrabold text-[#351E28]">{clientTitle}</h2>
              <span className="fc-num text-[11.5px] text-[#84787D]">{deals.length}件</span>
            </>
          )}
          <h1 className="flex-1 text-[17px] font-bold">商品グリッド</h1>
          <Link
            href={
              clientParam && clientParam !== NO_CLIENT
                ? `/deals/new?client=${encodeURIComponent(clientParam)}`
                : '/deals/new'
            }
            className="rounded-full bg-[#E9F056] text-[#666C14] text-[12px] font-extrabold px-3.5 py-1.5 no-underline hover:brightness-95"
          >
            + 新規案件
          </Link>
        </div>
        <DealsNestedTable
          deals={deals}
          products={products}
          variants={variants}
          quotes={quotes}
          selectedDealId={params.selected || null}
          serverColWidths={userPrefs?.deals_table_column_widths || null}
        />
      </div>
      <DealPaneHost data={paneData} />
    </div>
  )
}
