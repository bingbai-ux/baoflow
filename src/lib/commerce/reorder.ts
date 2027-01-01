import type { LineSelection } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { cleanSpec } from '../process/package-spec'
import { stableStamp, type Shop } from './checkout'
import { reviewFingerprint, type DraftBlock, type DraftClient, type DraftReceipt } from './draft'
import { deliveryEstimate } from './forecast'
import { recoverHistory, reviewHistory, type HistoryTransact, type ReorderRecovery } from './history'
export type { ReorderRecovery } from './history'

export type ReorderSnapshot = DraftBlock | {state:'checked'} |
  ({shop:Shop;line:LineSelection} & ({state:'ready';agreementTag:string;reviewVersion?:string}|{state:'expired'}))
export interface ReorderPort extends DraftClient {
  readonly sourceId:string
  inspect(): Promise<ReorderSnapshot>
  verify(quantity:number): Promise<{state:'ready';line:LineSelection;totalJpy:number}|DraftBlock>
  prepareRecovery(requestId:string,fingerprint:string): Promise<string|null>
  recover(pending:ReorderRecovery): Promise<DraftReceipt|null>
}

type Review = Extract<Awaited<ReturnType<typeof reviewHistory>>,{state:'ready'}>
type Verified = Extract<Awaited<ReturnType<Review['revise']>>,{state:'ready'}>
const denied = () => ({state:'blocked',reason:'納品済みの注文と現在の確認内容を読み直してください'} as const)
const sent = () => ({state:'blocked',reason:'再送せず、この受付の控えを確認してください'} as const)

// Rebuild all public records, including the nested catalog. Never serialize a
// transaction, a factory key, an internal quote extension or a second design.
function fields<T extends object,K extends keyof T>(source:T,...keys:K[]): Pick<T,K> {
  const result={} as Pick<T,K>
  for(const key of keys){
    const value=source[key]
    if(value!==null && !['number','string','boolean'].includes(typeof value)) throw Error('表示項目を確認してください')
    result[key]=value
  }
  return result
}

function publicShop(shop:Shop,line:LineSelection,expired:boolean):Shop|null {
  const {product,packing,price}=shop.offer
  // A factory-linked book cannot be confirmed without its private reference.
  // The original invoice here covers goods only. Even on expiry the bulk
  // delivery charge must be a known zero, including its tax.
  if(!packing || !price || 'factoryReviewId' in price || deliveryEstimate(1,null,shop.rates)?.gross!==0) return null
  const {schema_version,template,fields:values,extra,drawing}=cleanSpec(product.specification)
  const specification={schema_version,template,fields:values,extra,drawing}
  if(stableStamp([specification])!==stableStamp([product.specification])) return null
  const offer:Shop['offer']={
    product:{...fields(product,'sku','specRevision','catalogId','name','material','unit','standard'),
      specification,basis:fields(product.basis,'kind','reference')},
    packing:{...fields(packing,'sku','specRevision','packingRevision','unit','unitsPerCarton','grossGrams'),
      outerMm:fields(packing.outerMm,'length','width','height'),basis:fields(packing.basis,'kind','reference')},
    price:expired?null:{
      ...fields(price,'sku','specRevision','packingRevision','clientId','unit','priceRevision','expiresAt','currency'),
      ...(price.minimumUnits===undefined?{}:fields(price,'minimumUnits')),
      basis:fields(price.basis,'kind','reference'),
      tiers:price.tiers.map(t=>fields(t,'specRevision','priceRevision','unit','quoteId','quantity','unitJpy','netJpy','grossJpy')),
    },
  }
  return {scope:fields(shop.scope,'role','actorId','clientId'),nowMs:shop.nowMs,offer,
    design:line.design,addressId:line.delivery.addressId,deliveryPriceRevision:line.priceRevision,
    rates:{inbound:null,cartonMonth:null,perDispatch:null,perCarton:null,perDelivery:null,
      direct:expired?null:shop.rates.direct,taxPercent:expired?null:shop.rates.taxPercent},
    invoiceTaxPercent:expired?null:shop.invoiceTaxPercent,plans:[],financing:null}
}

