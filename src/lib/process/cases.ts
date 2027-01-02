import {orderWork,type OrderMatrix} from './order-work'
import { financeNextAction, type FinanceEvidence } from '@/lib/deals/finance-next-action'
import { loadHandoffSummaries } from '@/lib/handoffs/load'
import { readPages } from '@/lib/supabase/read-pages'
import type { createClient } from '@/lib/supabase/server'
import { approvedAmount, caseAction, invalidDocumentQuotes } from '@/lib/deals/case-workspace'
import { hasInvoiceAmounts } from './invoice-format'
import { hasFactoryPrice } from '@/lib/deals/readiness'
import type { SimpleStatus } from '@/lib/types'
import { inventoryProgress, invoiceTotal, isComplete, nextWork, workStage, rfqProgress, partnerTask, type RfqEvidence } from './work'

type RecordState = { expires_at?:string; arrived_on?:string | null; round?:number; seq?:number; status: string; send_status?: string | null; created_at: string }
type Invoice = RecordState & { total: string | null;settlement?:string|null }
type Quote = Parameters<typeof hasFactoryPrice>[0] & {
  status: string; variant_id: string | null; selling_price_jpy: number | null; total_billing_jpy: number | null; total_billing_tax_jpy: number | null
}
interface RawCase {
  id: string; deal_code: string; deal_name: string | null; client_id: string | null
  client_name_text: string | null; brand_text: string | null; process_stage: number
  desired_delivery_date: string | null; simple_status: SimpleStatus; waiting_on: string | null
  last_activity_at: string | null; sales_user_id: string | null; created_at: string; archived_at: string | null
  sales_user: { display_name: string | null } | null
  deal_products: { id: string; sample_required: boolean; food_inspection_required: boolean; deal_product_variants: { id: string }[] }[]
  deal_quotes: Quote[]; documents: {document_type: string}[]; rfq_requests: RfqEvidence[]
  customer_confirmations: RecordState[]; price_offers: RecordState[]; order_agreements: Invoice[]
  deal_intakes: {
    pattern: 'customer' | 'template' | null; template_received_at: string | null; template_sent_at: string | null
    artwork_received_at: string | null; artwork_sent_at: string | null; factory_ok_at: string | null
    prepay_paid_on: string | null; production_started_at: string | null
  } | null
  production_sample_rounds: { round: number; completed_at: string | null; shared_at: string | null; result: string | null }[]
  inbound_shipments: { status: string }[]
  deal_productions: { due_on: string | null; transit_days: number | null; started_on: string | null; finished_at: string | null } | null
  deal_shipments: {
    completion_received_at: string | null; carton_count: number | null
    requested_at: string | null; packed_at: string | null; shipped_on: string | null; inspection_days: number | null
  } | null
  client_document_packets: {status:string}[]
  deal_receipts: RecordState[]
}

// 送信先・リンク・口座・帳票本文は一覧に取得しない。関連する記録を同じ時点で読む。
const projection = `
  id,deal_code,deal_name,client_id,client_name_text,brand_text,desired_delivery_date,simple_status,
  process_stage,waiting_on,last_activity_at,sales_user_id,created_at,archived_at,
  sales_user:profiles!deals_sales_user_id_fkey(display_name),
  deal_products(id,sample_required,food_inspection_required,deal_product_variants(id)),
  deal_quotes(variant_id,status,quantity,factory_unit_price_usd,selling_price_jpy,total_billing_jpy,total_billing_tax_jpy),
  rfq_requests(id,status,rfq_factory_invitations(invitation_sent_at,responded_at,rfq_email_receipts(status))),documents(document_type),customer_confirmations(status,send_status,expires_at,created_at),
  price_offers(round,status,send_status,expires_at,created_at),order_agreements(seq,status,send_status,expires_at,created_at,total:snapshot->>total_jpy,settlement:snapshot->>settlement),
  client_document_packets(status),
  deal_intakes(pattern,template_received_at,template_sent_at,artwork_received_at,artwork_sent_at,factory_ok_at,prepay_paid_on,production_started_at),
  production_sample_rounds(round,completed_at,shared_at,result),deal_productions(started_on,finished_at,due_on,transit_days),inbound_shipments(status),
  deal_shipments(completion_received_at,carton_count,requested_at,packed_at,shipped_on,inspection_days),deal_receipts(seq,arrived_on,status,send_status,expires_at,created_at)
`
function latest<T extends RecordState>(records: T[]) {
  const rank = (r:RecordState) => r.round ?? r.seq ?? Date.parse(r.created_at)
  const record = records.filter(r => r.status !== 'cancelled').sort((a,b) => rank(b) - rank(a))[0]
  return record ? { ...record, sendStatus: record.send_status, expired: !!record.expires_at && Date.parse(record.expires_at) <= Date.now() } : undefined
}

