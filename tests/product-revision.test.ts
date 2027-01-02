import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buyer, carton, factoryPacking, paperCup, sales, exerciseNow } from './fixtures/standard-cup'
import { inspectCup, cupDimensions, cupReader, sampleD1 } from '../src/lib/product/catalog'
import { reviewedCup, cupChecklist, cupReviewForBuyer, checkCupRecords, stageCup, type CupRevision, type RecordOfReview, type LinkedProof } from '../src/lib/product/revision'
import { artworkLayout, centred, wallProfile, wrapArtwork } from '../src/lib/product/placement'
import { revise } from '../src/lib/product/artwork'
import type { Product } from '../src/lib/contracts/catalog'

const id=(i:number)=>'20000000-0000-4000-8000-'+String(i).padStart(12,'0')
const basis=(reference:string)=>({kind:'synthetic' as const,reference})
const admin={role:'admin' as const,actorId:id(1)}
const diagram={id:id(18),version:'D1',sha256:'a'.repeat(64)}
const master:CupRevision={product:paperCup,detail:sampleD1,minimumUnits:100,diagram,
  carton:{...factoryPacking,materialRevision:sampleD1.material.revision}}
const product:Product={...paperCup,specRevision:id(2),basis:basis('DEMO-CUP / D2'),
  specification:{...paperCup.specification,fields:{...paperCup.specification.fields,rim:92,base:57,height:116},
    drawing:{number:'DEMO-CUP',version:'D2',position:'本体正面'}}}
const detail={...sampleD1,specRevision:product.specRevision,rollRadiusMm:1.75,basis:basis('表示用 D2'),
  material:{...sampleD1.material,specRevision:product.specRevision,revision:'M2',basis:basis('紙 M2')}}
const second:CupRevision={product,detail,minimumUnits:200,carton:{...factoryPacking,materialRevision:'M2',
  packing:{...carton,specRevision:product.specRevision,packingRevision:id(3),basis:basis('箱 B2'),grossGrams:1520}}}

test('replacement D2 is a distinct review copy with no price, proof, old revision or implicit authority',async()=>{
  const next=structuredClone(second)
  const staged=stageCup(admin,[master],next,buyer)
  next.product.specification.fields.rim=210
  const reader=cupReader(staged.source)
  const offer=await reader.offer(buyer,product)
  assert.ok(offer)
  assert.deepEqual([offer.price,offer.packing?.grossGrams,staged.minimumUnits],[null,1520,200])
  assert.equal(cupDimensions(offer.product,staged.detail).rim,92)
  assert.equal(await reader.offer(buyer,paperCup),null)
  assert.equal(await reader.offer({...buyer,actorId:sales.actorId},product),null)
  assert.ok(!JSON.stringify(offer).includes(factoryPacking.factoryId))
  assert.throws(()=>stageCup(sales,[master],second,buyer))
  assert.throws(()=>stageCup(admin,[master],master,buyer))
  assert.throws(()=>stageCup(admin,[master,second],master,buyer))
  assert.throws(()=>stageCup(admin,[],second,buyer))
  for(const reference of ['未確認','unknown',paperCup.basis.reference+' ',paperCup.basis.reference.toLowerCase()])
    assert.throws(()=>stageCup(admin,[master],{...second,product:{...product,basis:basis(reference)}},buyer))
  for(const edit of [{carton:master.carton},{detail:sampleD1},{minimumUnits:0},{minimumUnits:1.3},
    {product:{...product,basis:paperCup.basis}},
    {detail:{...detail,material:{...detail.material,basis:sampleD1.material.basis}}},
    {product:{...product,basis:{kind:'approved' as const,reference:'未確認'}}},
    {carton:{...second.carton,packing:{...second.carton.packing,packingRevision:carton.packingRevision}}}])
    assert.throws(()=>stageCup(admin,[master],{...second,...edit},buyer))
})

function approvalSample(){
  const {ref}=revise(buyer,paperCup,'green')
  const pin={...reviewedCup(master),designId:ref.id,designRevision:ref.revision,clientId:buyer.clientId}
  const records:RecordOfReview[]=(['drawing','material','packing','food','rights'] as const).map((item,i)=>({
    ...pin,item,state:'verified',recordId:id(i+20),reviewerId:id(i+30)}))
  const binding={dealId:id(40),variantId:id(41),orderId:id(42)}
  const proof={id:id(44),version:'1',digest:'1'.repeat(64),at:exerciseNow,
    decisions:(['client','factory'] as const).map(party=>({party,verdict:'approve' as const,basis:'演習',at:exerciseNow}))}
  const link:LinkedProof={...pin,...binding,digest:proof.digest,proofId:proof.id,proof:{
    ...binding,revision:pin.specRevision,label:'見本',role:'staff',started:false,diagram:structuredClone(diagram),history:[proof]}}
  return {ref,pin,records,proof,link}
}

