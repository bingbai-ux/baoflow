import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buyer, carton, cupOffer, exerciseNow, factoryPacking, paperCup, priceBook } from './fixtures/standard-cup'
import { captureCupPricing, cupDimensions, cupReader, inspectCup, sampleD1 as detail } from '../src/lib/product/catalog'
import { cupMesh, front, project, renderCup, rotate, type Pose } from '../src/lib/product/geometry'
import { designForQuote, imageHeader, inks, revise } from '../src/lib/product/artwork'
import { reviewTier, type Product } from '../src/lib/contracts/catalog'
import { MAX_ARTWORK_BYTES } from '../src/lib/process/artwork'

const key={sku:paperCup.sku,specRevision:paperCup.specRevision}
const {material}=detail
const supply={factoryId:factoryPacking.factoryId,packingRevision:carton.packingRevision}
const row={...factoryPacking,materialRevision:material.revision}
const reviewed={product:paperCup,detail,minimumUnits:100,carton:row,
  diagram:{id:'20000000-0000-4000-8000-000000000221',version:'D1',sha256:'e'.repeat(64)}}
const pricing=captureCupPricing(reviewed,priceBook)
const master={buyer,product:paperCup,material,supply,cartons:[row],price:priceBook,pricing}
function fields(changes:Record<string,string|number>):Product {
  const spec=paperCup.specification
  return {...paperCup,specification:{...spec,fields:{...spec.fields,...changes}}}
}
test('one published 350 ml revision, immutable commercial amounts and outer carton volume',async()=>{
  const source={...master,product:{...paperCup,internal:'private',specification:{
    ...paperCup.specification,fields:{...paperCup.specification.fields,cost:911}}},
    cartons:[{...row,packing:{...carton,privateUrl:'secret',outerMm:{...carton.outerMm,staff:true}}}],
    price:{...priceBook,tiers:priceBook.tiers.map(t=>({...t,raw:'internal'}))}}
  const offer=await cupReader(source).offer(buyer,key)
  assert.deepEqual(offer,cupOffer)
  assert.ok(offer)
  assert.ok(!JSON.stringify(offer).includes(factoryPacking.factoryId))
  assert.equal(inspectCup(offer,detail).cubicMetres,.017457)
  assert.equal(reviewTier(offer,buyer.clientId,100,Date.parse(exerciseNow),'exercise').state,'review')
  assert.equal(reviewTier(offer,buyer.clientId,100,Date.parse(exerciseNow),'approved').state,'quote')
})
test('reject stale company, actor, product and material; no substitute packing or price',async()=>{
  const reader=cupReader(master)
  assert.equal(await reader.offer({...buyer,clientId:buyer.actorId},key),null)
  assert.equal(await reader.offer({...buyer,actorId:buyer.clientId},key),null)
  assert.equal(await reader.offer(buyer,{...key,specRevision:carton.packingRevision}),null)
  for (const invalid of [{...material,name:'PET'},{...material,thickness:.4},{...material,coating:'両面PE'}])
    assert.equal(await cupReader({...master,material:invalid}).offer(buyer,key),null)
  for(const cartons of [[],[row,row],[{...row,materialRevision:'M2'}],[{...row,factoryId:buyer.actorId}],
    [{...row,packing:{...carton,unitsPerCarton:60}}],[{...row,packing:{...carton,grossGrams:0}}],
    [{...row,packing:{...carton,specRevision:buyer.actorId}}]]) {
    const offer=await cupReader({...master,cartons}).offer(buyer,key)
    assert.deepEqual(offer,{product:paperCup,packing:null,price:null})
    assert.ok(offer)
    assert.equal(inspectCup(offer,detail).cubicMetres,null)
  }
  for(const current of [{...master,pricing:null},
    {...master,pricing:{...pricing,master:{...reviewed,diagram:{...reviewed.diagram,sha256:'a'.repeat(64)}}}},
    {...master,pricing:{...pricing,master:{...reviewed,detail:{...detail,floorInsetMm:4.5}}}},
    {...master,material:{...material,basis:{...material.basis,reference:'別の根拠'}}},
    {...master,price:{...priceBook,expiresAt:'2031-01-01T00:00:00.000Z'}}])
    assert.equal((await cupReader(current).offer(buyer,key))?.price,null)
  for(const price of [null,{...priceBook,clientId:buyer.actorId},{...priceBook,packingRevision:buyer.actorId}])
    assert.deepEqual(await cupReader({...master,price}).offer(buyer,key),{...cupOffer,price:null})
})
test('no inferred geometry for absent, stale, invalid or unverified dimensions',()=>{
  for(const field of ['rim','base','height','thickness']) {
    for(const invalid of [0,NaN,Infinity,-2,'90','']) assert.throws(()=>cupDimensions(fields({[field]:invalid}),detail))
  }
  for(const patch of [{rollRadiusMm:0},{rollRadiusMm:12},{floorInsetMm:-1},{floorInsetMm:110},{sku:'different'}])
    assert.throws(()=>cupDimensions(paperCup,{...detail,...patch}))
  assert.throws(()=>cupDimensions(fields({rim:55,base:90}),detail))
  assert.throws(()=>cupDimensions(fields({coating:'両面PE'}),detail))
  assert.throws(()=>cupDimensions({...paperCup,specRevision:buyer.actorId},detail))
  assert.throws(()=>cupDimensions({...paperCup,basis:{kind:'approved',reference:'unknown'}},detail))
  assert.throws(()=>cupMesh({...cupDimensions(paperCup,detail),thickness:0}))
})
test('true millimetre ratios, bead, foot and recessed interior at two different profiles',()=>{
  for(const product of [paperCup,fields({rim:94,base:61,height:130})]) {
    const dimensions=cupDimensions(product,detail), mesh=cupMesh(dimensions)
    const {rim,base,height,rollRadius,floorInset,thickness}=dimensions
    const top=height/2,bottom=-top
    const points=mesh.vertices
    const diameter=(values:number[])=>Math.max(...values)-Math.min(...values)
    assert.equal(diameter(points.map(p=>p.x)),rim)
    assert.equal(diameter(points.map(p=>p.z)),rim)
    assert.equal(diameter(points.map(p=>p.y)),height)
    assert.equal(diameter(points.filter(p=>p.y===bottom).map(p=>p.x)),base)
    assert.ok(points.some(p=>p.x===rim/2&&p.y===top-rollRadius))
    assert.ok(points.some(p=>p.x===0&&p.y===bottom+floorInset&&p.ny===1))
    assert.ok(points.some(p=>p.x===0&&p.y===bottom+floorInset-thickness&&p.ny===-1))
    const projected=project(mesh,{yaw:0,tilt:0},720)
    assert.ok(Math.abs(diameter(projected.map(p=>p.x))/diameter(projected.map(p=>p.y))-rim/height)<1e-9)
    assert.ok(mesh.triangles.every(i=>!!points[i]))
  }
})
test('true rotation moves the ink, exposes the inner floor and underside and clips no edges',()=>{
  const d=cupDimensions(paperCup,detail),mesh=cupMesh(d),size=200
  const rgba=new Uint8ClampedArray(size*size*4),depth=new Float32Array(size*size)
  function paint(pose:Pose) {
    renderCup(mesh,pose,size,{width:4,height:1,alpha:new Uint8ClampedArray([0,255,255,0])},
      inks.indigo.rgb,rgba,depth)
    assert.ok(rgba[3]===0&&rgba.at(-1)===0)
    const centre=(size+1)*size/2
    return {depth:depth[centre],red:rgba[centre*4],opacity:rgba[centre*4+3]}
  }
  const face=paint(front),back=paint(rotate(front,180,0))
  assert.ok(face.red<60&&back.red>170&&face.opacity===255)
  assert.deepEqual(paint(rotate(front,360,0)),face)
  assert.equal(paint({yaw:0,tilt:90}).depth,-d.height/2+d.floorInset)
  assert.ok(Math.abs(paint({yaw:0,tilt:-90}).depth-(d.height/2-d.floorInset+d.thickness))<1e-5)
  assert.deepEqual(rotate(front,-375,130),{yaw:345,tilt:90})
  assert.deepEqual(rotate(front,15,-135),{yaw:15,tilt:-90})
})
test('quote reference binds actor, buyer, ink and latest revision with fresh declaration; never clearance',()=>{
  const first=revise(buyer,paperCup,'green')
  const firstRevision=first.ref.revision
  assert.throws(()=>designForQuote(buyer,paperCup,'green',first,firstRevision))
  const declared={...first,declared:true}
  const ref=designForQuote(buyer,paperCup,'green',declared,firstRevision)
  assert.equal(ref.rights,'pending')
  assert.deepEqual(Object.keys(ref).sort(),['sku','specRevision','clientId','id','revision','rights'].sort())
  const second=revise(buyer,paperCup,'green',declared)
  assert.equal(second.ref.id,first.ref.id)
  assert.notEqual(second.ref.revision,firstRevision)
  assert.ok(!second.declared)
  assert.throws(()=>designForQuote(buyer,paperCup,'green',declared,second.ref.revision))
  assert.throws(()=>designForQuote(buyer,paperCup,'berry',declared,firstRevision))
  assert.throws(()=>designForQuote(buyer,{...paperCup,specRevision:carton.packingRevision},'green',declared,firstRevision))
  assert.throws(()=>designForQuote(buyer,paperCup,'green',{...declared,ref:{...ref,rights:'cleared'}},firstRevision))
  for (const scope of [{...buyer,actorId:buyer.clientId},{...buyer,clientId:buyer.actorId}]) {
    assert.throws(()=>designForQuote(scope,paperCup,'green',declared,firstRevision))
    assert.throws(()=>revise(scope,paperCup,'green',declared))
  }
})
test('before decoding check extension, signature, MIME, boundaries, APNG and excessive pixel count',()=>{
  const png=new Uint8Array(45)
  png.set([137,80,78,71,13,10,26,10,0,0,0,13,73,72,68,82,0,0,0,32,0,0,0,16])
  png.set([73,69,78,68,174,66,96,130],37)
  const testPng=(bytes:Uint8Array)=>imageHeader(bytes,'image/png','image.png')
  assert.deepEqual(testPng(png),{width:32,height:16})
  assert.throws(()=>imageHeader(png,'image/jpeg','image.jpg'))
  assert.throws(()=>imageHeader(png,'image/png','image.svg'))
  assert.throws(()=>testPng(new Uint8Array(MAX_ARTWORK_BYTES+1)),/4MB/)
  assert.throws(()=>testPng(png.slice(0,-1)))
  const apng=new Uint8Array(57)
  apng.set(png.slice(0,33));apng.set([97,99,84,76],37);apng.set(png.slice(33),45)
  assert.throws(()=>testPng(apng),/アニメーション/)
  const view=new DataView(png.buffer)
  view.setUint32(16,8193)
  assert.throws(()=>testPng(png),/画素/)
  view.setUint32(16,4000);view.setUint32(20,4001)
  assert.throws(()=>testPng(png),/画素/)
  view.setUint32(20,4000)
  assert.deepEqual(testPng(png),{width:4000,height:4000})
})
