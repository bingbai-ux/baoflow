import assert from 'node:assert/strict'
import {test} from 'node:test'
import {buyer,priceBook} from './fixtures/standard-cup'
import {captureFactoryTerms,linkedCupOffer,readAssignedCup} from '../src/lib/product/factory-reply'
import {captureCupPricing} from '../src/lib/product/catalog'
import {reviewTier} from '../src/lib/contracts/catalog'

import {cupReplyExample} from './fixtures/product-reply'

const {source,master,now,dealId,variantId,productId,selected,line,reply}=cupReplyExample

test('only the quantity with matching supply terms reaches the buyer, without factory or input cost',async()=>{
  const current=await linkedCupOffer(source,master,buyer,selected,reply,now)
  assert.equal(current?.state,'review')
  assert.equal(current.manufacture,false)
  assert.equal(current.offer.price.tiers.length,1)
  assert.equal(reviewTier(current.offer,buyer.clientId,100,now,'exercise').state,'review')
  assert.equal(reviewTier(current.offer,buyer.clientId,5000,now,'exercise').state,'quote')
  assert.equal(reviewTier(current.offer,buyer.clientId,100,now,'approved').state,'quote')
  for(const term of [selected.factoryId,'unit_price_usd','factory_response','合成出荷口',variantId,dealId])
    assert.ok(!JSON.stringify(current).includes(term))
  for(const scope of [{...buyer,actorId:variantId},{...buyer,clientId:dealId}])
    assert.equal(await linkedCupOffer(source,master,scope,selected,reply,now),null)
})

test('the 20-unit supplier carton cannot use an unchanged customer price for a 100-unit carton',async()=>{
  const rows=[{pcs_per_carton:20},{pcs_per_carton:'100'},{carton_w_cm:33,carton_h_cm:23},
    {carton_d_cm:22.9},{gross_weight_kg:undefined},{gross_weight_kg:1.3799}]
  for(const patch of rows){
    const result=await linkedCupOffer(source,master,buyer,selected,{...reply,factory_response:{line:{...line,...patch}}},now)
    assert.equal(result?.state,'quote')
    assert.equal(result.offer.packing,null)
    assert.equal(result.offer.price,null)
    assert.match(result.reason,/入数/)
  }
  for(const r of [null,{...reply,factory_response:null},...[
    {status:'rejected' as const},{deal_id:variantId},{id:variantId},{factory_id:dealId},{variant_id:dealId},{moq:500},{quantity:200},
    {quantity_unit:'巻' as const},{spec_revision:dealId},{price_revision:variantId},{total_billing_tax_jpy:2786},
  ].map(edit=>({...reply,...edit}))]){
    const result=await linkedCupOffer(source,master,buyer,selected,r,now)
    assert.equal(result?.state,'quote')
    assert.equal(result.offer.price,null)
  }
  assert.equal((await linkedCupOffer(source,master,buyer,selected,reply,Date.parse(priceBook.expiresAt)))?.state,'quote')
})

test('a matching row cannot hide a different quantity, SKU, revision or unit in the original supplier answer',async()=>{
  for(const change of [{product_id:variantId},{variant_id:productId},{quantity_unit:'枚'},
    {quantity:5000},{spec_revision:dealId},{moq:5000},{quantity_unit:null},{quantity:undefined}]){
    const response={...reply,factory_response:{line:{...line,...change}}}
    const result=await linkedCupOffer(source,master,buyer,selected,response,now)
    assert.equal(result?.state,'quote')
    assert.equal(result.offer.price,null)
    assert.equal(result.offer.packing,null)
    assert.match(result.reason,/回答の原本/)
  }
})

test('factory offer expires at midnight in Japan even if the buyer price still applies',async()=>{
  const end=Date.parse('2027-01-05T14:59:59.999Z')
  assert.equal((await linkedCupOffer(source,master,buyer,selected,reply,end))?.state,'review')
  for(const [value,at] of [[line.supply_terms,end+1],[null,now],[undefined,now],
    [{...line.supply_terms,valid_until:'2027-02-30'},now],[{...line.supply_terms,named_place:''},now],
    [line.supply_terms,-1e20]] as const) {
    const locked=await linkedCupOffer(source,master,buyer,selected,
      {...reply,factory_response:{line:{...line,supply_terms:value}}},at)
    assert.equal(locked?.state,'quote')
    assert.match(locked.reason,/引渡条件/)
    assert.deepEqual([locked.offer.price,locked.offer.packing,locked.manufacture],[null,null,false])
    assert.ok(!JSON.stringify(locked).includes('合成出荷口'))
  }
})

