import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { reviewTier, sameProduct, type CatalogOffer } from '../contracts/catalog'
import { requireAgreement, type ApprovedOrder, type CheckoutIntent, type LineSelection, type OrderRef } from '../contracts/operations'
import type { ClientScope } from '../contracts/work'
import { amount, check, id } from './check'
import { forecastReplenishment, type Balance, type Forecast } from './warehouse'

// A synthetic server-side snapshot. The client selects an item and returns a
// decision for one reviewed version. Neither a quantity nor a price is accepted
// from the client. The original order and its line remain unmodified.
export type ReorderSource = Readonly<{
  ref:OrderRef; order:ApprovedOrder|null; line:LineSelection; offer:CatalogOffer
  balance:Balance; plan:Forecast; stopped:boolean; ordersVerified:boolean
  permission:Readonly<{actorId:string; clientId:string; itemId:string; revision:number; active:boolean; until:string}>
}>
export type DraftDecision = Readonly<{
  kind:'approve-draft'|'acknowledge'|'decline'; requestId:string; reviewKey:string
}>

export function requireReorderAccess(actor:ClientScope,itemId:string,source:ReorderSource,now:number){
  const {permission:p,plan}=source
  check(actor.role==='client' && id(actor.actorId) && id(actor.clientId) && id(itemId) &&
    source.stopped===false && plan.clientId===actor.clientId && plan.itemId===itemId &&
    plan.consentActive===true && id(plan.consentId) && p?.active===true && amount(p.revision,1) &&
    p.actorId===actor.actorId && p.clientId===actor.clientId && p.itemId===itemId &&
    amount(now) && /(?:Z|[+-]\d\d:\d\d)$/.test(p.until) && now<Date.parse(p.until),
  '再注文の担当、許諾、権限の期限と停止状態を確認してください')
}

// The key binds the reviewed terms, including ETA revisions or evidence changes
// even when projected quantities and dates do not change. It is not a credential.
function version(source:ReorderSource){
  const stable=JSON.stringify(source,(_,v)=>{
    if(!v || typeof v!=='object' || Array.isArray(v))return v
    return Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]]))
  })
  return createHash('sha256').update(stable).digest('hex')
}

export function reviewReorder(actor:ClientScope,itemId:string,source:ReorderSource,
  published:ReturnType<typeof forecastReplenishment>,now:number) {
  requireReorderAccess(actor,itemId,source,now)
  const {ref,offer,line:previous,balance,plan}=source
  const order=requireAgreement(source.order,ref,'synthetic')
  check(order.clientId===actor.clientId && order.dealId===balance.stock.deal_id &&
    sameProduct(previous,offer.product) && previous.packingRevision===plan.packingRevision &&
    previous.unit===offer.product.unit && amount(previous.quantity,1) && id(previous.priceRevision),
  '前回の契約、在庫の案件、商品と梱包版を照合してください')
  const {delivery,design}=previous
  check(id(delivery.addressId) && (delivery.kind==='bulk' ||
    (delivery.kind==='store' && id(delivery.planId) && id(delivery.planRevision))) &&
    (design===null || (design.rights==='cleared' && design.clientId===actor.clientId &&
      sameProduct(design,offer.product) && id(design.id) && id(design.revision))),
  '納品先とデザインの利用権を確認してください')
  check(source.ordersVerified===true,'注文済みの入荷予定を確認してください')
  const current=forecastReplenishment(actor,offer,balance,plan)
  check(isDeepStrictEqual(current,published) && current.action==='propose' && current.reorderBy &&
    current.tentative===0 && amount(current.quantity,1),'利用できる最新の補充提案と入荷予定を確認してください')
  const reviewed=reviewTier(offer,actor.clientId,current.quantity,now,'exercise')
  check(reviewed.state==='review' && offer.price && reviewed.tier.grossJpy!==null,'最新の数量別見積と価格の期限を確認してください')
  const start=Date.parse(current.asOf)
  const expiresAt=Math.min(start+86400000,Date.parse(current.reorderBy)+86400000,
    Date.parse(offer.price.expiresAt),Date.parse(source.permission.until))
  check(now>=start && now<expiresAt,'補充の承認期限を過ぎたか、予測日前です。再計算してください')
  const line:LineSelection={sku:current.sku,specRevision:current.specRevision,packingRevision:current.packingRevision,
    unit:offer.product.unit,quantity:current.quantity,priceRevision:offer.price.priceRevision,
    delivery:structuredClone(delivery),design:structuredClone(design)}
  return {reviewKey:version(source),expiresAt,line,quantity:current.quantity,quoteId:reviewed.tier.quoteId,
    grossJpy:reviewed.tier.grossJpy,sourceOrder:structuredClone(ref),itemId,revision:current.revision}
}

export function approvedDraft(actor:ClientScope,itemId:string,source:ReorderSource,
  published:ReturnType<typeof forecastReplenishment>,now:number,decision:DraftDecision) {
  const review=reviewReorder(actor,itemId,source,published,now)
  check(decision?.kind==='approve-draft' && id(decision.requestId) && decision.reviewKey===review.reviewKey,
    '表示中の補充条件に対する顧客の下書き承認が必要です')
  const intent:CheckoutIntent={clientId:actor.clientId,requestId:decision.requestId,dealId:null,lines:[review.line]}
  return {review,draft:{intent,next:'sales-review' as const}}
}
