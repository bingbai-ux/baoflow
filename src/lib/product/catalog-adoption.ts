import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fitsProduct, sameProduct, type FactoryPacking, type Product } from '../contracts/catalog'
import { artworkId, artworkDigest, type Drawing } from '../process/artwork'
import { cleanSpec, specIssues } from '../process/package-spec'
import { validQuantity } from '../process/offer-format'
import { readProductionCheck } from './packing-check'
import { productTimestamp } from './catalog'
import { draftFactoryCup, type CupCatalogCell, type CupCatalogRow } from './catalog-evidence'
import { selectedCupLine, type CupLineKey, type CupLineSelection } from './catalog-selection'

type Located = CupCatalogRow<'approved'>
type Reading = NonNullable<Parameters<typeof draftFactoryCup>[2]>
type Authority = Pick<Located, 'factoryId'|'specRevision'|'sha256'> & Readonly<{
  id:string; drawingId:string; drawingDigest:string; status:'cleared'|'pending'|'revoked'
}>
// The adapter attests to the current *originals*, including drawing custody
// and the intersection of their validity periods. This is not a form payload.
export type CupCatalogOriginal = Readonly<{
  id:string; current:boolean; published:boolean; validFrom:string; expiresAt:string
  row:Located; pdf:Uint8Array|null; reading:Reading; cartonCells:readonly CupCatalogCell<'approved'>[]
  product:Product; carton:FactoryPacking; minimumUnits:number
  drawing:Drawing|null; rights:Authority|null
}>
type Decision = Readonly<{
  id:string; originalId:string; actorId:string; content:string
  action:'adopt'|'return'; reason:string|null
}>
type Entry = Readonly<{ original:CupCatalogOriginal; decision:Decision|null }>
type Link = Readonly<{ key:CupLineKey; originalId:string; decisionId:string; packingRevision:string }>
export interface CupCatalogStore {
  // Unique current decision and complete originals, never a cached last approval.
  read(id:string):Promise<Entry|null>
  // The existing quote-side record must pin a decision, never locate it by dimensions.
  forQuote(key:CupLineKey):Promise<readonly Link[]|null>
  // In one transaction recheck the authenticated admin, original, expiry,
  // prior decision and content. Append once or reject; do not overwrite history.
  decide?(expected:Entry, decision:Decision):Promise<'saved'|'conflict'>
}

const id = (x:unknown):x is string => typeof x==='string' && artworkId.test(x)
const restricted = { purchase:false, manufacture:false, publish:false } as const
type Issue = 'source'|'drawing'|'rights'|'specification'|'packing'|'expired'|'selection'|'decision'|'changed'
const held = (reason:Issue)=>({state:'held',reason,...restricted} as const)
function effective(original:CupCatalogOriginal) {
  const now = Date.now()*1000
  return original.current===true && original.published===true &&
    productTimestamp(original.validFrom)<=now && now<productTimestamp(original.expiresAt)
}

