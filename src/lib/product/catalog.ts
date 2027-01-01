import { fitsProduct, sameProduct, type Basis, type CatalogOffer, type FactoryPacking, type Packing,
  type PriceBook, type Product, type ProductKey } from '../contracts/catalog'
import type { ClientScope, SupplyReader } from '../contracts/work'
import { specIssues } from '../process/package-spec'
import { validQuantity } from '../process/offer-format'
import { artworkId, artworkDigest, type Drawing } from '../process/artwork'

// Local exercise only. The drawing gives outside dimensions but not the
// rolled bead or the recessed base. Both require separate explicit values.
export type CupDetail = ProductKey & Readonly<{
  rollRadiusMm:number; floorInsetMm:number; basis:Basis; material:CupMaterial
}>
export type CupDimensions = Readonly<{
  rim:number; base:number; height:number; thickness:number; rollRadius:number; floorInset:number
}>
export type CupMaterial = ProductKey & Readonly<{
  revision:string; name:string; coating:string; thickness:number; gramsPerSqM:number; basis:Basis
}>
// Independently pin the material and presentation dimensions to the drawing.
// A new catalog revision must never pick up these values automatically.
const drawingD1={sku:'DEMO-CUP-350',specRevision:'10000000-0000-4000-8000-000000000006'}
export const sampleD1:CupDetail={
  ...drawingD1,rollRadiusMm:1.65,floorInsetMm:4,basis:{kind:'synthetic',reference:'DEMO-CUP / 表示用 D1'},
  material:{...drawingD1,revision:'M1',name:'紙',coating:'片面PE',thickness:.35,gramsPerSqM:320,
    basis:{kind:'synthetic',reference:'DEMO-PAPER / M1'}},
}
export type CupSource = Readonly<{
  buyer:ClientScope; product:Product; material:CupMaterial
  supply:Readonly<{factoryId:string; packingRevision:string}>
  cartons:readonly (FactoryPacking & {materialRevision:string})[]
  price:PriceBook|null
  pricing?:CupPricing|null
}>

const positive = (v:unknown):v is number => typeof v==='number' && Number.isFinite(v) && v>0 && v<=1e9
const label = (s:unknown):s is string => typeof s==='string' && !!s && s===s.trim() && s.length<=120
  && !/^(?:未確認|未定|不明|確認中|仮|pending|unknown|tbd|n\/?a|-+)$/i.test(s.normalize('NFKC'))
  && !/[:@\\]|\p{Cc}|\/\/|\.\./u.test(s)
type Origin='synthetic'|'approved'
function evidence(b:Basis,expected:Origin='synthetic'):Basis {
  if (b?.kind!==expected||!label(b.reference)) throw Error('規格と見本の出典を確認してください。')
  return {kind:b.kind,reference:b.reference}
}

// Positive projection, not a spread of a supplier record.
function publicProduct(p:Product,expected:Origin='synthetic'):Product {
  const s=p.specification
  if (s?.template!=='cup'||s.schema_version!==1||!s.fields||!Array.isArray(s.extra)||s.extra.length||
    !s.drawing||![s.drawing.number,s.drawing.version,s.drawing.position].every(label)) {
    throw Error('紙カップの図面番号・版と参照位置を確認してください。')
  }
  const {capacity,rim,base,height,thickness,basisWeight,coating,lid,printing,foodContact,packing}=s.fields
  if (![rim,base,height,thickness].every(positive)) throw Error('口径・底径・高さ・紙厚が未確認のため、立体見本を表示できません。')
  if (![p.name,p.sku,p.specRevision,p.catalogId,coating,lid,foodContact,packing].every(label) ||
      !artworkId.test(p.catalogId)||!artworkId.test(p.specRevision)||p.standard!==true||p.unit!=='個'||
      capacity!==350||p.material!=='紙'||printing!=='単色'||!positive(basisWeight)||
      specIssues(s).length) throw Error('350mlの標準規格・素材・単位を確認してください。')
  return {
    name:p.name,sku:p.sku,specRevision:p.specRevision,catalogId:p.catalogId,
    unit:p.unit,material:p.material,standard:true,basis:evidence(p.basis,expected),
    specification:{schema_version:1,template:'cup',
      fields:{capacity,rim,base,height,thickness,basisWeight,coating,lid,printing,foodContact,packing},
      drawing:{number:s.drawing.number,version:s.drawing.version,position:s.drawing.position},extra:[]},
  }
}