test('unresolved handover locations always need a new quote, including full-width and punctuated placeholders',async()=>{
  const prepare=(named_place:string)=>linkedCupOffer(source,master,buyer,selected,
    {...reply,factory_response:{line:{...line,supply_terms:{...line.supply_terms,named_place}}}},now)
  for(const place of ['未確認',' 未定 ','要確認','未確定','確認中','未 確 認','後日連絡','未定（仮）','未記入',
    'ＴＢＤ','（Ｎ／Ａ）','---','？','未\u200b定','Unknown','To be confirmed','Pending','FCA','ＥＸＷ　Ｎ／Ａ','引渡し場所：未定','未確認です','TBA',
    '未定（要確認）','引渡場所は未定','Location: EXW TBD','予定場所は確認中','待确认','横浜港（調整中）']){
    const result=await prepare(place)
    assert.equal(result?.state,'quote',place)
    assert.deepEqual([result.offer.price,result.offer.packing,result.manufacture],[null,null,false])
    assert.match(result.reason,/引渡条件/)
  }
  assert.equal((await prepare('青葉倉庫 第2出荷口'))?.state,'quote')
  const reviewed={...reply,factory_response:{line:{...line,supply_terms:{...line.supply_terms,named_place:'青葉倉庫 第2出荷口'}}}}
  const next={...selected,review:captureFactoryTerms(source,master,selected,reviewed,now)}
  const named=await linkedCupOffer(source,master,buyer,next,reviewed,now)
  assert.equal(named?.state,'review')
  assert.equal(named.manufacture,false)
  assert.ok(!JSON.stringify(named).includes('青葉倉庫'))
})

test('a reviewed factory offer expires at the earlier deadline and cannot outlive its private basis',async()=>{
  const first=await linkedCupOffer(source,master,buyer,selected,reply,now)
  assert.equal(first?.state,'review')
  assert.equal(first.offer.price.factoryReviewId,selected.review.id)
  assert.equal(first.offer.price.minimumUnits,100)
  const cut=Date.parse('2027-01-05T15:00:00.000Z')
  assert.equal(Date.parse(first.offer.price.expiresAt),cut)
  assert.equal(reviewTier(first.offer,buyer.clientId,100,cut-1,'exercise').state,'review')
  assert.equal(reviewTier(first.offer,buyer.clientId,100,cut,'exercise').state,'quote')
  assert.ok(!JSON.stringify(first).includes(cupReplyExample.master.diagram.sha256))
  for(const next of [{...selected,review:null},{...selected,review:{...selected.review,id:selected.factoryId}},
    {...selected,review:{...selected.review,content:''}}]){
    assert.equal((await linkedCupOffer(source,master,buyer,next,reply,now))?.state,'quote')
  }
  const pricing=source.pricing!
  const combined=structuredClone(cupReplyExample)
  combined.master.diagram.sha256='c'.repeat(64)
  assert.equal((await linkedCupOffer(combined.source,combined.master,buyer,selected,reply,now))?.state,'quote')
  const replace=(changes:Partial<typeof pricing.master>)=>({...pricing,master:{...pricing.master,...changes}})
  for(const current of [{...source,pricing:null},{...source,pricing:replace({diagram:null})},
    {...source,pricing:replace({diagram:{...cupReplyExample.master.diagram,sha256:'f'.repeat(64)}})},
    {...source,material:{...source.material,basis:{...source.material.basis,reference:'別の素材確認書'}}},
    {...source,pricing:replace({minimumUnits:101})},
    {...source,cartons:[{...source.cartons[0],packing:{...source.cartons[0].packing,grossGrams:1400}}]}]){
    const result=await linkedCupOffer(current,master,buyer,selected,reply,now)
    assert.equal(result?.state,'quote')
    assert.equal(result.offer.price,null)
  }
  for(const patch of [{unit_price_usd:.15},{supply_terms:{...line.supply_terms,valid_until:'2027-02-01'}},
    {supply_terms:{...line.supply_terms,incoterm:'EXW'}}])
    assert.equal((await linkedCupOffer(source,master,buyer,selected,{...reply,factory_response:{line:{...line,...patch}}},now))?.state,'quote')
})

test('the assigned master is independent from the price copy on capture, display and every later read',async()=>{
  const target={scope:buyer,dealId}
  const current={source,master:structuredClone(master),selected,reply,nowMs:now}
  const read=()=>readAssignedCup(selected.review.id,target,current)
  assert.notEqual(master,source.pricing!.master)
  assert.notEqual(current.master,master)
  assert.equal((await read())?.price?.tiers[0].grossJpy,2787)
  for(const changed of [null,{...master,diagram:null},
    {...master,diagram:{...master.diagram,sha256:'c'.repeat(64)}},
    {...master,minimumUnits:99},
    {...master,detail:{...master.detail,basis:{...master.detail.basis,reference:'再測定した寸法'}}},
    {...master,detail:{...master.detail,rollRadiusMm:0}},
    {...master,carton:{...master.carton,packing:{...master.carton.packing,grossGrams:1400}}}]){
    assert.throws(()=>captureFactoryTerms(source,changed,selected,reply,now),/原本/)
    const result=await linkedCupOffer(source,changed,buyer,selected,reply,now)
    assert.equal(result?.state,'quote')
    assert.deepEqual([result.offer.price,result.offer.packing,result.manufacture],[null,null,false])
    assert.equal(await readAssignedCup(selected.review.id,target,{...current,master:changed}),null)
  }
  current.master.diagram.sha256='d'.repeat(64)
  assert.equal(await read(),null)
  assert.equal(source.pricing!.master.diagram?.sha256,'b'.repeat(64))
  assert.equal((await readAssignedCup(selected.review.id,target,{...current,master:structuredClone(master)}))?.price?.tiers[0].grossJpy,2787)
})

