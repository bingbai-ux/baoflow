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

// #19 authorizes the current director to read the issued projection. The
// historical purchaser's permission never transfers to this caller. Keep
// the issue revision distinct from the statement and the sales revision.
type Issue=Readonly<{companyId:string;evidenceId:string;revision:number;saleRevision:number;ownerId:string}>
export type ReadIssuedOrderCosts=(actor:StaffScope,target:Selection & Pick<Issue,'companyId'>)=>
  Promise<(OrderCostResult & Issue & Readonly<{accessUntilMs:number}>)|null>

function scoped(result:OrderCostResult,director:StaffScope,target:Selection){
  requireActive(result.invalidated)
  check(result.directorId===director.actorId&&result.currency==='JPY'&&result.tax==='excluded'&&
    result.statementRevision===target.statementRevision&&result.invoiceRevision===target.invoiceRevision&&
    same(result.ref,target.ref)&&same(result.period,target.period)&&Array.isArray(result.lines))
}

// Only the accounting owner can resolve all orders in an issued document.
// Compare them with the independently verified #9 lines, never send guessed
// order IDs to accounting or expose the returned orders to sales.
export async function confirmIssuedCosts(read:ReadIssuedOrderCosts,actor:StaffScope,selected:Selection,
  issue:Issue,lines:readonly {quote_id:string;price_revision:string;costJpy:number|null}[],
  readRepeat?: ()=>Promise<CostOrder>){
  check(typeof window==='undefined'&&actor.role==='admin'&&canonicalId(actor.actorId)&&canonicalId(issue.companyId)&&
    typeof issue.evidenceId==='string'&&issue.evidenceId.trim()&&issue.evidenceId.trim()===issue.evidenceId&&
    Number.isSafeInteger(issue.revision)&&issue.revision>0)
  const target=structuredClone({...selected,companyId:issue.companyId})
  const result=await read(actor,structuredClone(target))
  check(result&&result.companyId===target.companyId&&result.evidenceId===issue.evidenceId&&
    result.revision===issue.revision&&result.saleRevision===issue.saleRevision&&result.ownerId===issue.ownerId&&
    lines.length&&lines.length===result.lines.length)
  scoped(result,actor,target)
  // This private read may finish before the rest of the campaign. Keep
  // the issuer's exclusive deadline until the last disclosure check.
  const {invalidated,accessUntilMs}=result,stamp=stableRecord(result)
  const active=()=>Number.isSafeInteger(accessUntilMs)&&Date.now()<accessUntilMs
  check(active())
  const quotes=new Map(lines.map(line=>[line.quote_id,line]))
  const orders=new Set<string>()
  for(const item of result.lines){
    const line=quotes.get(item.quoteId)
    check(line&&canonicalId(item.orderId)&&!orders.has(item.orderId)&&line.price_revision===item.priceRevision&&
      item.state==='confirmed'&&Number.isSafeInteger(item.costJpy)&&item.costJpy>=0&&line.costJpy===item.costJpy)
    quotes.delete(item.quoteId)
    orders.add(item.orderId)
  }
  check(!quotes.size)
  const confirm=()=>{
    requireActive(invalidated)
    check(result.invalidated===invalidated&&stamp===stableRecord(result)&&active())
  }
  // A PO can be replaced or cancelled without revoking this publication.
  // Reopen it as the seller, never passing an issuer ID or cost to sales.
  const recheckRepeat=readRepeat&&async function(){
    confirm()
    const current=await readRepeat()
    confirm()
    const {orderId,quoteId,priceRevision}=result.lines[0]
    check(result.lines.length===1&&same(current,{orderId,quoteId,priceRevision}))
  }
  if(recheckRepeat)await recheckRepeat()
  return {confirm,recheckRepeat}
}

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
    scoped(result,director,scope)
    const stamp=stableRecord(result)
    check(lines.length===orders.length)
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