function matchingMaterial(product:Product,m:CupMaterial,expected:Origin='synthetic') {
  const f=product.specification.fields
  return !!m&&sameProduct(product,m)&&label(m.revision)&&m.name===product.material&&
    m.gramsPerSqM===f.basisWeight&&m.coating===f.coating&&m.thickness===f.thickness&&
    m.basis?.kind===expected&&label(m.basis.reference)
}

// The specification can be recorded before the drawing dimensions are known.
export function matchesCatalogMaterial(product:Product,material:CupMaterial) {
  return matchingMaterial(product,material,'approved') && label(material.name) &&
    label(material.coating) && positive(material.gramsPerSqM) && positive(material.thickness)
}

export function cupDimensions(product:Product,detail:CupDetail):CupDimensions {
  return dimensionsFor(publicProduct(product),detail,'synthetic')
}

function dimensionsFor(product:Product,detail:CupDetail,expected:Origin):CupDimensions {
  const {rim,base,height,thickness}=product.specification.fields
  if (!detail||!sameProduct(product,detail)) throw Error('口縁と底の図面がこの規格の版と一致しません。')
  if (!matchingMaterial(product,detail.material,expected)) throw Error('この規格の素材の版が一致しません。')
  evidence(detail.basis,expected)
  const {rollRadiusMm:rollRadius,floorInsetMm:floorInset}=detail
  if (!positive(rim)||!positive(base)||!positive(height)||!positive(thickness)||
      !positive(rollRadius)||!positive(floorInset)||rollRadius<=thickness||floorInset<=thickness||
      rim-4*rollRadius<=base || base<=4*thickness || floorInset+3*rollRadius>=height) {
    throw Error('口縁・側面・底の寸法が一致しません。図面を確認してください。')
  }
  return {rim,base,height,thickness,rollRadius,floorInset}
}

function publicPacking(product:Product,p:Packing|null,expected:Origin='synthetic') {
  if (!p||!fitsProduct(product,p)||!artworkId.test(p.packingRevision)||p.basis?.kind!==expected||
      !label(p.basis.reference) || !validQuantity(p.grossGrams) ||
      ![p.outerMm.length,p.outerMm.width,p.outerMm.height].every(positive)) return null
  // This one-SKU master has exactly one carton specification per revision.
  if (product.specification.fields.packing!==p.unitsPerCarton+'個箱入り') return null
  const {length,width,height}=p.outerMm
  return {sku:p.sku,specRevision:p.specRevision,packingRevision:p.packingRevision,unit:p.unit,
    unitsPerCarton:p.unitsPerCarton,outerMm:{length,width,height},grossGrams:p.grossGrams,basis:evidence(p.basis,expected)}
}

function inspect(offer:CatalogOffer,detail:CupDetail,expected:Origin) {
  const product=publicProduct(offer.product,expected)
  const dimensions=dimensionsFor(product,detail,expected)
  const carton=publicPacking(product,offer.packing,expected)
  const cubicMetres=carton && carton.outerMm.length*carton.outerMm.width*carton.outerMm.height/1e9
  return {product,dimensions,carton,cubicMetres,materialRevision:detail.material.revision,
    materialReference:detail.material.basis.reference,detailReference:detail.basis.reference}
}

export function inspectCup(offer:CatalogOffer,detail:CupDetail) {
  return inspect(offer,detail,'synthetic')
}

// Rendering only. The customer and adoption checks live on the server. No
// synthetic reference, price, or missing carton can enter this projection.
export function inspectQuoteCup(offer:CatalogOffer,detail:CupDetail) {
  const item=inspect(offer,detail,'approved')
  if(!item.carton||offer.price!==null)throw Error('見積用の規格と梱包を確認してください。')
  return {...item,carton:item.carton}
}

