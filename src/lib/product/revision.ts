import type { DesignRef, FactoryPacking, Product } from '../contracts/catalog'
import { sameProduct } from '../contracts/catalog'
import type { StaffScope } from '../contracts/work'
import { artworkId, artworkDigest, proofState, type Proof } from '../process/artwork'
import { inspectCup, type CupDetail, type CupSource } from './catalog'

// Review happens on the supply side. Nothing here grants clearance or routes a
// document to a client. References resolve to immutable records in the exercise.
export type CupRevision=Readonly<{
  product:Product
  detail:CupDetail
  carton:FactoryPacking & {materialRevision:string}
  minimumUnits:number
}>
export type ReviewItem='drawing'|'material'|'packing'|'food'|'rights'
type Check=ReviewItem|'clientProof'|'factoryProof'
type Reference=Readonly<{
  specRevision:string; materialRevision:string; packingRevision:string; factoryId:string
}>
export type RecordOfReview=Reference & Readonly<{
  item:ReviewItem; recordId:string; reviewerId:string; state:'verified'|'waiting'|'declined'
  designRevision?:string; designId?:string; clientId?:string
}>

function checkMaster({product,detail,carton,minimumUnits}:CupRevision) {
  const {packing}=carton
  const inspected=inspectCup({product,packing,price:null},detail)
  if (!inspected.carton||!artworkId.test(carton.factoryId)||carton.materialRevision!==detail.material.revision||
      !Number.isSafeInteger(minimumUnits)||minimumUnits<=0) throw Error('工場ごとの梱包版・素材・最低数量を確認してください。')
  return inspected
}

// A complete replacement, never a patch to D1. A previously quoted quantity,
// artwork declaration or offer is intentionally absent from the new revision.
export function stageCup(scope:StaffScope,previous:CupRevision,next:CupRevision,buyer:CupSource['buyer']) {
  if (scope?.role!=='admin'||!artworkId.test(scope.actorId)||buyer?.role!=='client'||
      !artworkId.test(buyer.actorId)||!artworkId.test(buyer.clientId)) throw Error('商品管理の担当と提示先を確認してください。')
  checkMaster(previous)
  const {product,carton}=checkMaster(next)
  const old=previous.product
  if (old.catalogId!==product.catalogId||old.sku!==product.sku||sameProduct(old,product)||
      product.specification.drawing?.version===old.specification.drawing?.version||
      product.basis.reference===old.basis.reference||previous.detail.basis.reference===next.detail.basis.reference||
      previous.detail.material.revision===next.detail.material.revision||
      previous.detail.material.basis.reference===next.detail.material.basis.reference||
      !carton||carton.packingRevision===previous.carton.packing.packingRevision||
      carton.basis.reference===previous.carton.packing.basis.reference) throw Error('図面・規格・素材・梱包は新しい版と根拠を登録してください。')
  const detail=next.detail
  const source:CupSource={buyer,product,material:detail.material,
    supply:{factoryId:next.carton.factoryId,packingRevision:carton.packingRevision},
    cartons:[{factoryId:next.carton.factoryId,packing:carton,materialRevision:detail.material.revision}],price:null}
  return structuredClone({source,detail,minimumUnits:next.minimumUnits})
}

// An operations adapter must supply the link to the existing proof, not a
// claimed client-side approval or the contents of a new approval ledger.
export type LinkedProof=Reference & Readonly<{
  clientId:string; designId:string; designRevision:string; proofId:string; digest:string
  dealId:string; variantId:string; orderId:string; proof:Proof
}>
export function checkCupRecords(master:CupRevision,clientId:string,design:DesignRef|null,
  records:readonly RecordOfReview[],link:LinkedProof|null) {
  checkMaster(master)
  const {product,detail,carton}=master
  const checks:ReviewItem[]=['drawing','material','packing','food','rights']
  const missing:Check[]=checks.filter(item=>{
    const artwork=item==='rights'
    const found=records.filter(r=>r.item===item&&r.specRevision===product.specRevision&&
      r.factoryId===carton.factoryId&&r.packingRevision===carton.packing.packingRevision&&
      r.materialRevision===detail.material.revision&&(!artwork||!!design&&sameProduct(design,product)&&
        artworkId.test(clientId)&&design.clientId===clientId&&r.clientId===clientId&&
        artworkId.test(design.id)&&r.designId===design.id&&artworkId.test(design.revision)&&r.designRevision===design.revision))
    const [r]=found
    return found.length!==1||r.state!=='verified'||!artworkId.test(r.recordId)||!artworkId.test(r.reviewerId)||
      records.some(other=>other!==r&&other.recordId===r.recordId)
  })
  const proof=link?.proof
  const verdict=proof&&proofState(proof)
  const bound=link&&proof&&verdict?.latest&&design&&sameProduct(design,product)&&
    [clientId,link.dealId,link.variantId,link.orderId,link.proofId,design.id,design.revision].every(id=>artworkId.test(id))&&
    link.clientId===clientId&&design.clientId===clientId&&link.designId===design.id&&link.designRevision===design.revision&&
    link.specRevision===product.specRevision&&link.materialRevision===detail.material.revision&&
    link.factoryId===carton.factoryId&&link.packingRevision===carton.packing.packingRevision&&
    proof.dealId===link.dealId&&proof.variantId===link.variantId&&proof.orderId===link.orderId&&
    proof.revision===product.specRevision&&link.proofId===verdict.latest.id&&
    artworkDigest.test(link.digest)&&link.digest===verdict.latest.digest
  if (!bound||!verdict||verdict.returned||verdict.waiting.includes('client')) missing.push('clientProof')
  if (!bound||!verdict||verdict.returned||verdict.waiting.includes('factory')) missing.push('factoryProof')
  return {missing,mode:'quote' as const,manufacture:false as const}
}
