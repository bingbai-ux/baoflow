import type { SupabaseClient } from '@supabase/supabase-js'
import { taxOnSubtotal, type OrderRef } from '../contracts/operations'
import { formatUsdUnits, usdUnits } from '../factory-workflow/types'
import { conditions, previewTerms, type AgreedTerms, type ConditionKey } from '../process/contract-terms'
import { isQuantityUnit } from '../process/package-spec'
import { readPages } from '../supabase/read-pages'
import { amount, check, id, isoDay, stableSnapshot } from './check'

type Line = {quote_id:string; quantity:number; quantity_unit:string; price_revision:string; unit_jpy:number; net_jpy:number}
type PaymentConditions=NonNullable<AgreedTerms['payment_conditions']> & {total_jpy:string;rounding:string}
type Signed={id:string;deal_id:string;seq:number;status:string;revision:string;issuer:string;settlement:string;
  lines:Line[];subtotal:number;tax:number;rate:number;total:number;terms:PaymentConditions}
type Packet={id:string;deal_id:string;client_id:string;document_type:string;status:string;agreement:string;
  approval_packet_id:string|null;revision:string;issuer:string;subtotal:string;tax:string;total:string;terms:PaymentConditions;
  lines:unknown;origin:unknown;replaces:unknown;reprices:unknown;carry:unknown;reissue:unknown}
const access = 'ログイン中の担当者と案件の取引先を確認してください'
const approval = '契約先、合意版、採用行と支払条件を確認してください'
const evidence = '工場発注、条件、送金報告と受取記録を確認してください'

// Server only. Use the same signed-in #9 client for every read, with RLS in place.
// The unique live agreement is selected by deal, never by a caller's invoice ID alone.
async function assignedAgreement(db:SupabaseClient,dealId:string,selected:OrderRef|null){
  check(id(dealId) && (selected===null || (selected.dealId===dealId && id(selected.clientId) &&
    id(selected.agreementId) && amount(selected.seq,1))),approval)
  const auth=await db.auth.getUser()
  const actorId=auth.data.user?.id
  check(!auth.error && id(actorId),access)
  const profile=await db.from('profiles').select('id,role').eq('id',actorId).single()
  const role:unknown=profile.data?.role
  check(!profile.error && profile.data?.id===actorId && (role==='sales' || role==='admin'),access)
  const deal=await db.from('deals').select('id,client_id,sales_user_id,archived_at').eq('id',dealId).single()
  check(!deal.error && deal.data?.id===dealId && id(deal.data.client_id) &&
    (!selected || deal.data.client_id===selected.clientId) &&
    deal.data.sales_user_id===actorId && deal.data.archived_at===null,access)
  const {data:a,error}=await db.from('order_agreements').select(
    'id,deal_id,seq,status,revision:snapshot->>revision,issuer:snapshot->issuer->>id,settlement:snapshot->>settlement,'+
    'lines:snapshot->lines,subtotal:snapshot->subtotal_jpy,tax:snapshot->tax_jpy,rate:snapshot->tax_rate,'+
    'total:snapshot->total_jpy,terms:snapshot->payment_conditions'
  ).eq('deal_id',dealId).eq('status','agreed').single<Signed>()
  check(!error && a && id(a.id) && a.deal_id===dealId && amount(a.seq,1) &&
    (!selected || (a.id===selected.agreementId && a.seq===selected.seq)) &&
    a.status==='agreed' && a.settlement==='portal' && id(a.revision) && id(a.issuer) &&
    Array.isArray(a.lines) && a.lines.length && amount(a.subtotal,1) && amount(a.total,1) &&
    taxOnSubtotal(a.subtotal,a.rate)===a.tax && a.subtotal+a.tax===a.total,approval)
  const lines:Line[]=a.lines.map(({quote_id,quantity,quantity_unit,price_revision,unit_jpy,net_jpy}:Line)=>{
    check(id(quote_id) && amount(quantity,1) && isQuantityUnit(quantity_unit) &&
      id(price_revision) && Number.isFinite(unit_jpy) && unit_jpy>0 && unit_jpy<=Number.MAX_SAFE_INTEGER &&
      amount(net_jpy,1),approval)
    return {quote_id,quantity,quantity_unit,price_revision,unit_jpy,net_jpy}
  })
  check(new Set(lines.map(l=>l.quote_id)).size===lines.length &&
    lines.reduce((n,l)=>n+l.net_jpy,0)===a.subtotal,approval)
  const choice=(Object.keys(conditions) as ConditionKey[]).find(key=>
    conditions[key].mode===a.terms?.mode && conditions[key].balance===a.terms?.balance_due)
  const expected=choice && previewTerms(a.total,{choice,freight:'',schedule:''})?.payment_conditions
  check(expected && a.terms.upfront_jpy===expected.upfront_jpy &&
    a.terms.shipment_required_jpy===expected.shipment_required_jpy &&
    a.terms.total_jpy===String(a.total) && a.terms.rounding==='half_upfront_ceil_yen',approval)
  const ref:OrderRef={dealId,clientId:deal.data.client_id,agreementId:a.id,seq:a.seq}
  const scope={actorId,role,revision:a.revision,issuerId:a.issuer,subtotalJpy:a.subtotal,
    taxRate:a.rate,taxJpy:a.tax,totalJpy:a.total,lines,paymentConditions:a.terms}
  return {ref,scope}
}

