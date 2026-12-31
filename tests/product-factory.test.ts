import assert from 'node:assert/strict'
import {test} from 'node:test'
import {buyer,carton,paperCup,priceBook,exerciseNow,factoryPacking} from './fixtures/standard-cup'
import {sampleD1,type CupSource} from '../src/lib/product/catalog'
import {linkedCupOffer,type CupReply} from '../src/lib/product/factory-reply'
import {reviewTier} from '../src/lib/contracts/catalog'

const source:CupSource={buyer,product:paperCup,material:sampleD1.material,price:priceBook,
  supply:{factoryId:factoryPacking.factoryId,packingRevision:carton.packingRevision},
  cartons:[{...factoryPacking,materialRevision:sampleD1.material.revision}]}
const now=Date.parse(exerciseNow)
const dealId='20000000-0000-4000-8000-000000000543',variantId='20000000-0000-4000-8000-000000000544'
const productId='20000000-0000-4000-8000-000000000546'
const selected={...source.supply,dealId,productId,variantId,clientId:buyer.clientId,minimumUnits:100,quantity:100,
  quoteId:priceBook.tiers[0].quoteId!}
const line={product_id:productId,variant_id:variantId,quantity_unit:'個',quantity:100,spec_revision:paperCup.specRevision,
  moq:100,pcs_per_carton:100,carton_w_cm:23,carton_h_cm:33,carton_d_cm:23,gross_weight_kg:1.38,
  unit_price_usd:0.1,supply_terms:{incoterm:'FCA',named_place:'合成出荷口',valid_until:'2027-01-05'}}
const reply:CupReply={status:'approved',id:selected.quoteId,deal_id:dealId,factory_id:selected.factoryId,
  variant_id:variantId,spec_revision:paperCup.specRevision,price_revision:priceBook.priceRevision,
  moq:100,quantity:100,quantity_unit:'個',selling_price_jpy:25.33,total_billing_jpy:2533,total_billing_tax_jpy:2787,
  factory_response:{line}}

test('only the quantity with matching supply terms reaches the buyer, without factory or input cost',async()=>{
  const current=await linkedCupOffer(source,buyer,selected,reply,now)
  assert.equal(current?.state,'review')
  assert.equal(current.manufacture,false)
  assert.equal(current.offer.price.tiers.length,1)
  assert.equal(reviewTier(current.offer,buyer.clientId,100,now,'exercise').state,'review')
  assert.equal(reviewTier(current.offer,buyer.clientId,5000,now,'exercise').state,'quote')
  assert.equal(reviewTier(current.offer,buyer.clientId,100,now,'approved').state,'quote')
  for(const term of [selected.factoryId,'unit_price_usd','factory_response','合成出荷口',variantId,dealId])
    assert.ok(!JSON.stringify(current).includes(term))
  for(const scope of [{...buyer,actorId:variantId},{...buyer,clientId:dealId}])
    assert.equal(await linkedCupOffer(source,scope,selected,reply,now),null)
})

test('the 20-unit supplier carton cannot use an unchanged customer price for a 100-unit carton',async()=>{
  const rows=[{pcs_per_carton:20},{pcs_per_carton:'100'},{carton_w_cm:33,carton_h_cm:23},
    {carton_d_cm:22.9},{gross_weight_kg:undefined},{gross_weight_kg:1.3799}]
  for(const patch of rows){
    const result=await linkedCupOffer(source,buyer,selected,{...reply,factory_response:{line:{...line,...patch}}},now)
    assert.equal(result?.state,'quote')
    assert.equal(result.offer.packing,null)
    assert.equal(result.offer.price,null)
    assert.match(result.reason,/入数/)
  }
  for(const r of [null,{...reply,factory_response:null},...[
    {status:'rejected' as const},{deal_id:variantId},{id:variantId},{factory_id:dealId},{variant_id:dealId},{moq:500},{quantity:200},
    {quantity_unit:'巻' as const},{spec_revision:dealId},{price_revision:variantId},{total_billing_tax_jpy:2786},
  ].map(edit=>({...reply,...edit}))]){
    const result=await linkedCupOffer(source,buyer,selected,r,now)
    assert.equal(result?.state,'quote')
    assert.equal(result.offer.price,null)
  }
  assert.equal((await linkedCupOffer(source,buyer,selected,reply,Date.parse(priceBook.expiresAt)))?.state,'quote')
})

test('a matching row cannot hide a different quantity, SKU, revision or unit in the original supplier answer',async()=>{
  for(const change of [{product_id:variantId},{variant_id:productId},{quantity_unit:'枚'},
    {quantity:5000},{spec_revision:dealId},{moq:5000},{quantity_unit:null},{quantity:undefined}]){
    const response={...reply,factory_response:{line:{...line,...change}}}
    const result=await linkedCupOffer(source,buyer,selected,response,now)
    assert.equal(result?.state,'quote')
    assert.equal(result.offer.price,null)
    assert.equal(result.offer.packing,null)
    assert.match(result.reason,/回答の原本/)
  }
})

test('factory offer expires at midnight in Japan even if the buyer price still applies',async()=>{
  const end=Date.parse('2027-01-05T14:59:59.999Z')
  assert.equal((await linkedCupOffer(source,buyer,selected,reply,end))?.state,'review')
  for(const [value,at] of [[line.supply_terms,end+1],[null,now],[undefined,now],
    [{...line.supply_terms,valid_until:'2027-02-30'},now],[{...line.supply_terms,named_place:''},now],
    [line.supply_terms,-1e20]] as const) {
    const locked=await linkedCupOffer(source,buyer,selected,
      {...reply,factory_response:{line:{...line,supply_terms:value}}},at)
    assert.equal(locked?.state,'quote')
    assert.match(locked.reason,/引渡条件/)
    assert.deepEqual([locked.offer.price,locked.offer.packing,locked.manufacture],[null,null,false])
    assert.ok(!JSON.stringify(locked).includes('合成出荷口'))
  }
})

test('unresolved handover locations always need a new quote, including full-width and punctuated placeholders',async()=>{
  const prepare=(named_place:string)=>linkedCupOffer(source,buyer,selected,
    {...reply,factory_response:{line:{...line,supply_terms:{...line.supply_terms,named_place}}}},now)
  for(const place of ['未確認',' 未定 ','要確認','未確定','確認中','未 確 認','後日連絡','未定（仮）','未記入',
    'ＴＢＤ','（Ｎ／Ａ）','---','？','未\u200b定','Unknown','To be confirmed','Pending','FCA','ＥＸＷ　Ｎ／Ａ','引渡し場所：未定','未確認です','TBA']){
    const result=await prepare(place)
    assert.equal(result?.state,'quote',place)
    assert.deepEqual([result.offer.price,result.offer.packing,result.manufacture],[null,null,false])
    assert.match(result.reason,/引渡条件/)
  }
  const named=await prepare('青葉倉庫 第2出荷口')
  assert.equal(named?.state,'review')
  assert.equal(named.manufacture,false)
  assert.ok(!JSON.stringify(named).includes('青葉倉庫'))
})
