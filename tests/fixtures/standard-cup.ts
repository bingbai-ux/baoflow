import type { FactoryPacking, Packing, PriceBook, Product, CatalogOffer } from '../../src/lib/contracts/catalog'
import { tierFromOption } from '../../src/lib/contracts/catalog'
import type { ApprovedOrder } from '../../src/lib/contracts/operations'
import type { ClientScope, LeadRef, StaffScope } from '../../src/lib/contracts/work'

// Synthetic only. Geometry follows the existing Phase 1 paper cup test, NOT a
// manufacturer drawing. The carton, quotes and authorities below are fictitious.
export const exerciseNow = '2027-01-05T00:00:00Z'
export const buyer = {role:'client', actorId:'10000000-0000-4000-8000-000000000001',
  clientId:'10000000-0000-4000-8000-000000000002'} as const satisfies ClientScope
export const sales = {role:'sales', actorId:'10000000-0000-4000-8000-000000000003'} as const satisfies StaffScope
export const lead = {clientId:buyer.clientId,leadId:'10000000-0000-4000-8000-000000000004',
  contactId:'10000000-0000-4000-8000-000000000005', version:1} as const satisfies LeadRef
const key = {sku:'DEMO-CUP-350', specRevision:'10000000-0000-4000-8000-000000000006'}
export const paperCup: Product = {
  ...key, catalogId:'10000000-0000-4000-8000-000000000007', name:'紙カップ 350ml',
  unit:'個', material:'紙', standard:true, basis:{kind:'synthetic',reference:'DEMO-CUP / D1'},
  specification:{schema_version:1,template:'cup',fields:{
    capacity:350,rim:90,base:55,height:110,thickness:0.35,basisWeight:320,
    coating:'片面PE',lid:'90 mm',printing:'単色',foodContact:'あり',packing:'100個箱入り',
  },extra:[],drawing:{number:'DEMO-CUP',version:'D1',position:'本体正面'}},
}
export const carton: Packing = {
  ...key, packingRevision:'10000000-0000-4000-8000-000000000008', unit:'個',
  unitsPerCarton:100,outerMm:{length:230,width:230,height:330},grossGrams:1380,
  basis:{kind:'synthetic',reference:'DEMO-BOX / B1'},
}
export const factoryPacking: FactoryPacking = {factoryId:'10000000-0000-4000-8000-000000000009',packing:carton}
const priceRevision='10000000-0000-4000-8000-000000000010'
export const priceBook: PriceBook = {
  ...key, packingRevision:carton.packingRevision,clientId:buyer.clientId,unit:'個',currency:'JPY',
  priceRevision,expiresAt:'2027-01-31T14:59:59Z',
  basis:{kind:'synthetic',reference:'DEMO-PRICE / P1'},
  tiers:[
    [100,25.33,2533,2787],
    [5000,24,120000,132000],
    [10000,21.5,215000,236500],
    [30000,18.9,567000,623700],
    [50000,17.5,875000,962500],
  ].map(([quantity,unit_jpy,net_jpy,tax_jpy],n) => tierFromOption({
    spec_revision:key.specRevision,price_revision:priceRevision,quantity_unit:'個',
    quote_id:'10000000-0000-4000-8000-00000000002'+n,quantity,unit_jpy,net_jpy,tax_jpy,
  })),
}
export const cupOffer: CatalogOffer = {product:paperCup,packing:carton,price:priceBook}
export const order100: ApprovedOrder = {
  source:'synthetic',status:'agreed',currency:'JPY',clientId:buyer.clientId,
  dealId:'10000000-0000-4000-8000-000000000011',offerId:'10000000-0000-4000-8000-000000000012',round:1,
  agreementId:'10000000-0000-4000-8000-000000000013',seq:1,
  invoice:{subtotal_jpy:2533,tax_rate:10,tax_jpy:254,total_jpy:2787,payment_conditions:{
    mode:'half_prepaid',balance_due:'after_delivery',upfront_jpy:'1394',shipment_required_jpy:'1394',
  }},
}
