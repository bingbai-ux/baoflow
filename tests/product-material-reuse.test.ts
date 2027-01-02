import assert from 'node:assert/strict'
import test from 'node:test'
import { compareCupReuse } from '../src/lib/product/material-reuse'
import { cupReplyExample } from './fixtures/product-reply'
import { finishes } from '../src/lib/product/geometry'
import { checkMaster } from '../src/lib/product/catalog'

const id=(n:number)=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0')
function example(){
  const {dealId,variantId,productId,master,selected}=structuredClone(cupReplyExample)
  const current=structuredClone(master)
  const product={id:productId,deal_id:dealId}
  const variant={id:variantId,product_id:product.id,spec_revision:current.product.specRevision,
    specification:current.product.specification,quantity_unit:current.product.unit,material:current.product.material,
    processing:'マット加工',print_color_count:'1色',print_method:'オフセット'}
  const order={id:id(1),source_quote_id:selected.quoteId,deal_id:dealId,factory_id:selected.factoryId,
    quantity:selected.quantity,status:'ordered' as const,snapshot:{
      variant_id:variant.id,agreement_revision:id(2),quantity:selected.quantity,quantity_unit:master.product.unit,
      spec_revision:master.product.specRevision,specification:structuredClone(master.product.specification),
      diagram:structuredClone(master.diagram),material:master.product.material,processing:'マット加工',
      print_color_count:'1色',print_method:'オフセット'}}
  return {adopted:{order,product,master},variant,current}
}

test('採用規格と現在の見本を照合。元の形状を使える場合も印刷可能範囲・実物確認・承認は保留',()=>{
  const input=example(),before=structuredClone(input)
  const {adopted,variant,current}=input
  const result=compareCupReuse(adopted,variant,current,'matte')
  assert.deepEqual(result,{shape:'same',material:'same',drawingPosition:'same',processing:'same',revision:'same',
    materialRevision:'same',drawingRevision:'same',studioFinish:'singleInk',printSides:'unknown',printableArea:'unknown',
    physicalSample:'pending',reuseBaseModel:true,manufacture:false})
  assert.deepEqual(input,before)
  assert.deepEqual(checkMaster(adopted.master).dimensions,checkMaster(current).dimensions)
})

test('発注と現品に同じ誤記があっても、各仕様の容量と矛盾したら形状を再利用しない',()=>{
  function compare(prior:string|null,current:string|null){
    const row=example()
    Object.assign(row.adopted.order.snapshot,{capacity_text:prior})
    Object.assign(row.variant,{capacity_text:current})
    const before=structuredClone(row)
    const result=compareCupReuse(row.adopted,row.variant,row.current,'matte')
    assert.deepEqual(row,before)
    return [result.shape,result.revision,result.reuseBaseModel,result.manufacture]
  }
  for(const text of ['350ml','350.0 mL',null])
    assert.deepEqual(compare(text,text),['same','same',true,false])
  for(const text of ['400ml','350.5 mL'])
    assert.deepEqual(compare(text,text),['unknown','unknown',false,false])
  for(const pair of [['400ml','350ml'],['350ml','400ml']] as const)
    assert.deepEqual(compare(pair[0],pair[1]),['unknown','replaced',false,false])
  // No conversion or substitution for a missing value, an estimate or another unit.
  for(const text of [null,'約400ml','0.35L','400g','400'])
    assert.deepEqual(compare(text,'350ml'),['same','replaced',false,false])
})

test('形状と素材を別々に照合。外寸が同じでも巻き口と底、紙厚、坪量、コーティングの違いを検出',()=>{
  type Case=ReturnType<typeof example>
  const changes:[(row:Case)=>void,string,string][]=[
    [s=>{Object.assign(s.current.detail,{rollRadiusMm:1.75})},'changed','same'],
    [s=>{Object.assign(s.current.detail,{floorInsetMm:5})},'changed','same'],
    [s=>{s.variant.specification.fields.height=112},'changed','same'],
    [s=>{s.variant.specification.fields.thickness=.40;Object.assign(s.current.detail.material,{thickness:.40})},'changed','changed'],
    [s=>{s.variant.specification.fields.basisWeight=300;Object.assign(s.current.detail.material,{gramsPerSqM:300})},'same','changed'],
    [s=>{s.variant.specification.fields.coating='両面PE';Object.assign(s.current.detail.material,{coating:'両面PE'})},'same','changed'],
  ]
  for(const [change,shape,material] of changes){
    const row=example()
    change(row)
    const result=compareCupReuse(row.adopted,row.variant,row.current,'matte')
    assert.deepEqual([result.shape,result.material,result.revision,result.reuseBaseModel],
      [shape,material,'replaced',false],String(change))
  }
})

