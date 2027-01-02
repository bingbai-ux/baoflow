// Disposable, in-memory documents for a single initial-quote exercise.
// This fixture is not a supplier, a purchase grant, a price or an order.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { Proof } from '../../src/lib/process/artwork'
import { quoteArtwork } from '../../src/lib/product/artwork'
import { checkAdoptedMaster, productTimestamp, reviewContent } from '../../src/lib/product/catalog'
import type { InitialCupSource } from '../../src/lib/product/initial-proof'
import { centred } from '../../src/lib/product/placement'
import { adoptedCup } from './product-adoption'
import { cupReplyExample } from './product-reply'
import { sales } from './standard-cup'

type Selection=Parameters<InitialCupSource['selected']>[0]
type Issued=NonNullable<Awaited<ReturnType<InitialCupSource['selected']>>>[number]

export async function initialCupFixture(input:Selection){
  const selection=structuredClone(input)
  const {buyer,lastActivityAt}=selection
  assert.equal(buyer.role,'client')
  assert.ok(Number.isFinite(productTimestamp(lastActivityAt)))
  const {decision,original,store,studio,drawing,period}=await adoptedCup()
  const {product,carton:factory,minimumUnits}=original
  const {packing,factoryId}=factory
  const materialRevision=studio.detail.material.revision,packingRevision=packing.packingRevision
  const master={product,detail:studio.detail,carton:{...factory,materialRevision},minimumUnits,diagram:drawing}
  const content=reviewContent(master,checkAdoptedMaster(master))
  assert.ok(content)
  const draft={...quoteArtwork.revise(buyer,product,'green'),declared:true}
  const records=(['rights','material','drawing','packing','food'] as const).map(item=>({
    item,content,state:'verified' as const,recordId:randomUUID(),reviewerId:randomUUID(),materialRevision,packingRevision,
    factoryId,specRevision:product.specRevision,clientId:buyer.clientId,
    designId:draft.ref.id,designRevision:draft.ref.revision}))
  const issuedAt=Date.now(),at=(offset:number)=>new Date(issuedAt+offset).toISOString()
  const validFrom=at(0),validUntil=at(4*3600000)
  const issuerId=randomUUID(),inspectionEdition=randomUUID(),proofId=randomUUID(),proofVersion='V2'
  const proof={id:proofId,version:proofVersion,digest:'b'.repeat(64)}
  const history:Proof['history']=[
    {...proof,at:at(-3),decisions:[
      {party:'factory',verdict:'approve',at:at(-2),basis:'合成の工場回答'},
      {party:'client',verdict:'approve',at:at(-1),basis:'合成の顧客回答'}]},
    {id:randomUUID(),version:'V1',digest:'a'.repeat(64),at:at(-5),
      decisions:[{party:'client',verdict:'return',at:at(-4),basis:'合成の差戻し理由'}]},
  ]
  const issued:Issued={...selection,issuerId,inspectionEdition,scope:'packaging-print',state:'approved',
    drawing,proof,records,issuedAt:validFrom,validUntil,
    artwork:{draft,placement:centred,originalWidth:300,originalHeight:100,digest:'c'.repeat(64)},
    line:{material:product.material,processing:'マット加工',print_method:'オフセット',print_color_count:'1色'},
    use:{adoption:{decision,shapeRevision:studio.shapeRevision},purpose:'商品包装に印刷',
      surface:{id:randomUUID(),version:'面1',sha256:'d'.repeat(64)},rights:records[0],
      validFrom:period.validFrom,validUntil:period.expiresAt}}
  const retained=structuredClone(issued)
  const controller=new AbortController(),invalidated=controller.signal
  const source:InitialCupSource={
    catalog:{read:async id=>structuredClone(await store.read(id))},
    selected:async key=>!invalidated.aborted&&same(key,selection)?[structuredClone(retained)]:null,
    current:async(key,issuer)=>!invalidated.aborted&&same(key,selection)&&issuer===issuerId?
      [{...structuredClone({issued,history}),invalidated}]:null,
  }
  const {clientId,sku,specRevision,id,revision}=draft.ref
  const design={clientId,sku,specRevision,id,revision}
  return {source,...structuredClone({product,factory,packing,design}),issuerId,inspectionEdition,decisionId:decision.id,
    proofId,proofVersion,materialRevision,packingRevision,validFrom,validUntil,invalidated,withdraw:()=>controller.abort()}
}

