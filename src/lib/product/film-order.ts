import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import type {Deal,DealProductVariant,DealQuote} from '../types'
import type {FactoryOrderRow} from '../actions/factory-orders'
import type {StaffScope} from '../contracts/work'
import type {ProductionSelection} from './packing-check'
import {artworkDigest,artworkId} from '../process/artwork'
import {quoteContext,validQuantity} from '../process/offer-format'
import {filmFromInputs,isQuantityUnit,specIssues,TEMPLATE_FIELDS,type FrozenFields} from '../process/package-spec'
import {freeSizeNote,invalidRollField,readRollField,ROLL_FIELDS} from '../process/roll-spec-notes'

// Private projections of the assigned sale, phase1_confirmation_state and the
// existing purchase snapshot. No buyer input can provide the reader or scope.
export type FilmOrderSource<Snapshot extends Record<string,unknown>=FactoryOrderRow['snapshot']>={
  scope:StaffScope
  deal:Pick<Deal,'id'|'sales_user_id'|'client_id'|'archived_at'>
  order:Pick<FactoryOrderRow,'id'|'deal_id'|'status'|'factory_id'|'source_quote_id'|'quantity'> & {snapshot:Snapshot}
  quote:Pick<DealQuote,'id'|'deal_id'|'factory_id'|'status'|'quantity'|'quantity_unit'|'spec_revision'|'moq'> & {
    variant_id:string; factory_response:{line:Record<string,unknown>}
  }
  variant:Pick<DealProductVariant,'id'|'product_id'|'quantity_unit'|'spec_revision'|'specification'|'requested_quantities'|'width_mm'> & {
    size_note:string|null
  }
  confirmed:{current:boolean;stale:boolean;latestId:string|null;revision:string|null
    items:(FrozenFields & {variant_id:string;quantities:number[];width_mm?:number|null})[]}
}
// JSON paths returned by PostgREST are untyped until compared with the
// current variant and the independently loaded customer confirmation.
type RawSource=FilmOrderSource<Record<string,unknown>>
const restricted={manufacture:false,purchase:false} as const
const held=Object.freeze({state:'held' as const,...restricted})
const id=(x:unknown):x is string=>typeof x==='string' && artworkId.test(x)
const requested=ROLL_FIELDS.find(f=>f.key==='requestedUnit')!

