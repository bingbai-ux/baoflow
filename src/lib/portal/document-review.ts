import type {FinanceSnapshot} from '../../components/deals/client-finance-panel'

type Row = Record<string, unknown>
const object = (v:unknown):v is Row => !!v && typeof v === 'object' && !Array.isArray(v)
const digits = (v:unknown):v is string => typeof v==='string' && /^\d{1,19}$/.test(v)
const decimal = (v:unknown):v is string => typeof v==='string' && /^\d+(?:\.\d+)?$/.test(v)
const label = (v:unknown):v is string => typeof v==='string' && v.trim().length>0

export function validDue(value:unknown):value is string {
  if(typeof value!=='string'||!/^\d{4}-\d\d-\d\d$/.test(value))return false
  const day=new Date(value+'T00:00:00Z')
  return Number.isFinite(day.valueOf())&&day.toISOString().slice(0,10)===value
}

// Preserve the issued version. Do not fill gaps from a newer order, default
// an unrecognized payment mode to postpaid, or forward hidden PDF metadata.
export function reviewSnapshot(s:unknown):FinanceSnapshot|null {
  if(!object(s)||(s.type!=='quotation'&&s.type!=='invoice')||!label(s.number)||
    !digits(s.total)||!decimal(s.subtotal)||!decimal(s.tax)||
    !Array.isArray(s.lines)||!s.lines.length||
    ((s.due_date!=null||s.type==='invoice')&&!validDue(s.due_date)))return null
  const lines:FinanceSnapshot['lines']=[]
  for(const l of s.lines){
    if(!object(l)||!decimal(l.quantity)||!decimal(l.unit_jpy)||!decimal(l.gross))return null
    lines.push({name:label(l.name)?l.name:'商品名未確認',variant:label(l.variant)?l.variant:'仕様名未確認',
      quantity:l.quantity,quantity_unit:label(l.quantity_unit)?l.quantity_unit:undefined,unit_jpy:l.unit_jpy,gross:l.gross})
  }
  const result:FinanceSnapshot={
    type:s.type,number:s.number,customer_name:label(s.customer_name)?s.customer_name:'宛名未確認',
    deal_name:label(s.deal_name)?s.deal_name:'案件名未確認',due_date:validDue(s.due_date)?s.due_date:null,
    total:s.total,subtotal:s.subtotal,tax:s.tax,lines,
  }
  if(s.agreement_id!=null){
    if(!label(s.agreement_id))return null
    result.agreement_id=s.agreement_id
    result.freight_scope=label(s.freight_scope)?s.freight_scope:'未確認'
    result.schedule=label(s.schedule)?s.schedule:'未確認'
  }
  if(s.reprices_invoice_id!=null){
    if(!label(s.reprices_invoice_id)||!digits(s.payment_carry_jpy))return null
    result.reprices_invoice_id=s.reprices_invoice_id
    result.payment_carry_jpy=s.payment_carry_jpy
  }
  const terms=s.payment_conditions
  if(terms!=null){
    if(!object(terms)||!label(terms.mode)||!label(terms.balance_due)||
      !['full_prepaid','half_prepaid','postpaid'].includes(terms.mode)||
      !['after_delivery','before_shipment'].includes(terms.balance_due)||
      (terms.mode==='full_prepaid'&&terms.balance_due!=='before_shipment')||
      (terms.mode==='postpaid'&&terms.balance_due!=='after_delivery')||
      !digits(terms.total_jpy)||!digits(terms.upfront_jpy)||!digits(terms.shipment_required_jpy)||
      BigInt(s.total)!==BigInt(terms.total_jpy))return null
    result.payment_conditions={mode:terms.mode,balance_due:terms.balance_due,total_jpy:terms.total_jpy,
      upfront_jpy:terms.upfront_jpy,shipment_required_jpy:terms.shipment_required_jpy}
  }
  return result
}

export function documentReview(id:string,data:unknown){
  if(!object(data)||data.packet_id!==id.toLowerCase()||typeof data.current_price!=='boolean')return null
  const snapshot=reviewSnapshot(data.snapshot)
  if(!snapshot)return null
  if(!data.current_price)return {kind:'hold',snapshot} as const
  const decision=data.decision
  if(decision!==null&&decision!=='approved'&&decision!=='revision_requested')return null
  if(!digits(data.confirmed_jpy)||!Array.isArray(data.reports))return null
  const reports=[]
  for(const r of data.reports){
    if(!object(r)||!label(r.id)||!digits(r.amount_jpy)||!validDue(r.paid_on)||
      !label(r.status)||!['pending','confirmed','rejected'].includes(r.status))return null
    reports.push({id:r.id,amount_jpy:r.amount_jpy,paid_on:r.paid_on,status:r.status})
  }
  const totals=data.payment_totals
  let paymentTotals
  if(totals!=null){
    if(!object(totals)||!digits(totals.gross_jpy)||!digits(totals.refund_jpy)||!digits(totals.net_jpy)||
      totals.net_jpy!==data.confirmed_jpy)return null
    paymentTotals={gross_jpy:totals.gross_jpy,refund_jpy:totals.refund_jpy,net_jpy:totals.net_jpy}
  }
  return {kind:'current' as const,snapshot,decision,confirmed:data.confirmed_jpy,reports,paymentTotals}
}