// Optional isolated quotation exercise. Staff assignment, supplier reply
// and appointment are synthetic. Keep the customer workspace read separate.
export async function initialCupQuotationFixture(input:Selection,
  publication:Readonly<{quoteId:string;priceRevision:string;factoryReviewId?:string}>){
  const {quoteId,priceRevision,factoryReviewId}=structuredClone(publication)
  const selection=structuredClone(input)
  const base=await initialCupFixture(selection)
  const [issued]=(await base.source.selected(selection))!
  const {dealId,buyer:{clientId:companyId}}=selection
  const {productId,variantId,reply,line,selected}=structuredClone(cupReplyExample)
  const {factoryId}=selected
  const {specRevision,specification}=base.product
  const key={dealId,companyId,factoryId,quoteId,priceRevision,quantity:line.quantity,
    productId,variantId,specRevision}
  const {decision}=issued.use.adoption
  const authority={id:randomUUID(),revision:1,actorId:decision.actorId,factoryId,originalId:decision.originalId,
    scope:'cup-catalog-adoption' as const,status:'approved' as const,
    validFrom:'2026-01-01T00:00:00Z',validUntil:'2099-12-31T00:00:00Z'}
  const invitationId=randomUUID(),confirmationId=randomUUID(),confirmationRevision=randomUUID()
  const supply={incoterm:'FCA' as const,named_place:'合成出荷口',valid_until:'2099-12-31'}
  // Separate copies retained at selection, before the live sales answer exists.
  const chosen={salesId:sales.actorId,confirmationId,confirmationRevision,invitationId}
  const marks={cup:{decision:'approved',revision:5,through:'2099-12-31',capacity:1200,unit:'個'},
    all:{decision:'cleared',revision:4}}
  const certificate={status:'verified' as const,revision:1,issuedOn:'2026-01-01',validThrough:'2099-12-31'}
  const audit={id:randomUUID(),revision:1,sha256:'a'.repeat(64)}
  const quality={target:{key,unit:'個' as const,invitationId,confirmationId,confirmationRevision,
      factoryReview:5,siteReview:4},
    audit:{...certificate,...audit,fit:'confirmed' as const},
    equipment:{...certificate,audit,equipmentId:randomUUID(),id:randomUUID(),sha256:'b'.repeat(64)},
    correction:'none' as const}
  let assessment=new AbortController()
  function replaceEquipment(record:typeof quality.equipment){
    assessment.abort()
    quality.equipment=structuredClone(record)
    assessment=new AbortController()
  }
  const pin=structuredClone({key,...chosen,authority,unitPriceUsd:line.unit_price_usd,supply,factoryReviewId,
    ...(factoryReviewId?{quality}:{})})
  const link=structuredClone({key,reply:chosen,factoryReviewId,decisionId:decision.id,originalId:decision.originalId,
    packingRevision:base.packingRevision})
  const appointment=new AbortController()
  const user={id:sales.actorId,role:'sales'},quantities=[line.quantity]
  const deal={id:dealId,sales_user_id:String(user.id),client_id:companyId,archived_at:null}
  const answer={...line,supply_terms:supply}
  const quote={...reply,id:quoteId,price_revision:priceRevision,deal_id:dealId,status:'drafting',
    source_type:'rfq_response',invitation:invitationId,factory_unit_price_usd:line.unit_price_usd,
    factory_response:{invitation_id:invitationId,line:answer},line:answer}
  const variant={id:variantId,product_id:productId,spec_revision:specRevision,quantity_unit:'個',
    requested_quantities:quantities,specification}
  const confirmation={latestId:confirmationId,revision:confirmationRevision,current:true,stale:false,
    items:[{variant_id:variantId,spec_revision:specRevision,quantity_unit:'個',quantities,specification,diagram:issued.drawing}]}
  const rows={profiles:user,deals:deal,deal_quotes:quote,deal_product_variants:variant}
  const staff={auth:{getUser:async()=>({data:{user}})},
    from:(table:keyof typeof rows)=>({select(){return this},eq(){return this},count:1,data:[rows[table]]}),
    rpc(name:string){
      if(name==='phase1_factory_choices')return {select(){return this},eq(){return this},count:1,data:[{id:factoryId,marks}]}
      assert.equal(name,'phase1_confirmation_state')
      return {data:confirmation}
    }} as unknown as NonNullable<InitialCupSource['quotation']>['sales']
  const source:InitialCupSource={
    catalog:base.source.catalog,
    selected:async key=>(await base.source.selected(key))?.map(row=>({...row,quotation:structuredClone(pin)}))??null,
    current:async(key,id)=>(await base.source.current(key,id))?.map(row=>({...row,
      issued:{...row.issued,quotation:structuredClone(pin)}}))??null,
    quotation:{sales:staff,forQuote:async key=>same(key,link.key)?[structuredClone(link)]:null,
      quality:async subject=>subject.actorId===user.id&&same(subject.target,quality.target)?
        {records:[structuredClone(quality)],invalidated:assessment.signal}:null,
      authority:async key=>same(key,selection)?[{record:structuredClone(authority),invalidated:appointment.signal}]:null},
  }
  return {...base,source,quote,deal,confirmation,link,authority,appointment,quality,marks,replaceEquipment}
}
