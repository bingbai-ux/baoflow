// Private server projections only. An approved invoice, supplier response
// and completed proof do not themselves grant a right to order again.
import type { DesignRef, FactoryPacking, PriceBook, Product } from '../contracts/catalog'
import { taxOnSubtotal } from '../contracts/operations'
import { artworkDigest, proofState, type Drawing, type Proof } from '../process/artwork'
import { validQuantity } from '../process/offer-format'
import { cleanSpec, specIssues } from '../process/package-spec'
import { selectLine, stableStamp, type Shop } from './checkout'
import { confirmedReorderLine } from './confirmed-line'
import { checkedCarton } from './customer-reorder'
import { requestNumber, reviewFingerprint, validSelection } from './draft'
import { matchesDisplayedUnit } from './forecast'
import { validDeadline } from './period'
import { createPortalIssuer, type PortalIssuerSource } from './portal-issuer'

type Evidence=NonNullable<Awaited<ReturnType<PortalIssuerSource['evidence']>>>
type Args=Parameters<PortalIssuerSource['evidence']>
type Subject=Readonly<{
  assignment:Evidence['assignment'];orderId:string;agreementId:string;agreementRevision:string
  variantId:string;specRevision:string;quoteId:string
}>
type Approval=Readonly<{
  subject:Subject;revision:string;status:'approved'|'pending'|'withdrawn'
  validFrom:string;validUntil:string
}>
export type PortalDestination=Approval & Readonly<{purpose:'reorder'}>
type Book=PriceBook & {minimumUnits?:number}
type Terms=Readonly<{
  price:Book;addressId:string;deliveryPriceRevision:string;direct:number;deliveryTaxPercent:number
}>

// All records are from the same locked transaction. The assignment, grant,
// adopted terms and current book are separate authorities: never populate
// one with another or with the requested key. Invalidate the shared signal
// on any change, including a withdrawal followed by a restoration.
export type PortalPricingRecords=Pick<Evidence,'assignment'|'stamp'|'inspectionEdition'|'invalidated'|'recheck'> & Readonly<{
  destination?:PortalDestination
  records:Evidence['records'] & {purchase:{snapshot:{diagram:Drawing|null;material:string}}}
  proof:Proof|null
  adoption:(Approval & Terms & {
    ref:Evidence['signed']['ref'];product:Product;factory:FactoryPacking
    diagram:Drawing;proofId:string;proofDigest:string
  })|null
  pricing:(Approval & Terms)|null
  reuse:(Approval & {
    purpose:'reorder';design:DesignRef;diagram:Drawing;proofVersion:string;proofDigest:string
  })|null
}>
export interface PortalPricingSource extends Omit<PortalIssuerSource,'evidence'> {
  originals(...args:Args):Promise<PortalPricingRecords|null>
}

const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
const text=(value:unknown)=>typeof value==='string' && value.length>0 && value.trim()===value
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('元の発注、採用版、利用許可と価格を再確認してください')
}

// The independently adopted book pins every permitted tier. Only the
// original quantity is an invoice line. No interpolation or implicit tier.
export function checkAdoptedTiers(price:Book,signed:ReturnType<typeof confirmedReorderLine>){
  const {tier,order}=signed
  const units=new Set<number>(),quotes=new Set<string>()
  check(price.basis.kind==='approved' && text(price.basis.reference) && price.priceRevision===tier.priceRevision &&
    price.clientId===order.clientId && price.currency==='JPY' && price.unit===tier.unit &&
    price.specRevision===tier.specRevision && !('factoryReviewId' in price) &&
    (price.minimumUnits===undefined || validQuantity(price.minimumUnits)) && Array.isArray(price.tiers))
  for(const row of price.tiers){
    check(text(row.quoteId) && !quotes.has(row.quoteId) && !units.has(row.quantity) &&
      row.specRevision===price.specRevision && row.priceRevision===price.priceRevision && row.unit===price.unit &&
      validQuantity(row.quantity) && (price.minimumUnits===undefined || row.quantity>=price.minimumUnits) &&
      matchesDisplayedUnit(row.quantity,row.unitJpy,row.netJpy) && validQuantity(row.grossJpy) &&
      row.grossJpy-row.netJpy===taxOnSubtotal(row.netJpy,order.invoice.tax_rate))
    units.add(row.quantity)
    quotes.add(row.quoteId)
  }
  check(same(price.tiers.find(row=>row.quantity===tier.quantity),tier))
}