type Database = Awaited<ReturnType<typeof createClient>>
type ClientActivity<T extends RecordState = RecordState> = Pick<RawCase, 'id' | 'client_id' | 'created_at' | 'archived_at' | 'simple_status'> & {
  price_offers: RecordState[]
  order_agreements: T[]
  deal_receipts: RecordState[]
  deal_intakes: { production_started_at: string | null } | null
  deal_productions: { started_on: string | null; finished_at: string | null } | null
  deal_shipments: { requested_at: string | null; shipped_on: string | null } | null
}

// 一覧の進行中件数と履歴の納品判定は、同じ記録・同じ順序で判定する。
function activityFacts<T extends RecordState>(row: ClientActivity<T>) {
  return {
    offer: latest(row.price_offers), invoice: latest(row.order_agreements), receipt: latest(row.deal_receipts),
    started: !!row.deal_intakes?.production_started_at, producing: !!row.deal_productions?.started_on,
    finished: !!row.deal_productions?.finished_at, requested: !!row.deal_shipments?.requested_at,
    shipped: !!row.deal_shipments?.shipped_on,
  }
}

// 取引先一覧は件数と最終案件日だけを使用する。見積明細・工場への依頼・財務照会は不要。
export async function loadClientActivity(db: Database) {
  const { rows, error } = await readPages<ClientActivity>((from,to) => db.from('deals').select(`
    id,client_id,created_at,archived_at,simple_status,price_offers(round,status,created_at),
    order_agreements(seq,status,created_at),deal_receipts(seq,status,created_at),
    deal_intakes(production_started_at),deal_productions(started_on,finished_at),deal_shipments(requested_at,shipped_on)
  `, { count:'exact' }).order('id').range(from,to).returns<ClientActivity[]>())
  if (error) throw new Error('取引先の案件数を取得できませんでした')
  const summary = new Map<string,{dealCount:number;activeCount:number;lastDealAt:string|null}>()
  for (const row of rows) {
    if (!row.client_id) continue
    const stats = summary.get(row.client_id) ?? {dealCount:0,activeCount:0,lastDealAt:null}
    stats.dealCount++
    if (!row.archived_at && !isComplete(row.simple_status,activityFacts(row))) stats.activeCount++
    if (!stats.lastDealAt || row.created_at > stats.lastDealAt) stats.lastDealAt = row.created_at
    summary.set(row.client_id,stats)
  }
  return summary
}

function caseRow(row: RawCase, hold?: ReturnType<typeof financeNextAction>, matrix?:OrderMatrix) {
  const { client_document_packets: _packets, sales_user, deal_products, deal_quotes, rfq_requests, documents, customer_confirmations,
    price_offers: _offers, order_agreements: _agreements, deal_intakes, deal_productions, deal_shipments, deal_receipts: _receipts, production_sample_rounds, inbound_shipments, ...deal } = row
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
  const events = activityFacts(row)
  const invoice = events.invoice
  const sample = production_sample_rounds.reduce<typeof production_sample_rounds[number] | undefined>((a,b) => !a || b.round > a.round ? b : a, undefined)
  const facts = {
    rfq: rfqProgress(rfq_requests), hasInvoiceAmounts: hasInvoiceAmounts(deal_quotes),
    sample: sample && { completedAt: sample.completed_at, sharedAt: sample.shared_at, result: sample.result },
    sampleRequired: deal_products.some(p => p.sample_required),
    intake: deal_intakes ? { pattern: deal_intakes.pattern, prepayPaidOn: deal_intakes.prepay_paid_on,
      done: { template_received: deal_intakes.template_received_at, template_sent: deal_intakes.template_sent_at,
        artwork_received: deal_intakes.artwork_received_at, artwork_sent: deal_intakes.artwork_sent_at, factory_ok: deal_intakes.factory_ok_at }
    } : undefined,
    completionReported: !!deal_shipments?.completion_received_at, addressed: !!deal_shipments?.carton_count,
    packed: !!deal_shipments?.packed_at, inbound: inventoryProgress(inbound_shipments),
    ...events, confirmation: latest(customer_confirmations),
  }
  const regular = nextWork(deal.simple_status,legacy,facts)
  const work = matrix ? orderWork(deal.simple_status,amount.count,matrix.orders,regular,facts) : regular
  const done = matrix ? deal.simple_status==='delivered' && !hold : isComplete(deal.simple_status,facts)
  const action = hold ? { ...hold, party:'us' as const } : work
  return {
    ...deal, owner: sales_user?.display_name || null, amount, action,
    productCount: deal_products.length, financialHold: !!hold, fundsAtRisk: hold?.funds === true,
    invoice: invoice ? { total: invoiceTotal(invoice.total) } : null,
    complete: done, stage: workStage(deal.process_stage, work),
    inbound: facts.inbound,
    partner: matrix?null:partnerTask(action.party, action.step, facts),
    delivery: {
      dueOn: deal_productions?.due_on, transitDays: deal_productions?.transit_days,
      shipped: facts.shipped || deal.simple_status === 'shipped', shippedOn:deal_shipments?.shipped_on,
      inspectionDays:deal_shipments?.inspection_days, inspectionRequired:deal_products.some(p=>p.food_inspection_required),
      arrived:!!facts.receipt, receiptConfirmed:facts.receipt?.status==='received', arrivedOn:facts.receipt?.arrived_on, complete:done,
    },
  }
}

