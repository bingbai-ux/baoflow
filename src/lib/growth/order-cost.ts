// Read only the administrator's own case. The CRM reader must still use
// the assigned salesperson's separate login. No principal is substituted.
import type {SupabaseClient} from '@supabase/supabase-js'
import type {CostOrder,OrderCostResult,OrderCostTarget,ReadOrderCosts} from '../contracts/order-cost'
import type {StaffScope} from '../contracts/work'
import {validDue} from '../portal/document-review'
import {readPages} from '../supabase/read-pages'
import {stableRecord} from './archive'
import {requireActive} from './job-store'
import {canonicalId} from './lead'

export type CostSource=Readonly<{db:SupabaseClient;orderCosts:ReadOrderCosts}>
type Selection=Omit<OrderCostTarget,'orders'>
type Purchase={id:string;deal_id:string;status:string;source_quote_id:string;revision:string}
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('管理者の担当と発注別の原価を確認できません')
}
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)

async function mapping(db:SupabaseClient,director:StaffScope,{ref,invoiceRevision}:Selection){
  const {actorId}=director
  const {clientId,dealId,agreementId,seq}=ref
  const login=await db.auth.getUser()
  check(!login.error&&login.data.user?.id===actorId)
  const profile=await db.from('profiles').select('id,role').eq('id',actorId).single()
  check(!profile.error&&profile.data?.id===actorId&&profile.data.role==='admin')
  const deal=await db.from('deals').select('id,client_id,sales_user_id,archived_at').eq('id',dealId).single()
  check(!deal.error&&deal.data?.id===dealId&&deal.data.client_id===clientId&&
    deal.data.sales_user_id===actorId&&deal.data.archived_at===null)
  const agreement=await db.from('order_agreements')
    .select('id,deal_id,status,seq,revision:snapshot->>revision,lines:snapshot->lines')
    .eq('deal_id',dealId).eq('status','agreed').single()
  const a=agreement.data
  check(!agreement.error&&a?.id===agreementId&&a.seq===seq&&a.deal_id===dealId&&a.status==='agreed'&&
    a.revision===invoiceRevision&&Array.isArray(a.lines)&&a.lines.length)
  const orders=await readPages<Purchase>((from,to)=>db.from('factory_purchase_orders')
    .select('id,deal_id,status,source_quote_id,revision:snapshot->>agreement_revision',{count:'exact'})
    .eq('deal_id',dealId).order('id').range(from,to).returns<Purchase[]>())
  check(!orders.error&&orders.rows.length===a.lines.length)
  const all=new Map(orders.rows.map(o=>[o.source_quote_id,o]))
  const selected:CostOrder[]=a.lines.map(line=>{
    check(line&&typeof line==='object'&&!Array.isArray(line)&&
      typeof line.quote_id==='string'&&typeof line.price_revision==='string')
    const {quote_id,price_revision}=line
    const row=all.get(quote_id)
    check(row&&canonicalId(quote_id)&&canonicalId(price_revision)&&canonicalId(row.id)&&
      row.deal_id===dealId&&row.status==='ordered'&&row.revision===invoiceRevision)
    all.delete(quote_id)
    return {orderId:row.id,quoteId:quote_id,priceRevision:price_revision}
  })
  check(!all.size)
  return selected
}

// The caller supplies the accounting edition and period; #9 supplies the
// full order set. #19 independently authorizes the request and accounts for
// corrections. This projection never includes journal or bank records.
export async function readAssignedCosts(source:CostSource,actor:StaffScope,selected:Selection):Promise<OrderCostResult|null>{
  try{
    check(typeof window==='undefined'&&actor.role==='admin'&&canonicalId(actor.actorId))
    const director=Object.freeze({actorId:actor.actorId,role:actor.role})
    const scope=structuredClone(selected)
    const {ref,period,invoiceRevision,statementRevision}=scope
    check([ref.clientId,ref.dealId,ref.agreementId,invoiceRevision].every(canonicalId)&&
      Number.isSafeInteger(ref.seq)&&ref.seq>0&&Number.isSafeInteger(statementRevision)&&statementRevision>0&&
      validDue(period.from)&&validDue(period.through)&&period.from<=period.through&&
      !period.from.startsWith('0000')&&!period.through.startsWith('0000'))
    const {db,orderCosts}=source
    const orders=await mapping(db,director,scope)
    const result=await orderCosts(director,structuredClone({...scope,orders}))
    check(result)
    const {invalidated,lines}=result
    requireActive(invalidated)
    const stamp=stableRecord(result)
    check(result.directorId===director.actorId&&result.currency==='JPY'&&result.tax==='excluded'&&
      result.statementRevision===statementRevision&&result.invoiceRevision===invoiceRevision&&
      same(result.ref,ref)&&same(result.period,period)&&Array.isArray(lines)&&lines.length===orders.length)
    const issued=new Map(lines.map(l=>[l.orderId,l]))
    const verified=orders.map(order=>{
      const entry=issued.get(order.orderId)
      check(entry&&entry.quoteId===order.quoteId&&entry.priceRevision===order.priceRevision)
      issued.delete(order.orderId)
      if(entry.state==='missing'&&entry.costJpy===null)return {...order,state:'missing',costJpy:null} as const
      check(entry.state==='confirmed'&&Number.isSafeInteger(entry.costJpy)&&entry.costJpy>=0)
      return {...order,state:'confirmed',costJpy:entry.costJpy} as const
    })
    check(!issued.size&&same(orders,await mapping(db,director,scope))&&same(scope,selected)&&
      same(actor,director)&&source.db===db&&source.orderCosts===orderCosts&&result.invalidated===invalidated&&
      stableRecord(result)===stamp)
    requireActive(invalidated)
    return {directorId:director.actorId,ref:{clientId:ref.clientId,dealId:ref.dealId,agreementId:ref.agreementId,seq:ref.seq},
      period:{from:period.from,through:period.through},invoiceRevision,statementRevision,
      currency:'JPY',tax:'excluded',lines:verified,invalidated}
  }catch{return null}
}
