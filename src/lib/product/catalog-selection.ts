import { isDeepStrictEqual as same } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import { artworkId, type Drawing } from '../process/artwork'
import { positiveAmount, quoteContext, validQuantity } from '../process/offer-format'
import type { PackageSpec } from '../process/package-spec'
import { supplyState } from '../process/supply-terms'
import type { ProductionSelection } from './packing-check'

export type CupLineSelection = ProductionSelection | Readonly<{id:string; quote:string}>
export type CupLineKey = Readonly<{
  dealId:string; companyId:string; factoryId:string; productId:string; variantId:string
  specRevision:string; quoteId:string; priceRevision:string; quantity:number
}>

type Confirmed = {
  variant_id:string; spec_revision:string; quantity_unit:string; quantities:number[]
  specification:PackageSpec; diagram:Drawing|null
}

const exact={count:'exact'} as const
const id=(x:unknown):x is string=>typeof x==='string' && artworkId.test(x)
async function one<T>(query:PromiseLike<{data:T[]|null;count:number|null;error:unknown}>){
  const {data,count,error}=await query
  if(error || count!==1 || data?.length!==1)throw Error('Unique current record required')
  return data[0]
}

// A PO has no catalog-decision column. Resolve its original quote first.
// Never search by SKU or by a similar set of dimensions and quantities.
async function cupAnswer(db:SupabaseClient, selection:CupLineSelection, history=false){
  if(typeof window!=='undefined' || !id(selection?.id) || Object.keys(selection).length!==2 ||
     !id('order' in selection?selection.order:selection.quote))return null
  const {data,error}=await db.auth.getUser()
  const actor=data?.user?.id
  if(error || !id(actor))return null
  const user=await one(db.from('profiles').select('id,role',exact).eq('id',actor))
  if(user.id!==actor || user.role!=='sales')return null
  const deal=await one(db.from('deals').select('id,client_id,sales_user_id,archived_at',exact).eq('id',selection.id))
  if(deal.id!==selection.id || !id(deal.client_id) || deal.sales_user_id!==actor || deal.archived_at!==null)return null
  const order='order' in selection?await one(db.from('factory_purchase_orders').select(
    'id,deal_id,source_quote_id,factory_id,status,quantity,diagram:snapshot->diagram,agreement:snapshot->>agreement_revision',exact)
    .eq('deal_id',selection.id).eq('id',selection.order)):null
  const quoteId='quote' in selection?selection.quote:order?.source_quote_id
  if(!id(quoteId) || ('order' in selection && (!order || order.id!==selection.order || order.deal_id!==selection.id ||
     order.status!=='ordered' || !id(order.agreement))))return null
  const q=await one(db.from('deal_quotes').select(`
    id,deal_id,factory_id,variant_id,status,source_type,quantity,quantity_unit,moq,spec_revision,price_revision,factory_unit_price_usd,
    invitation:factory_response->>invitation_id,line:factory_response->line`,exact).eq('deal_id',deal.id).eq('id',quoteId))
  const line=q.line
  if(!line || typeof line!=='object' || Array.isArray(line))return null
  const supply=supplyState(line.supply_terms)
  if(q.id!==quoteId || q.deal_id!==deal.id || !id(q.factory_id) || !id(q.variant_id) || !id(q.spec_revision) ||
    !id(q.price_revision) || !id(q.invitation) || !['rfq_response','pricing_revision'].includes(q.source_type) ||
    !['drafting','presented','approved'].includes(q.status) || !validQuantity(q.moq) || !validQuantity(q.quantity) ||
    q.quantity_unit!=='個' || !id(line.product_id) || line.variant_id!==q.variant_id || line.spec_revision!==q.spec_revision ||
    line.quantity!==q.quantity || line.quantity_unit!==q.quantity_unit || line.moq!==q.moq ||
    (supply!=='valid'&&!(history&&order&&supply==='expired')) ||
    (order && (q.status!=='approved' || order.factory_id!==q.factory_id || order.quantity!==q.quantity)))return null
  const [variant,confirmation]=await Promise.all([
    one(db.from('deal_product_variants').select(
      'id,product_id,spec_revision,quantity_unit,requested_quantities,specification,deal_products!inner(deal_id,category_l1)',exact)
      .eq('id',q.variant_id).eq('deal_products.deal_id',deal.id).eq('deal_products.category_l1','紙カップ')),
    db.rpc('phase1_confirmation_state',{p_deal_id:deal.id}),
  ])
  const current=confirmation.data
  if(confirmation.error || !current || current.current!==true || current.stale!==false || !id(current.latestId) ||
     !id(current.revision) || !Array.isArray(current.items) || variant.id!==q.variant_id ||
     variant.product_id!==line.product_id || variant.quantity_unit!=='個' ||
     !Array.isArray(variant.requested_quantities) || !quoteContext({...q,factory_response:{line}},variant).current)return null
  const items=(current.items as Confirmed[]).filter(item=>item.variant_id===q.variant_id)
  const item=items[0]
  if(items.length!==1 || item.spec_revision!==q.spec_revision || item.quantity_unit!=='個' ||
     !same(item.quantities,variant.requested_quantities) || !same(item.specification,variant.specification) ||
     (order && (order.agreement!==current.revision || !same(order.diagram,item.diagram))))return null
  const key:CupLineKey={dealId:deal.id,companyId:deal.client_id,quoteId,priceRevision:q.price_revision,
    factoryId:q.factory_id,productId:variant.product_id,variantId:q.variant_id,specRevision:q.spec_revision,quantity:q.quantity}
  const selected=structuredClone({key,actor,confirmationId:current.latestId,revision:current.revision,status:q.status,
    minimumUnits:q.moq,specification:item.specification,diagram:item.diagram,
    packing:{count:line.pcs_per_carton,widthCm:line.carton_w_cm,depthCm:line.carton_d_cm,
      heightCm:line.carton_h_cm,grossKg:line.gross_weight_kg}})
  return {selected,invitationId:q.invitation,unitPrice:q.factory_unit_price_usd,answer:line}
}

