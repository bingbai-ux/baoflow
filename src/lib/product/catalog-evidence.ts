import { createHash } from 'node:crypto'
import { PDFArray, PDFDocument } from 'pdf-lib'
import { sameProduct, type ProductKey } from '../contracts/catalog'
import { artworkDigest, artworkId } from '../process/artwork'
import { CATALOG_MAX_BYTES, CATALOG_MAX_PAGES, CATALOG_PAGES_PER_READ } from '../process/catalog-import'
import { cleanSpec, emptySpec, isQuantityUnit, specIssues, TEMPLATE_FIELDS, type PackageSpec, type QuantityUnit } from '../process/package-spec'
import { isDeepStrictEqual as same } from 'node:util'

// The existing category import deliberately omits sizes.
// Accept located numeric readings separately, before any name-based merging.
type Origin = 'synthetic'|'approved'
export type CupCatalogRow<K extends Origin='synthetic'> = ProductKey & Readonly<{
  kind:K; factoryId:string; version:string; sha256:string
  page:number; row:number
}>
export type CupCatalogCell<K extends Origin='synthetic'> = CupCatalogRow<K> & Readonly<{
  column:number; field:string; value:string; unit:string; quantityUnit:string; legible:boolean
}>
type Reading<K extends Origin> = Readonly<{from:number; to:number; cells:readonly CupCatalogCell<K>[]}>
const numeric = TEMPLATE_FIELDS.cup.filter(f=>f.type==='decimal' && f.unit)
const position = (v:number)=>Number.isSafeInteger(v) && v>0
const named = (v:string)=>typeof v==='string' && v===v.trim() && v.length>0 && v.length<=120 &&
  !/[:@\\]|\p{Cc}|\/\/|\.\./u.test(v) && !/^(?:未確認|未定|不明|確認中|仮|pending|unknown|tbd|n\/?a|-+)$/i.test(v.normalize('NFKC'))
const hold = (reason:'source'|'range'|'row'|'unit'|'duplicate'|'unreadable'|'value')=>({state:'hold',reason} as const)

function readRow<K extends Origin>(selected:CupCatalogRow<K>, reading:Reading<K>) {
  const {factoryId,version,sha256,page,row,sku,specRevision}=selected
  const specification=emptySpec('cup')
  const evidence:Array<{field:string;column:number;value:string;unit:string}>=[]
  for (const cell of reading.cells) {
    if (!cell || cell.kind!==selected.kind || cell.factoryId!==factoryId || cell.version!==version ||
        cell.sha256!==sha256) return hold('source')
    if (!position(cell.page) || cell.page<reading.from || cell.page>reading.to ||
        !position(cell.row) || !position(cell.column) || !named(cell.sku) ||
        typeof cell.specRevision!=='string' || !artworkId.test(cell.specRevision)) return hold('row')
    // Never fill a missing value from the next line, even if the column or SKU matches.
    if (cell.page!==page || cell.row!==row) {
      if (cell.sku===sku || cell.specRevision===specRevision) return hold('row')
      continue
    }
    if (!sameProduct(selected,cell)) return hold('row')
    if (cell.legible!==true || typeof cell.value!=='string' || !cell.value.trim()) return hold('unreadable')
    const field=numeric.find(f=>f.id===cell.field)
    if (!field || cell.unit!==field.unit || cell.quantityUnit!=='個') return hold('unit')
    if (Object.hasOwn(specification.fields,field.id) || evidence.some(e=>e.column===cell.column)) return hold('duplicate')
    specification.fields[field.id]=cell.value
    evidence.push({field:field.id,column:cell.column,value:cell.value,unit:cell.unit})
  }
  if (numeric.some(f=>f.required && !Object.hasOwn(specification.fields,f.id))) return hold('unreadable')
  try {
    const draft=cleanSpec(specification)
    return {state:'draft',source:{kind:selected.kind,factoryId,version,sha256,page,row,sku,specRevision},
      evidence,fields:{quantity_unit:'個',spec_revision:specRevision,specification:draft,pending_fields:specIssues(draft)}} as const
  } catch {
    return hold('value')
  }
}

