import { sameProduct, type DesignRef } from '../contracts/catalog'
import type { ClientScope, SupplyReader } from '../contracts/work'
import { validTax } from '../process/offer-format'
import { stableStamp, type Shop } from './checkout'
import { bindCustomerCheckout, type CheckoutCase, type CheckoutSession, type CustomerCheckoutReader } from './customer-checkout'
import { assigned } from './draft'
import { validDeadline } from './period'
import type { BuyerDemandSources } from './purchase-comparison'

// The portal does not publish a buyer assignment, a purchase-purpose design
// review, an assigned destination or delivery rates. Read them from the
// server's current review, never from a form, an uploaded design or stock.
type Line = Pick<Shop,'addressId'|'rates'|'plans'|'storage'|'deliveryPriceRevision'|'invoiceTaxPercent'> & Readonly<{
  catalogId:string; packingRevision:string; priceRevision:string; quoteIds:readonly string[]
  design:DesignRef
}>
export type PortalPurchaseRecord = Readonly<{
  source:'record'
  assignment:CheckoutCase['assignment']
  review:null | (NonNullable<CheckoutCase['review']> & Readonly<{
    status:'approved'|'withdrawn'|'pending'
    lines:readonly Line[]
  }>)
}>
export interface PortalCheckoutSources extends SupplyReader {
  // Resolve the one live assignment and latest review, including withdrawals.
  // A missing or ambiguous assignment must return null, not an earlier record.
  purchase(owner:ClientScope,dealId:string):Promise<PortalPurchaseRecord|null>
  readFactoryOffer?:CheckoutCase['readFactoryOffer']
}

const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
const text=(v:unknown):v is string=>typeof v==='string' && !!v.trim() && v.trim()===v

export function portalReader(source:PortalCheckoutSources,now:()=>number=Date.now):CustomerCheckoutReader {
  return {
    now,
    async current(owner,dealId,deal){
      if(typeof window!=='undefined' || !deal || deal.id!==dealId)return null
      const record=structuredClone(await source.purchase(owner,dealId))
      if(record?.source!=='record')return null
      const {assignment,review}=record
      const unavailable:CheckoutCase={source:record.source,scope:owner,deal,assignment,review:null,choices:[]}
      if(!assigned(unavailable))return null
      if(!review || review.status!=='approved' || review.purpose!=='purchase' || !text(review.revision) ||
        !same(assignment,review.assignment) || !Array.isArray(review.lines) || !review.lines.length ||
        !Array.isArray(review.designs))return unavailable

      // Reuse an offer only within this particular read of one assigned case.
      // A design or destination change does not authorise a different tier.
      const nowMs=now()
      const books=new Map<string,Shop['offer']>()
      const choices:Shop[]=[]
      for(const line of review.lines as readonly Line[]){
        const {design,catalogId,packingRevision,priceRevision,deliveryPriceRevision,quoteIds}=line
        if(!design || design.clientId!==owner.clientId || design.rights!=='cleared' ||
          review.designs.filter(d=>same(d,design)).length!==1 ||
          ![design.id,design.revision,design.sku,design.specRevision,line.addressId,catalogId,
            packingRevision,priceRevision].every(text) || priceRevision!==deliveryPriceRevision ||
          !Array.isArray(quoteIds) || !quoteIds.length || !quoteIds.every(text) ||
          new Set(quoteIds).size!==quoteIds.length || !line.rates || !Array.isArray(line.plans) ||
          !validTax(line.invoiceTaxPercent??null))return unavailable
        const {sku,specRevision}=design
        const key=stableStamp([sku,specRevision])
        if(!books.has(key)){
          const book:Shop['offer']|null=structuredClone(await source.offer(owner,{sku,specRevision}))
          if(!book?.price || !book.packing || !sameProduct(book.product,design) ||
            book.price.clientId!==owner.clientId || ![book.product,book.packing,book.price].every(
              item=>item.basis?.kind==='approved' && text(item.basis.reference)))return unavailable
          const factoryReview=book.price.factoryReviewId
          if(factoryReview!==undefined && (!text(factoryReview) || !source.readFactoryOffer ||
             !same(book,await source.readFactoryOffer(factoryReview,{scope:owner,dealId}))))return unavailable
          books.set(key,book)
        }
        const book=books.get(key)
        const price=book?.price
        if(!book || !price || book.product.catalogId!==catalogId || !text(book.product.name) ||
          book.packing?.packingRevision!==packingRevision || price.packingRevision!==packingRevision ||
          price.priceRevision!==priceRevision || !validDeadline(price.expiresAt) ||
          Date.parse(price.expiresAt)<=nowMs || !Array.isArray(price.tiers))return unavailable
        // Do not expose another quantity merely because it shares a price book.
        // Filter only after checking uniqueness against the complete current book.
        const tiers=price.tiers.filter(t=>quoteIds.includes(t.quoteId))
        if(tiers.length!==quoteIds.length || !tiers.every(t=>
          price.tiers.filter(row=>row.quoteId===t.quoteId || row.quantity===t.quantity).length===1))return unavailable
        choices.push({scope:owner,nowMs,offer:{product:book.product,packing:book.packing,price:{...price,tiers}},
          design,addressId:line.addressId,rates:line.rates,plans:line.plans,storage:line.storage,
          invoiceTaxPercent:line.invoiceTaxPercent,deliveryPriceRevision,financing:null})
      }
      if(!same(record,await source.purchase(owner,dealId)))return null
      return {...unavailable,choices,review:{purpose:review.purpose,revision:review.revision,
        assignment:review.assignment,designs:review.designs}}
    },
  }
}

// This quote can read a declaration only. The stock action owns changes.
// Keep the live issuer reference without forwarding other demand sources.
export function bindPortalCheckout(db:CheckoutSession,dealId:string,source?:PortalCheckoutSources|null,
  demand?:Pick<BuyerDemandSources,'declarations'|'originals'>){
  const {inspect,prepare,compare,readStatement,openComparison}=bindCustomerCheckout(()=>db,dealId,source?portalReader(source):null,
    null,{get declarations(){return demand?.declarations},get originals(){return demand?.originals}})
  return {inspect,prepare,compare,...(readStatement?{readStatement}:{}),...(openComparison?{openComparison}:{})}
}