// Review happens on the supply side. Nothing here grants clearance or routes a
// document to a client. References resolve to immutable records in the exercise.
export type CupRevision=Readonly<{
  product:Product
  detail:CupDetail
  carton:FactoryPacking & {materialRevision:string}
  minimumUnits:number
  diagram?:Drawing|null
}>
type Reference=Readonly<{
  specRevision:string; materialRevision:string; packingRevision:string; factoryId:string; content:string
}>
function inspectMaster(check:typeof inspectCup,{product,detail,carton,minimumUnits}:CupRevision) {
  const {packing}=carton
  const inspected=check({product,packing,price:null},detail)
  if (!inspected.carton||!artworkId.test(carton.factoryId)||carton.materialRevision!==detail.material.revision||
      !Number.isSafeInteger(minimumUnits)||minimumUnits<=0) throw Error('工場ごとの梱包版・素材・最低数量を確認してください。')
  return inspected
}

// Keep exercises and adopted originals disjoint throughout the comparison.
export const checkMaster=inspectMaster.bind(null,inspectCup)
export const checkAdoptedMaster=inspectMaster.bind(null,inspectQuoteCup)

// inspectCup builds these public fields explicitly in a fixed order. No raw
// supplier object, proof, quotation or file identity is sent to the preview.
export function publicContent(item:ReturnType<typeof inspectCup>) {
  return JSON.stringify([item.product,item.dimensions,item.carton,item.materialRevision,
    item.materialReference,item.detailReference])
}

// This comparison value is taken when the existing evidence is reviewed.
// It is not a signature or a user-supplied proof of approval.
export function reviewContent(master:CupRevision,item:ReturnType<typeof inspectCup>) {
  const file=master.diagram
  if (!file||!artworkId.test(file.id)||!artworkDigest.test(file.sha256)||
      file.version!==item.product.specification.drawing?.version) return null
  return JSON.stringify([publicContent(item),master.carton.factoryId,master.minimumUnits,
    file.id,file.version,file.sha256])
}

export function reviewedCup(master:CupRevision):Reference {
  const item=checkMaster(master)
  const content=reviewContent(master,item)
  if (!content) throw Error('図面の原本と規格の版を確認してください。')
  return {content,specRevision:master.product.specRevision,materialRevision:item.materialRevision,
    packingRevision:master.carton.packing.packingRevision,factoryId:master.carton.factoryId}
}

export function productTimestamp(at:string) {
  if (typeof at!=='string'||!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(at))
    return NaN
  const day=Date.parse(at.slice(0,10))
  if (!Number.isFinite(day)||new Date(day).toISOString().slice(0,10)!==at.slice(0,10)) return NaN
  const extra=at.match(/\.(\d+)/)?.[1].padEnd(6,'0').slice(3)
  const value=Date.parse(at)*1000+Number(extra??0)
  return Number.isSafeInteger(value)?value:NaN
}

type CupPricing=Readonly<{master:CupRevision;original:string}>
function priceTerms(price:PriceBook) {
  return [price.clientId,price.sku,price.specRevision,price.packingRevision,price.priceRevision,price.unit,
    price.currency,price.expiresAt,price.basis.kind,price.basis.reference,price.tiers.map(t=>[
      t.specRevision,t.priceRevision,t.quoteId,t.unit,t.quantity,t.unitJpy,t.netJpy,t.grossJpy])]
}

// Record once with the initial pricing decision. The original stays on the
// supply side. Do not regenerate it from a later request or a basket.
export function captureCupPricing(master:CupRevision,price:PriceBook):CupPricing {
  if(!Number.isFinite(productTimestamp(price.expiresAt)))throw Error('価格の有効期限の日時と時差を確認してください。')
  const original=JSON.stringify([reviewedCup(master).content,priceTerms(price)])
  // The price record may be stored separately from the artwork master.
  return {original,master}
}