// The buyer's purchase and the historical order reader use the same frozen
// carton. Checking that record does not grant a current price or reuse right.
export function checkAdoptedCarton(records:PortalPricingRecords['records'],
  adoption:Pick<NonNullable<PortalPricingRecords['adoption']>,'product'|'factory'|'price'>,
  signed:ReturnType<typeof confirmedReorderLine>){
  const {units,width,depth,height,kg}=checkedCarton(records)
  const {product,factory:{packing,factoryId},price}=adoption
  const spec=records.variant.specification
  check(product.catalogId===signed.productId && product.material===records.purchase.snapshot.material &&
    text(product.material) && product.basis.kind==='approved' && text(product.basis.reference) &&
    product.specRevision===signed.tier.specRevision && product.unit===signed.tier.unit &&
    same(product.specification,spec) && !specIssues(spec).length && same(cleanSpec(spec),spec) &&
    factoryId===signed.factoryId && packing.basis.kind==='approved' && text(packing.basis.reference) &&
    text(packing.packingRevision) && price.packingRevision===packing.packingRevision &&
    packing.sku===product.sku && packing.unit===product.unit && packing.specRevision===product.specRevision &&
    packing.unitsPerCarton===units && packing.outerMm.width/10===width && packing.outerMm.length/10===depth &&
    packing.outerMm.height/10===height && packing.grossGrams/1000===kg)
}

