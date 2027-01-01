import { handoffId } from '../handoffs/load'
import { validQuantity } from '../process/offer-format'
import { confirmCheckout, reviewCart, selectLine, stableStamp } from './checkout'
import { bindIssuedCustomerReorder, type CustomerReorderAdapter } from './customer-reorder'
import { isRecord, requestNumber, reviewFingerprint } from './draft'

type Session=ReturnType<Parameters<typeof bindIssuedCustomerReorder>[0]>
const held={state:'held'} as const
const lookup={state:'lookup'} as const

// Server dependency only. No action accepts an adapter, a target, a saved
// cart, a price or a private line. Each request starts from the signed-in
// customer's selected delivered case, including receipt and cancellation.
export function bindPortalReorder(db:Session,dealId:string,displayedActor:string,adapter?:CustomerReorderAdapter|null){
  const transact=adapter && typeof adapter==='object'?adapter.transact:undefined
  const connected=()=>!!adapter && typeof transact==='function' && adapter.transact===transact
  let lookupOnly=false
  async function open(){
    if(typeof window!=='undefined' || ![dealId,displayedActor].every(id=>typeof id==='string' && handoffId.test(id)))return null
    const {data,error}=await db.auth.getUser()
    if(error || data.user?.id!==displayedActor)return null
    const port=bindIssuedCustomerReorder(()=>db,dealId,connected()?adapter:null)
    const history=await port.history(displayedActor)
    if(history.state!=='read')return null
    return {history,port:'scope' in history || !connected()?null:port}
  }

  // Repeat inspection and pricing on submission as well as on display.
  // A matching version compares two reads. It never authorises a purchase.
  async function review(selected?:number){
    if(lookupOnly || !connected() || selected!==undefined && !validQuantity(selected))return held
    const port=(await open())?.port
    if(!port)return held
    const snapshot=await port.inspect()
    if(snapshot.state!=='ready' && snapshot.state!=='expired')return held
    const {shop,line}=snapshot
    const quantity=selected===undefined?line.quantity:selected
    if(!line.design || shop.scope.actorId!==displayedActor)return held
    const item={name:shop.offer.product.name,unit:line.unit,designRevision:line.design.revision,quantity}
    if(snapshot.state==='expired')return {state:'quote',...item} as const
    if(!snapshot.reviewVersion || !shop.offer.price)return held
    const checked=await port.verify(quantity)
    if(checked.state!=='ready')return held
    const entry=selectLine(shop,quantity,null)
    if(entry.state!=='line' || stableStamp([entry.selection])!==stableStamp([checked.line]))return held
    const summary=reviewCart(shop,[entry],'transfer')
    if(summary.state!=='summary' || summary.reason || summary.total!==checked.totalJpy)return held
    const fingerprint=await reviewFingerprint(summary)
    const version=await reviewFingerprint({stamp:stableStamp([snapshot.reviewVersion,fingerprint])})
    const display={state:'ready',...item,totalJpy:summary.total,expiresAt:shop.offer.price.expiresAt,
      payment:summary.payment,version} as const
    return {state:'checked',display,port,shop,entry,summary,fingerprint} as const
  }
  return {
    async history(){
      try{return (await open())?.history??held}catch{return held}
    },
    async prepare(quantity?:number){
      try{
        const result=await review(quantity)
        return result.state==='checked'?result.display:result
      }catch{return held}
    },
    async accept(input:{quantity:number;version:string}){
      if(lookupOnly)return lookup
      try{
        if(!isRecord(input,['quantity','version']))return held
        const {quantity,version}=input
        if(!validQuantity(quantity) || typeof version!=='string' || !/^[a-f0-9]{64}$/.test(version))return held
        const result=await review(quantity)
        if(result.state!=='checked')return result
        const {display,port,shop,entry,summary,fingerprint}=result
        if(display.version!==version || !connected() || lookupOnly)return held
        const requestId=crypto.randomUUID()
        const confirmation=confirmCheckout(shop,[entry],'transfer',summary.stamp,requestId)
        if(confirmation.state!=='review')return held
        lookupOnly=true
        const receipt=await port.accept(confirmation.intent,{payment:'transfer',fingerprint})
        if(receipt.state!=='review')return held
        const stored=await port.receipt()
        return stored.state==='review' && stored.requestId===requestId && stored.dealId===receipt.dealId &&
          stored.fingerprint===fingerprint?stored:lookup
      }catch{return lookupOnly?lookup:held}
    },
    async receipt(){
      try{
        const port=connected() && (await open())?.port
        return port?await port.receipt():held
      }catch{return held}
    },
    async cancel(requestId:string){
      if(!requestNumber(requestId) || !connected())return held
      try{
        const port=(await open())?.port
        if(!port)return held
        lookupOnly=true
        // cancelCaseHistory checks the issued request against both records
        // and reads the cancelled issuance back under the same lock.
        return await port.cancel(requestId)
      }catch{return held}
    },
  }
}