export async function selectedCupLine(db:SupabaseClient, selection:CupLineSelection){
  return (await cupAnswer(db,selection))?.selected??null
}

// The price may have expired since ordering. Only a placed PO can use
// this historical reference. It exposes neither a price nor a new offer.
export async function orderedCupLine(db:SupabaseClient,selection:ProductionSelection){
  if(!('order' in selection))return null
  const row=await cupAnswer(db,selection,true)
  if(!row||row.selected.status!=='approved'||row.selected.specification?.template!=='cup'||
    !positiveAmount(row.unitPrice)||row.answer.unit_price_usd!==row.unitPrice)return null
  return {...row.selected,invitationId:row.invitationId}
}

export async function orderedCupReview(db:SupabaseClient,selection:ProductionSelection){
  const line=await orderedCupLine(db,selection)
  if(!line)return null
  const {actor,key,confirmationId,revision,invitationId}=line
  return {actor,key,confirmationId,revision,invitationId}
}

// The private price is checked against the original answer, never returned to
// the catalog, to the technical reviewer or to the customer.
export async function selectedCupReply(db:SupabaseClient,selection:Readonly<{id:string;quote:string}>,
  reviewedUnitUsd?:number){
  if(!('quote' in selection))return null
  const row=await cupAnswer(db,selection)
  if(!row||row.selected.specification?.template!=='cup'||!positiveAmount(row.unitPrice)||
    row.answer.unit_price_usd!==row.unitPrice||(reviewedUnitUsd!==undefined&&reviewedUnitUsd!==row.unitPrice))return null
  return {...row.selected,invitationId:row.invitationId,supply:structuredClone(row.answer.supply_terms)}
}