test('同番号での図面・素材資料差替え、参照位置の変更、新しい規格版を区別し、以前の見本を使わない',()=>{
  const {adopted,current,variant}=example()
  current.diagram.sha256='c'.repeat(64)
  Object.assign(current.detail.material,{basis:{kind:'synthetic',reference:'異なる出典'}})
  const changed=compareCupReuse(adopted,variant,current,'matte')
  assert.deepEqual([changed.drawingRevision,changed.materialRevision,changed.revision,changed.reuseBaseModel],
    ['replaced','replaced','replaced',false])
  variant.specification.drawing!.position='本体背面'
  const position=compareCupReuse(adopted,variant,current,'matte')
  assert.equal(position.drawingPosition,'changed')
  assert.equal(position.printableArea,'unknown')
  const next=example(),m=next.current
  for(const key of [m.product,m.detail,m.detail.material,m.carton.packing])Object.assign(key,{specRevision:id(6)})
  next.variant.spec_revision=id(6)
  m.diagram.version=m.product.specification.drawing!.version='D2'
  m.carton.materialRevision='M2'
  Object.assign(m.detail.material,{revision:'M2'})
  const result=compareCupReuse(next.adopted,next.variant,m,'matte')
  assert.deepEqual([result.shape,result.material,result.revision,result.drawingRevision,result.materialRevision,result.reuseBaseModel],
    ['same','same','changed','changed','changed',false])
})

test('加工は発注時と同じ明細で比較。箔や透明UVのスタジオ表示から実際の加工を決めない',()=>{
  const {adopted,variant,current}=example()
  for(const finish of ['gold','silver','gloss'] as const){
    const result=compareCupReuse(adopted,variant,current,finish)
    assert.deepEqual([result.studioFinish,result.processing,result.reuseBaseModel,result.manufacture],
      ['appearanceOnly','same',false,false],finishes[finish])
  }
  const multi=example()
  multi.variant.print_color_count=multi.adopted.order.snapshot.print_color_count='2色'
  assert.equal(compareCupReuse(multi.adopted,multi.variant,multi.current,'matte').reuseBaseModel,false)
  const other=compareCupReuse(adopted,{...variant,processing:'箔押し'},current,'gold')
  assert.deepEqual([other.processing,other.revision,other.reuseBaseModel],['changed','replaced',false])
  adopted.order.snapshot.processing='箔押し・エンボス'
  variant.processing='エンボス・箔押し'
  const reordered=compareCupReuse(adopted,variant,current,'matte')
  assert.equal(reordered.processing,'same')
  assert.equal(reordered.reuseBaseModel,false)
  for(const processing of [null,'未定','箔押し・箔押し','箔押し・']){
    const result=compareCupReuse(adopted,{...variant,processing},current,'matte')
    assert.deepEqual([result.processing,result.reuseBaseModel],['unknown',false])
  }
})

test('資料不足、削除された項目、別商品・取消・単位変更、別サイズを以前の見本で補わない',()=>{
  const {adopted,variant,current}=example()
  const held=compareCupReuse(adopted,variant,null,'matte')
  assert.deepEqual([held.shape,held.material,held.revision,held.reuseBaseModel],['unknown','unknown','unknown',false])
  const missing=compareCupReuse(adopted,variant,{...current,diagram:null},'matte')
  assert.deepEqual([missing.drawingRevision,missing.reuseBaseModel],['unknown',false])
  const {print_method,...columns}=variant
  assert.equal(print_method,adopted.order.snapshot.print_method)
  assert.equal(compareCupReuse(adopted,columns,current,'matte').reuseBaseModel,false)
  const cancelled=compareCupReuse({...adopted,order:{...adopted.order,status:'cancelled'}},variant,current,'matte')
  for(const change of [{id:id(10)},{product_id:id(11)},{quantity_unit:'kg' as const},{spec_revision:null}])
    assert.deepEqual(compareCupReuse(adopted,{...variant,...change},current,'matte'),cancelled)
  assert.equal(cancelled.reuseBaseModel,false)
  variant.specification.fields.capacity=400
  const other=compareCupReuse(adopted,variant,current,'matte')
  assert.deepEqual([other.shape,other.revision,other.reuseBaseModel],['changed','replaced',false])
})