export async function readReceiptScope(db:SupabaseClient, ref:OrderRef){
  const selected=structuredClone(ref)
  const {scope}=await assignedAgreement(db,selected.dealId,selected)
  check(stableSnapshot(ref)===stableSnapshot(selected),approval)
  return scope
}

type Scope=Awaited<ReturnType<typeof readReceiptScope>>

// #9 prints numeric columns as decimal strings. Ignore scale only. Converting
// them to Number first could hide a changed price just beyond its precision.
function sameDecimal(raw:unknown,value:number){
  if(typeof raw!=='string' || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw))return false
  return (raw.includes('.')?raw.replace(/0+$/,'').replace(/\.$/,''):raw)===String(value)
}

// share_packet preserves the agreed order. Verify the stored decimal price
// against the signed line, without rounding it or adding per-line tax.
export function receiptLines(scope:Scope, raw:unknown):{quoteId:string;variantId:string}[]{
  check(Array.isArray(raw) && raw.length>0 && raw.length===scope.lines.length,approval)
  const pairs=scope.lines.map((line,i)=>{
    const row=raw[i]
    check(row && typeof row==='object' && !Array.isArray(row) && row.quote_id===line.quote_id &&
      id(row.variant_id) && sameDecimal(row.quantity,line.quantity) && row.quantity_unit===line.quantity_unit &&
      sameDecimal(row.unit_jpy,line.unit_jpy) && sameDecimal(row.net,line.net_jpy),approval)
    const [whole,fraction='']=row.unit_jpy.split('.')
    check(BigInt(whole+fraction)*BigInt(line.quantity)===
      BigInt(line.net_jpy)*BigInt(10)**BigInt(fraction.length),approval)
    return {quoteId:line.quote_id,variantId:row.variant_id}
  })
  check(new Set(pairs.map(p=>p.quoteId)).size===pairs.length &&
    new Set(pairs.map(p=>p.variantId)).size===pairs.length,approval)
  return pairs
}

type Purchase={id:string;deal_id:string;factory_id:string;source_quote_id:string;status:string;quantity:number;
  unit_price_usd:string;revision:string;variant:string;spec:string;units:string;frozenQuantity:number;frozenPrice:string}
type Quote={id:string;deal_id:string;factory_id:string;status:string;quantity:number;quantity_unit:string;
  variant_id:string;price_revision:string|null;spec_revision:string;factory_unit_price_usd:string;
  selling_price_jpy:string;total_billing_jpy:string}
