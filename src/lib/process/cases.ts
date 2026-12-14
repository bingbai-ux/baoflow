import { financeNextAction, type FinanceEvidence } from '@/lib/deals/finance-next-action'
import { readPages } from '@/lib/supabase/read-pages'
import type { createClient } from '@/lib/supabase/server'
import { approvedAmount, caseAction, invalidDocumentQuotes } from '@/lib/deals/case-workspace'
import { hasFactoryPrice } from '@/lib/deals/readiness'
import type { SimpleStatus } from '@/lib/types'
import { inventoryProgress, invoiceTotal, isComplete, nextWork, workStage } from './work'

type RecordState = { round?:number; seq?:number; status: string; send_status: string | null; created_at: string }
type Invoice = RecordState & { total: string | null }
type Quote = Parameters<typeof hasFactoryPrice>[0] & {
  status: string; variant_id: string | null; total_billing_jpy: number | null; total_billing_tax_jpy: number | null
}
interface RawCase {
  id: string; deal_code: string; deal_name: string | null; client_id: string | null
  client_name_text: string | null; brand_text: string | null; process_stage: number
  desired_delivery_date: string | null; simple_status: SimpleStatus; waiting_on: string | null
  last_activity_at: string | null; sales_user_id: string | null; created_at: string; archived_at: string | null
  sales_user: { display_name: string | null } | null
  deal_products: { id: string; sample_required: boolean; deal_product_variants: { id: string }[] }[]
  deal_quotes: Quote[]; documents: {document_type: string}[]; rfq_requests: {id: string}[]
  customer_confirmations: RecordState[]; price_offers: RecordState[]; order_agreements: Invoice[]
  deal_intakes: {
    pattern: 'customer' | 'template' | null; template_received_at: string | null; template_sent_at: string | null
    artwork_received_at: string | null; artwork_sent_at: string | null; factory_ok_at: string | null
    prepay_paid_on: string | null; production_started_at: string | null
  } | null
  production_sample_rounds: { round: number; completed_at: string | null; shared_at: string | null; result: string | null }[]
  inbound_shipments: { status: string }[]
  deal_productions: { started_on: string | null; finished_at: string | null } | null
  deal_shipments: {
    completion_received_at: string | null; carton_count: number | null
    requested_at: string | null; packed_at: string | null; shipped_on: string | null
  } | null
  client_document_packets: {status:string}[]
  deal_receipts: RecordState[]
}

// 送信先・リンク・口座・帳票本文は一覧に取得しない。関連する記録を同じ時点で読む。
const projection = `
  id,deal_code,deal_name,client_id,client_name_text,brand_text,desired_delivery_date,simple_status,
  process_stage,waiting_on,last_activity_at,sales_user_id,created_at,archived_at,
  sales_user:profiles!deals_sales_user_id_fkey(display_name),
  deal_products(id,sample_required,deal_product_variants(id)),
  deal_quotes(variant_id,status,quantity,factory_unit_price_usd,total_billing_jpy,total_billing_tax_jpy),
  rfq_requests(id),documents(document_type),customer_confirmations(status,send_status,created_at),
  price_offers(round,status,send_status,created_at),order_agreements(seq,status,send_status,created_at,total:snapshot->>total_jpy),
  client_document_packets(status),
  deal_intakes(pattern,template_received_at,template_sent_at,artwork_received_at,artwork_sent_at,factory_ok_at,prepay_paid_on,production_started_at),
  production_sample_rounds(round,completed_at,shared_at,result),deal_productions(started_on,finished_at),inbound_shipments(status),
  deal_shipments(completion_received_at,carton_count,requested_at,packed_at,shipped_on),deal_receipts(seq,status,send_status,created_at)
`
function latest<T extends RecordState>(records: T[]) {
  const rank = (r:RecordState) => r.round ?? r.seq ?? Date.parse(r.created_at)
  const record = records.filter(r => r.status !== 'cancelled').sort((a,b) => rank(b) - rank(a))[0]
  return record ? { ...record, sendStatus: record.send_status } : undefined
}

