import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { PDFDocument } from 'pdf-lib'
import { factoryPacking, paperCup } from './fixtures/standard-cup'
import { draftCupCatalog, type CupCatalogRow, type CupCatalogCell } from '../src/lib/product/catalog-evidence'
import { sharedFields } from '../src/lib/process/package-spec'
import { compareSpecifications } from '../src/lib/process/variant-comparison'
import { reviewTier } from '../src/lib/contracts/catalog'

const otherId='20000000-0000-4000-8000-000000000012'
const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
async function book() {
  const file=await PDFDocument.create()
  file.addPage()
  const page=file.addPage()
  page.drawText('SKU / pcs   ml   rim mm   base mm   height mm   paper mm   g/m2',{y:720,size:12})
  page.drawText('DEMO-CUP-350   350   90   55   110   0.35   320',{y:700,size:12})
  page.drawText('DEMO-CUP-400   400   90   60   120   0.40   320',{y:680,size:12})
  const bytes=await file.save()
  const a:CupCatalogRow={kind:'synthetic',factoryId:factoryPacking.factoryId,sha256:digest(bytes),version:'F1',
    page:2,row:2,sku:paperCup.sku,specRevision:paperCup.specRevision}
  const b={...a,row:3,sku:'DEMO-CUP-400',specRevision:otherId}
  const line=(source:CupCatalogRow,values:string[]):CupCatalogCell[]=>['capacity','rim','base','height','thickness','basisWeight']
    .map((field,i)=>({...source,column:i+2,field,value:values[i],unit:['ml','mm','mm','mm','mm','g/m²'][i],quantityUnit:'個',legible:true}))
  const first=line(a,['350','90','55','110','0.35','320'])
  const second=line(b,['400','90','60','120','0.40','320'])
  return {a,b,bytes,first,second,reading:{from:2,to:2,cells:[...second,...first]}}
}

test('カタログの同じ列の350mlと400mlを行ごとに既存の規格比較へ渡す。未確認の項目は補完しない',async()=>{
  const {a,b,bytes,reading}=await book()
  const before=structuredClone(reading)
  const first=await draftCupCatalog(a,bytes,reading)
  const second=await draftCupCatalog(b,bytes,reading)
  assert.equal(first.state,'draft')
  assert.equal(second.state,'draft')
  assert.deepEqual(reading,before)
  assert.deepEqual(first.source,a)
  assert.deepEqual(second.source,b)
  assert.deepEqual(second.evidence.find(x=>x.field==='thickness'),{column:6,field:'thickness',value:'0.40',unit:'mm'})
  assert.equal(first.fields.spec_revision,a.specRevision)
  assert.equal(second.fields.spec_revision,b.specRevision)
  assert.deepEqual(first.fields.specification.fields,{capacity:350,rim:90,base:55,height:110,thickness:.35,basisWeight:320})
  assert.equal(first.fields.specification.drawing,null)
  assert.deepEqual(first.fields.pending_fields,['コーティング','蓋の互換性・品番','印刷色・加工','食品接触','個装・梱包条件'])
  const comparison=compareSpecifications([first,second].map(x=>({specification:x.fields.specification,summary:'',notes:'',quantities:''})))
  assert.deepEqual(comparison.find(r=>r.id==='cup/capacity')?.values,['350 ml','400 ml'])
  assert.deepEqual(comparison.find(r=>r.id==='cup/thickness')?.values,['0.35 mm','0.4 mm'])
  assert.equal(comparison.find(r=>r.id==='cup/rim')?.different,false)
  assert.deepEqual(sharedFields(first.fields),['容量　350ml','口径　90mm','底径　55mm','高さ　110mm','紙厚　0.35mm','紙の坪量　320g/m²'])
  const product={...paperCup,specification:first.fields.specification}
  assert.deepEqual(reviewTier({product,price:null,packing:null},'',100,0,'exercise'),{state:'quote',reason:'商品仕様の確認が必要です'})
})

test('カタログで他行の同列、別版、別商品、重複、単位混在、読取不明を数字の候補にしない',async()=>{
  const {a,b,first,second,bytes,reading}=await book()
  async function held(cells:CupCatalogCell[],reason:string) {
    assert.deepEqual(await draftCupCatalog(a,bytes,{...reading,cells}),{state:'hold',reason})
  }
  const replace=(patch:Partial<CupCatalogCell>)=>[{...first[0],...patch},...first.slice(1)]
  await held([...first.slice(1),...second],'unreadable')
  await held(replace({sku:b.sku}),'row')
  await held(replace({specRevision:b.specRevision}),'row')
  await held(replace({row:3}),'row')
  await held([...first,{...first[0],row:4}],'row')
  await held([...first,first[1]],'duplicate')
  await held(replace({column:first[1].column}),'duplicate')
  await held(replace({unit:'L'}),'unit')
  await held(replace({quantityUnit:'kg'}),'unit')
  await held(replace({unit:''}),'unit')
  await held(replace({legible:false}),'unreadable')
  await held(replace({value:''}),'unreadable')
  for (const value of ['350 ml','350/400','0','-1','1000000001']) await held(replace({value}),'value')
  const missingWeight=await draftCupCatalog(a,bytes,{...reading,cells:first.slice(0,-1)})
  assert.equal(missingWeight.state,'draft')
  assert.equal(missingWeight.fields.specification.fields.basisWeight,undefined)
})

test('カタログの工場、版、原本の差替え・欠測、対象ページ外、白紙を保留。原文や工場情報は保留結果に出さない',async()=>{
  const {a,first,bytes,reading}=await book()
  const source={state:'hold',reason:'source'}
  for (const patch of [{version:'F0'},{sha256:'0'.repeat(64)},{factoryId:otherId}]) {
    assert.deepEqual(await draftCupCatalog({...a,...patch},bytes,reading),source)
    assert.deepEqual(await draftCupCatalog(a,bytes,{...reading,cells:[{...first[0],...patch},...first.slice(1)]}),source)
  }
  assert.deepEqual(await draftCupCatalog(a,null,reading),source)
  assert.deepEqual(await draftCupCatalog(a,bytes,null),{state:'hold',reason:'unreadable'})
  assert.deepEqual(await draftCupCatalog(a,bytes.slice(0,-1),reading),source)
  for (const patch of [{from:1,to:1},{from:0},{to:3},{to:12}]) {
    assert.deepEqual(await draftCupCatalog(a,bytes,{...reading,...patch}),{state:'hold',reason:'range'})
  }
  const broken=new TextEncoder().encode('synthetic malformed PDF')
  const sha256=digest(broken)
  assert.deepEqual(await draftCupCatalog({...a,sha256},broken,{...reading,cells:first.map(c=>({...c,sha256}))}),source)
  assert.deepEqual(await draftCupCatalog({...a,page:1},bytes,{from:1,to:2,cells:first.map(c=>({...c,page:1}))}),
    {state:'hold',reason:'unreadable'})
})