type Terms={id:string;order_id:string;version:number;total_usd:string}
type Agreement={id:string;terms_id:string}
type Report={id:string;order_id:string;terms_id:string;amount_usd:string;sent_on:string}
type Receipt={id:string;order_id:string;report_id:string;amount_usd:string;received_on:string}

// Read only the necessary columns. The full factory_order_context also contains bank data.
async function byOrder<Row extends {id:string}>(db:SupabaseClient, table:string, fields:string, ids:string[]){
  const key=table==='factory_terms_agreements'?'order_id':'id'
  const result=await readPages<Row>((from,to)=>db.from(table).select(fields,{count:'exact'})
    .in('order_id',ids).order(key).range(from,to).returns<Row[]>())
  check(!result.error && result.rows.every(row=>id(row.id)),evidence)
  return result.rows
}
// Compare the active pair first. Each caller must also check the customer's
// decision using its existing staff read, never a packet status alone.
export async function readInvoicePackets(db:SupabaseClient,ref:OrderRef,scope:Scope){
  // #9 links the invoice to one approved quotation. Reissues require a separate
  // check of all predecessors and are outside this single-invoice reader.
  const packets=await readPages<Packet>((from,to)=>db.from('client_document_packets').select(
    'id,deal_id,client_id,document_type,status,approval_packet_id,agreement:snapshot->>agreement_id,'+
    'revision:snapshot->>revision,issuer:snapshot->company->>id,subtotal:snapshot->>subtotal,tax:snapshot->>tax,'+
    'total:snapshot->>total,terms:snapshot->payment_conditions,'+
    'lines:snapshot->lines,origin:snapshot->payment_origin_packet_ids,replaces:snapshot->>replaces_packet_id,'+
    'reprices:snapshot->>reprices_invoice_id,carry:snapshot->>payment_carry_jpy,reissue:snapshot->>reissue_kind',
    {count:'exact'}).eq('deal_id',ref.dealId).eq('status','active').in('document_type',['invoice','quotation'])
    .order('id').range(from,to).returns<Packet[]>())
  check(!packets.error && packets.rows.length===2,approval)
  const select=(kind:string)=>{
    const p=packets.rows.find(row=>row.document_type===kind)
    check(p && id(p.id) && p.status==='active' && p.deal_id===ref.dealId && p.client_id===ref.clientId &&
      p.agreement===ref.agreementId && p.revision===scope.revision && p.issuer===scope.issuerId &&
      // #9 rounds tax once on the signed subtotal. Per-line gross amounts
      // are legacy figures and cannot reconstruct this invoice breakdown.
      sameDecimal(p.subtotal,scope.subtotalJpy) && sameDecimal(p.tax,scope.taxJpy) &&
      sameDecimal(p.total,scope.totalJpy) && stableSnapshot(p.terms)===stableSnapshot(scope.paymentConditions) &&
      p.replaces===null && p.reprices===null && p.carry===null && p.reissue===null &&
      (p.origin===null || (Array.isArray(p.origin) && !p.origin.length)),approval)
    return {id:p.id,approvalId:p.approval_packet_id,lines:receiptLines(scope,p.lines)}
  }
  const q=select('quotation'),p=select('invoice')
  check(q.approvalId===null && p.approvalId===q.id && stableSnapshot(q.lines)===stableSnapshot(p.lines),approval)
  return {id:p.id,approvalId:q.id,lines:p.lines}
}
async function readEvidence(db:SupabaseClient,ref:OrderRef,scope:Scope){
  const invoice=await readInvoicePackets(db,ref,scope)
  const response=await db.from('client_document_responses').select('packet_id,decision')
    .eq('packet_id',invoice.approvalId).single()
  check(!response.error && response.data?.packet_id===invoice.approvalId &&
    response.data.decision==='approved',approval)
  const variants=new Map(invoice.lines.map(l=>[l.quoteId,l.variantId]))
  const [orders,quotes]=await Promise.all([
    readPages<Purchase>((from,to)=>db.from('factory_purchase_orders').select(
      'id,deal_id,source_quote_id,factory_id,status,quantity,unit_price_usd::text,revision:snapshot->>agreement_revision,'+
      'variant:snapshot->>variant_id,spec:snapshot->>spec_revision,units:snapshot->>quantity_unit,'+
      'frozenQuantity:snapshot->quantity,frozenPrice:snapshot->>unit_price_usd',
      {count:'exact'}).eq('deal_id',ref.dealId).order('id').range(from,to).returns<Purchase[]>()),
    readPages<Quote>((from,to)=>db.from('deal_quotes').select(
      'id,deal_id,status,factory_id,variant_id,price_revision,spec_revision,quantity,quantity_unit,'+
      'factory_unit_price_usd::text,selling_price_jpy::text,total_billing_jpy::text',
      {count:'exact'}).eq('deal_id',ref.dealId).eq('status','approved').order('id').range(from,to).returns<Quote[]>())
  ])
  const lines=new Map(scope.lines.map(line=>[line.quote_id,line]))
  check(!orders.error && !quotes.error && orders.rows.length===lines.size && quotes.rows.length===lines.size,evidence)
  const adopted=new Map(quotes.rows.map(q=>[q.id,q]))
  for(const o of orders.rows){
    const q=adopted.get(o.source_quote_id),line=lines.get(o.source_quote_id)
    check(id(o.id) && o.status==='ordered' && o.deal_id===ref.dealId && o.revision===scope.revision &&
      q && line && q.status==='approved' && q.deal_id===ref.dealId && id(o.factory_id) && q.factory_id===o.factory_id &&
      q.variant_id===variants.get(q.id) && o.variant===q.variant_id &&
      id(o.spec) && q.spec_revision===o.spec && (q.price_revision===null?q.id:q.price_revision)===line.price_revision &&
      o.units===line.quantity_unit && q.quantity_unit===o.units && q.quantity===line.quantity &&
      o.quantity===q.quantity && o.frozenQuantity===o.quantity && sameDecimal(q.total_billing_jpy,line.net_jpy) &&
      sameDecimal(q.selling_price_jpy,line.unit_jpy) &&
      usd(o.unit_price_usd)===usd(q.factory_unit_price_usd) && usd(o.frozenPrice)===usd(o.unit_price_usd),evidence)
    adopted.delete(q.id)
  }
  const terms:Terms[]=[],agreements:Agreement[]=[],reports:Report[]=[],receipts:Receipt[]=[]
  for(let start=0;start<orders.rows.length;start+=64){
    const ids=orders.rows.slice(start,start+64).map(o=>o.id)
    const [t,a,r,b]=await Promise.all([
      byOrder<Terms>(db,'factory_final_terms','id,order_id,version,total_usd::text',ids),
      byOrder<Agreement>(db,'factory_terms_agreements','id:order_id,terms_id',ids),
      byOrder<Report>(db,'factory_transfer_reports','id,order_id,terms_id,amount_usd::text,sent_on',ids),
      byOrder<Receipt>(db,'factory_bank_acknowledgments','id,order_id,report_id,amount_usd::text,received_on',ids)
    ])
    check(a.length===ids.length && a.every(v=>ids.includes(v.id)) &&
      [...t,...r,...b].every(v=>ids.includes(v.order_id)),evidence)
    terms.push(...t)
    agreements.push(...a)
    reports.push(...r)
    receipts.push(...b)
  }
  return {invoice,orders:orders.rows,quotes:quotes.rows,terms,agreements,reports,receipts}
}