test('rights, product review and latest two-party proof have independent evidence and never permit manufacture',()=>{
  const {ref,pin,records,proof,link}=approvalSample()
  const read=(items:RecordOfReview[],p:LinkedProof|null)=>checkCupRecords(master,buyer.clientId,ref,items,p)
  assert.deepEqual(read(records,link),{missing:[],mode:'quote',manufacture:false})
  const buyerView=cupReviewForBuyer(master,buyer.clientId,ref,records,link)
  const item=inspectCup({product:paperCup,packing:carton,price:null},sampleD1)
  const checked=(info=buyerView,design=ref)=>cupChecklist(item,buyer.clientId,design,()=>info).filter(row=>row.verified).length
  assert.equal(checked(),7)
  assert.ok(cupChecklist(item,buyer.clientId,ref,buyerView as never).every(row=>!row.verified))
  let active=master
  const readLatest=()=>cupReviewForBuyer(active,buyer.clientId,ref,records,link)
  const visible=()=>cupChecklist(item,buyer.clientId,ref,readLatest).filter(row=>row.verified).length
  assert.equal(visible(),7)
  active={...master,diagram:{...diagram,sha256:'e'.repeat(64)}}
  assert.equal(visible(),0)
  assert.equal(cupChecklist(item,buyer.clientId,ref,()=>null).filter(row=>row.verified).length,0)
  assert.equal(checked(buyerView,{...ref,revision:id(256)}),4)
  for (const field of ['packingRevision','materialRevision','clientId','sku','specRevision'])
    assert.equal(checked({...buyerView,[field]:id(602)}),0)
  for (const internal of [pin.factoryId,records[0].recordId,link.digest,link.proofId,link.orderId,diagram.id,diagram.sha256])
    assert.ok(!JSON.stringify(buyerView).includes(internal))
  assert.deepEqual(read(records,null).missing,['clientProof','factoryProof'])
  assert.deepEqual(read(records.slice(1),link).missing,['drawing'])
  assert.deepEqual(read([...records,records[1]],link).missing,['material'])
  assert.deepEqual(read(records.map(r=>r.item==='rights'?{...r,clientId:id(33)}:r),link).missing,['rights'])
  for(const change of [{proofId:id(53)},{digest:'2'.repeat(64)},{dealId:id(33)},{factoryId:id(35)},
    {specRevision:id(3)},{designRevision:id(51)},{clientId:id(56)}])
    assert.deepEqual(read(records,{...link,...change}).missing,['clientProof','factoryProof'])
  assert.deepEqual(checkCupRecords(master,buyer.clientId,null,records,link).missing,['rights','clientProof','factoryProof'])
  const expired=structuredClone(link)
  expired.proof.history.unshift({...proof,id:id(50),decisions:[]})
  assert.deepEqual(read(records,expired).missing,['clientProof','factoryProof'])
  for(const corrupt of [
    (p:LinkedProof)=>{p.proof.history.push({...proof,id:id(55),at:'2027-01-06T00:00:00Z',version:'2',decisions:[]})},
    (p:LinkedProof)=>{p.proof.history[0].decisions[0].basis=' '},
    (p:LinkedProof)=>{p.proof.history[0].decisions[0].at='2027-01-04T00:00:00Z'},
    (p:LinkedProof)=>{p.proof.history[0].decisions[1].at='2027-02-30T00:00:00Z'},
    (p:LinkedProof)=>{p.proof.history[0].decisions.push(proof.decisions[1])},
    (p:LinkedProof)=>{p.proof.history[0].version=''},
  ]) {
    const bad=structuredClone(link)
    corrupt(bad)
    assert.deepEqual(read(records,bad).missing,['clientProof','factoryProof'])
  }
  proof.decisions.pop()
  assert.deepEqual(read(records,link).missing,['factoryProof'])
  const corrected=structuredClone(link)
  corrected.proof.history[0].decisions[0].verdict='return'
  assert.deepEqual(read(records,corrected).missing,['clientProof','factoryProof'])
})

