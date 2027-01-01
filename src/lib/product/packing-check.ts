import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import {artworkId} from '../process/artwork'
import {quoteContext,validQuantity} from '../process/offer-format'
import {specIssues} from '../process/package-spec'
import {readSupply} from '../process/supply-terms'
import type {CupReply} from './factory-reply'

export type PackingKey=Readonly<{
  dealId:string;companyId:string;agreementId:string;quoteId:string;orderId:string;specRevision:string
}>
// ProductionPage resolves the displayed order, including its default selection.
// Do not pick the first open PO here: the displayed one may have been cancelled.
export type ProductionSelection=Readonly<{id:string;order:string}>

const id=(value:unknown):value is string=>typeof value==='string' && artworkId.test(value)
const record=(value:unknown):value is Record<string,unknown>=>!!value && typeof value==='object' && !Array.isArray(value)
const units=(value:unknown):value is number=>typeof value==='number' && validQuantity(value)
function single(rows:unknown){
  return Array.isArray(rows) && rows.length===1 && record(rows[0]) ? rows[0] : null
}
const noRelease={manufacture:false,purchase:false} as const
const held=Object.freeze({state:'held' as const,...noRelease})
const exact={count:'exact'} as const

// Use the full count before selecting a single line. A second active item,
// quote or order cannot be hidden by filtering for the caller's expected ID.
async function one<T>(query:PromiseLike<{data:T[]|null;count:number|null;error:unknown}>){
  const {data,count,error}=await query
  if(error || count!==1 || data?.length!==1)throw Error('Single current record required')
  return structuredClone(data[0])
}
async function viewer(db:SupabaseClient,dealId:string){
  const {data,error}=await db.auth.getUser()
  const actor=data?.user?.id
  if(error || !id(actor))return null
  const user=await one(db.from('profiles').select('id,role',exact).eq('id',actor))
  if(user.id!==actor || user.role!=='sales')return null
  const deal=await one(db.from('deals').select('id,client_id,sales_user_id,archived_at',exact).eq('id',dealId))
  return deal.id===dealId && id(deal.client_id) && deal.sales_user_id===actor && deal.archived_at===null
    ? {actor,companyId:deal.client_id} : null
}

async function read(db:SupabaseClient,dealId:string){
  const [product,agreement,packet,quote,order,confirmation]=await Promise.all([
    one(db.from('deal_products').select('id,deal_id,category_l1,variants:deal_product_variants(id,product_id,spec_revision,quantity_unit,requested_quantities,specification)',exact)
      .eq('deal_id',dealId).limit(1)),
    one(db.from('order_agreements').select('id,deal_id,status,seq,revision:snapshot->>revision,lines:snapshot->lines',exact)
      .eq('deal_id',dealId).eq('status','agreed').limit(1)),
    one(db.from('client_document_packets').select('id,deal_id,client_id,document_type,status,agreement_id:snapshot->>agreement_id,revision:snapshot->>revision,lines:snapshot->lines',exact)
      .eq('deal_id',dealId).eq('document_type','quotation').eq('status','active').limit(1)),
    one(db.from('deal_quotes').select('id,deal_id,status,source_type,variant_id,factory_id,quantity,quantity_unit,spec_revision,price_revision,moq,invitation:factory_response->>invitation_id,line:factory_response->line',exact)
      .eq('deal_id',dealId).eq('status','approved').limit(1)),
    one(db.from('factory_purchase_orders').select(`
      id,deal_id,status,source_quote_id,factory_id,quantity,variant_id:snapshot->>variant_id,
      spec_revision:snapshot->>spec_revision,agreement_revision:snapshot->>agreement_revision,
      specification:snapshot->specification,units:snapshot->quantity,quantity_unit:snapshot->>quantity_unit,
      supply_terms:snapshot->supply_terms,pcs_per_carton:snapshot->pcs_per_carton,
      carton_width_cm:snapshot->carton_width_cm,carton_depth_cm:snapshot->carton_depth_cm,
      carton_height_cm:snapshot->carton_height_cm,gross_weight_kg:snapshot->gross_weight_kg`,exact)
      .eq('deal_id',dealId).eq('status','ordered').limit(1)),
    db.rpc('phase1_confirmation_state',{p_deal_id:dealId})
  ])
  if(confirmation.error || !confirmation.data)throw Error('Customer confirmation unavailable')
  const {current,stale,latestId,revision,items}=confirmation.data
  return {product,agreement,packet,quote,order,confirmed:structuredClone({current,stale,latestId,revision,items})}
}