function usd(value:string){
  check(typeof value==='string' && /^\d{1,16}(?:\.\d{1,4}0*)?$/.test(value),evidence)
  const units=usdUnits(value.replace(/(\.\d{4})0+$/,'$1'))
  check(units>BigInt(0),evidence)
  return units
}
function project(data:Awaited<ReturnType<typeof readEvidence>>,asOf:string){
  for(const rows of [data.terms,data.reports,data.receipts])
    check(new Set(rows.map(row=>row.id)).size===rows.length,evidence)
  return data.orders.map(order=>{
    const belongs=(r:{order_id:string})=>r.order_id===order.id
    const agreement=data.agreements.find(a=>a.id===order.id)
    const terms=data.terms.filter(belongs)
    const selected=terms.find(t=>t.id===agreement?.terms_id)
    check(selected && terms.every(t=>amount(t.version,1) && t.version<=selected.version) &&
      new Set(terms.map(t=>t.version)).size===terms.length,evidence)
    const agreed=usd(selected.total_usd)
    check(agreed===usd(order.unit_price_usd)*BigInt(order.quantity),evidence)
    const acks=data.receipts.filter(belongs)
    let sent=BigInt(0),received=BigInt(0),matched=0
    const reports=data.reports.filter(belongs).map(r=>{
      check(r.terms_id===selected.id && isoDay(r.sent_on) && r.sent_on<=asOf,evidence)
      const reported=usd(r.amount_usd)
      sent+=reported
      let credited=BigInt(0)
      const receipts=acks.filter(a=>a.report_id===r.id).map(a=>{
        check(isoDay(a.received_on) && a.received_on>=r.sent_on && a.received_on<=asOf,evidence)
        const value=usd(a.amount_usd)
        credited+=value
        matched++
        return {receivedOn:a.received_on,amountUsd:formatUsdUnits(value)}
      })
      check(credited<=reported,evidence)
      received+=credited
      return {sentOn:r.sent_on,amountUsd:formatUsdUnits(reported),receipts}
    })
    check(matched===acks.length && sent<=agreed,evidence)
    return {orderId:order.id,currency:'USD' as const,agreedUsd:formatUsdUnits(agreed),
      reportedUsd:reports.length?formatUsdUnits(sent):null,
      receivedUsd:matched?formatUsdUnits(received):null,reports}
  })
}

