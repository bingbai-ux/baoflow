import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import {checkHistory} from './proof-history'
import {artworkDigest,artworkId,proofState,type Proof} from '../process/artwork'
import {quoteContext,validQuantity} from '../process/offer-format'
import {specIssues} from '../process/package-spec'
import {readSupply} from '../process/supply-terms'
import type {CupReply} from './factory-reply'
import type {selectedCupLine} from './catalog-selection'
import type {CupRevision} from './catalog'
import type {Finish} from './geometry'
import {compareAdoptedCup,compareCupReuse} from './material-reuse'
import type {openProofMaterials} from './material-proof'

export type PackingKey=Readonly<{
  dealId:string;companyId:string;agreementId:string;quoteId:string;orderId:string;specRevision:string
}>
// ProductionPage resolves the displayed order, including its default selection.
// Do not pick the first open PO here: the displayed one may have been cancelled.
export type ProductionSelection=Readonly<{id:string;order:string}>

type CatalogKey=PackingKey & Readonly<{productId:string;variantId:string;factoryId:string;agreementRevision:string}>
// Supplied by the server only. The supplier side must independently bind the
// adopted and current records to this selection. No default catalog or D1.
export type ReadCupCatalog=(key:CatalogKey)=>Promise<readonly Readonly<{
  key:CatalogKey;adopted:CupRevision|null;current:CupRevision|null
}>[]|null>
type ProofReader={
  open:(key:Parameters<typeof openProofMaterials>[1],proof:Proof)=>ReturnType<typeof openProofMaterials>
  checked?:(receipt:ReturnType<typeof withProof>)=>void
}
type MaterialRequest={readCatalog?:ReadCupCatalog;finish:Finish|null;source?:ProofReader}
type ReviewedCup=NonNullable<Awaited<ReturnType<typeof selectedCupLine>>>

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
type Query<T>=PromiseLike<{data:T[]|null;count:number|null;error:unknown}>
async function counted<T>(query:Query<T>){
  const {data,count,error}=await query
  if(error || !validQuantity(count) || data?.length!==1)throw Error('Current record required')
  return {row:structuredClone(data[0]),count}
}
async function one<T>(query:Query<T>){
  const {row,count}=await counted(query)
  if(count!==1)throw Error('Single current record required')
  return row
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

// A complete set is required for a choice across several orders. A supplied
// order number cannot make a second quote or a second signed line disappear.
async function group<T>(query:Query<T> & {limit(count:number):Query<T>},complete:boolean){
  const {data,count,error}=await (complete?query:query.limit(1))
  if(error || !validQuantity(count) || !data?.length || data.length>count)throw Error('Missing records')
  return {rows:structuredClone(data),count}
}
async function read(db:SupabaseClient,dealId:string,complete:boolean,materials:boolean){
  // Only this comparison needs the attributes already frozen by #9's order
  // guard. Keep both reads of the same size; never fetch the entire snapshot.
  const productFields='id,deal_id,category_l1,variants:deal_product_variants(id,product_id,spec_revision,quantity_unit,requested_quantities,specification'
  const orderFields=`
      id,deal_id,status,source_quote_id,factory_id,quantity,variant_id:snapshot->>variant_id,item_name:snapshot->>item_name,
      spec_revision:snapshot->>spec_revision,agreement_revision:snapshot->>agreement_revision,
      specification:snapshot->specification,units:snapshot->quantity,quantity_unit:snapshot->>quantity_unit,
      supply_terms:snapshot->supply_terms,pcs_per_carton:snapshot->pcs_per_carton,
      carton_width_cm:snapshot->carton_width_cm,carton_depth_cm:snapshot->carton_depth_cm,
      carton_height_cm:snapshot->carton_height_cm,gross_weight_kg:snapshot->gross_weight_kg`
  const variantColumns=',processing,material,print_method,print_color_count,pantone_colors,color_description,width_mm,height_mm,depth_mm,material_note,print_note,size_note,capacity_text,diameter_mm'
  const frozen=`,diagram:snapshot->diagram,processing:snapshot->processing,material:snapshot->material,
    print_method:snapshot->print_method,print_color_count:snapshot->print_color_count,
    pantone_colors:snapshot->pantone_colors,color_description:snapshot->color_description,
    width_mm:snapshot->width_mm,height_mm:snapshot->height_mm,depth_mm:snapshot->depth_mm,
    material_note:snapshot->material_note,print_note:snapshot->print_note,size_note:snapshot->size_note,
    capacity_text:snapshot->capacity_text,diameter_mm:snapshot->diameter_mm`
  const [products,agreement,packet,quotes,orders,confirmation]=await Promise.all([
    materials
      ? group(db.from('deal_products').select(`${productFields}${variantColumns})`,exact).eq('deal_id',dealId),complete)
      : group(db.from('deal_products').select(`${productFields})`,exact).eq('deal_id',dealId),complete),
    one(db.from('order_agreements').select('id,deal_id,status,seq,revision:snapshot->>revision,lines:snapshot->lines',exact)
      .eq('deal_id',dealId).eq('status','agreed').limit(1)),
    one(db.from('client_document_packets').select('id,deal_id,client_id,document_type,status,agreement_id:snapshot->>agreement_id,revision:snapshot->>revision,lines:snapshot->lines',exact)
      .eq('deal_id',dealId).eq('document_type','quotation').eq('status','active').limit(1)),
    group(db.from('deal_quotes').select('id,deal_id,status,source_type,variant_id,factory_id,quantity,quantity_unit,spec_revision,price_revision,moq,invitation:factory_response->>invitation_id,line:factory_response->line',exact)
      .eq('deal_id',dealId).eq('status','approved'),complete),
    materials
      ? group(db.from('factory_purchase_orders').select(`${orderFields}${frozen}`,exact)
          .eq('deal_id',dealId).eq('status','ordered'),complete)
      : group(db.from('factory_purchase_orders').select(orderFields,exact)
          .eq('deal_id',dealId).eq('status','ordered'),complete),
    db.rpc('phase1_confirmation_state',{p_deal_id:dealId})
  ])
  if(confirmation.error || !confirmation.data)throw Error('Customer confirmation unavailable')
  const {current,stale,latestId,revision,items}=confirmation.data
  return {products,agreement,packet,quotes,orders,confirmed:structuredClone({current,stale,latestId,revision,items})}
}

type Sources=Awaited<ReturnType<typeof read>>
type Selection=Pick<Sources,'agreement'|'packet'|'confirmed'> & {
  product:Sources['products']['rows'][number]
  quote:Sources['quotes']['rows'][number]
  order:Sources['orders']['rows'][number]
}
function unique(values:unknown[]){
  return values.every(id) && new Set(values).size===values.length
}

// Keep the original single-line contract. The production selection can
// additionally resolve a complete one-to-one set of approved cup lines.
// No data from another order is used to fill a missing field on this one.
function selectOrder({products,agreement,packet,quotes,orders,confirmed}:Sources,orderId:string,production:boolean):Selection|null{
  const n=orders.count
  if([products,quotes,orders].some(group=>group.count!==group.rows.length))return null
  if(n===1 && (!production || products.rows[0].variants?.length===1)){
    if(products.count!==1 || quotes.count!==1 || orders.rows[0].id!==orderId)return null
    return {product:products.rows[0],agreement,packet,quote:quotes.rows[0],order:orders.rows[0],confirmed}
  }
  if(!production || !orders.rows.some(o=>o.id===orderId) || products.count!==n ||
     quotes.count!==n || !unique(products.rows.map(p=>p.id)) ||
     !unique(quotes.rows.map(q=>q.id)) || !unique(orders.rows.map(o=>o.id)) ||
     !unique(orders.rows.map(o=>o.source_quote_id)) || !unique(orders.rows.map(o=>o.variant_id)))return null
  const variants=products.rows.flatMap(p=>{
    if(!Array.isArray(p.variants) || !p.variants.length)throw Error('Missing product variant')
    return p.variants.map(v=>({product:p,variant:v}))
  })
  if(!unique(variants.map(({variant:v})=>v?.id)))return null
  // #9 confirms every variant, including the alternatives the buyer did
  // not order. Only signed and shared commercial lines are per product.
  function index(rows:Sources['agreement']['lines'],key:string,count:number){
    if(!Array.isArray(rows) || rows.length!==count)throw Error('Incomplete confirmed set')
    const result=new Map<string,typeof rows[number]>()
    for(const row of rows){
      if(!record(row) || !id(row[key]) || result.has(row[key]))throw Error('Ambiguous line')
      result.set(row[key],row)
    }
    return (value:string)=>{
      const row=result.get(value)
      if(!row || !record(row))throw Error('Missing line')
      return row
    }
  }
  const item=index(confirmed.items,'variant_id',variants.length)
  const signed=index(agreement.lines,'quote_id',n)
  const shared=index(packet.lines,'quote_id',n)
  for(const {product,variant:v} of variants){
    const current=item(v.id)
    if(v.product_id!==product.id || !id(v.spec_revision) || v.spec_revision!==current.spec_revision ||
      v.quantity_unit!==current.quantity_unit || !same(v.requested_quantities,current.quantities) ||
      !same(v.specification,current.specification))return null
  }
  const byVariant=new Map(variants.map(row=>[row.variant.id,row]))
  const byQuote=new Map(quotes.rows.map(q=>[q.id,q]))
  const chosenProducts=new Set<string>()
  const linked=orders.rows.map(order=>{
    const quote=byQuote.get(order.source_quote_id)
    const selected=byVariant.get(order.variant_id)
    if(!quote || !selected || chosenProducts.has(selected.product.id))throw Error('Unmatched order')
    const {product,variant}=selected
    chosenProducts.add(product.id)
    const row={order,quote,product:{...product,variants:[variant]},
      agreement:{...agreement,lines:[signed(quote.id)]},
      packet:{...packet,lines:[shared(quote.id)]},
      confirmed:{...confirmed,items:[item(variant.id)]}}
    const pin={dealId:agreement.deal_id,companyId:packet.client_id,agreementId:agreement.id,
      orderId:order.id,quoteId:quote.id,specRevision:order.spec_revision}
    if(!id(order.spec_revision) || compare(pin,row).state==='held')throw Error('Order edition mismatch')
    return row
  })
  return linked.find(row=>row.order.id===orderId)??null
}

function compare(key:PackingKey,{product,agreement,packet,quote:q,order,confirmed}:Selection){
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

const readOnly={...noRelease,upload:false} as const
function block(state:'held'|'multipleOrders'|'stale'|'changed'|'missing'|'duplicate'='held'){
  return {packing:held,proof:{state,...readOnly}}
}

async function proofs(db:SupabaseClient,key:PackingKey){
  const {data,error}=await db.rpc('phase1_proofs',{p_deal_id:key.dealId,p_order_id:key.orderId})
  if(error || !Array.isArray(data))throw Error('Proof record unavailable')
  return structuredClone(data) as Proof[]
}

function withProof(packing:Exclude<ReturnType<typeof compare>,typeof held>,rows:Proof[],key:PackingKey,order:Selection['order']){
  if(rows.length!==1)return block(rows.length?'duplicate':'missing')
  const [row]=rows
  if(!row || row.role!=='staff' || row.orderId!==key.orderId || row.dealId!==key.dealId ||
    row.variantId!==order.variant_id)return block()
  if(!id(row.revision) || typeof row.started!=='boolean' || !Array.isArray(row.history) ||
    typeof row.label!=='string' || !row.label.trim() ||
    typeof order.item_name!=='string' || !order.item_name.trim())return block('missing')
  // #9 derives the proof label from this exact PO, never from a nearby
  // item with matching quantities. Compare only after resolving by ID.
  if(row.label!==order.item_name)return block('changed')
  if(row.revision!==key.specRevision)return block('stale')
  const issue=checkHistory(row.history)
  if(issue)return block(issue)
  const {latest,complete,waiting}=proofState(row)
  if(row.started && !complete)return block('changed')
  if(!latest)return {packing,proof:{state:'initial' as const,...readOnly}}
  const reply=latest.decisions.find(d=>d.verdict==='return')
  // Only #9's original ProofPanel shows the free-form reason. Never infer a
  // cause from its wording or copy remarks, filenames or digests to this view.
  if(reply)return {packing,proof:{state:'returned' as const,returnedBy:reply.party,reasonAt:'入稿・校正' as const,...readOnly}}
  if(!complete)return {packing,proof:{state:'review' as const,waiting,...readOnly}}
  return {packing,proof:{state:row.started?'started' as const:'approved' as const,...readOnly}}
}

const noMaterial=Object.freeze({state:'held' as const,reuseBaseModel:false,...readOnly})

// The JSON projection is not typed as a frozen order. Validate only the
// selected columns and keep the original specification intact.
function materialSnapshot(s:Record<string,unknown>,variant:Selection['product']['variants'][number]):
  s is Parameters<typeof compareCupReuse>[0]['order']['snapshot']{
  const d=s.diagram
  return id(s.spec_revision)&&s.quantity_unit==='個'&&units(s.pcs_per_carton)&&
    typeof s.item_name==='string'&&same(s.specification,variant.specification)&&
    (d===null||(record(d)&&id(d.id)&&typeof d.version==='string'&&!!d.version.trim()&&
      typeof d.sha256==='string'&&artworkDigest.test(d.sha256)))&&
    (s.diameter_mm==null||typeof s.diameter_mm==='number')&&
    ['capacity_text','size_note','material_note','print_note'].every(k=>s[k]==null||typeof s[k]==='string')
}

function materialCheck({order,product}:Selection,key:CatalogKey,rows:Awaited<ReturnType<ReadCupCatalog>>,finish:Finish|null,
  inspect=compareCupReuse){
  if(rows!==null && (!Array.isArray(rows)||rows.length>1))return noMaterial
  const row=rows?.[0]
  if(rows?.length && !same(row?.key,key))return noMaterial
  const master=row?.adopted??null,current=row?.current??null
  const {id,deal_id,status,source_quote_id,factory_id,quantity,units,...fields}=order
  if(master){
    const {packing,factoryId}=master.carton
    if(factoryId!==factory_id||master.product.specRevision!==key.specRevision||quantity<master.minimumUnits||
        packing.unitsPerCarton!==order.pcs_per_carton||packing.outerMm.width/10!==order.carton_width_cm||
        packing.outerMm.length/10!==order.carton_depth_cm||packing.outerMm.height/10!==order.carton_height_cm||
        packing.grossGrams/1000!==order.gross_weight_kg)return noMaterial
  }
  const snapshot={...fields,quantity:units}
  if(!materialSnapshot(snapshot,product.variants[0]))return noMaterial
  const frozen={id,deal_id,status,source_quote_id,factory_id,quantity,snapshot}
  const result=inspect({order:frozen,product,master},product.variants[0],current,finish)
  const state=master&&current&&result.revision!=='unknown'?'compared' as const:'unlinked' as const
  return {state,...result,...readOnly}
}

function proofMaterials(line:Selection,key:CatalogKey,record:Awaited<ReturnType<typeof openProofMaterials>>){
  const variant=line.product.variants[0]
  if(!record?.valid()||record.master.minimumUnits!==line.quote.moq||
    !('print_method' in variant)||typeof variant.print_method!=='string'||!variant.print_method.trim()||
    !('print_color_count' in variant)||variant.print_color_count!=='1色')return noMaterial
  const {master,finish,changes}=record
  const result=materialCheck(line,key,[{key,adopted:master,current:master}],finish,compareAdoptedCup)
  if(result.state!=='compared')return noMaterial
  const fields=[result.shape,result.material,result.drawingPosition,result.processing,result.revision,
    result.drawingRevision,result.materialRevision,changes.surface,changes.design]
  // Light and virtual foil change only the view, never the approved process.
  const reproof=record.returned||fields.includes('changed')||fields.includes('replaced')?'required':
    fields.includes('unknown')?'unverified':record.complete?'unchanged':'pending'
  return {...result,...changes,state:'compared',reproof,reuseBaseModel:reproof==='unchanged'&&result.reuseBaseModel,
    approve:false} as const
}

// The adoption reader and the production reader independently resolve the PO.
// Two otherwise valid answers for the same order number must not be combined.
// compare() already ties the frozen quantity and carton to the signed line,
// the customer's specification and the original factory answer.
function matchesReview(review:ReviewedCup,owner:{actor:string;companyId:string},
  {product,quote,order,confirmed}:Selection,proof:Proof|undefined){
  return review.actor===owner.actor && review.confirmationId===confirmed.latestId &&
    review.revision===confirmed.revision && review.status===quote.status && review.minimumUnits===quote.moq &&
    (!('invitationId' in review)||review.invitationId===quote.invitation) &&
    same(review.key,{dealId:order.deal_id,companyId:owner.companyId,factoryId:order.factory_id,
      productId:product.id,variantId:order.variant_id,specRevision:order.spec_revision,
      quoteId:order.source_quote_id,priceRevision:quote.price_revision,quantity:order.quantity}) &&
    same(review.packing,{count:order.pcs_per_carton,widthCm:order.carton_width_cm,depthCm:order.carton_depth_cm,
      heightCm:order.carton_height_cm,grossKg:order.gross_weight_kg}) &&
    same(review.specification,order.specification) && same(review.diagram,single(confirmed.items)?.diagram) &&
    same(review.diagram,proof?.diagram)
}

async function inspect(db:SupabaseClient,key:PackingKey|ProductionSelection,includeProof:boolean,
  {materials,review}:{materials?:MaterialRequest;review?:ReviewedCup}={}){
  try{
    if(typeof window!=='undefined')return block()
    const selected={...key}
    const reviewed=structuredClone(review)
    const page='id' in selected
    if((includeProof && !page) || page!==('order' in selected) || (page && Object.keys(selected).length!==2))return block()
    const dealId=page?selected.id:selected.dealId
    const orderId=page?selected.order:selected.orderId
    if(!id(dealId) || !id(orderId) || (!page &&
      ![selected.companyId,selected.agreementId,selected.quoteId,selected.specRevision].every(id)))return block()
    const owner=await viewer(db,dealId)
    if(!owner || (!page && owner.companyId!==selected.companyId))return block()
    const first=await read(db,dealId,includeProof,!!materials)
    const selectedLine=selectOrder(first,orderId,includeProof)
    if(!selectedLine)return block(first.orders.count>1?'multipleOrders':'held')
    // Derive the references from the current customer document and frozen PO.
    // compare() still requires the independent agreement, quote and product.
    const pinned=page?{dealId,orderId,companyId:owner.companyId,agreementId:first.packet.agreement_id,
      quoteId:selectedLine.order.source_quote_id,specRevision:selectedLine.order.spec_revision}:selected
    const packing=id(pinned.specRevision)?compare(pinned,selectedLine):held
    // Query only a validated, unique selection. Bound the two proof snapshots
    // by reads of the underlying order and salesperson's assignment.
    const before=includeProof && packing.state!=='held'?await proofs(db,pinned):null
    const production=before && packing.state!=='held'?withProof(packing,before,pinned,selectedLine.order):null
    const {order,product}=selectedLine
    const catalogKey=materials && production?.packing.state==='match' && before &&
      'diagram' in order && same(order.diagram,before[0].diagram)
      ? {...pinned,productId:product.id,variantId:order.variant_id,factoryId:order.factory_id,agreementRevision:order.agreement_revision} : null
    const readCatalog=materials?.readCatalog
    const original=catalogKey && readCatalog?structuredClone(await readCatalog({...catalogKey})):null
    const proof=before?.[0],latest=proof?.history[0]
    // Only the authenticated, unambiguous order can select a retained use.
    const retained=catalogKey && materials?.source && proof?.diagram && latest
      ?await materials.source.open({...catalogKey,
        actorId:owner.actor,proofId:latest.id,priceRevision:selectedLine.quote.price_revision,quantity:order.quantity},proof)
      :null
    const after=before?await proofs(db,pinned):null
    const proofsUnchanged=same(before,after)
    const refreshed=proofsUnchanged && catalogKey && readCatalog?await readCatalog({...catalogKey}):null
    if(retained&&(!proofsUnchanged||!await retained.recheck()))return block('changed')
    const last=await read(db,dealId,includeProof,!!materials)
    if(!same(owner,await viewer(db,dealId)) || !same(selected,key))return block()
    if(!proofsUnchanged||!same(first,last)||!same(original,refreshed))return block('changed')
    if(review!==undefined && (!same(reviewed,review)||!matchesReview(review,owner,selectedLine,proof)))return block('changed')
    if(packing.state==='held'){
      const current=single(selectedLine.product.variants)?.spec_revision
      return block(id(current) && id(pinned.specRevision) && current!==pinned.specRevision?'stale':'held')
    }
    if(materials && catalogKey && production){
      if(materials.source){
        const material=proofMaterials(selectedLine,catalogKey,retained)
        // Keep the packing and proof projection from the very same verified
        // order. Do not join a second proof version to a prior material check.
        materials.source.checked?.(production)
        return {...production,material}
      }
      return {...production,material:materialCheck(selectedLine,catalogKey,original,materials.finish)}
    }
    return production??{packing,proof:block().proof}
  }catch{return block()}
}

/** Server-only comparison for the assigned salesperson. No purchase, drawing or production approval. */
export async function readPackingCheck(db:SupabaseClient,key:PackingKey|ProductionSelection){
  return (await inspect(db,key,false)).packing
}

/** Same selection as the production page. Review status confers no release rights. */
export async function readProductionCheck(db:SupabaseClient,selection:ProductionSelection,review?:ReviewedCup){
  const {packing,proof}=await inspect(db,selection,true,{review})
  return {packing,proof}
}

/** Assigned staff only. An unlinked supply record can never authorise reuse. */
export async function readCupMaterialCheck(db:SupabaseClient,selection:ProductionSelection,
  readCatalog?:ReadCupCatalog|ProofReader,finish:Finish|null=null){
  if(typeof readCatalog==='object'&&finish!==null)return noMaterial
  const request=typeof readCatalog==='object'&&readCatalog!==null?{source:readCatalog,finish:null}:{readCatalog,finish}
  const result=await inspect(db,selection,true,{materials:request})
  return 'material' in result?result.material:noMaterial
}
