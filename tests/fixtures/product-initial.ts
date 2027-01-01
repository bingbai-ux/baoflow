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