async function project(owner:Args[1],key:Args[2],input:PortalPricingRecords,nowMs:number):Promise<Evidence>{
  const {invalidated,recheck,...data}=input
  const {assignment,destination,records,stamp,inspectionEdition,proof,adoption,pricing,reuse}=structuredClone(data)
  const {sourceId,dealId,orderId,agreementId}=key
  check(invalidated instanceof AbortSignal && !invalidated.aborted && Number.isSafeInteger(nowMs) &&
    same(assignment,{sourceId,dealId,clientId:owner.clientId,actorId:owner.actorId}) &&
    inspectionEdition===key.edition && text(stamp) && adoption && pricing && reuse)
  const {ref,product,diagram}=adoption
  const original=confirmedReorderLine(owner,ref,'record',records)
  const {order,tier,revision,variantId,factoryId,offeredUntil,agreementUntil}=original
  const spec=records.variant.specification,po=records.purchase.snapshot
  const subject={assignment,orderId,agreementId,agreementRevision:revision,variantId,
    specRevision:records.variant.spec_revision,quoteId:tier.quoteId}
  check(ref.dealId===sourceId && ref.agreementId===agreementId && original.purchaseId===orderId &&
    nowMs<Date.parse(agreementUntil) && records.agreement.snapshot.settlement==='portal')
  check(!destination||destination.purpose==='reorder')
  const approvals=[adoption,pricing,reuse,...(destination?[destination]:[])].map(row=>{
    check(same(row.subject,subject) && row.status==='approved' && text(row.revision) &&
      validDeadline(row.validFrom) && validDeadline(row.validUntil) &&
      Date.parse(row.validFrom)<=nowMs && nowMs<Date.parse(row.validUntil))
    return [row.revision,row.validFrom,row.validUntil] as const
  })

  // #9's proof label need not be the drawing revision. Bind both originals
  // and the separately granted use, never substitute a staff-only proof.
  check(proof && proof.role==='client' && proof.started===true && proof.dealId===sourceId &&
    proof.orderId===orderId && proof.variantId===variantId && proof.revision===subject.specRevision &&
    same(proof.diagram,diagram) && same(diagram,po.diagram) && same(reuse.diagram,diagram) &&
    requestNumber(diagram.id) && artworkDigest.test(diagram.sha256) && spec.drawing?.version===diagram.version)
  const {complete,latest}=proofState(proof)
  const {design}=reuse
  check(complete && latest.decisions.length===2 && requestNumber(latest.id) &&
    latest.id===adoption.proofId && artworkDigest.test(latest.digest) && latest.digest===adoption.proofDigest &&
    text(latest.version) && latest.version===reuse.proofVersion && latest.digest===reuse.proofDigest &&
    reuse.purpose==='reorder' && design.id===latest.id && design.revision===diagram.version &&
    design.clientId===owner.clientId && design.rights==='cleared')

  checkAdoptedCarton(records,adoption,original)
  const {sku,specRevision,unit}=product
  const packing=adoption.factory.packing
  check(product.standard===true && text(product.name) && specRevision===subject.specRevision)
  const {price,addressId,deliveryPriceRevision,direct,deliveryTaxPercent}=pricing
  check(price.sku===sku && price.packingRevision===packing.packingRevision &&
    validDeadline(price.expiresAt) && adoption.price.expiresAt===offeredUntil &&
    same({...price,expiresAt:offeredUntil},adoption.price) &&
    (price.expiresAt===offeredUntil || Date.parse(price.expiresAt)<=nowMs && Date.parse(price.expiresAt)<=Date.parse(offeredUntil)) &&
    deliveryPriceRevision===price.priceRevision && deliveryPriceRevision===adoption.deliveryPriceRevision &&
    addressId===adoption.addressId && direct===0 && direct===adoption.direct &&
    Number.isSafeInteger(deliveryTaxPercent) && deliveryTaxPercent>=0 && deliveryTaxPercent<=100 &&
    deliveryTaxPercent===adoption.deliveryTaxPercent)
  checkAdoptedTiers(price,original)
  const rates={direct,taxPercent:deliveryTaxPercent,inbound:null,cartonMonth:null,perDispatch:null,
    perCarton:null,perDelivery:null}
  const shop:Shop={scope:owner,nowMs,offer:{product,packing,price},design,addressId,rates,deliveryPriceRevision,
    invoiceTaxPercent:order.invoice.tax_rate,plans:[],financing:null}
  const line={sku,specRevision,packingRevision:packing.packingRevision,unit,priceRevision:price.priceRevision,
    design,quantity:tier.quantity,delivery:{kind:'bulk',addressId}} as const
  check(validSelection(line,owner.clientId) && design.sku===sku && design.specRevision===specRevision)
  const selected=selectLine(shop,tier.quantity,null)
  check(Date.parse(price.expiresAt)<=nowMs ? selected.state==='quote' :
    selected.state==='line' && same(selected.selection,line))
  const factory={factoryId,packing}
  const signed=structuredClone({ref,line,product,factory,rates,price:adoption.price})
  const basis={ref,line,product,factory,rates,currentFactoryId:factoryId}
  const edition=await reviewFingerprint({stamp:stableStamp([subject,approvals,diagram,latest.id,latest.digest,latest.version])})
  check(!invalidated.aborted)
  const expires=Date.parse(price.expiresAt)
  const untilMs=Math.min(Date.parse(agreementUntil),expires>nowMs?expires:Infinity,
    ...approvals.map(row=>Date.parse(row[2])))
  return {assignment,records,stamp,inspectionEdition,invalidated,recheck,basis,signed,shop,approval:{edition,untilMs}}
}

export function createPricedPortalIssuer(source:PortalPricingSource){
  return createPortalIssuer({
    ownerDb:(owner,run)=>source.ownerDb(owner,run),
    target:(sql,owner,id)=>source.target(sql,owner,id),
    now:()=>source.now(),
    async evidence(sql,owner,key,inspection){
      const data=await source.originals(sql,owner,key,inspection)
      return data && project(owner,key,data,source.now())
    },
  })
}