export type CaseListRow = ReturnType<typeof caseRow>
async function readCases(db: Database, filter: {client?: string; includeArchive?: boolean}) {
  const {rows,error} = await readPages<RawCase>((from,to) => {
    let query = db.from('deals').select(projection, { count: 'exact' })
    if (!filter.includeArchive) query = query.is('archived_at',null)
    if (filter.client) query = query.eq('client_id',filter.client)
    return query.order('created_at',{ascending:false}).order('id').range(from,to).returns<RawCase[]>()
  })
  if (error) throw new Error('案件と工程の記録を取得できませんでした')
  return rows
}

// 取引先の履歴には案件の業務判断・支払操作を返さない。現在の工程は財務照会に依存しない。
export async function loadClientHistory(db: Database, client: string) {
  const rows = await readCases(db,{client, includeArchive:true})
  return rows.map(row => {
    const { id, deal_code, deal_name, brand_text, desired_delivery_date, archived_at, simple_status,
      last_activity_at, stage, delivery, amount, complete } = caseRow(row)
    return { id, deal_code, deal_name, brand_text, desired_delivery_date, archived_at, simple_status,
      last_activity_at, stage, delivery, amount, complete }
  })
}

async function withFinance(db: Database, rows: RawCase[]) {
  // 旧方式で顧客に共有した案件だけ、詳細と同じ承認・入金確認を優先する。
  // 帳票内容や入金明細は画面へ渡さず、同時照会数も抑える。
  const holds = new Map<string,ReturnType<typeof financeNextAction>>()
  const typed=rows.filter(r=>r.order_agreements.some(a=>a.status==='agreed'&&a.settlement==='portal'))
  const current=new Map<string,OrderMatrix>()
  for(let i=0;i<typed.length;i+=200){
    const batch=typed.slice(i,i+200)
    const ids=batch.map(r=>r.id)
    const {error,data}=await db.rpc('phase1_order_matrix',{p_deal_ids:ids})
    if(error||!data)throw new Error('契約ごとの発注状況を確認できません')
    for(const row of batch){
      const id=row.id
      const record=data[id] as OrderMatrix
      if(!Array.isArray(record?.orders)||!Array.isArray(record?.finance)||!record.finance.length)throw new Error('発注条件が更新されました。再読み込みしてください')
      const signed=row.order_agreements.find(a=>a.status==='agreed'&&a.settlement==='portal')
      holds.set(id,financeNextAction(record.finance,row.simple_status==='delivered' ? signed?.total??null : undefined))
      current.set(id,record)
    }
  }
  const active = rows.filter(r => !current.has(r.id)&&r.client_document_packets.some(p => p.status === 'active'))
  for (let start=0; start<active.length; start+=200) {
    const ids=active.slice(start,start+200).map(row=>row.id)
    const {data,error}=await db.rpc('phase1_shared_finance',{p_deal_ids:ids})
    for(const id of ids){
      const records=data?.[id]
      if(error||!Array.isArray(records)||!records.length||records.some(r=>!r||r.status!=='active'||
        !['quotation','invoice'].includes(r.document_type)||typeof r.current_price!=='boolean'||
        (r.document_type==='invoice'&&(!/^\d+$/.test(r.upfront_jpy)||!/^-?\d+$/.test(r.payment_totals?.net_jpy))))){
        throw new Error('共有済みの帳票と承認の状況を確認できませんでした')
      }
      holds.set(id,financeNextAction(records as FinanceEvidence[]))
    }
  }
  return rows.map(row => caseRow(row,holds.get(row.id),current.get(row.id)))
}

// Notifications and sales analysis do not need dates, assignments or extra requests.
export async function loadCases(db: Database, filter: {client?: string; includeArchive?: boolean} = {}) {
  return withFinance(db,await readCases(db,filter))
}

export async function loadCaseWorkspace(db: Database) {
  const raw = await readCases(db,{})
  const [rows, schedule] = await Promise.all([
    withFinance(db,raw), loadHandoffSummaries(db,raw.map(r => r.id)),
  ])
  return { rows, handoffs:schedule.rows, handoffError:schedule.error, asOf:Date.now() }
}
