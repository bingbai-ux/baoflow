import { handoffId } from '../handoffs/load'
import { customerShipments } from '../portal/customer-shipping'
import { customerWorkspace } from '../portal/customer-workspace'
import { validDue } from '../portal/document-review'
import { conditions, previewTerms, type ConditionKey } from '../process/contract-terms'
import { isQuantityUnit, type QuantityUnit } from '../process/package-spec'
import { shippingOrders } from '../shipping/queue'
import type { createClient } from '../supabase/server'
import { stableStamp } from './checkout'
import { matchesSubtotal } from './forecast'
import { canReorder } from './reorder-eligibility'

type Database=Pick<Awaited<ReturnType<typeof createClient>>,'auth'|'rpc'|'from'>
type Document={id:string;company_id:string;deal_id:string;document_type:string;status:string;stage:string;total:string;number:string|null}
type Figures={
  agreement:unknown;revision:unknown;issuer:unknown;lines:unknown;subtotal:unknown;tax:unknown;total:unknown
  terms:unknown;origin:unknown;replaces:unknown;reprices:unknown;carry:unknown;reissue:unknown
}
type Packet=Figures & {
  id:string;client_id:string;deal_id:string;document_type:string;status:string;approval_packet_id:string|null
  document_id:string;original:string;kind:string;number:string|null;due_on?:string|null
}
export type DeliveredSource={state:'held'} | {
  state:'read';quantity:number;unit:QuantityUnit;previousTotalJpy:number;receivedCount:number;canReorder:false
}

function requireFact(ok:unknown):asserts ok {
  if(!ok)throw new Error('納品済みの注文と共有書類を確認してください')
}
const uuid=(v:unknown):v is string=>typeof v==='string' && handoffId.test(v)
const record=(v:unknown):v is Record<string,unknown>=>!!v && typeof v==='object' && !Array.isArray(v)

