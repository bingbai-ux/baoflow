// Isolated #9 cup journey only. These are *synthetic* assignment, adoption, price,
// delivery and design permissions. A previous sale or a proof approval
// does not grant any of them in a real account.
import {confirmedReorderLine} from '../src/lib/commerce/confirmed-line.ts'
import {proofState} from '../src/lib/process/artwork.ts'
import {paperCup} from './fixtures/standard-cup.ts'

/** @typedef {import('../src/lib/commerce/portal-pricing.ts').PortalPricingRecords} Records */

// The assigned sales read and the subsequent locked read must compare the
// same projections. No column name or table alias comes from the socket.
export const purchaseFields=Object.freeze({
  d:'id,client_id,simple_status,archived_at',
  a:'id,deal_id,seq,status,expires_at,snapshot',
  o:'id,deal_id,status,round,snapshot,choices,expires_at',
  q:'id,deal_id,status,variant_id,factory_id,spec_revision,price_revision,quantity,quantity_unit,selling_price_jpy,total_billing_jpy,total_billing_tax_jpy,factory_response',
  v:'id,product_id,spec_revision,quantity_unit,specification',
  f:'id,deal_id,status,factory_id,quantity,source_quote_id,snapshot',
})
export const purchaseRecords=({d,a,o,q,v,f})=>({deal:d,agreement:a,offer:o,quote:q,variant:v,purchase:f})
export const purchaseReference=({d,a,o})=>({clientId:d.client_id,dealId:d.id,agreementId:a.id,
  seq:a.seq,offerId:o.id,round:o.round})

export function fixedPurchaseTerms(ctx,buyer,assignment,first){
  const {d,a,o,q,v,f,proof}=first
  const ref=purchaseReference(first)
  const {complete,latest}=proofState(proof)
  const {orderId,proofId,company:clientId,quoteId,agreementId}=ctx
  const original=confirmedReorderLine(buyer,ref,'record',purchaseRecords(first))
  const {tier,revision:agreementRevision,variantId,productId,offeredUntil,agreementUntil}=original
  const {spec_revision:specRevision,price_revision:priceRevision}=q
  const now=Date.now()
  if(ctx.approved!==true || ctx.original || buyer.actorId!==assignment.actorId || clientId!==assignment.clientId ||
    d.id!==assignment.sourceId || d.id!==ctx.dealId || assignment.dealId===d.id || a.id!==agreementId ||
    o.id!==ctx.offerId || q.id!==quoteId || f.id!==orderId || v.id!==variantId ||
    proof.role!=='staff' || !complete || latest.id!==proofId || latest.version!=='V2' ||
    tier.quantity!==100 || tier.grossJpy!==2787 || original.order.invoice.tax_rate!==10 ||
    !(now<Date.parse(agreementUntil) && now<Date.parse(offeredUntil)))
    throw Error('HQ authenticated reorder: assignment and signed cup')

  const subject={assignment,orderId,agreementId,agreementRevision,variantId,specRevision,quoteId}
  const period={validFrom:new Date(now).toISOString(),validUntil:agreementUntil}
  /** @type {Records['destination']} */
  const destination={subject,...period,revision:'exercise-destination-1',purpose:'reorder',status:'approved'}
  const key={sku:'DEMO-CUP-350-20',specRevision}
  const addressId='exercise-bulk-destination'
  /** @type {import('../src/lib/contracts/catalog.ts').Product} */
  const product={...paperCup,...key,catalogId:productId,basis:{kind:'approved',reference:a.id},
    specification:{...paperCup.specification,fields:{...paperCup.specification.fields,packing:'20個箱入り'},
      drawing:{number:'CUP-350',version:'D1',position:'本体正面'}}}
  /** @type {import('../src/lib/contracts/catalog.ts').Packing} */
  const packing={...key,packingRevision:orderId,unitsPerCarton:20,unit:'個',grossGrams:10000,
    outerMm:{length:300,width:300,height:300},basis:{kind:'approved',reference:orderId}}
  /** @type {Omit<import('../src/lib/contracts/catalog.ts').PriceBook,'tiers'>} */
  const book={...key,clientId,priceRevision,packingRevision:orderId,unit:'個',currency:'JPY',
    expiresAt:offeredUntil,basis:{kind:'approved',reference:o.id}}
  // Pin adoption to the selected historical tier. The independent current
  // exercise book authorises exactly 100, never the other sample quantities.
  /** @type {Records['adoption']} */
  const adoption={subject,...period,revision:'exercise-adopt-1',status:'approved',ref,product,
    factory:{factoryId:f.factory_id,packing},diagram:f.snapshot.diagram,proofId,proofDigest:latest.digest,
    price:{...book,tiers:[tier]},addressId,deliveryPriceRevision:priceRevision,direct:0,deliveryTaxPercent:10}
  /** @type {Records['pricing']} */
  const pricing={subject,...period,revision:'exercise-price-1',status:'approved',
    price:{...book,tiers:[{specRevision,priceRevision,quoteId,unit:'個',quantity:100,unitJpy:25.33,netJpy:2533,grossJpy:2787}]},
    addressId,deliveryPriceRevision:priceRevision,direct:0,deliveryTaxPercent:10}
  /** @type {import('../src/lib/contracts/catalog.ts').DesignRef} */
  const design={...key,clientId,id:proofId,revision:'D1',rights:'cleared'}
  /** @type {Records['reuse']} */
  const reuse={subject,...period,revision:'exercise-reuse-1',purpose:'reorder',status:'approved',
    design,diagram:proof.diagram,proofVersion:'V2',proofDigest:latest.digest}
  // Freeze once before any checkout request. Reload separate copies so an
  // in-flight replacement cannot re-authorise itself on the next read.
  /** @template T @param {T} record */
  const fixed=record=>{
    const frozen=JSON.stringify(record)
    return ()=>({complete:true,rows:[JSON.parse(frozen)]})
  }
  return {destination:fixed(destination),adoption:fixed(adoption),pricing:fixed(pricing),reuse:fixed(reuse),
    expected:{...key,priceRevision,packingRevision:orderId,
    unit:'個',quantity:100,design,delivery:{kind:'bulk',addressId}}}
}