// Bind server-side to one authenticated owner and source, never to URL
// parameters supplied with verify/accept. Reopening does not rebase approval.
export function bindReorder(transact:HistoryTransact, owner:ClientScope, sourceId:string, deliveryStamp?:string):ReorderPort {
  const scope=fields(owner,'role','actorId','clientId')
  let origin:string|undefined
  let loading=false
  let review:Review|undefined
  let verified:Verified|undefined
  let submitted:DraftClient|undefined
  let checked:string|undefined
  let recovery:ReorderRecovery|null|undefined
  let generation=0
  return {
    get sourceId(){return sourceId},
    async inspect(){
      if(submitted){
        if(checked && await submitted.status(checked)) return {state:'checked'}
        return sent()
      }
      if(recovery!==undefined){
        if(recovery && await recoverHistory(transact,scope,sourceId,recovery))return {state:'checked'}
        return sent()
      }
      if(loading) return denied()
      loading=true
      review=verified=undefined
      const display:{value?:ReorderSnapshot;origin?:string}={}
      try {
        const current=await reviewHistory(transact,sourceId,{owner:scope,
          inspect(shop,line,key,expired,agreementTag){
            if(origin!==undefined && key!==origin) return false
            const visible=publicShop(shop,line,expired)
            if(!visible || (!expired && !agreementTag)) return false
            display.origin=key
            display.value=structuredClone(agreementTag && !expired ?
              {state:'ready',shop:visible,line,agreementTag} : {state:'expired',shop:visible,line})
            return true
          },
        })
        if(current.state==='ready'){
          if(display.value?.state!=='ready') return denied()
          origin=display.origin
          // Only the server-bound route spans requests. Its comparison includes
          // the private target, signed terms and inspected delivery, none of
          // which should be sent to or supplied by the browser.
          if(deliveryStamp && origin)display.value.reviewVersion=await reviewFingerprint({
            stamp:stableStamp([deliveryStamp,origin])})
          review=current
          return display.value
        }
        if(current.state==='quote' && display.value?.state==='expired'){
          origin=display.origin
          return display.value
        }
        return {state:current.state,reason:current.reason}
      } catch {
        return denied()
      } finally {
        loading=false
      }
    },
    async verify(quantity){
      if(submitted || recovery!==undefined) return sent()
      if(!review) return denied()
      const viewed=review
      const version=++generation
      verified=undefined
      const next=await viewed.revise(quantity)
      if(review!==viewed || version!==generation) return denied()
      if(next.state!=='ready') return {state:next.state,reason:next.reason}
      verified=next
      return {state:'ready',line:structuredClone(next.line),totalJpy:next.totalJpy}
    },
    async prepareRecovery(requestId,fingerprint){
      const current=verified
      if(!current)return null
      const proof=await current.prepareRecovery(requestId,fingerprint)
      return current===verified ? proof : null
    },
    async recover(pending){
      if(loading || submitted)return null
      // Recovery is a read-only visit. Never convert a missing receipt into
      // permission to submit the cart again, even after another inspection.
      loading=true
      recovery=null
      review=verified=undefined
      try {
        const held=structuredClone(pending)
        const receipt=await recoverHistory(transact,scope,sourceId,held)
        if(receipt)recovery=held
        return receipt
      } finally {
        loading=false
      }
    },
    async accept(intent,confirmation){
      if(submitted || recovery!==undefined) return sent()
      if(!verified) return denied()
      // Invalidate before awaiting. If the response is lost, only the issuer
      // of this exact review can check the existing recipient's receipt.
      submitted=verified
      review=verified=undefined
      const reply=await submitted.accept(intent,confirmation)
      // An explicit refusal means nothing was committed. A fresh inspection
      // is required; a thrown/unknown outcome must retain the issuer instead.
      if(reply.state==='blocked' || reply.state==='quote') submitted=undefined
      else if(reply.state==='review') checked=reply.requestId
      return {...reply}
    },
    async status(requestId){
      const receipt=submitted?await submitted.status(requestId):null
      if(receipt)checked=requestId
      return receipt
    },
  }
}