function fingerprint(value:unknown) {
  // jsonb does not preserve property order. The digest binds the comparison,
  // never establishes the reviewer or authorises a purchase.
  const text=JSON.stringify(value,(_,item)=>item && typeof item==='object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]])) : item)
  return createHash('sha256').update(text).digest('hex')
}

function packed(original:CupCatalogOriginal, occupied:number[]) {
  const {row,product,carton,cartonCells,minimumUnits}=original
  const p=carton.packing
  if(carton.factoryId!==row.factoryId || !fitsProduct(product,p) || !id(p.packingRevision) ||
     p.basis.kind!=='approved' || !p.basis.reference.trim() || !validQuantity(minimumUnits) ||
     !validQuantity(p.grossGrams) || product.specification.fields.packing!==p.unitsPerCarton+'個箱入り')return false
  const expected = new Map<string,[number,string]>([
    ['unitsPerCarton',[p.unitsPerCarton,'個']],['minimumUnits',[minimumUnits,'個']],
    ['length',[p.outerMm.length,'mm']],['width',[p.outerMm.width,'mm']],['height',[p.outerMm.height,'mm']],
    ['grossGrams',[p.grossGrams,'g']],
  ])
  const columns=new Set(occupied)
  for(const cell of cartonCells){
    const match=expected.get(cell.field)
    if(!match || !validQuantity(cell.column) || columns.has(cell.column) || cell.legible!==true ||
      cell.kind!==row.kind || cell.factoryId!==row.factoryId || cell.sha256!==row.sha256 ||
      cell.version!==row.version || cell.page!==row.page || cell.row!==row.row || !sameProduct(cell,row) ||
      cell.quantityUnit!=='個' || cell.unit!==match[1] || typeof cell.value!=='string' ||
      !/^\d+(\.\d+)?$/.test(cell.value) || Number(cell.value)!==match[0])return false
    columns.add(cell.column)
    expected.delete(cell.field)
  }
  return expected.size===0
}

async function inspect(o:CupCatalogOriginal) {
  if(!o.published || !o.current)return held('source')
  if(!effective(o))return held('expired')
  const {row,reading,product,carton:{packing},drawing,rights}=o
  const draft=await draftFactoryCup(row,o.pdf,reading)
  if(draft.state!=='draft')return held('source')
  const s=product.specification
  if(!id(product.catalogId) || !sameProduct(product,row) || product.unit!=='個' || product.standard!==true ||
    product.basis.kind!=='approved' || !product.basis.reference.trim() || !product.material.trim() ||
    s.schema_version!==1 || s.template!=='cup' || s.extra.length!==0 || specIssues(s).length ||
    !same(cleanSpec(s),s) || Object.entries(draft.fields.specification.fields).some(([k,v])=>s.fields[k]!==v) ||
    Object.entries(s.fields).some(([k,v])=>typeof v==='number' && !draft.evidence.some(e=>e.field===k)))return held('specification')
  if(!packed(o,draft.evidence.map(item=>item.column)))return held('packing')
  if(!drawing || !id(drawing.id) || !artworkDigest.test(drawing.sha256) || !s.drawing ||
     drawing.version!==s.drawing.version)return held('drawing')
  if(!rights || !id(rights.id) || rights.status!=='cleared' || rights.factoryId!==row.factoryId ||
     rights.specRevision!==row.specRevision || rights.sha256!==row.sha256 ||
     rights.drawingId!==drawing.id || rights.drawingDigest!==drawing.sha256)return held('rights')
  const {length,width,height}=packing.outerMm
  // Project explicitly. Never return PDF bytes, permission evidence, prices,
  // a path to a supplier document, or a drawing digest to either screen.
  return {state:'checked',spec:{
    sku:row.sku,specRevision:row.specRevision,catalogId:product.catalogId,unit:'個',
    material:product.material,fields:{...s.fields},drawing:{...s.drawing},minimumUnits:o.minimumUnits,
    packing:{packingRevision:packing.packingRevision,unitsPerCarton:packing.unitsPerCarton,
      outerMm:{length,width,height},grossGrams:packing.grossGrams},
  }} as const
}

async function admin(db:SupabaseClient) {
  const {data,error}=await db.auth.getUser()
  const actor=data?.user?.id
  if(error || !id(actor))return null
  const profile=await db.from('profiles').select('id,role',{count:'exact'}).eq('id',actor)
  return !profile.error && profile.count===1 && profile.data?.length===1 &&
    profile.data[0].id===actor && profile.data[0].role==='admin' ? actor : null
}

async function load(store:CupCatalogStore, originalId:string) {
  const entry=structuredClone(await store.read(originalId))
  if(!entry || entry.original.id!==originalId || (entry.decision!==null &&
    (entry.decision.originalId!==originalId || !id(entry.decision.id) || !id(entry.decision.actorId))))return null
  const {pdf,...metadata}=entry.original
  const content=fingerprint(metadata)
  const checked=await inspect(entry.original)
  return {entry,content,checked,reviewKey:fingerprint([content,entry.decision])}
}

type Intent = Readonly<{id:string} & (
  { action:'inspect' } | { action:'adopt'; reviewKey:string } | { action:'return'; reviewKey:string; reason:string }
)>

/** Server composition only. A missing store cannot enable writes or reuse. */
export function bindCupCatalog(db:SupabaseClient, store?:CupCatalogStore|null) {
  async function review(request:Intent) {
    let pending:string|null=null
    const unknown=()=>({state:'unknown',decisionId:pending,...restricted} as const)
    try {
      if(typeof window!=='undefined' || !store || !id(request?.id))return held('source')
      const intent={...request}
      const actorId=await admin(db)
      if(!actorId)return held('selection')
      const before=await load(store,intent.id)
      if(!before || !same(intent,request) || actorId!==await admin(db))return held('changed')
      const {entry,checked,reviewKey,content}=before
      if(intent.action==='inspect'){
        const {factoryId,version,page,row}=entry.original.row
        return {state:'review',reviewKey,factoryId,version,page,row,checked,
          decision:entry.decision?.action??null,...restricted} as const
      }
      if(!store.decide || intent.reviewKey!==reviewKey ||
         (intent.action!=='adopt' && intent.action!=='return') || entry.decision?.action==='return')return held('decision')
      if(intent.action==='adopt'){
        if(checked.state==='held')return checked
        if(entry.decision || !effective(entry.original))return held('decision')
      }else if(typeof intent.reason!=='string' || !intent.reason.trim() || intent.reason.length>1000)return held('decision')
      const decision:Decision={id:randomUUID(),actorId,originalId:intent.id,action:intent.action,
        content,reason:intent.action==='return'?intent.reason.trim():null}
      pending=decision.id
      const saved=await store.decide(entry,structuredClone(decision))
      if(saved==='conflict')return held('changed')
      const after=await load(store,intent.id)
      if(saved!=='saved' || !after || !same(decision,after.entry.decision) || after.content!==content ||
         actorId!==await admin(db) || (decision.action==='adopt' && after.checked.state!=='checked'))return unknown()
      return {state:decision.action==='adopt'?'adopted':'returned',decisionId:decision.id,...restricted} as const
    }catch{return pending?unknown():held('source')}
  }

  async function read(selection:CupLineSelection) {
    try {
      if(typeof window!=='undefined' || !store)return held('source')
      const key={...selection}
      const line=await selectedCupLine(db,key)
      if(!line)return held('selection')
      const links=structuredClone(await store.forQuote({...line.key}))
      const link=links?.[0]
      if(!Array.isArray(links) || links.length!==1 || !link || !same(link.key,line.key) ||
        !id(link.originalId) || !id(link.decisionId))return held('decision')
      const current=await load(store,link.originalId)
      if(!current)return held('source')
      const {checked,entry,content}=current
      if(checked.state==='held')return checked
      const {original,decision}=entry
      if(decision?.action!=='adopt' || decision.id!==link.decisionId || decision.content!==content ||
         original.row.factoryId!==line.key.factoryId || original.row.specRevision!==line.key.specRevision ||
         original.carton.packing.packingRevision!==link.packingRevision)return held('decision')
      if(!same(line.specification,original.product.specification) || !same(line.diagram,original.drawing))return held('specification')
      const {unitsPerCarton,outerMm,grossGrams}=checked.spec.packing
      if(line.minimumUnits!==original.minimumUnits || !same(line.packing,{count:unitsPerCarton,
        widthCm:outerMm.width/10,depthCm:outerMm.length/10,heightCm:outerMm.height/10,grossKg:grossGrams/1000}))
        return held('packing')
      if('order' in key && (await readProductionCheck(db,key)).packing.state!=='match')return held('packing')
      if(!same(links,await store.forQuote({...line.key})) || !same(entry,structuredClone(await store.read(link.originalId))) ||
         !same(line,await selectedCupLine(db,key)) || !same(selection,key) || !effective(original))return held('changed')
      return {state:'adopted',decisionId:decision.id,spec:checked.spec,...restricted} as const
    }catch{return held('source')}
  }
  return {review,read}
}
