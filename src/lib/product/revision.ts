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
export function stageCup(scope:StaffScope,history:readonly CupRevision[],next:CupRevision,buyer:CupSource['buyer']) {
  if (scope?.role!=='admin'||!artworkId.test(scope.actorId)||buyer?.role!=='client'||
      !artworkId.test(buyer.actorId)||!artworkId.test(buyer.clientId)) throw Error('商品管理の担当と提示先を確認してください。')
  const {product,carton}=checkMaster(next)
  if (!carton||!history.length) throw Error('商品ごとの規格履歴と梱包を確認してください。')
  // Compare with the full catalog history, including superseded revisions.
  const seen=new Set<string>()
  for (const rev of [...history,next]) {
    checkMaster(rev)
    const {product:p,detail,carton:{packing}}=rev
    if(p.catalogId!==product.catalogId||p.sku!==product.sku) throw Error('同じ商品の規格履歴を選んでください。')
    const fields=[p.specRevision,p.specification.drawing!.version,p.basis.reference,detail.basis.reference,
      detail.material.revision,detail.material.basis.reference,packing.packingRevision,packing.basis.reference]
    fields.forEach((value,i)=>{
      const key=i+'|'+value.normalize('NFKC').toLowerCase().replace(/\s+/g,' ')
      if (seen.has(key)) throw Error('図面・規格・素材・梱包は新しい版と根拠を登録してください。')
      seen.add(key)
    })
  }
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
function stamp(at:string) {
  if (typeof at!=='string'||!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(at))
    return NaN
  const day=Date.parse(at.slice(0,10))
  if (!Number.isFinite(day)||new Date(day).toISOString().slice(0,10)!==at.slice(0,10)) return NaN
  const extra=at.match(/\.(\d+)/)?.[1].padEnd(6,'0').slice(3)
  const value=Date.parse(at)*1000+Number(extra??0)
  return Number.isSafeInteger(value)?value:NaN
}

// phase1_proofs is newest first, with file ID as its tie-breaker. Neither
// an out-of-order copy nor two answers by one party can count as approval.
function intact(proof:Proof) {
  const files=new Set<string>()
  const versions=new Set<string>()
  return Array.isArray(proof.history)&&proof.history.every((file,index)=>{
    const when=stamp(file?.at),before=proof.history[index-1]
    if (!Number.isFinite(when)||!artworkId.test(file.id)||files.has(file.id)||!artworkDigest.test(file.digest)||
        typeof file.version!=='string'||!file.version.trim()||versions.has(file.version.trim())||
        before&&(stamp(before.at)<when||stamp(before.at)===when&&before.id<=file.id)) return false
    files.add(file.id)
    versions.add(file.version.trim())
    const voters=new Set<string>()
    return Array.isArray(file.decisions)&&file.decisions.every(answer=>{
      const at=stamp(answer?.at)
      if (!Number.isFinite(at)||at<when||before&&at>stamp(before.at)||!['client','factory'].includes(answer.party)||
          voters.has(answer.party)||!['approve','return'].includes(answer.verdict)||
          typeof answer.basis!=='string'||!answer.basis.trim()) return false
      voters.add(answer.party)
      return true
    })
  })
}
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
  const verdict=proof&&intact(proof)?proofState(proof):null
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

// Only public versions and results, never supply identifiers, proof text or
// the approval itself. Selecting a new local image invalidates all artwork checks.
export const cupChecks={drawing:'図面',material:'素材',packing:'梱包',food:'食品適合',
  rights:'画像の権利',clientProof:'顧客の校正',factoryProof:'工場の校正'} as const satisfies Record<Check,string>
export function cupReviewForBuyer(...args:Parameters<typeof checkCupRecords>) {
  const [master,clientId,design]=args
  const {missing}=checkCupRecords(...args)
  const {product,carton,detail}=master
  return {clientId,sku:product.sku,specRevision:product.specRevision,packingRevision:carton.packing.packingRevision,
    materialRevision:detail.material.revision,designId:design?.id,designRevision:design?.revision,
    verified:(Object.keys(cupChecks) as Check[]).filter(item=>!missing.includes(item))}
}
export type CupReview=ReturnType<typeof cupReviewForBuyer>
export function cupChecklist(item:ReturnType<typeof inspectCup>,clientId:string,design:DesignRef|null,review?:CupReview) {
  const matches=review&&review.clientId===clientId&&sameProduct(item.product,review)&&!!item.carton&&
    item.carton.packingRevision===review.packingRevision&&item.materialRevision===review.materialRevision
  const sameDesign=matches&&!!design&&sameProduct(item.product,design)&&design.clientId===clientId&&
    review.designId===design.id&&review.designRevision===design.revision
  return (Object.keys(cupChecks) as Check[]).map(key=>({
    label:cupChecks[key],verified:!!(matches&&review.verified.includes(key)&&
      (!['rights','clientProof','factoryProof'].includes(key)||sameDesign)),
  }))
}
