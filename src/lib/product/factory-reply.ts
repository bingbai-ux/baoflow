import type { DealQuote } from '../types'
import type { ClientScope } from '../contracts/work'
import {reviewTier} from '../contracts/catalog'
import {artworkId} from '../process/artwork'
import {readSupply,supplyState,supplyToday} from '../process/supply-terms'
import {quoteContext,validQuantity} from '../process/offer-format'
import {cupOfferFor,matchesCupPricing,type CupSource,type CupRevision} from './catalog'

// Read-only projection of the reviewed line, not the incoming factory form.
// No supplier, sales price, private drawing or case identifiers go to the buyer.
export type CupReply = Pick<DealQuote,'id'|'deal_id'|'factory_id'|'quantity'|'quantity_unit'|'spec_revision'|
  'price_revision'|'status'|'selling_price_jpy'|'total_billing_jpy'|'total_billing_tax_jpy'> & {
    variant_id:string|null; moq:number|null; factory_response:{line?:Record<string,unknown>}|null
  }
export type SelectedCup = Readonly<{
  dealId:string; clientId:string; productId:string; variantId:string; quantity:number; minimumUnits:number
  quoteId:string; packingRevision:string; factoryId:string; review?:FactoryRecord|null
}>

// An Incoterm alone, punctuation or a placeholder does not identify a
// handover location. Keep the supplied text private and unchanged.
const unresolvedPlaces=new Set([
  '', '未確認','未定','要確認','未確定','未設定','未記入','未入力','不明','確認中','後日','後日連絡','別途',
  '別途連絡','なし','未指定','指定なし','応相談','調整中','na','tbd','tbc','tba','unknown','pending',
  'tobeconfirmed','tobedetermined','tobeannounced','notapplicable',
])
export function namedPlace(value:string) {
  const key=value.normalize('NFKC').replace(/[\s\p{P}\p{S}\p{Cf}]/gu,'').toLowerCase()
    .replace(/^(?:(?:引渡し?場所|受渡し?場所|場所|納品先|location)(?:は)?|fca|exw)+/,'')
    .replace(/(?:仮|です)$/,'')
  if (unresolvedPlaces.has(key))return false
  // A real name is not proved by free text. Mixed placeholders and tentative
  // labels block release even if the prior snapshot included that same string.
  return !/(未確認|未定|要確認|未確定|未設定|未記入|未入力|不明|確認中|後日|別途|未指定|指定なし|応相談|調整中|待確認|待确认|待定|tbd|tbc|tba|unknown|pending|tobeconfirmed|tobedetermined|tobeannounced|notapplicable)/.test(key)
}

type FactoryRecord=Readonly<{id:string;approvedAt:number;content:string}>
function replyTerms(source:CupSource,selected:SelectedCup,r:CupReply,id:string,approvedAt:number) {
  const line=r.factory_response?.line
  const terms=readSupply(line?.supply_terms)
  if(!source.pricing?.original||!terms||!line||!namedPlace(terms.named_place)||
     typeof line.unit_price_usd!=='number'||!Number.isFinite(line.unit_price_usd)||line.unit_price_usd<=0)return null
  return JSON.stringify([id,approvedAt,source.pricing.original,selected.dealId,selected.productId,selected.clientId,
    selected.variantId,selected.quoteId,selected.factoryId,selected.packingRevision,selected.minimumUnits,
    selected.quantity,r.spec_revision,r.price_revision,r.quantity_unit,line.unit_price_usd,
    terms.incoterm,terms.named_place,terms.valid_until])
}
// Captured in the private fixture at initial review, never on a buyer's request.
// This ID refers to one decision. A new decision has to use a fresh ID.
export function captureFactoryTerms(source:CupSource,master:CupRevision|null,selected:SelectedCup,reply:CupReply,nowMs:number):FactoryRecord {
  if(!matchesCupPricing(source,master))throw Error('現行の図面原本と価格決定時の規格を再確認してください。')
  // Allocate an independent public reference. Never use a caller-supplied
  // drawing, factory, case or account identifier as the outward decision ID.
  const id=crypto.randomUUID()
  const content=replyTerms(source,selected,reply,id,nowMs)
  if(!artworkId.test(id)||id===selected.review?.id||!content)throw Error('採用時の工場回答と新しい確認番号が必要です。')
  const review=Object.freeze({id,approvedAt:nowMs,content})
  // Do not issue a decision for a rejected or inconsistent answer. A later
  // edit of a previously invalid line must not turn it into a reviewed one.
  const current=verifyCupOffer(source,master,source.buyer,{...selected,review},reply,nowMs)
  if(current?.state!=='review')throw Error('採用前に工場回答と見積条件を再確認してください。')
  return review
}

// Use with independently reloaded scope, selection and supply records. This
// guards a repeat order against a mismatched past quote or a changed carton.
// Even a matching reply only releases the one reviewed tier in this exercise.
export async function linkedCupOffer(source:CupSource,master:CupRevision|null,scope:ClientScope,
  selected:SelectedCup,reply:CupReply|null,nowMs:number) {
  return verifyCupOffer(source,master,scope,selected,reply,nowMs)
}