function compare(key:PackingKey,{product,agreement,packet,quote:q,order,confirmed}:Awaited<ReturnType<typeof read>>){
  if(![product,agreement,packet,q,order].every(row=>row.deal_id===key.dealId && id(row.id)) ||
    agreement.id!==key.agreementId || agreement.status!=='agreed' || !validQuantity(agreement.seq) ||
    !id(agreement.revision) || packet.agreement_id!==agreement.id || packet.revision!==agreement.revision ||
    packet.client_id!==key.companyId || packet.status!=='active' || packet.document_type!=='quotation' ||
    confirmed.current!==true || confirmed.stale!==false || !id(confirmed.latestId) || confirmed.revision!==agreement.revision ||
    order.id!==key.orderId || order.status!=='ordered' || order.agreement_revision!==agreement.revision ||
    !id(q.factory_id) || order.factory_id!==q.factory_id || order.source_quote_id!==key.quoteId ||
    q.id!==key.quoteId || q.status!=='approved' || !id(q.invitation) || !id(q.price_revision) ||
    !['rfq_response','pricing_revision'].includes(q.source_type) ||
    product.category_l1!=='紙カップ' || !Array.isArray(product.variants) || product.variants.length!==1)return held
  const v=product.variants[0],item=single(confirmed.items),signed=single(agreement.lines),shared=single(packet.lines)
  const spec=v.specification,line=q.line
  if(!item || !signed || !shared || !record(line))return held
  const response:CupReply['factory_response']={line}
  if(!id(v.id) || v.product_id!==product.id || line.product_id!==product.id ||
    ![item,q,line,order,shared].every(row=>row.variant_id===v.id) ||
    ![v,item,q,line,order].every(row=>row.spec_revision===key.specRevision) ||
    ![v,item,q,line,order,signed,shared].every(row=>row.quantity_unit==='個') ||
    !validQuantity(q.quantity) || !validQuantity(q.moq) || line.moq!==q.moq ||
    !readSupply(line.supply_terms) || !same(line.supply_terms,order.supply_terms) ||
    signed.quote_id!==q.id || shared.quote_id!==q.id || signed.price_revision!==q.price_revision ||
    signed.quantity!==q.quantity || shared.quantity!==String(q.quantity) || order.quantity!==q.quantity ||
    order.units!==q.quantity || line.quantity!==q.quantity ||
    !Array.isArray(v.requested_quantities) || !same(v.requested_quantities,item.quantities) ||
    !quoteContext({...q,factory_response:response},v).current ||
    spec?.schema_version!==1 || spec.template!=='cup' || !same(spec.extra,[]) || specIssues(spec).length ||
    !same(item.specification,spec) || !same(order.specification,spec))return held

  // #9 freezes the supplier reply on the purchase order in cm and kg.
  // Equal counts or volume alone cannot reconcile a different carton.
  const measures=[line.carton_w_cm,line.carton_d_cm,line.carton_h_cm,line.gross_weight_kg]
  if(!measures.every(n=>typeof n==='number' && Number.isFinite(n) && n>0) ||
    !same(measures,[order.carton_width_cm,order.carton_depth_cm,order.carton_height_cm,order.gross_weight_kg]))return held

  // Only this exact form in the confirmed cup packing field is interpretable.
  // Do not search notes or substitute the PO's fallback for a missing reply.
  const packing=spec.fields.packing
  const match=typeof packing==='string' && /^([1-9][0-9]*)個箱入り$/.exec(packing)
  const requested=match?Number(match[1]):null,reply=line.pcs_per_carton,ordered=order.pcs_per_carton
  if(!units(requested)||!units(reply)||!units(ordered))return held
  const state=requested===reply && reply===ordered?'match' as const:'mismatch' as const
  return {state,unit:'個' as const,requested,reply,ordered,...noRelease}
}

/** Server-only comparison for the assigned salesperson. No purchase, drawing or production approval. */
export async function readPackingCheck(db:SupabaseClient,key:PackingKey|ProductionSelection){
  try{
    if(typeof window!=='undefined')return held
    const selected={...key}
    const page='id' in selected
    if(page!==('order' in selected) || (page && Object.keys(selected).length!==2))return held
    const dealId=page?selected.id:selected.dealId
    const orderId=page?selected.order:selected.orderId
    if(!id(dealId) || !id(orderId) || (!page &&
      ![selected.companyId,selected.agreementId,selected.quoteId,selected.specRevision].every(id)))return held
    const owner=await viewer(db,dealId)
    if(!owner || (!page && owner.companyId!==selected.companyId))return held
    const first=await read(db,dealId)
    if(first.order.id!==orderId)return held
    // Derive the references from the current customer document and frozen PO.
    // compare() still requires the independent agreement, quote and product.
    const pinned=page?{dealId,orderId,companyId:owner.companyId,agreementId:first.packet.agreement_id,
      quoteId:first.order.source_quote_id,specRevision:first.order.spec_revision}:selected
    if(!id(pinned.specRevision))return held
    const last=await read(db,dealId)
    if(!same(first,last) || !same(owner,await viewer(db,dealId)) || !same(selected,key))return held
    return compare(pinned,last)
  }catch{return held}
}
