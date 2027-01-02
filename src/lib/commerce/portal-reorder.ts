import { handoffId } from '../handoffs/load'
import { validQuantity } from '../process/offer-format'
import { confirmCheckout, priceRows, reviewCart, selectLine, stableStamp } from './checkout'
import { bindIssuedCustomerReorder, type CustomerReorderAdapter } from './customer-reorder'
import { isRecord, requestNumber, reviewFingerprint } from './draft'
import type { ReorderSnapshot } from './reorder'

type Session=ReturnType<Parameters<typeof bindIssuedCustomerReorder>[0]>
const held={state:'held'} as const
const lookup={state:'lookup'} as const
export type PortalReorderCommand=Readonly<{action:'inspect'|'receipt'}|
  {action:'prepare'|'accept'|'quote';quantity:number;version:string}>

// Match HistoryReview's customer-visible fields. Its order number is
// already on the authenticated case. Do not expose any catalog or buyer IDs.
function detail({shop,line}:Extract<ReorderSnapshot,{shop:unknown}>){
  const {product,packing}=shop.offer
  const {rim,height,printing,coating}=product.specification.fields
  if(!line.design || !packing || product.specification.template!=='cup' ||
    typeof rim!=='number' || typeof height!=='number' || typeof printing!=='string' || typeof coating!=='string' ||
    !validQuantity(packing.unitsPerCarton))return null
  return {name:product.name,quantity:line.quantity,unit:line.unit,design:line.design.revision,
    cartons:Math.ceil(line.quantity/packing.unitsPerCarton),rim,height,print:printing,coating}
}

// Server dependency only. No action accepts an adapter, a target, a saved
// cart, a price or a private line. Each request starts from the signed-in
// customer's selected delivered case, including receipt and cancellation.
export function bindPortalReorder(db:Session,dealId:string,displayedActor:string,adapter?:CustomerReorderAdapter|null,displayedCompany?:string){
  return sessionFor(db,dealId,displayedActor,adapter,displayedCompany).port
}