function caseRow(row: RawCase, hold?: ReturnType<typeof financeNextAction>) {
  const { client_document_packets: _packets, sales_user, deal_products, deal_quotes, rfq_requests, documents, customer_confirmations,
    price_offers, order_agreements, deal_intakes, deal_productions, deal_shipments, deal_receipts, production_sample_rounds, inbound_shipments, ...deal } = row
  const amount = approvedAmount(deal_quotes)
  const variants = deal_products.flatMap(p => p.deal_product_variants)
  const legacy = caseAction(deal.simple_status, {
    products: deal_products.length, variants: variants.length,
    incompleteProducts: deal_products.filter(p => !p.deal_product_variants.length).length,
    missingQuantities: variants.filter(v => !deal_quotes.some(q => q.variant_id === v.id && Number.isInteger(Number(q.quantity)) && Number(q.quantity) > 0)).length,
    rfqs: rfq_requests.length, pricedQuotes: deal_quotes.filter(hasFactoryPrice).length,
    approvedQuotes: amount.count, missingAmounts: amount.missing, invalidApprovedQuotes: invalidDocumentQuotes(deal_quotes),
    quotationDocs: documents.filter(d => d.document_type === 'quotation').length,
    invoiceDocs: documents.filter(d => d.document_type === 'invoice').length,
  })
  const invoice = latest(order_agreements)
  const sample = production_sample_rounds.reduce<typeof production_sample_rounds[number] | undefined>((a,b) => !a || b.round > a.round ? b : a, undefined)
  const facts = {
    sample: sample && { completedAt: sample.completed_at, sharedAt: sample.shared_at, result: sample.result },
    sampleRequired: deal_products.some(p => p.sample_required),
    intake: deal_intakes ? { pattern: deal_intakes.pattern, prepayPaidOn: deal_intakes.prepay_paid_on,
      done: { template_received: deal_intakes.template_received_at, template_sent: deal_intakes.template_sent_at,
        artwork_received: deal_intakes.artwork_received_at, artwork_sent: deal_intakes.artwork_sent_at, factory_ok: deal_intakes.factory_ok_at }
    } : undefined,
    completionReported: !!deal_shipments?.completion_received_at, addressed: !!deal_shipments?.carton_count,
    packed: !!deal_shipments?.packed_at, inbound: inventoryProgress(inbound_shipments),
    confirmation: latest(customer_confirmations), offer: latest(price_offers), invoice,
    started: !!deal_intakes?.production_started_at, producing: !!deal_productions?.started_on,
    finished: !!deal_productions?.finished_at, requested: !!deal_shipments?.requested_at,
    shipped: !!deal_shipments?.shipped_on, receipt: latest(deal_receipts),
  }
  const work = nextWork(deal.simple_status, legacy, facts)
  const action = hold ? { ...hold, party:'us' as const } : work
  return {
    ...deal, owner: sales_user?.display_name || null, amount, action,
    invoice: invoice ? { total: invoiceTotal(invoice.total) } : null,
    complete: isComplete(deal.simple_status, facts), stage: workStage(deal.process_stage, work),
    inbound: facts.inbound,
  }
}

export type CaseListRow = ReturnType<typeof caseRow>
export async function loadCases(db: Awaited<ReturnType<typeof createClient>>, filter: { client?: string; includeArchive?: boolean } = {}) {
  const {rows,error} = await readPages<RawCase>((from,to) => {
    let query = db.from('deals').select(projection, { count: 'exact' })
    if (!filter.includeArchive) query = query.is('archived_at',null)
    if (filter.client) query = query.eq('client_id',filter.client)
    return query.order('created_at',{ascending:false}).order('id').range(from,to).returns<RawCase[]>()
  })
  if (error) throw new Error('案件と工程の記録を取得できませんでした')
  // 旧方式で顧客に共有した案件だけ、詳細と同じ承認・入金確認を優先する。
  // 帳票内容や入金明細は画面へ渡さず、同時照会数も抑える。
  const holds = new Map<string,ReturnType<typeof financeNextAction>>()
  const active = rows.filter(r => r.client_document_packets.some(p => p.status === 'active'))
  for (let start=0; start<active.length; start+=6) {
    await Promise.all(active.slice(start,start+6).map(async row => {
      const {data,error} = await db.rpc('staff_client_finance_summary',{p_deal_id:row.id})
      if (error || !Array.isArray(data) || !data.some(p => p.status === 'active')) {
        throw new Error('共有済みの帳票と承認の状況を確認できませんでした')
      }
      holds.set(row.id,financeNextAction(data as FinanceEvidence[]))
    }))
  }
  return rows.map(row => caseRow(row,holds.get(row.id)))
}