function verifyCupOffer(source:CupSource,master:CupRevision|null,scope:ClientScope,
  selected:SelectedCup,reply:CupReply|null,nowMs:number) {
  if(selected.clientId!==scope.clientId)return null
  const offer=cupOfferFor(source,scope,source.product)
  if(!offer)return null
  const hold=(reason:string)=>({state:'quote' as const,reason,
    offer:{product:offer.product,price:null,packing:null},manufacture:false})
  const {product,packing,price}=offer
  const checked=reviewTier(offer,scope.clientId,selected.quantity,nowMs,'exercise')
  const r=reply
  if(!packing||!r||
    ![selected.dealId,selected.productId,selected.variantId,selected.quoteId,selected.factoryId,selected.packingRevision]
      .every(key=>typeof key==='string'&&artworkId.test(key))||
    r.status!=='approved'||r.deal_id!==selected.dealId||r.variant_id!==selected.variantId||r.spec_revision!==product.specRevision||
    r.factory_id!==selected.factoryId||r.factory_id!==source.supply.factoryId||
    selected.packingRevision!==packing.packingRevision||r.id!==selected.quoteId||r.quantity!==selected.quantity||
    r.quantity_unit!==product.unit||!validQuantity(selected.minimumUnits)||r.moq!==selected.minimumUnits||
    selected.quantity<selected.minimumUnits)
    return hold('担当者が規格と見積条件を再確認します。')
  const line=r.factory_response?.line
  // Match the original answer itself, not just the normalized row. A legacy
  // answer without these identifiers is insufficient to prefill a repeat order.
  if(!line||!quoteContext(r,{id:selected.variantId,quantity_unit:product.unit,
      spec_revision:product.specRevision,requested_quantities:[selected.quantity]}).current||
    line.product_id!==selected.productId||line.variant_id!==r.variant_id||line.spec_revision!==r.spec_revision||
    line.quantity_unit!==r.quantity_unit||line.quantity!==r.quantity||line.moq!==r.moq)
    return hold('担当者が回答の原本と採用された見積を再確認します。')
  // Customer prices and factory terms have independent deadlines.
  const terms=readSupply(line.supply_terms)
  if (!terms||!namedPlace(terms.named_place)||!Number.isSafeInteger(nowMs)||Math.abs(nowMs)>8_640_000_000_000_000-9*3600_000||
      supplyState(terms,supplyToday(new Date(nowMs)))!=='valid')
    return hold('担当者が工場の引渡条件と見積期限を再確認します。')
  const {length,width,height}=packing.outerMm
  // Each dimension is bound to its own axis. Never infer the carton from volume.
  if(line.pcs_per_carton!==packing.unitsPerCarton||
    line.carton_w_cm!==width/10||line.carton_d_cm!==length/10||line.carton_h_cm!==height/10||
    line.gross_weight_kg!==packing.grossGrams/1000)
    return hold('担当者が箱の入数・外寸・重さを再確認します。')
  if(!price||!matchesCupPricing(source,master)||checked.state!=='review'||r.price_revision!==price.priceRevision||
     r.id!==checked.tier.quoteId||r.selling_price_jpy!==checked.tier.unitJpy||
     r.total_billing_jpy!==checked.tier.netJpy||r.total_billing_tax_jpy!==checked.tier.grossJpy||
     selected.minimumUnits!==master?.minimumUnits)
    return hold('担当者が図面と素材の原本、採用された価格を再確認します。')
  const record=selected.review
  if(!record||typeof record.content!=='string'||!artworkId.test(record.id)||
      [r.id,r.factory_id,r.deal_id,r.variant_id,selected.productId,scope.actorId,scope.clientId,master?.diagram?.id,
        product.catalogId,product.specRevision,packing.packingRevision,price.priceRevision,
        ...price.tiers.map(t=>t.quoteId),...source.cartons.map(c=>c.factoryId)].includes(record.id)||
      !Number.isSafeInteger(record.approvedAt)||record.approvedAt>nowMs||
      record.content!==replyTerms(source,selected,r,record.id,record.approvedAt))
    return hold('担当者が採用時の工場回答と現在の条件を再確認します。')
  // Do not retain a longer customer expiry across a reload or an old draft.
  const limit=Date.parse(terms.valid_until+'T00:00:00.000+09:00')+86400000
  if(!Number.isFinite(limit)||nowMs>=limit)return hold('工場の見積期限を再確認します。')
  const expiresAt=limit<Date.parse(price.expiresAt)?new Date(limit).toISOString():price.expiresAt
  const tier={...price,tiers:[checked.tier],expiresAt,minimumUnits:selected.minimumUnits,factoryReviewId:record.id}
  return {state:'review' as const,offer:{product,packing,price:tier},manufacture:false}
}

// This projection belongs inside the recipient's locked, independent read.
// Never derive the assigned case or client from the shopping cart.
export async function readAssignedCup(id:string,assigned:Readonly<{scope:ClientScope;dealId:string}>,
  current:Readonly<{source:CupSource;master:CupRevision|null;selected:SelectedCup;reply:CupReply|null;nowMs:number}>) {
  const {selected,source,reply,nowMs}=current
  if(!artworkId.test(id)||id!==selected.review?.id||assigned.dealId!==selected.dealId||
    assigned.scope.clientId!==selected.clientId)return null
  const result=await linkedCupOffer(source,current.master,assigned.scope,selected,reply,nowMs)
  return result?.state==='review'?result.offer:null
}
