import assert from 'node:assert/strict'
import type {ReorderRecords} from '../../src/lib/commerce/confirmed-line'
import {readConfirmedReorderPair,type ConfirmedReorderSources} from '../../src/lib/commerce/confirmed-reorders'
import type {IssuedReceipt} from '../../src/lib/commerce/history'
import {portalBuyerSql,portalOrderSql} from '../../src/lib/commerce/portal-originals'
import {buyer,carton,order100,paperCup,priceBook} from './standard-cup'

const {clientId,dealId,offerId,agreementId,seq,round,invoice}=order100
const expected={clientId,dealId,offerId,agreementId,seq,round}
const id=(n:number)=>'10000000-0000-4000-8000-000000000'+n
const revision=id(212),purchaseId=id(214),factoryId=id(213),variantId=id(211)
const tier=priceBook.tiers[0]
const option={quote_id:tier.quoteId,unit_jpy:tier.unitJpy,quantity:tier.quantity,net_jpy:tier.netJpy,
  tax_jpy:tier.grossJpy,quantity_unit:'個',spec_revision:tier.specRevision,price_revision:tier.priceRevision}
export function saved(){
  const origin={deal_id:dealId},product_id=paperCup.catalogId
  const quote={...origin,id:tier.quoteId,status:'approved',variant_id:variantId,factory_id:factoryId,
    spec_revision:paperCup.specRevision,price_revision:priceBook.priceRevision,quantity:100,quantity_unit:'個',
    selling_price_jpy:tier.unitJpy,total_billing_jpy:invoice.subtotal_jpy,total_billing_tax_jpy:invoice.total_jpy}
  const agreement={...origin,id:agreementId,seq,status:'agreed',expires_at:'2027-02-01T00:00:00Z',
    snapshot:{...invoice,revision,lines:[{quote_id:tier.quoteId,quantity:100,quantity_unit:'個',unit_jpy:tier.unitJpy,
      net_jpy:tier.netJpy,price_revision:priceBook.priceRevision}],notes:'staff-only'}}
  const offer={...origin,id:offerId,round,status:'approved',choices:[tier.quoteId],expires_at:priceBook.expiresAt,
    snapshot:{revision,round,tax_rate:invoice.tax_rate,
      items:[{product_id,options:[{...option,quote_id:id(215)},option]}]}}
  return structuredClone({
    deal:{id:dealId,client_id:clientId,simple_status:'delivered',archived_at:null as string|null},
    agreement,offer,quote,variant:{id:variantId,product_id,spec_revision:paperCup.specRevision,quantity_unit:'個'},
    purchase:{...origin,id:purchaseId,status:'ordered',factory_id:factoryId,source_quote_id:tier.quoteId,
      quantity:100,snapshot:{agreement_revision:revision,variant_id:variantId,spec_revision:paperCup.specRevision,
        quantity:100,quantity_unit:'個'}},
  } satisfies ReorderRecords)
}

export const originalLine={expected,id,revision,purchaseId,factoryId,variantId,tier,option}

const specification={...paperCup.specification,fields:{...paperCup.specification.fields,packing:'20個箱入り'}}
function packed(rows:ReturnType<typeof saved>){
  const {variant,quote,purchase}=rows
  return structuredClone({...rows,variant:{...variant,specification},
    quote:{...quote,factory_response:{line:{product_id:variant.product_id,variant_id:variant.id,
      spec_revision:paperCup.specRevision,quantity:100,quantity_unit:'個',pcs_per_carton:20,
      carton_w_cm:23,carton_d_cm:27.5,carton_h_cm:33,gross_weight_kg:1.38}}},
    purchase:{...purchase,snapshot:{...purchase.snapshot,material:'紙',specification:structuredClone(specification),
      pcs_per_carton:20,carton_width_cm:23,carton_depth_cm:27.5,carton_height_cm:33,gross_weight_kg:1.38}}})
}

