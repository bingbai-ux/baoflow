import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { PDFDocument } from 'pdf-lib'
import type { SupabaseClient } from '@supabase/supabase-js'
import { factoryPacking, paperCup } from './standard-cup'
import type { CupCatalogRow, CupCatalogCell } from '../../src/lib/product/catalog-evidence'
import { bindCupCatalog, type CupCatalogStore, type CupCatalogOriginal, type FilmCatalogOriginal } from '../../src/lib/product/catalog-adoption'
import { artworkDigest, artworkId } from '../../src/lib/process/artwork'
import { emptySpec } from '../../src/lib/process/package-spec'
import { sampleD1 } from '../../src/lib/product/catalog'

export const otherId='20000000-0000-4000-8000-000000000012'
export const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
export async function book() {
  const file=await PDFDocument.create()
  file.addPage()
  const page=file.addPage()
  page.drawText('SKU / pcs   ml   rim mm   base mm   height mm   paper mm   g/m2',{y:720,size:12})
  page.drawText('DEMO-CUP-350   350   90   55   110   0.35   320',{y:700,size:12})
  page.drawText('Carton 100 pcs, minimum 100 pcs, 230 x 230 x 330 mm, gross 1380 g',{x:275,y:700,size:8})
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

export async function filmProposal(){
  // A separate synthetic supplier row, including its actual source bytes.
  const id=(n:number)=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0')
  const file=await PDFDocument.create(),page=file.addPage()
  page.drawText('SKU   layers   width mm   thickness micron   minimum kg',{y:700})
  page.drawText('FILM-350   PET/PE   350.0   60   100',{y:675})
  const pdf=await file.save()
  const row={kind:'synthetic' as const,factoryId:id(1),version:'F1',sha256:digest(pdf),page:1,row:2,
    sku:'FILM-350',specRevision:id(2),quantityUnit:'kg' as const}
  const cells=['layers','width','thickness','minimumUnits'].map((field,i)=>({...row,field,column:i+2,
    unit:['','mm','µm','kg'][i],value:['PET/PE','350.0','60','100'][i],legible:true}))
  const fields={layers:'PET/PE',width:350,thickness:60}
  const proposal:FilmCatalogOriginal={id:id(3),current:true,published:true,purpose:'film-comparison',
    validFrom:'2026-01-01T00:00:00Z',expiresAt:'2100-01-01T00:00:00Z',pdf,row,reading:{from:1,to:1,cells},
    diagram:null,specification:{...emptySpec('film'),fields},minimumUnits:100}
  return {proposal,cells,fields,id}
}

// The full roll row and the later drawing are independent synthetic documents.
// The shorter filmProposal above still lacks the other roll specifications.
type FilmReceipt=Readonly<{factoryId:string;specRevision:string;diagram:{id:string;version:'B';sha256:string}}>
export async function filmEditions(receipt?:FilmReceipt){
  // Only the three synthetic receipt keys cross over from the multi-item
  // exercise. No selected quote, returned specification or decision is read.
  const issued=structuredClone(receipt)
  if(receipt!==undefined){
    assert.ok(issued&&artworkId.test(issued.factoryId)&&artworkId.test(issued.specRevision))
    assert.ok(issued.diagram?.version==='B'&&artworkId.test(issued.diagram.id)&&artworkDigest.test(issued.diagram.sha256))
  }
  const id=(n:number)=>'40000000-0000-4000-8000-'+String(n).padStart(12,'0')
  const catalog=await PDFDocument.create(),page=catalog.addPage([1350,800])
  const properties:[string,string|number,string,string?][]=[
    ['layers','PET/PE',''],['width',350,'mm'],['thickness',60,'µm'],['pitch',200,'mm'],['length',500,'m'],
    ['weight',10,'kg'],['outer',230,'mm'],['core',76,'mm'],['side','外巻き','','outside'],
    ['winding','図面で指定','','see drawing'],['view',issued?'印刷面を上':'print up','','print up'],
    ['seal',issued?'内面PE':'inside PE','','inside PE'],
    ['machine',issued?'合成包装機':'TEST','',issued?'synthetic packaging machine':'TEST'],
    ['tape','なし','','none'],['splice',0,''],['mark',issued?'左端5mm':'left 5mm','','left 5mm'],
    ['diagram','ROLL-TEST-B',''],['use',issued?'焼菓子の個包装':'dry food','',issued?'individual baked goods':'dry food'],
  ]
  page.drawText('SKU | '+properties.map(([field,,unit])=>field+' '+unit).join(' | ')+' | minimum kg',{y:700,size:9})
  page.drawText('ROLL-350 | '+properties.map(([,value,,label])=>label??String(value)).join(' | ')+' | 100',{y:680,size:9})
  const pdf=await catalog.save()
  const row={kind:'synthetic' as const,factoryId:issued?issued.factoryId:id(1),version:'F1',sha256:digest(pdf),
    page:1,row:2,sku:'ROLL-350',specRevision:issued?issued.specRevision:id(20),quantityUnit:'kg' as const}
  const fields=Object.fromEntries(properties.map(([key,value])=>[key,value]))
  const cells=properties.concat([['minimumUnits',100,'kg']]).map(([field,value,unit],i)=>
    ({...row,field,value:String(value),unit,column:i+2,legible:true}))
  const base:FilmCatalogOriginal={id:id(21),current:true,published:true,purpose:'film-comparison',
    validFrom:'2026-01-01T00:00:00Z',expiresAt:'2100-01-01T00:00:00Z',pdf,row,reading:{from:1,to:1,cells},
    diagram:null,specification:{...emptySpec('film'),fields},minimumUnits:100}
  let diagram
  if(issued){
    const {id,version,sha256}=issued.diagram
    diagram={id,version,sha256}
  }else{
    const drawing=await PDFDocument.create()
    drawing.addPage().drawText('Synthetic comparison only: ROLL-TEST-B / left 5mm')
    diagram={id:id(23),version:'B',sha256:digest(await drawing.save())}
  }
  const next:FilmCatalogOriginal={...structuredClone(base),id:id(22),
    validFrom:'2026-10-01T00:00:00Z',expiresAt:'2099-01-01T00:00:00Z',
    registration:{id:base.id,validFrom:base.validFrom,expiresAt:base.expiresAt},
    diagram,specification:{...structuredClone(base.specification),
      drawing:{number:'ROLL-TEST',version:'B',position:issued?'正面左端':'left'}}}
  return {base,next,id}
}

export async function adoptedCup(drawingDigest='9'.repeat(64)){
  // All records, including the approval and permission, are simulated in memory.
  const {a,first,bytes}=await book()
  const id=(n:number)=>'30000000-0000-4000-8000-'+String(n).padStart(12,'0')
  const basis={kind:'approved' as const,reference:'Private supplier evidence'}
  const row={...a,kind:'approved' as const}
  const cartonCells=['unitsPerCarton','minimumUnits','length','width','height','grossGrams'].map((field,n)=>({
    ...row,column:8+n,field,legible:true,quantityUnit:'個',value:['100','100','230','230','330','1380'][n],
    unit:['個','個','mm','mm','mm','g'][n]}))
  const drawing={id:id(1),sha256:drawingDigest,version:'D1'}
  const rights={id:id(2),factoryId:row.factoryId,specRevision:row.specRevision,sha256:row.sha256,
    drawingId:drawing.id,drawingDigest:drawing.sha256,status:'cleared' as const}
  const period={current:true,published:true,validFrom:'2026-01-01T00:00:00Z',expiresAt:'2100-01-01T00:00:00Z'}
  const key={sku:row.sku,specRevision:row.specRevision}
  const studio={shapeRevision:'test-shape-5',detail:{...sampleD1,rollRadiusMm:1.9,floorInsetMm:4.5,basis,
    material:{...sampleD1.material,revision:'test-paper-8',basis}}}
  const original:CupCatalogOriginal={...period,id:id(3),pdf:bytes,row,cartonCells,minimumUnits:100,drawing,rights,studio,
    reading:{from:2,to:2,cells:first.map(c=>({...c,kind:'approved'}))},
    product:{...paperCup,basis},carton:{...factoryPacking,packing:{...factoryPacking.packing,basis}}}
  let entry:NonNullable<Awaited<ReturnType<CupCatalogStore['read']>>>={original,decision:null}
  const store:CupCatalogStore={read:async originalId=>originalId===original.id?entry:null,forQuote:async()=>null,
    decide:async(expected,decision)=>{
      assert.deepEqual(expected,entry)
      entry={original,decision}
      return 'saved'
    }}
  const admin={auth:{getUser:async()=>({data:{user:{id:id(4)}}})},
    from:()=>({select:()=>({eq:()=>({count:1,data:[{id:id(4),role:'admin'}]})})})} as unknown as SupabaseClient
  const {review}=bindCupCatalog(admin,store)
  const inspected=await review({id:original.id,action:'inspect'})
  assert.equal(inspected.state,'review')
  assert.equal(inspected.checked.state,'checked')
  const adoption=await review({id:original.id,action:'adopt',reviewKey:inspected.reviewKey})
  assert.equal(adoption.state,'adopted')
  assert.ok(entry.decision)
  return {id,basis,row,drawing,rights,studio,key,period,original,entry,store,adoption,decision:entry.decision,review}
}
