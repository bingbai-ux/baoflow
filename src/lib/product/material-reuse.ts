import { isDeepStrictEqual as same } from 'node:util'
import { artworkId } from '../process/artwork'
import { validQuantity } from '../process/offer-format'
import type { FrozenFields, PackageSpec } from '../process/package-spec'
import type { DealProductVariant } from '../types'
import { checkMaster, checkAdoptedMaster, reviewContent, type CupRevision } from './catalog'
import { finishes, type Finish } from './geometry'
import type { CupSubmissionSource } from './submission'

// Internal comparison of the frozen PO and the same variant on reopening.
// master is the independently retained catalog revision at adoption.
type Adopted = Pick<CupSubmissionSource,'order'|'product'|'master'>
const options=['processing','material','print_method','print_color_count','pantone_colors','color_description',
  'width_mm','height_mm','depth_mm'] as const
type Current = CupSubmissionSource['variant'] & Partial<Pick<DealProductVariant,typeof options[number]>>
  & Pick<FrozenFields,'material_note'|'print_note'|'size_note'|'capacity_text'|'diameter_mm'>
type Match = 'same'|'changed'|'unknown'
type Revision = Match|'replaced'
const id=(v:unknown):v is string=>typeof v==='string'&&artworkId.test(v)
function text(v:unknown){
  return typeof v==='string'&&v.trim()===v&&!!v&&
    !/^(?:要確認|確認中|不明|未定|未確認|未指定|仮|unknown|pending|tbd|n\/?a|-+)$/i.test(v.normalize('NFKC'))
}
function compareText(a:unknown,b:unknown):Match {
  return text(a)&&text(b)?a===b?'same':'changed':'unknown'
}
// The existing multi-select stores its choices joined with ・. Missing or
// repeated choices do not establish that there was no finishing operation.
function processing(value:unknown){
  if(typeof value!=='string')return null
  const list=value.split('・')
  return list.every(text)&&new Set(list).size===list.length?list.sort():null
}
// There is no frozen PO on the first review. Require concrete print and
// finishing specifications, never a display finish or a studio default.
export function specifiedCupPrint(line:Pick<DealProductVariant,'processing'|'material'|'print_method'|'print_color_count'>){
  return text(line.material)&&text(line.print_method)&&line.print_color_count==='1色'&&!!processing(line.processing)
}
function numeric(a:PackageSpec,b:PackageSpec,fields:string[]):Match {
  const valid=(v:unknown)=>typeof v==='number'&&Number.isFinite(v)&&v>0&&v<=1e9
  if(!fields.every(f=>valid(a.fields[f])&&valid(b.fields[f])))return 'unknown'
  return fields.every(f=>a.fields[f]===b.fields[f])?'same':'changed'
}
// The cup template records millilitres. The other field is free text and
// may even describe a weight. Only an explicit single ml value contradicts
// the number here. Keep the original text comparison for every other case.
function conflictingCapacity(spec:PackageSpec,value:unknown){
  if(typeof value!=='string'||typeof spec.fields.capacity!=='number')return false
  const ml=/^(\d+(?:\.\d+)?)\s*m[lL]$/.exec(value.trim())
  return ml!==null&&Number(ml[1])!==spec.fields.capacity
}
function catalog(check:typeof checkMaster,master:CupRevision|null,revision:string,spec:PackageSpec){
  if(!master?.product||master.product.specRevision!==revision||!same(master.product.specification,spec))return null
  try{
    const item=check(master)
    if(!same(item.product.specification,spec))return null
    return {item,content:reviewContent(master,item)}
  }catch{return null}
}