// The independently selected row and original PDF must come from the supply side.
// Page count and digest anchor the reading. No OCR, public projection or approval.
async function draft<K extends Origin,T extends {state:'hold'|'draft'}>(kind:K, selected:CupCatalogRow<K>,
  pdf:Uint8Array|null, reading:Reading<K>|null, parse:(row:CupCatalogRow<K>,reading:Reading<K>)=>T) {
  if (selected?.kind!==kind || typeof selected.factoryId!=='string' || !artworkId.test(selected.factoryId) ||
      !named(selected.version) || typeof selected.sha256!=='string' || !artworkDigest.test(selected.sha256) ||
      !(pdf instanceof Uint8Array) || !pdf.length || pdf.length>CATALOG_MAX_BYTES) return hold('source')
  if (!named(selected.sku) || typeof selected.specRevision!=='string' || !artworkId.test(selected.specRevision) ||
      !position(selected.row) || !position(selected.page)) return hold('row')
  if (!reading || !Array.isArray(reading.cells)) return hold('unreadable')
  const {from,to}=reading
  if (!position(from) || !position(to) || from>selected.page || to<selected.page ||
      to-from+1>CATALOG_PAGES_PER_READ) return hold('range')
  const result=parse(selected,reading)
  if (result.state==='hold') return result
  const bytes=new Uint8Array(pdf)
  if (createHash('sha256').update(bytes).digest('hex')!==selected.sha256) return hold('source')
  try {
    const doc=await PDFDocument.load(bytes,{updateMetadata:false,throwOnInvalidObject:true})
    const pages=doc.getPageCount()
    if (pages>CATALOG_MAX_PAGES || to>pages) return hold('range')
    const contents=doc.getPage(selected.page-1).node.Contents()
    if (!contents || !(contents instanceof PDFArray ? contents.size() : contents.getContentsSize())) return hold('unreadable')
  } catch {
    return hold('source')
  }
  return result
}

export function draftCupCatalog(selected:CupCatalogRow, pdf:Uint8Array|null, reading:Reading<'synthetic'>|null) {
  return draft('synthetic',selected,pdf,reading,readRow)
}

// 'approved' is the provenance of the input document, not an adoption decision.
export function draftFactoryCup(selected:CupCatalogRow<'approved'>, pdf:Uint8Array|null, reading:Reading<'approved'>|null) {
  return draft('approved',selected,pdf,reading,readRow)
}

// Film dimensions describe a roll. The quotation unit is a separate,
// explicit field on every reading, including the factory minimum.
export type FilmCatalogRow=CupCatalogRow<Origin> & Readonly<{quantityUnit:QuantityUnit}>
async function filmEvidence(scope:'comparison'|'candidate',row:FilmCatalogRow,pdf:Uint8Array|null,reading:Reading<Origin>,
  specification:PackageSpec,minimumUnits:number){
  if((row.kind!=='synthetic' && row.kind!=='approved') || !position(minimumUnits) || !isQuantityUnit(row.quantityUnit) ||
    specification.schema_version!==1 || specification.template!=='film' || specification.extra.length ||
    (scope==='comparison' && specIssues(specification).length) ||
    !same(cleanSpec(specification),specification))return hold('value')
  if(scope==='candidate'){
    // The roll construction can be read before the drawing arrives. No
    // machine, winding, print or food-use condition is inferred from it.
    const {layers,width,thickness}=specification.fields
    if(specification.drawing!==null || typeof layers!=='string' || !named(layers) || layers==='要確認' ||
      typeof width!=='number' || typeof thickness!=='number')return hold('value')
  }
  return draft(row.kind,row,pdf,reading,(_,source)=>{
    const fields=new Set([...Object.keys(specification.fields),'minimumUnits'])
    const columns=new Set<number>()
    for(const cell of source.cells){
      if(!cell || cell.kind!==row.kind || cell.factoryId!==row.factoryId || cell.version!==row.version ||
        cell.sha256!==row.sha256 || cell.page!==row.page || cell.row!==row.row || !sameProduct(cell,row))return hold('row')
      if(!position(cell.column) || columns.has(cell.column) || !fields.delete(cell.field))return hold('duplicate')
      columns.add(cell.column)
      if(cell.legible!==true || typeof cell.value!=='string' || !cell.value.trim())return hold('unreadable')
      const minimum=cell.field==='minimumUnits'
      const field=TEMPLATE_FIELDS.film.find(f=>f.id===cell.field)
      if((!minimum && !field) || cell.quantityUnit!==row.quantityUnit ||
        cell.unit!==(minimum?row.quantityUnit:field?.unit??''))return hold('unit')
      const value=minimum?minimumUnits:specification.fields[cell.field]
      if(typeof value==='number'){
        if(!/^\d+(?:\.\d+)?$/.test(cell.value))return hold('value')
        const [whole,fraction='']=cell.value.split('.')
        const decimals=fraction.replace(/0+$/,'')
        if(whole.replace(/^0+(?=\d)/,'')+(decimals?'.'+decimals:'')!==String(value))return hold('value')
      }else if(cell.value!==value)return hold('value')
    }
    return fields.size ? hold('unreadable') : {state:'draft'} as const
  })
}

export function draftFactoryFilm(row:FilmCatalogRow,pdf:Uint8Array|null,reading:Reading<Origin>,
  specification:PackageSpec,minimumUnits:number){
  return filmEvidence('comparison',row,pdf,reading,specification,minimumUnits)
}

export function draftFilmCandidate(...args:Parameters<typeof draftFactoryFilm>){
  return filmEvidence('candidate',...args)
}