test('a version label cannot retain the seven reviews after a drawing, material, geometry or carton change',()=>{
  const {ref,records,link}=approvalSample()
  const approved=cupReviewForBuyer(master,buyer.clientId,ref,records,link)
  const compare=(next:CupRevision)=>{
    const status=checkCupRecords(next,buyer.clientId,ref,records,link)
    assert.equal(status.missing.length,7)
    assert.equal(status.manufacture,false)
    const review=cupReviewForBuyer(next,buyer.clientId,ref,records,link)
    assert.deepEqual(review.verified,[])
  }
  const {specification}=paperCup
  const edits:CupRevision[]=[
    ...[{number:'REPLACED'},{version:'D2'},{position:'背面'}].map(edit=>({...master,product:{...paperCup,
      specification:{...specification,drawing:{...specification.drawing!,...edit}}}})),
    {...master,product:{...paperCup,specification:{...specification,fields:{...specification.fields,rim:92}}}},
    {...master,product:{...paperCup,basis:basis('改訂版')}},
    {...master,detail:{...sampleD1,rollRadiusMm:1.8}},
    {...master,detail:{...sampleD1,basis:basis('表示差替え')}},
    {...master,detail:{...sampleD1,material:{...sampleD1.material,basis:basis('素材差替え')}}},
    ...[{grossGrams:1600},{outerMm:{...carton.outerMm,length:225}},{basis:basis('箱差替え')}].map(edit=>
      ({...master,carton:{...master.carton,packing:{...carton,...edit}}})),
  ]
  for(const changed of edits){
    compare(changed)
    const item=inspectCup({product:changed.product,packing:changed.carton.packing,price:null},changed.detail)
    assert.ok(cupChecklist(item,buyer.clientId,ref,()=>approved).every(row=>!row.verified))
  }
  compare({...master,minimumUnits:200})
  compare({...master,diagram:null})
  for(const patch of [{version:'D2'},{id:id(303)},{sha256:'c'.repeat(64)}]){
    const changed={...diagram,...patch}
    compare({...master,diagram:changed})
    const wrong={...link,proof:{...link.proof,diagram:changed}}
    assert.deepEqual(checkCupRecords(master,buyer.clientId,ref,records,wrong).missing,['clientProof','factoryProof'])
  }
  assert.throws(()=>reviewedCup({...master,diagram:null}),/図面/)
  const noDrawing={...link,proof:{...link.proof,diagram:null}}
  assert.deepEqual(checkCupRecords(master,buyer.clientId,ref,records,noDrawing).missing,['clientProof','factoryProof'])
  const old=records.map(r=>r.item==='rights'?{...r,content:'different'}:r)
  assert.deepEqual(checkCupRecords(master,buyer.clientId,ref,old,link).missing,['rights'])
  assert.deepEqual(checkCupRecords(master,buyer.clientId,ref,records,{...link,content:'different'}).missing,
    ['clientProof','factoryProof'])
})

test('foreign artwork IDs and rights declarations cannot become buyer evidence',()=>{
  const {ref,records,link}=approvalSample()
  for(const edit of [{clientId:id(81)},{specRevision:id(82)},{sku:'OTHER'},{id:'invalid'}]){
    const other={...ref,id:id(83),revision:id(84),...edit}
    const view=cupReviewForBuyer(master,buyer.clientId,other,records,link)
    assert.equal(Object.hasOwn(view,'designId'),false)
    assert.equal(Object.hasOwn(view,'designRevision'),false)
    assert.ok(!JSON.stringify(view).includes(other.revision))
    assert.deepEqual(view.verified,['drawing','material','packing','food'])
  }
  const claimed={...ref,rights:'cleared' as const}
  const noRights=records.filter(row=>row.item!=='rights')
  assert.deepEqual(checkCupRecords(master,buyer.clientId,claimed,noRights,link).missing,['rights'])
  assert.equal(checkCupRecords(master,buyer.clientId,claimed,noRights,link).manufacture,false)
  const foreign=records.map(row=>({...row,clientId:id(89)}))
  const withheld=cupReviewForBuyer(master,buyer.clientId,ref,foreign,{...link,clientId:id(89)})
  assert.deepEqual(withheld.verified,[])
  assert.ok(!JSON.stringify(withheld).includes(ref.id))
  assert.ok(!JSON.stringify(withheld).includes(ref.revision))
})

test('the flat artwork stays the same width near the rim and base of a tapered cup',()=>{
  const d=cupDimensions(paperCup,sampleD1)
  const art={width:30,height:40,alpha:new Uint8ClampedArray(1200).fill(255),originalWidth:300,originalHeight:400}
  const {slant,sine,shoulder}=wallProfile(d)
  const layout=artworkLayout(d,art,centred)
  assert.ok(Math.abs(layout.widthMm/layout.heightMm-.75)<1e-10)
  assert.equal(layout.ppi,Math.floor(25.4*300/layout.widthMm))
  const samples=[]
  for (const downMm of [-12,0,12]) {
    const pos={scale:100,downMm}
    const mask=wrapArtwork(d,art,pos)
    const offsets=[]
    for(const coef of [.35,.5,.65]){
      const row=Math.round(mask.height*(layout.top+downMm+layout.heightMm*coef)/slant)
      const line=mask.alpha.slice(row*mask.width,(row+1)*mask.width)
      assert.equal(line[0]+line[line.length-1],0)
      const count=line.filter(a=>a>127).length
      const radius=shoulder-slant*sine*(row+.5)/mask.height
      const width=2*radius/sine*Math.sin(Math.PI*sine*count/mask.width)
      assert.ok(Math.abs(width-layout.widthMm)<.35)
      offsets.push(count)
    }
    samples.push(offsets[1])
  }
  assert.ok(samples[2]>samples[1]&&samples[1]>samples[0])
  for(const invalid of [{scale:121,downMm:0},{scale:50,downMm:0},{scale:100,downMm:13},{scale:100,downMm:NaN}])
    assert.throws(()=>artworkLayout(d,art,invalid))
  assert.throws(()=>wrapArtwork(d,{...art,alpha:new Uint8ClampedArray(1200)},centred),/印刷部分/)
})
