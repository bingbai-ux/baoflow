import type { CatalogOffer } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import { priceRows, reviewCart, selectLine, type Shop } from './checkout'
import { isRecord } from './draft'
import { coverage, quantityFor, sum, usageRate, type Usage } from './forecast'
import type { UsageOriginals } from './usage'
import type { UsageIssuer } from './usage-owner'

// Private optional sources. A price comparison never grants the right to
// save the entry or to publish POS history as a customer declaration.
type Window=Readonly<{quantity:number;days:number;from:string;through:string
  invalidated:AbortSignal;active:()=>boolean}>
export type BuyerDemandSources=Readonly<{
  actual?:(owner:ClientScope,offer:CatalogOffer)=>Promise<Window|null>
  // Select one authority for declarations. Originals are read-only.
  originals?:UsageOriginals
  declarations?:UsageIssuer
}>
export type PurchaseComparison=Readonly<{
  item:number;planId:string|null;payment:'card'|'transfer';months:number
  usage:Usage|Readonly<{savedVersion:string}>|'actual'|null
}>

function observed(row:Window|null,months:number){
  if(!row||!(row.invalidated instanceof AbortSignal)||row.invalidated.aborted||!row.active())return null
  const {quantity,days,from,through}=row
  if(!Number.isSafeInteger(quantity)||quantity<0||!Number.isSafeInteger(days)||days<1)return null
  // Average over observed calendar days. Round the cumulative requirement
  // once. A rounded estimate must not be reused by the replenishment writer.
  const top=BigInt(quantity)*BigInt(months*30),bottom=BigInt(days)
  const required=Number((top+bottom-BigInt(1))/bottom)
  if(!Number.isSafeInteger(required))return null
  return {source:'actual' as const,quantity,days,from,through,required:quantity?required:null}
}

export function comparePurchase(shop:Shop,input:PurchaseComparison,history:Window|null) {
  const {months,usage,planId,payment}=input
  if(!isRecord(input,['item','months','usage','planId','payment'])||
    !Number.isSafeInteger(months)||months<1||months>12||!['card','transfer'].includes(payment)||
    (planId!==null&&(typeof planId!=='string'||!shop.storage||
      !shop.plans.find(plan=>plan.planId===planId)?.storage)))return null
  // Only the logged-in checkout can resolve a saved version to the original input.
  if(usage&&typeof usage==='object'&&'savedVersion' in usage)return null
  const manual=usage!==null&&usage!=='actual'?usage:null
  if(manual!==null&&!isRecord(manual,['text','period']))return null
  const actual=usage==='actual'?observed(history,months):null
  const demand=actual??(manual!==null?{
    source:'declared' as const,status:usageRate(manual).state,required:quantityFor(manual,months),
  }:{source:usage==='actual'?'unavailable' as const:'empty' as const,required:null})
  function span(units:number){
    if(actual?.quantity){
      const numerator=BigInt(units)*BigInt(actual.days)
      return {days:Number(numerator)/actual.quantity,months:Number(numerator)/Number(BigInt(actual.quantity)*BigInt(30))}
    }
    return manual!==null?coverage(manual,units):null
  }
  const rows=priceRows(shop).map(row=>{
    const {quantity}=row
    const hold={quantity,state:'quote'} as const
    if(row.state!=='review')return hold
    const line=selectLine(shop,quantity,planId)
    if(line.state!=='line')return hold
    const bill=reviewCart(shop,[line],payment)
    if(bill.state!=='summary'||bill.reason||bill.total===null||bill.comparison?.difference!==0||
      bill.serviceTax===null||bill.goodsTax===null||bill.services===null)return hold
    const {inbound,storage,dispatch,work,shipping,net}=line.fees
    const tax=sum(bill.serviceTax,bill.goodsTax)
    if(tax===null||net===null||sum(line.netJpy,net,tax)!==bill.total)return hold
    return {state:'estimate',quantity,unitJpy:line.unitJpy,goodsNetJpy:line.netJpy,
      goodsGrossJpy:line.grossJpy,packing:line.totals,coverage:span(quantity),
      serviceNetJpy:{inbound,storage,dispatch,work,shipping,total:net},taxJpy:tax,totalJpy:bill.total} as const
  })
  if(!rows.some(row=>row.state==='estimate'))return null
  return {state:'comparison',unit:shop.offer.product.unit,scope:'all-sites',months,daysPerMonth:30,
    demand,rows} as const
}