function compareFilm(key:ProductionSelection,{scope,deal,order,quote,variant:v,confirmed:c}:RawSource) {
  if(scope.role!=='sales' || !id(scope.actorId) || scope.actorId!==deal.sales_user_id || !id(deal.client_id) ||
    deal.id!==key.id || deal.archived_at!==null || order.id!==key.order || order.deal_id!==deal.id ||
    order.status!=='ordered' || !id(order.factory_id) || order.factory_id!==quote.factory_id ||
    !id(quote.id) || order.source_quote_id!==quote.id || quote.status!=='approved' || quote.deal_id!==deal.id ||
    !id(v.product_id) || !id(v.id) || !id(v.spec_revision) || !isQuantityUnit(v.quantity_unit) ||
    !validQuantity(order.quantity) || !Array.isArray(v.requested_quantities) ||
    !v.requested_quantities.every(validQuantity) || new Set(v.requested_quantities).size!==v.requested_quantities.length ||
    c.current!==true || c.stale!==false || !id(c.latestId) || !id(c.revision) || !Array.isArray(c.items))return held

  const po=order.snapshot,line=quote.factory_response?.line,spec=v.specification
  const items=c.items.filter(row=>row.variant_id===v.id)
  if(items.length!==1 || !same(items[0].quantities,v.requested_quantities) || c.revision!==po.agreement_revision ||
    !line || line.product_id!==v.product_id || !quoteContext(quote,v).current ||
    ![po,quote,line].every(row=>row.variant_id===v.id && row.quantity===order.quantity) ||
    ![po,quote,line,items[0]].every(row=>row.spec_revision===v.spec_revision && row.quantity_unit===v.quantity_unit) ||
    !spec || spec.schema_version!==1 || spec.template!=='film' || !Array.isArray(spec.extra) ||
    Object.keys(spec.fields).some(k=>!TEMPLATE_FIELDS.film.some(f=>f.id===k)) ||
    !same(items[0].diagram,po.diagram) || v.width_mm===undefined ||
    ![po,items[0]].every(row=>same(row.specification,spec) && row.size_note===v.size_note && row.width_mm===v.width_mm) ||
    (v.size_note!==null && typeof v.size_note!=='string'))return held

  // A legacy request is evidence of a discrepancy, never a replacement for
  // a signed field or the order unit. Do not forward free text to the factory.
  const note=v.size_note??''
  const bad=invalidRollField(note)
  const issues=new Set(specIssues(spec))
  if(bad)issues.add(bad.label)
  else {
    const old=filmFromInputs(spec,note).fields
    for(const field of TEMPLATE_FIELDS.film){
      if(Object.hasOwn(old,field.id) && old[field.id]!==spec.fields[field.id])issues.add(field.label)
    }
    const unit=readRollField(note,requested)
    if(unit && unit!==v.quantity_unit)issues.add('希望する見積単位と発注単位')
  }
  if(freeSizeNote(note).trim() || spec.extra.length)issues.add('補足メモ・追加仕様')
  const f=spec.fields
  if(v.width_mm!=null && v.width_mm!==f.width)issues.add('原反幅（mm）')
  for(const field of TEMPLATE_FIELDS.film){
    const value=f[field.id],numeric=field.type==='decimal'||field.type==='integer'
    if(value!==undefined && typeof value!==(numeric?'number':'string'))issues.add(field.label)
  }
  // Only compare references. Matching labels never establish drawing contents.
  const drawing=items[0].diagram
  if(!drawing || !id(drawing.id) || typeof drawing.sha256!=='string' || !artworkDigest.test(drawing.sha256) ||
    !spec.drawing || typeof drawing.version!=='string' || drawing.version!==spec.drawing.version)issues.add('工場図面と規格の版')
  if(issues.size)return {state:'clarify' as const,fields:[...issues],...restricted}

  return {state:'questions' as const,...restricted,quantity:order.quantity,unit:v.quantity_unit,
    machine:{widthMm:f.width,coreMm:f.core,outerMm:f.outer,thicknessMicrons:f.thickness,
      check:'包装機に原反を取り付けられるか、幅・紙管内径・外径・厚みを確認'},
    print:{side:f.side,winding:f.winding,pitchMm:f.pitch,
      check:'工場図面の基準面から送り方向・絵柄の先頭・アイマークとシール面を確認'},
    roll:{lengthM:f.length,weightKg:f.weight,spliceLimit:f.splice,tape:f.tape,
      check:[...(f.splice===0?['継ぎ目なしで製造可能か']:['継ぎ目の許容数・位置']),
        ...(f.tape==='なし'?[]:['テープの用途・位置基準']),'使用可能な長さとロスを工場に確認']}}
}

const exact={count:'exact'} as const
async function one<T>(query:PromiseLike<{data:T[]|null;count:number|null;error:unknown}>){
  const {data,count,error}=await query
  if(error || count!==1 || data?.length!==1)throw Error('A unique current record is required')
  return data[0]
}

// Same assignment as readProductionCheck. That reader only reconciles piece
// counts for cups and cannot establish the unit or identity of a film order.
async function assigned(db:SupabaseClient,key:ProductionSelection){
  const {data,error}=await db.auth.getUser()
  const actorId=data?.user?.id
  if(error || !id(actorId))return null
  const profile=await one(db.from('profiles').select('id,role',exact).eq('id',actorId))
  if(profile.id!==actorId || profile.role!=='sales')return null
  const deal=await one(db.from('deals').select('id,client_id,sales_user_id,archived_at',exact).eq('id',key.id))
  if(deal.id!==key.id || !id(deal.client_id) || deal.sales_user_id!==actorId || deal.archived_at!==null)return null
  return {scope:{role:'sales' as const,actorId},deal}
}