// share_packet emits decimal text. Reject any significant digits lost during conversion.
function value(raw:unknown){
  requireFact(typeof raw==='string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(raw))
  const normalized=raw.includes('.')?raw.replace(/0+$/,'').replace(/\.$/,''):raw
  const n=Number(raw)
  requireFact(String(n)===normalized && n<=Number.MAX_SAFE_INTEGER)
  return n
}

function amounts(p:Figures){
  requireFact(uuid(p.agreement) && uuid(p.revision) && uuid(p.issuer) &&
    p.replaces===null && p.reprices===null && p.carry===null && p.reissue===null &&
    (p.origin===null || (Array.isArray(p.origin) && p.origin.length===0)) &&
    Array.isArray(p.lines) && p.lines.length>0)
  const lines=p.lines.map((line:unknown)=>{
    requireFact(record(line) && uuid(line.quote_id) && uuid(line.variant_id) && isQuantityUnit(line.quantity_unit))
    const quantity=value(line.quantity),unitJpy=value(line.unit_jpy),net=value(line.net),gross=value(line.gross)
    requireFact([quantity,net,gross].every(Number.isSafeInteger) && matchesSubtotal(quantity,unitJpy,net) && gross>=net)
    return {quote:line.quote_id,variant:line.variant_id,quantity,unit:line.quantity_unit,unitJpy,net,gross,
      name:line.name,label:line.variant}
  })
  const subtotal=value(p.subtotal),total=value(p.total),tax=value(p.tax)
  requireFact([subtotal,tax,total].every(Number.isSafeInteger) && subtotal+tax===total &&
    lines.reduce((sum,line)=>sum+line.net,0)===subtotal)
  const terms=p.terms
  requireFact(record(terms) && terms.rounding==='half_upfront_ceil_yen' && value(terms.total_jpy)===total)
  const choice=(Object.keys(conditions) as ConditionKey[]).find(key=>
    conditions[key].mode===terms.mode && conditions[key].balance===terms.balance_due)
  const expected=choice && previewTerms(total,{choice,freight:'',schedule:''})?.payment_conditions
  requireFact(expected && expected.upfront_jpy===terms.upfront_jpy &&
    expected.shipment_required_jpy===terms.shipment_required_jpy)
  return {agreement:p.agreement,revision:p.revision,issuer:p.issuer,lines,subtotal,tax,total,choice}
}

// Preserve the exact one-line binding used by existing receipts.
function edition(p:Figures){
  const {agreement,revision,issuer,lines,tax,total,choice}=amounts(p)
  requireFact(lines.length===1 && lines[0].gross===total)
  const {quote,variant,quantity,unit,unitJpy,net}=lines[0]
  return {agreement,revision,issuer,quote,variant,quantity,unit,unitJpy,net,tax,total,choice}
}

// Apply the same amount, rounding and payment checks to the viewer's one
// issued line as to the active packet. Only compare the public projection.
export function viewedInvoiceLine(snapshot:Record<string,unknown>){
  const {agreement_id,revision,company,lines,subtotal,tax,total,payment_conditions}=snapshot
  requireFact(record(company))
  return edition({agreement:agreement_id,revision,issuer:company.id,lines,subtotal,tax,total,terms:payment_conditions,
    origin:snapshot.payment_origin_packet_ids??null,replaces:snapshot.replaces_packet_id??null,
    reprices:snapshot.reprices_invoice_id??null,carry:snapshot.payment_carry_jpy??null,reissue:snapshot.reissue_kind??null})
}

function multiEdition(p:Packet){
  const bill=amounts(p),{total}=bill
  // #9 share_packet emits only these selected-line fields. An unrecognized
  // adjustment or cancellation cannot be ignored when comparing the pair.
  const fields=['name','variant','quote_id','variant_id','quantity','quantity_unit','unit_jpy','net','gross']
  requireFact(Array.isArray(p.lines)&&p.lines.length>1&&p.lines.every(line=>
    record(line)&&Object.keys(line).length===fields.length&&fields.every(key=>Object.hasOwn(line,key))))
  const visible=new Set<string>()
  const lines=bill.lines.map(line=>{
    const {name,label}=line
    requireFact(typeof name==='string'&&name.trim()&&typeof label==='string'&&label.trim())
    // Distinct internal variant IDs do not help a customer who cannot tell
    // the two printed labels apart. Preserve the issued text for display.
    const key=stableStamp([name,label].map(text=>text.normalize('NFKC').trim().replace(/\s+/g,' ')))
    requireFact(!visible.has(key))
    visible.add(key)
    return {...line,name,label}
  })
  requireFact(new Set(lines.map(l=>l.quote.toLowerCase())).size===lines.length &&
    new Set(lines.map(l=>l.variant.toLowerCase())).size===lines.length)
  // The shared packet has the approved invoice tax, not a tax rate. Separate
  // ceilings can exceed the invoice ceiling by at most one yen per extra row.
  const gross=lines.reduce((sum,line)=>sum+line.gross,0)
  requireFact(Number.isSafeInteger(gross) && gross>=total && gross-total<lines.length)
  return {...bill,lines}
}

// Only this customer's two current documents. Use the public decision stages,
// never the finance detail RPC (which also returns bank data and references).
// A pending report is only relevant to the quantity-only inspection read.
type DocumentRequest='settled'|'invoice'|{inspection:'invoice'|'pending'|'settled'}
async function documents<T>(db:Database,company:string,deal:string,invoiceId:string,project:(packet:Packet)=>T,
  request:DocumentRequest='settled'){
  // #9 on_agreement cannot issue a shared pair over existing packets. Count
  // historical headers too for multi-line totals, but read only active lines.
  const multiple=project===multiEdition
  const invoiceStage=typeof request==='string'?request:request.inspection
  const [summary,packets]=await Promise.all([
    db.rpc('phase1_customer_documents',{p_active_only:!multiple},{count:'exact'})
      .select('id,company_id,deal_id,document_type,status,stage,total,number')
      .eq('company_id',company).eq('deal_id',deal).order('id').range(0,1).returns<Document[]>(),
    db.from('client_document_packets').select(
      'id,client_id,deal_id,document_type,status,approval_packet_id,agreement:snapshot->>agreement_id,'+
      'document_id,original:snapshot->>document_id,kind:snapshot->>type,number:snapshot->>number,'+
      (request!=='settled'?'due_on:snapshot->>due_date,':'')+
      'revision:snapshot->>revision,issuer:snapshot->company->>id,lines:snapshot->lines,'+
      'subtotal:snapshot->>subtotal,tax:snapshot->>tax,total:snapshot->>total,terms:snapshot->payment_conditions,'+
      'origin:snapshot->payment_origin_packet_ids,replaces:snapshot->>replaces_packet_id,'+
      'reprices:snapshot->>reprices_invoice_id,carry:snapshot->>payment_carry_jpy,reissue:snapshot->>reissue_kind',
      {count:'exact'}).eq('client_id',company).eq('deal_id',deal).eq('status','active')
      .order('id').range(0,1).returns<Packet[]>(),
  ])
  const rows=summary.data,issued=packets.data
  requireFact(!summary.error && !packets.error && summary.count===2 && packets.count===2 &&
    Array.isArray(rows) && Array.isArray(issued) && rows.length===2 && issued.length===2)
  const read=(kind:'quotation'|'invoice')=>{
    const p=issued.find(row=>row.document_type===kind),d=rows.find(row=>row.document_type===kind)
    requireFact(p && d && uuid(p.id) && p.id===d.id && d.company_id===company && p.client_id===company &&
      uuid(p.document_id) && p.original===p.document_id && p.kind===kind &&
      d.deal_id===deal && p.deal_id===deal && p.status==='active' && d.status==='active' &&
      d.stage===(kind==='invoice'?invoiceStage:'approved') && value(d.total)===value(p.total))
    if(multiple||request!=='settled')requireFact(p.number===d.number)
    return {id:p.id,original:p.original,number:p.number,dueOn:p.due_on,approval:p.approval_packet_id,line:project(p)}
  }
  const quote=read('quotation'),invoice=read('invoice')
  requireFact(quote.id!==invoice.id && quote.original!==invoice.original && quote.approval===null && invoice.approval===quote.id &&
    invoice.id===invoiceId && stableStamp([invoice.line])===stableStamp([quote.line]))
  const pair={quoteId:quote.id,invoiceId,line:invoice.line,originals:[quote.original,invoice.original]}
  if(request!=='settled'){
    // #9 share_packet copies the same agreement deadline to both packets.
    requireFact(invoice.dueOn===quote.dueOn)
    if(typeof request!=='string')requireFact(invoice.number?.trim() && quote.number===invoice.number+'-Q')
    return {...pair,invoiceNumber:invoice.number,dueOn:invoice.dueOn}
  }
  if(!multiple)return pair
  // create_order_agreement increments the sequence even for withdrawn drafts.
  // share_packet pairs <case>-I<seq>-Q with <case>-I<seq>, not necessarily I1.
  requireFact(typeof invoice.number==='string' && /^.+-I[1-9]\d*$/.test(invoice.number) &&
    quote.number===invoice.number+'-Q')
  return {...pair,invoiceNumber:invoice.number}
}

// A single open invoice may be compared with a separate lender quote.
// Pending payment reports and settled documents are not eligible. A partial
// payment cannot be ruled out here. The owner must confirm the balance.
export async function currentInvoice(db:Database,target:string|Readonly<{invoiceId:string}>){
  // #9 share_packet stores company and case on the packet, deliberately
  // outside its customer-facing snapshot. Use the signed-in workspace,
  // not IDs reconstructed from document content, to locate the case.
  const byDeal=typeof target==='string',selected=byDeal?target:target.invoiceId
  requireFact(typeof window==='undefined'&&uuid(selected))
  const {data,error}=await db.auth.getUser()
  const actorId=data.user?.id
  requireFact(!error&&uuid(actorId))
  const ws=await customerWorkspace(db)
  const clientId=ws.companyId
  const matches=ws.deals.filter(d=>(byDeal?d.id:d.document?.id)===selected)
  requireFact(ws.actorId===actorId&&uuid(clientId)&&matches.length===1)
  const {id:dealId,document:packet}=matches[0]
  requireFact(uuid(dealId)&&packet?.stage==='invoice'&&packet.deal===dealId)
  const pair=await documents(db,clientId,dealId,packet.id,edition,'invoice')
  return {owner:{role:'client' as const,actorId,clientId},dealId,pair}
}

async function visibleCase(db:Database,actor:string,sourceId:string){
  const ws=await customerWorkspace(db)
  const company=ws.companyId
  const matches=ws.deals.filter(d=>d.id===sourceId)
  requireFact(ws.actorId===actor && uuid(company) && matches.length===1)
  const deal=matches[0]
  requireFact(deal.jobs?.length)
  return {ws,company,deal,jobs:deal.jobs}
}

type VisibleCase=Awaited<ReturnType<typeof visibleCase>>
const linkedOrder=(job:{href:string})=>job.href.split('?')[0].split('/').at(-1)

function settledCase(visible:VisibleCase){
  const {deal,ws}=visible
  requireFact(canReorder(deal,ws.dates) && deal.document?.stage==='settled')
  return {...visible,invoiceId:deal.document.id}
}

async function inspectedPlans(db:Database,sourceId:string,orderId:string){
  const shipment=await db.rpc('phase1_shipping_queue',{p_actor:'client',p_order_id:orderId})
  const orders=shippingOrders('client',shipment.data)
  requireFact(!shipment.error && orders?.length===1)
  const order=orders[0]
  requireFact(order.id===orderId && order.case_id===sourceId && order.proof===null && order.plans.length &&
    order.plans.every(plan=>plan.delivered && plan.held===0 && plan.accepted===plan.quantity))
  return order
}

async function inspected(db:Database,sourceId:string,orderId:string){
  const order=await inspectedPlans(db,sourceId,orderId)
  requireFact(order.plans.reduce((sum,p)=>sum+p.quantity,0)===order.quantity)
  return order
}

// The receipt count belongs to the inspected plans. It proves neither a
// payment nor the destination of any remaining units.
async function inspection(db:Database,actor:string,sourceId:string,orderId:string,visible:VisibleCase,
  scope:'partial'|'full'){
  const {ws,company,deal:{document,simple_status},jobs}=visible
  const day=ws.dates.rows[sourceId]
  requireFact(ws.dates.error===null && day && day.receivedCount===day.planCount &&
    document?.deal===sourceId && jobs.length===day.planCount &&
    jobs.every(job=>job.href.startsWith('/portal/shipments/'+orderId+'?plan=') &&
      job.stage===9 && job.priority==='information'))
  let request:DocumentRequest
  if(scope==='partial'){
    requireFact(day.partial===true && day.actualOn===null &&
      (simple_status==='in_production'||simple_status==='shipped') &&
      (document.stage==='invoice'||document.stage==='settled'))
    request=document.stage
  }else{
    requireFact(day.partial===false && validDue(day.actualOn) && day.proposedOn===null && day.risk===false &&
      !day.awaitingPlan && day.openCount===0 && day.next===null && day.dateIssue===undefined &&
      (simple_status==='shipped'||simple_status==='delivered') &&
      (document.stage==='invoice'||document.stage==='pending'||document.stage==='settled'))
    request={inspection:document.stage}
  }
  const [bill,order]=await Promise.all([
    documents(db,company,sourceId,document.id,edition,request),inspectedPlans(db,sourceId,orderId),
  ])
  const {quantity,unit}=bill.line
  const directAccepted=order.plans.reduce((sum,p)=>sum+p.quantity,0)
  requireFact(order.unit===unit && order.quantity===quantity &&
    (scope==='partial'?directAccepted<quantity:directAccepted===quantity) &&
    new Set(order.plans.map(p=>p.shipping_ref)).size===order.plans.length &&
    stableStamp([customerShipments([sourceId],[order]).get(sourceId)])===stableStamp([jobs]))
  return {stamp:stableStamp([actor,company,sourceId,simple_status,document,day,bill,order]),
    history:{state:'read',quantity,unit,directAccepted,canReorder:false} as const}
}

async function checkedInspection<S extends 'partial'|'full'>(db:Database,actor:string,sourceId:string,
  visible:VisibleCase,scope:S,expectedOrder?:string){
  const orderId=linkedOrder(visible.jobs[0])
  requireFact(uuid(orderId) && (expectedOrder===undefined || expectedOrder===orderId))
  const first=await inspection(db,actor,sourceId,orderId,visible,scope)
  const last=await inspection(db,actor,sourceId,orderId,await visibleCase(db,actor,sourceId),scope)
  const end=await db.auth.getUser()
  requireFact(!end.error && end.data.user?.id===actor && first.stamp===last.stamp)
  return {stamp:last.stamp,history:{...last.history,scope}}
}

async function inspectionCase(db:Database,sourceId:string,orderId:string){
  requireFact(typeof window==='undefined' && uuid(sourceId) && uuid(orderId))
  const start=await db.auth.getUser(),actor=start.data.user?.id
  requireFact(!start.error && uuid(actor))
  return {actor,visible:await visibleCase(db,actor,sourceId)}
}

// Server-only quantity read. Pick the scope once from the signed-in case.
export async function readCustomerInspection(db:Database,sourceId:string,orderId:string){
  try{
    const {actor,visible}=await inspectionCase(db,sourceId,orderId)
    const scope=visible.ws.dates.rows[sourceId]?.partial===true?'partial':'full'
    const {history}=await checkedInspection(db,actor,sourceId,visible,scope,orderId)
    const {state,quantity,unit,directAccepted,canReorder}=history
    return {state,quantity,unit,directAccepted,canReorder}
  }catch{return {state:'held'} as const}
}

// Separate display-only read. Never a fallback for a missing delivered source.
export async function readPartialDelivery(db:Database,sourceId:string,orderId:string){
  try{
    const {actor,visible}=await inspectionCase(db,sourceId,orderId)
    return (await checkedInspection(db,actor,sourceId,visible,'partial',orderId)).history
  }catch{return {state:'held'} as const}
}

async function delivered(db:Database,actor:string,sourceId:string,visible?:VisibleCase){
  const {ws,company,deal,invoiceId,jobs}=settledCase(visible??await visibleCase(db,actor,sourceId))
  // Only follow a shipment link generated by customerWorkspace. Its display
  // label is not a quantity source. Recheck the typed plans on the same login.
  const orderId=linkedOrder(jobs[0])
  requireFact(uuid(orderId))
  const [checked,order]=await Promise.all([
    documents(db,company,sourceId,invoiceId,edition,{inspection:'settled'}),inspected(db,sourceId,orderId),
  ])
  // Recheck the number pair and deadline on each read. Keep the original
  // four fields for the edition bound to previously issued receipts.
  const {quoteId,line,originals}=checked
  const bill={quoteId,invoiceId,line,originals}
  const {quantity,unit}=bill.line
  requireFact(order.unit===unit && order.quantity===quantity && order.plans.length===jobs.length &&
    stableStamp([customerShipments([sourceId],[order]).get(sourceId)])===stableStamp([jobs]))
  return {
    owner:{role:'client' as const,actorId:actor,clientId:company},
    workspace:{actorId:actor,companyId:company,deals:[deal],dates:{error:null,rows:{[sourceId]:ws.dates.rows[sourceId]}}},
    orderId,line:bill.line,edition:stableStamp([orderId,bill]),receivedCount:order.plans.length,
    stamp:stableStamp([actor,company,sourceId,orderId,jobs,ws.dates.rows[sourceId],checked,order.plans]),
  }
}

// Internal server read. The callback's second read must complete before the
// assigned transaction commits. Do not serialize this object to the customer.
export async function beginDelivery(db:Database,sourceId:string){
  requireFact(uuid(sourceId))
  const start=await db.auth.getUser(),actor=start.data.user?.id
  requireFact(!start.error && uuid(actor))
  const first=await delivered(db,actor,sourceId)
  return {...first,async confirm(current:()=>Database){
    const again=await delivered(current(),actor,sourceId)
    const end=await current().auth.getUser()
    requireFact(!end.error && end.data.user?.id===actor && first.stamp===again.stamp)
  }}
}

// Server-only history read for one delivered line, with the customer's existing
// connection. A paid invoice grants neither a current offer nor artwork rights.
// Re-reading detects observed changes, not a transaction or a lock for writes.
export async function readDeliveredSource(db:Database,sourceId:string):Promise<DeliveredSource>{
  try{
    const session=await beginDelivery(db,sourceId)
    await session.confirm(()=>db)
    const {quantity,unit,total}=session.line
    return {state:'read',quantity,unit,previousTotalJpy:total,receivedCount:session.receivedCount,canReorder:false}
  }catch{return {state:'held'}}
}

// The client shipment queue has no quote_id. Cross-check all quantities and
// inspections for this case as a set. Never attribute a PO to a line by name,
// row position or amount, even when that combination happens to be unique.
async function multiDocuments(db:Database,actor:string,sourceId:string,visible?:VisibleCase){
  const {ws,company,invoiceId,jobs}=settledCase(visible??await visibleCase(db,actor,sourceId))
  const ids=new Set(jobs.map(linkedOrder))
  const bill=await documents(db,company,sourceId,invoiceId,multiEdition)
  requireFact(ids.size===bill.line.lines.length)
  const orders=[]
  for(const orderId of ids){
    requireFact(uuid(orderId))
    orders.push(await inspected(db,sourceId,orderId))
  }
  const quantities=(rows:readonly {unit:string;quantity:number|null}[])=>rows.map(r=>[r.unit,r.quantity].join('/')).sort()
  requireFact(stableStamp(quantities(orders))===stableStamp(quantities(bill.line.lines)) &&
    stableStamp([customerShipments([sourceId],orders).get(sourceId)])===stableStamp([jobs]))
  return {stamp:stableStamp([actor,company,sourceId,ws.dates.rows[sourceId],bill,orders]),bill:bill.line}
}

function documentHistory({bill}:Awaited<ReturnType<typeof multiDocuments>>){
  const lines=bill.lines.map(({name,label,quantity,unit})=>({name,variant:label,quantity,unit}))
  return {state:'read',scope:'documents',lines,subtotalJpy:bill.subtotal,taxJpy:bill.tax,
    totalJpy:bill.total,canReorder:false} as const
}

// Private server read. Decide once from the customer's shipment links. A
// failed match is never a signal to try another case or order.
export async function customerHistorySource(db:Database,sourceId:string){
  requireFact(typeof window==='undefined' && uuid(sourceId))
  const start=await db.auth.getUser(),actor=start.data.user?.id
  requireFact(!start.error && uuid(actor))
  const visible=await visibleCase(db,actor,sourceId)
  const owner={role:'client' as const,actorId:actor,clientId:visible.company}
  if(visible.ws.dates.rows[sourceId]?.partial===true)
    return {owner,...await checkedInspection(db,actor,sourceId,visible,'partial')}
  const ids=new Set(visible.jobs.map(linkedOrder))
  if(ids.size===1){
    const first=await delivered(db,actor,sourceId,visible)
    const last=await delivered(db,actor,sourceId)
    const end=await db.auth.getUser()
    requireFact(!end.error && end.data.user?.id===actor && first.stamp===last.stamp)
    const {quantity,unit,total}=last.line
    return {owner,stamp:first.stamp,history:{state:'read',quantity,unit,previousTotalJpy:total,
      receivedCount:last.receivedCount,canReorder:false} as const}
  }
  const first=await multiDocuments(db,actor,sourceId,visible)
  const last=await multiDocuments(db,actor,sourceId)
  const end=await db.auth.getUser()
  requireFact(!end.error && end.data.user?.id===actor && first.stamp===last.stamp)
  return {owner,stamp:first.stamp,history:documentHistory(last)}
}

// The customer's approved documents, in issued order. No PO attribution.
export async function readCustomerDocumentHistory(db:Database,sourceId:string){
  const held={state:'held'} as const
  try{
    const {history}=await customerHistorySource(db,sourceId)
    return 'scope' in history && history.scope==='documents'?history:held
  }catch{return held}
}

// The totals-only reader retains its public shape and uses the same checks.
export async function readCustomerDocumentTotals(db:Database,sourceId:string){
  const result=await readCustomerDocumentHistory(db,sourceId)
  if(result.state==='held')return result
  const {state,scope,subtotalJpy,taxJpy,totalJpy,canReorder}=result
  return {state,scope,subtotalJpy,taxJpy,totalJpy,canReorder} as const
}