// A catalog read is not evidence that the drawing repository still has the
// same original. The recipient supplies its own independently reloaded record.
export function matchesCupPricing(source:CupSource,master:CupRevision|null) {
  const {pricing,price}=source
  if(!master||!price||!pricing?.master||!pricing.original)return false
  try{
    const current=reviewedCup(master).content
    return current===reviewedCup(pricing.master).content&&
      pricing.original===JSON.stringify([current,priceTerms(price)])
  }catch{
    // An incomplete or inconsistent drawing is a quote hold, never a sale.
    return false
  }
}
function currentPrice(pricing:CupPricing|null|undefined,product:Product,carton:CupRevision['carton'],
  material:CupMaterial,price:PriceBook) {
  const master=pricing?.master
  const detail=master?.detail
  if (!master||!detail||!matchingMaterial(product,detail.material)||
      detail.material.revision!==material.revision||detail.material.basis.reference!==material.basis.reference||
      price.tiers.some(t=>t.quantity<master.minimumUnits))return false
  try {
    const content=reviewContent(master,checkMaster(master))
    if(!content||pricing.original!==JSON.stringify([content,priceTerms(price)]))return false
    const presented={...master,product,carton}
    return content===reviewContent(presented,checkMaster(presented))
  } catch {
    // An invalid private copy must withhold the price, even when the public carton is valid.
    return false
  }
}

// Material, selected factory and revision must agree before the carton can be
// published. An unavailable carton must not carry a stale personal price book.
export function cupOfferFor(source:CupSource,scope:ClientScope,key:ProductKey):CatalogOffer|null {
  if (scope?.role!=='client'||!artworkId.test(scope.actorId)||!artworkId.test(scope.clientId)||
      source.buyer.role!=='client'||source.buyer.actorId!==scope.actorId||
      source.buyer.clientId!==scope.clientId||!key||!sameProduct(source.product,key)) return null
  const product=publicProduct(source.product),m=source.material
  if (!matchingMaterial(product,m)) return null
  const selected=source.cartons.filter(c=>c.packing?.packingRevision===source.supply.packingRevision)
  const row=selected[0]
  const packing=selected.length===1&&artworkId.test(row.factoryId)&&row.factoryId===source.supply.factoryId&&
    row.materialRevision===m.revision?publicPacking(product,row.packing):null
  const p=source.price
  if (!packing||!p||!sameProduct(product,p)||p.clientId!==scope.clientId||
      p.packingRevision!==packing.packingRevision||p.unit!==product.unit||p.currency!=='JPY'||
      !artworkId.test(p.priceRevision)||!Number.isFinite(productTimestamp(p.expiresAt))||p.basis?.kind!=='synthetic'||
      !label(p.basis.reference)||!Array.isArray(p.tiers)||
      p.tiers.some(t=>!artworkId.test(t.quoteId)||t.unit!==p.unit||t.specRevision!==p.specRevision||
        t.priceRevision!==p.priceRevision||!positive(t.unitJpy)||!validQuantity(t.netJpy)||
        !validQuantity(t.quantity)||!validQuantity(t.grossJpy))||
      !currentPrice(source.pricing,product,row,m,p)) return {product,packing,price:null}
  // The consumer still runs reviewTier for quantity, expiry, tax and ambiguity.
  return {product,packing,price:{
    sku:p.sku,specRevision:p.specRevision,packingRevision:p.packingRevision,
    clientId:p.clientId,unit:p.unit,priceRevision:p.priceRevision,expiresAt:p.expiresAt,currency:p.currency,
    basis:evidence(p.basis),tiers:p.tiers.map(t=>({
      specRevision:t.specRevision,priceRevision:t.priceRevision,unit:t.unit,quoteId:t.quoteId,
      quantity:t.quantity,unitJpy:t.unitJpy,netJpy:t.netJpy,grossJpy:t.grossJpy,
    })),
  }}
}

export function cupReader(source:CupSource):SupplyReader {
  return {async offer(scope,key){return cupOfferFor(source,scope,key)}}
}