async function purchase(db:SupabaseClient,key:ProductionSelection):Promise<RawSource['order']>{
  const row=await one(db.from('factory_purchase_orders').select(`
    id,deal_id,factory_id,status,source_quote_id,quantity,units:snapshot->quantity,variant_id:snapshot->>variant_id,
    spec_revision:snapshot->>spec_revision,agreement_revision:snapshot->>agreement_revision,
    quantity_unit:snapshot->>quantity_unit,diagram:snapshot->diagram,specification:snapshot->specification,
    width_mm:snapshot->width_mm,size_note:snapshot->>size_note`,exact).eq('deal_id',key.id).eq('id',key.order))
  const {id:orderId,deal_id,factory_id,status,source_quote_id,quantity,units,...snapshot}=row
  if(orderId!==key.order || deal_id!==key.id || status!=='ordered' || !id(source_quote_id) || !id(snapshot.variant_id) || !isQuantityUnit(snapshot.quantity_unit))
    throw Error('Selected purchase unavailable')
  return {id:orderId,deal_id,factory_id,status,source_quote_id,quantity,snapshot:{...snapshot,quantity:units}}
}

async function references(db:SupabaseClient,dealId:string,variantId:string,quoteId:string){
  const [v,q,review]=await Promise.all([
    one(db.from('deal_product_variants').select(
      'id,product_id,spec_revision,quantity_unit,requested_quantities,specification,width_mm,size_note,deal_products!inner(deal_id)',exact)
      .eq('deal_products.deal_id',dealId).eq('id',variantId)),
    one(db.from('deal_quotes').select(`
      id,deal_id,factory_id,status,quantity,quantity_unit,spec_revision,moq,variant_id,
      product:factory_response->line->>product_id,variant:factory_response->line->>variant_id,
      edition:factory_response->line->>spec_revision,unit:factory_response->line->>quantity_unit,
      amount:factory_response->line->quantity`,exact).eq('deal_id',dealId).eq('id',quoteId)),
    db.rpc('phase1_confirmation_state',{p_deal_id:dealId}),
  ])
  if(review.error || !review.data || v.id!==variantId || q.id!==quoteId || q.deal_id!==dealId)
    throw Error('Current film records unavailable')
  const {current,stale,latestId,revision,items}=review.data as FilmOrderSource['confirmed']
  // The existing RPC also supplies contact and memo fields. Only retain the
  // selected product's technical facts. Do not choose the first occurrence.
  const selected=items.filter(item=>item.variant_id===variantId).map(
    ({variant_id,spec_revision,quantity_unit,quantities,specification,diagram,size_note,width_mm})=>
      ({variant_id,spec_revision,quantity_unit,quantities,specification,diagram,size_note,width_mm}))
  const {product,variant,edition,unit,amount,...quote}=q
  const line={product_id:product,variant_id:variant,spec_revision:edition,quantity_unit:unit,quantity:amount}
  return {variant:v,quote:{...quote,factory_response:{line}},
    confirmed:{current,stale,latestId,revision,items:selected}}
}

// Derive the variant and quote from the selected PO, never from browser data.
// Bound both reads of the supporting records by the PO and sales assignment.
export async function readFilmOrderCheck(db:SupabaseClient,selection:ProductionSelection){
  if(typeof window!=='undefined' || !id(selection?.id) || !id(selection.order))return held
  const key={id:selection.id,order:selection.order}
  if(!same(selection,key))return held
  try{
    const owner=await assigned(db,key)
    if(!owner)return held
    const order=await purchase(db,key)
    const variantId=order.snapshot.variant_id,quoteId=order.source_quote_id
    if(!id(variantId) || !id(quoteId))return held
    const first=structuredClone(await references(db,key.id,variantId,quoteId))
    const result=compareFilm(key,{...owner,order,...first})
    if(result.state==='held' || !same(first,await references(db,key.id,variantId,quoteId)) ||
       !same(order,await purchase(db,key)) || !same(owner,await assigned(db,key)) || !same(selection,key))return held
    return result
  }catch{return held}
}