test('review cannot be minted from a discrepant answer and resurrected by editing the factory line',async()=>{
  const invalid=[
    {...reply,status:'rejected' as const},{...reply,moq:200},{...reply,total_billing_tax_jpy:2786},
    {...reply,deal_id:productId},{...reply,price_revision:productId},
    ...[{pcs_per_carton:20},{gross_weight_kg:1.4},{carton_h_cm:23},{moq:500},{quantity:5000},
      {variant_id:dealId},{product_id:variantId}].map(change=>({...reply,factory_response:{line:{...line,...change}}})),
  ]
  for(const answer of invalid){
    assert.equal((await linkedCupOffer(source,master,buyer,selected,answer,now))?.state,'quote')
    assert.throws(()=>captureFactoryTerms(source,master,selected,answer,now),/工場|見積/)
  }
  assert.throws(()=>captureFactoryTerms(source,master,selected,reply,Date.parse('2027-01-05T15:00:00Z')))
  assert.notEqual(captureFactoryTerms(source,master,selected,reply,now).id,selected.review.id)
  const unreviewed={...selected,review:null}
  assert.equal((await linkedCupOffer(source,master,buyer,unreviewed,reply,now))?.state,'quote')
  const review=captureFactoryTerms(source,master,unreviewed,reply,now)
  const result=await linkedCupOffer(source,master,buyer,{...unreviewed,review},reply,now)
  assert.equal(result?.state,'review')
  assert.equal(result.offer.price.factoryReviewId,review.id)
  assert.equal(result.offer.price.tiers[0].grossJpy,2787)
})

test('a damaged pricing drawing holds the price while the independent good drawing remains readable',async()=>{
  const pricing=source.pricing!
  const broken={...pricing,master:{...pricing.master,detail:{...pricing.master.detail,rollRadiusMm:0}}}
  const result=await linkedCupOffer({...source,pricing:broken},master,buyer,selected,reply,now)
  assert.equal(result?.state,'quote')
  assert.equal(result.offer.price,null)
  assert.equal((await linkedCupOffer(source,master,buyer,selected,reply,now))?.state,'review')
})

test('the pricing record rejects an impossible local day before any factory approval',()=>{
  for(const expiresAt of ['2027-02-30T00:00:00Z','2027-02-29T09:00:00+09:00','2027-01-31T24:00:00Z','2027-01-31']){
    assert.throws(()=>captureCupPricing(master,{...priceBook,expiresAt}),/有効期限/)
  }
  assert.doesNotThrow(()=>captureCupPricing(master,{...priceBook,expiresAt:'2028-02-29T02:00:00+09:00'}))
})

test('editing the review identifier or moving the evaluation before approval cannot authorize the old terms',async()=>{
  const id='20000000-0000-4000-8000-000000000903'
  const forged={...selected,review:{...selected.review,id}}
  assert.equal((await linkedCupOffer(source,master,buyer,forged,reply,now))?.state,'quote')
  assert.equal(await readAssignedCup(id,{scope:buyer,dealId},{source,master,selected:forged,reply,nowMs:now}),null)
  const fresh={...selected,review:captureFactoryTerms(source,master,selected,reply,now+1)}
  assert.equal((await linkedCupOffer(source,master,buyer,fresh,reply,now))?.state,'quote')
  assert.equal((await linkedCupOffer(source,master,buyer,fresh,reply,now+1))?.state,'review')
})

test('only a separate confirmation number is public, never the drawing, customer or staff reference',async()=>{
  const privateIds=[master.diagram.id,buyer.actorId,buyer.clientId,selected.factoryId,selected.dealId]
  const minted=captureFactoryTerms(source,master,selected,reply,now)
  assert.equal(privateIds.includes(minted.id),false)
  for(const id of privateIds){
    // Simulate a mistaken import. Even a self-consistent old record must be withheld.
    const fields=JSON.parse(minted.content)
    fields[0]=id
    const replaced={...selected,review:{...minted,id,content:JSON.stringify(fields)}}
    assert.equal((await linkedCupOffer(source,master,buyer,replaced,reply,now))?.state,'quote')
    assert.equal(await readAssignedCup(id,{scope:buyer,dealId},{source,master,selected:replaced,reply,nowMs:now}),null)
  }
})