// Only compare known attributes. A studio finish cannot fill a missing
// processing field, and a drawing position does not describe the printable area.
function compare(check:typeof checkMaster,adopted:Adopted,variant:Current,current:CupRevision|null,finish:Finish|null){
  const result={
    shape:'unknown' as Match,material:'unknown' as Match,drawingPosition:'unknown' as Match,
    processing:'unknown' as Match,revision:'unknown' as Revision,
    drawingRevision:'unknown' as Revision,materialRevision:'unknown' as Revision,
    studioFinish:finish && Object.hasOwn(finishes,finish) ? finish==='matte'?'singleInk':'appearanceOnly':'unknown',
    printSides:'unknown' as const,printableArea:'unknown' as const,physicalSample:'pending' as const,
    reuseBaseModel:false,manufacture:false as const,
  }
  const {order,product,master}=adopted
  const prior=order?.snapshot
  const a=prior?.specification,b=variant?.specification
  if(!prior||!product||!variant||order.status!=='ordered'||![order.id,order.source_quote_id,order.deal_id,order.factory_id,
      product.id,variant.id,prior.agreement_revision].every(id)||!id(prior.spec_revision)||!id(variant.spec_revision)||
      order.deal_id!==product.deal_id||variant.product_id!==product.id||variant.id!==prior.variant_id||
      !validQuantity(order.quantity)||order.quantity!==prior.quantity||
      prior.quantity_unit!=='個'||variant.quantity_unit!=='個'||
      !a||!b||a.template!=='cup'||b.template!=='cup'||a.schema_version!==1||b.schema_version!==1||
      !a.fields||!b.fields||!Array.isArray(a.extra)||!Array.isArray(b.extra))return result

  const before=processing(prior.processing),after=processing(variant.processing)
  if(before&&after)result.processing=same(before,after)?'same':'changed'
  result.drawingPosition=compareText(a.drawing?.position,b.drawing?.position)
  result.shape=numeric(a,b,['capacity','rim','base','height','thickness'])
  const conflict=conflictingCapacity(a,prior.capacity_text)||conflictingCapacity(b,variant.capacity_text)
  if(conflict&&result.shape==='same')result.shape='unknown'
  const paper=numeric(a,b,['thickness','basisWeight'])
  const coating=compareText(a.fields.coating,b.fields.coating)
  const material=compareText(prior.material,variant.material)
  if([paper,coating,material].includes('changed'))result.material='changed'
  if(prior.spec_revision!==variant.spec_revision)result.revision='changed'
  const extra=[...options,'material_note','print_note','size_note','capacity_text','diameter_mm'] as const
  const missing=extra.some(k=>Object.hasOwn(prior,k)!==Object.hasOwn(variant,k))
  if(result.revision==='unknown'&&(!same(a,b)||extra.some(k=>Object.hasOwn(variant,k)&&Object.hasOwn(prior,k)&&
    !same(prior[k],variant[k]))))result.revision='replaced'

  // An unchanged diameter alone is not proof of the same wall, rolled lip,
  // paper, or floor. Use the same dimensions and evidence as the cup studio.
  const old=catalog(check,master,prior.spec_revision,a),next=catalog(check,current,variant.spec_revision,b)
  if(!old||!next||!master||!current||order.factory_id!==master.carton.factoryId||
      master.product.sku!==current.product.sku||master.product.catalogId!==current.product.catalogId||
      !same(prior.diagram,master.diagram)){
    if(result.shape==='same')result.shape='unknown'
    return result
  }
  if(!same(old.item.dimensions,next.item.dimensions))result.shape='changed'
  if(paper==='same'&&coating==='same'&&material==='same'&&
      prior.material===master.product.material&&variant.material===current.product.material)result.material='same'
  result.materialRevision=old.item.materialRevision!==next.item.materialRevision?'changed':
    same(master.detail.material.basis,current.detail.material.basis)&&result.material==='same'?'same':
    result.material==='changed'||old.item.materialReference!==next.item.materialReference?'replaced':'unknown'

  if(!old.content||!next.content)return result
  result.drawingRevision=master.diagram?.version!==current.diagram?.version?'changed':
    same(master.diagram,current.diagram)&&same(a.drawing,b.drawing)?'same':'replaced'
  if(result.revision==='unknown'){
    if(old.content!==next.content)result.revision='replaced'
    else if(!missing&&!conflict)result.revision='same'
  }
  // Only the unprinted base model. A studio mask, licence or sample decision
  // cannot be recovered from a variant or carried forward by this comparison.
  result.reuseBaseModel=result.revision==='same'&&result.shape==='same'&&result.material==='same'&&
    result.materialRevision==='same'&&result.drawingRevision==='same'&&result.drawingPosition==='same'&&
    result.processing==='same'&&result.studioFinish==='singleInk'&&variant.print_color_count==='1色'
  return result
}

export const compareCupReuse=compare.bind(null,checkMaster)
export const compareAdoptedCup=compare.bind(null,checkAdoptedMaster)