function sessionFor(db:Session,dealId:string,displayedActor:string,adapter?:CustomerReorderAdapter|null,displayedCompany?:string){
  const transact=adapter && typeof adapter==='object'?adapter.transact:undefined
  const connected=()=>!!adapter && typeof transact==='function' && adapter.transact===transact
  let lookupOnly=false
  async function open(){
    if(typeof window!=='undefined' || ![dealId,displayedActor,displayedCompany].every(id=>typeof id==='string' && handoffId.test(id)))return null
    const {data,error}=await db.auth.getUser()
    if(error || data.user?.id!==displayedActor)return null
    const port=bindIssuedCustomerReorder(()=>db,dealId,connected()?adapter:null)
    const history=await port.history(displayedActor,displayedCompany)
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
    if(snapshot.state!=='ready' && snapshot.state!=='expired')return {state:'unavailable',port} as const
    const {shop,line}=snapshot
    const quantity=selected===undefined?line.quantity:selected
    if(!line.design || shop.scope.actorId!==displayedActor)return held
    const item={name:shop.offer.product.name,unit:line.unit,designRevision:line.design.revision,quantity}
    if(snapshot.state==='expired')return {state:'expired',snapshot,display:{state:'quote',...item}} as const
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
    return {state:'checked',display,snapshot,port,shop,entry,summary,fingerprint} as const
  }
  async function submit(result:Extract<Awaited<ReturnType<typeof review>>,{state:'checked'}>,version:string){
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
  }
  const port={
    async history(){
      try{
        const result=await open()
        if(!result)return held
        const {history,port}=result
        // This case has a verified direct receipt, but no completed purchase
        // history. Keep it outside both the price display and confirmation.
        if('scope' in history && history.scope==='partial')return {...history,state:'held' as const}
        return port&&!('scope' in history)?{...history,confirmationConnected:true as const}:history
      }catch{return held}
    },
    async prepare(quantity?:number){
      try{
        const result=await review(quantity)
        return result.state==='checked'||result.state==='expired'?result.display:held
      }catch{return held}
    },
    async accept(input:{quantity:number;version:string}){
      if(lookupOnly)return lookup
      try{
        if(!isRecord(input,['quantity','version']))return held
        const {quantity,version}=input
        if(!validQuantity(quantity) || typeof version!=='string' || !/^[a-f0-9]{64}$/.test(version))return held
        const result=await review(quantity)
        if(result.state!=='checked')return result.state==='expired'?result.display:held
        return await submit(result,version)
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
  async function execute(command:PortalReorderCommand){
    if(!connected())return held
    try{
      if(command.action==='receipt'){
        const selected=(await open())?.port
        if(!selected)return held
        const result=await selected.receipt()
        return result.state==='review'?{state:'review',requestId:result.requestId} as const:lookup
      }
      const result=await review('quantity' in command?command.quantity:undefined)
      if(result.state==='unavailable' && command.action==='inspect'){
        // A completed issuance disables a new review. Only the same
        // authenticated origin can recover that receipt on reopening.
        const old=await result.port.receipt()
        return old.state==='review'?{state:'review',requestId:old.requestId} as const:held
      }
      if(result.state!=='checked' && result.state!=='expired')return held
      const item=detail(result.snapshot)
      const origin=result.snapshot.reviewVersion
      if(!item || !origin || !connected())return held
      const {quantity}=result.display
      const inspect='inspect.'+origin,quote='quote.'+origin
      const prepared='prepare.'+origin+'.'
      if('version' in command){
        const {version,action}=command
        if(action==='quote'){
          if(result.state!=='expired' || version!==quote)return held
        }else if(!(action==='prepare' && version===inspect) &&
          !(version.startsWith(prepared) && /^[a-f0-9]{64}$/.test(version.slice(prepared.length))))return held
      }
      if(result.state==='expired')return {state:'quote',item,quantity,version:quote} as const
      const {totalJpy,expiresAt,payment,version}=result.display
      if(command.action==='accept'){
        if(command.version!==prepared+version)return held
        const saved=await submit(result,version)
        return saved.state==='review'?{state:'review',requestId:saved.requestId} as const:saved
      }
      // Reuse the cart's presentation with no private selection, quote,
      // destination, shop or credential. Only the server can price a tier.
      const {entry,shop,summary}=result
      const {goods,services,goodsTax,serviceTax,fee,total,comparison,reason}=summary
      const {unitJpy,grossJpy,totals,fees}=entry
      const drawing=shop.offer.product.specification.drawing?.version
      const quantities=priceRows(shop).filter(r=>r.state==='review').map(r=>r.quantity)
      if(!quantities.includes(quantity)||entry.plan!==null||fees.estimate)return held
      const cart={quantities,unitJpy,grossJpy,totals,fees,drawing,rates:shop.rates,
        summary:{payment,goods,services,goodsTax,serviceTax,fee,total,comparison,reason}}
      return {state:'ready',item,quantity,totalJpy,expiresAt,payment,cart,
        version:command.action==='inspect'?inspect:prepared+version} as const
    }catch{return lookupOnly||command.action==='receipt'?lookup:held}
  }
  return {port,execute}
}

// Private factory. A server host supplies both dependencies at composition
// time. The issuer must return an indeterminate count while a write outcome
// is unknown, never a guessed zero. No action retries a submission.
export function createPortalReorderAction(session:()=>Promise<Session>,adapter?:CustomerReorderAdapter|null){
  return async (dealId:string,displayedActor:string,input:PortalReorderCommand,displayedCompany?:string)=>{
    try{
      if(typeof window!=='undefined' || !adapter)return held
      const command=structuredClone(input)
      if(command.action==='inspect'||command.action==='receipt'){
        if(!isRecord(command,['action']))return held
      }else if(!('quantity' in command)||!isRecord(command,['action','quantity','version'])||
        !['prepare','quote','accept'].includes(command.action)||!validQuantity(command.quantity)||
        typeof command.version!=='string'||command.version.length>140)return held
      return await sessionFor(await session(),dealId,displayedActor,adapter,displayedCompany).execute(command)
    }catch{return input?.action==='receipt'?lookup:held}
  }
}
