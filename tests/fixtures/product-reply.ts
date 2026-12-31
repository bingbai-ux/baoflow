import {buyer,carton,paperCup,priceBook,exerciseNow,factoryPacking} from './standard-cup'
import {captureCupPricing,sampleD1,type CupSource} from '../../src/lib/product/catalog'
import {captureFactoryTerms,type CupReply} from '../../src/lib/product/factory-reply'

// Captured once, outside all later reads. Both independent originals are synthetic.
const diagram={id:'20000000-0000-4000-8000-000000000536',version:'D1',sha256:'b'.repeat(64)}
const master={product:paperCup,detail:sampleD1,minimumUnits:100,diagram,
  carton:{...factoryPacking,materialRevision:sampleD1.material.revision}}
const source:CupSource={buyer,product:paperCup,material:sampleD1.material,price:priceBook,
  pricing:captureCupPricing(structuredClone(master),priceBook),
  supply:{factoryId:factoryPacking.factoryId,packingRevision:carton.packingRevision},
  cartons:[{...factoryPacking,materialRevision:sampleD1.material.revision}]}
const now=Date.parse(exerciseNow)
const dealId='20000000-0000-4000-8000-000000000543',variantId='20000000-0000-4000-8000-000000000544'
const productId='20000000-0000-4000-8000-000000000546'
const choice={...source.supply,dealId,productId,variantId,clientId:buyer.clientId,minimumUnits:100,quantity:100,
  quoteId:priceBook.tiers[0].quoteId!}
const line={product_id:productId,variant_id:variantId,quantity_unit:'個',quantity:100,spec_revision:paperCup.specRevision,
  moq:100,pcs_per_carton:100,carton_w_cm:23,carton_h_cm:33,carton_d_cm:23,gross_weight_kg:1.38,
  unit_price_usd:0.1,supply_terms:{incoterm:'FCA',named_place:'合成出荷口',valid_until:'2027-01-05'}}
const reply:CupReply={status:'approved',id:choice.quoteId,deal_id:dealId,factory_id:choice.factoryId,
  variant_id:variantId,spec_revision:paperCup.specRevision,price_revision:priceBook.priceRevision,
  moq:100,quantity:100,quantity_unit:'個',selling_price_jpy:25.33,total_billing_jpy:2533,total_billing_tax_jpy:2787,
  factory_response:{line}}

const reviewId='20000000-0000-4000-8000-000000000538'
const selected={...choice,review:captureFactoryTerms(reviewId,source,master,choice,reply)}
export const cupReplyExample={source,master,now,dealId,variantId,productId,selected,line,reply}