// Synthetic orders only. No login, traffic, database or real sales attribution.
export function confirmedReorderExample(projects?:Readonly<{first:string;repeat:string}>){
  const origin=packed(saved()),next=packed(saved())
  const first={clientId,dealId:projects===undefined?dealId:projects.first,agreementId,seq}
  const second={clientId,dealId:projects===undefined?id(231):projects.repeat,agreementId:id(232),seq:1}
  for(const [rows,ref] of [[origin,first],[next,second]] as const){
    rows.deal.id=ref.dealId
    for(const field of ['agreement','offer','quote','purchase'] as const)rows[field].deal_id=ref.dealId
  }
  next.agreement.id=second.agreementId
  next.offer.id=id(233)
  next.purchase.id=id(234)
  next.offer.snapshot.revision=next.agreement.snapshot.revision=next.purchase.snapshot.agreement_revision=id(235)
  next.offer.choices[0]=next.offer.snapshot.items[0].options[1].quote_id=next.agreement.snapshot.lines[0].quote_id=
    next.purchase.source_quote_id=next.quote.id=id(236)
  next.offer.snapshot.items[0].product_id=next.variant.product_id=next.quote.factory_response.line.product_id=id(237)
  next.offer.snapshot.items[0].options[0].quote_id=id(241)
  next.variant.id=next.quote.variant_id=next.purchase.snapshot.variant_id=next.quote.factory_response.line.variant_id=id(242)
  next.agreement.snapshot.lines[0].price_revision=next.offer.snapshot.items[0].options[1].price_revision=
    next.quote.price_revision=id(243)
  const product={...paperCup,specification:structuredClone(specification),basis:{kind:'approved' as const,reference:'in-memory historical product'}}
  const packingRevision=id(264)
  const factory={factoryId,packing:{...carton,packingRevision,unitsPerCarton:20,
    outerMm:{length:275,width:230,height:330},basis:{kind:'approved' as const,reference:'in-memory historical carton'}}}
  // These synthetic archived approvals stay fixed even when the buyer-side
  // packet, agreement, offer and purchase are replaced together.
  const price={...priceBook,packingRevision,basis:{kind:'approved' as const,reference:'in-memory historical price'}}
  const initial={ref:{...first,offerId,round},product,factory,price:structuredClone(price),status:'approved' as const,revision:id(261),
    subject:{orderId:purchaseId,agreementId,agreementRevision:revision,variantId,specRevision:paperCup.specRevision,quoteId:tier.quoteId}}
  const repeat={ref:{...second,offerId:id(233),round:1},product:{...structuredClone(product),catalogId:id(237)},factory:structuredClone(factory),
    price:{...price,priceRevision:id(243),tiers:[{...tier,quoteId:id(236),priceRevision:id(243)}]},
    status:'approved' as const,revision:id(262),subject:{orderId:id(234),agreementId:id(232),agreementRevision:id(235),
      variantId:id(242),specRevision:paperCup.specRevision,quoteId:id(236)}}
  // Explicit channel attestation and the current receipt are independent.
  const recorded={buyer:{...buyer,actorId:String(buyer.actorId)},channel:'self' as const,from:{...first},ref:{...second},
    requestId:id(263),proof:'b'.repeat(64)}
  const issued:{count:number;rows:IssuedReceipt[]}={count:1,rows:[{actorId:buyer.actorId,clientId,sourceId:first.dealId,
    dealId:second.dealId,status:'accepted',requestId:id(263),proof:'b'.repeat(64)}]}
  const receipt=new AbortController(),self=new AbortController(),earlier=new AbortController(),later=new AbortController()
  const control={approvedBy:String(buyer.actorId),assigned:true,withdraw:false}
  const source:ConfirmedReorderSources={
    async ownerDb(owner,run,validate){
      assert.deepEqual(owner,buyer)
      let active:typeof origin|undefined
      const result=await run({async query<T>(query:string,args?:unknown[]){
        assert.deepEqual(args?.slice(1),[clientId,buyer.actorId])
        const rows=args?.[0]===first.dealId?origin:next
        assert.equal(args?.[0],rows.deal.id)
        if(query===portalBuyerSql){
          active=rows
          return {rows:[{actorId:control.approvedBy,clientId,sourceId:rows.deal.id,agreementId:rows.agreement.id,
            agreementRevision:rows.agreement.snapshot.revision} as T]}
        }
        assert.equal(query,portalOrderSql)
        assert.equal(active,rows)
        return {rows:[{records:structuredClone(rows)} as T]}
      }})
      if(active===origin&&control.withdraw)later.abort()
      validate()
      return result
    },
    selfOrder:async()=>control.assigned?{record:recorded,invalidated:self.signal}:null,
    async readIssued(scope,sourceId,dealId){
      assert.deepEqual([scope,sourceId,dealId],[buyer,first.dealId,second.dealId])
      return {record:issued,invalidated:receipt.signal}
    },
    agreedLine:async(_,__,ref)=>ref.dealId===first.dealId?{record:initial,invalidated:earlier.signal}:
      {record:repeat,invalidated:later.signal},
  }
  const read=()=>readConfirmedReorderPair(buyer,second,source)
  return {buyer,first,second,origin,next,initial,repeat,recorded,issued,receipt,source,control,self,earlier,later,read}
}