// Start with the authenticated employee and the deal. Do not accept a buyer or
// agreement selected by the caller. Keep order and payment records private
// until both sides of the observation match. This is not a write lock.
export async function beginReceiptCheck(db:SupabaseClient,dealId:string,asOf:string,expected:OrderRef|null=null){
  check(isoDay(asOf),evidence)
  const {ref,scope}=await assignedAgreement(db,dealId,expected)
  const data=await readEvidence(db,ref,scope)
  return {
    invoice:structuredClone({...data.invoice,totalJpy:scope.totalJpy}),
    async finish(){
      const orders=project(data,asOf)
      const again=await readEvidence(db,ref,scope)
      check(stableSnapshot(data)===stableSnapshot(again) &&
        stableSnapshot(scope)===stableSnapshot(await readReceiptScope(db,ref)),evidence)
      return orders
    },
  }
}

// A consistent observation of supplier-side USD records. It never supplies a
// bank statement, a customer receipt or an independent CashReader.latest proof.
export async function readFactoryReceipts(db:SupabaseClient, order:OrderRef, asOf:string){
  try{
    const ref={...order}
    const request=await beginReceiptCheck(db,ref.dealId,asOf,ref)
    const orders=await request.finish()
    check(stableSnapshot(order)===stableSnapshot(ref),evidence)
    // Keep the existing order-level response unchanged. Only the assigned
    // case reader needs the agreed amounts to reconcile unreported balances.
    return {state:'read' as const,orders:orders.map(({orderId,currency,reportedUsd,receivedUsd,reports})=>
      ({orderId,currency,reportedUsd,receivedUsd,reports}))}
  }catch(error){
    const reason=error instanceof Error && [access,approval].includes(error.message)?error.message:evidence
    return {state:'held' as const,reason}
  }
}
