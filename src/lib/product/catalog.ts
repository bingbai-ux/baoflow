import { fitsProduct, sameProduct, type Basis, type CatalogOffer, type FactoryPacking, type Packing,
  type PriceBook, type Product, type ProductKey } from '../contracts/catalog'
import type { ClientScope, SupplyReader } from '../contracts/work'
import { specIssues } from '../process/package-spec'
import { validQuantity } from '../process/offer-format'
import { artworkId } from '../process/artwork'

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
}>

const positive = (v:unknown):v is number => typeof v==='number' && Number.isFinite(v) && v>0 && v<=1e9
const label = (s:unknown):s is string => typeof s==='string' && !!s && s===s.trim() && s.length<=120
  && !/^(?:未確認|未定|不明|確認中|仮|pending|unknown|tbd|n\/?a|-+)$/i.test(s.normalize('NFKC'))
  && !/[:@\\]|\p{Cc}|\/\/|\.\./u.test(s)
function evidence(b?:Basis):Basis {
  if (b?.kind!=='synthetic'||!label(b.reference)) throw Error('この見本には出典を確認できる合成データが必要です。')
  return {kind:b.kind,reference:b.reference}
}

// Positive projection, not a spread of a supplier record.
function publicProduct(p:Product):Product {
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
    unit:p.unit,material:p.material,standard:true,basis:evidence(p.basis),
    specification:{schema_version:1,template:'cup',
      fields:{capacity,rim,base,height,thickness,basisWeight,coating,lid,printing,foodContact,packing},
      drawing:{number:s.drawing.number,version:s.drawing.version,position:s.drawing.position},extra:[]},
  }
}

function matchingMaterial(product:Product,m:CupMaterial) {
  const f=product.specification.fields
  return !!m&&sameProduct(product,m)&&label(m.revision)&&m.name===product.material&&
    m.gramsPerSqM===f.basisWeight&&m.coating===f.coating&&m.thickness===f.thickness&&
    m.basis?.kind==='synthetic'&&label(m.basis.reference)
}

export function cupDimensions(product:Product,detail:CupDetail):CupDimensions {
  const {rim,base,height,thickness}=publicProduct(product).specification.fields
  if (!detail||!sameProduct(product,detail)) throw Error('口縁と底の図面がこの規格の版と一致しません。')
  if (!matchingMaterial(product,detail.material)) throw Error('この規格の素材の版が一致しません。')
  evidence(detail.basis)
  const {rollRadiusMm:rollRadius,floorInsetMm:floorInset}=detail
  if (!positive(rim)||!positive(base)||!positive(height)||!positive(thickness)||
      !positive(rollRadius)||!positive(floorInset)||rollRadius<=thickness||floorInset<=thickness||
      rim-4*rollRadius<=base || base<=4*thickness || floorInset+3*rollRadius>=height) {
    throw Error('口縁・側面・底の寸法が一致しません。図面を確認してください。')
  }
  return {rim,base,height,thickness,rollRadius,floorInset}
}

function publicPacking(product:Product,p:Packing|null) {
  if (!p||!fitsProduct(product,p)||!artworkId.test(p.packingRevision)||p.basis?.kind!=='synthetic'||
      !label(p.basis.reference) || !validQuantity(p.grossGrams) ||
      ![p.outerMm.length,p.outerMm.width,p.outerMm.height].every(positive)) return null
  // This one-SKU master has exactly one carton specification per revision.
  if (product.specification.fields.packing!==p.unitsPerCarton+'個箱入り') return null
  const {length,width,height}=p.outerMm
  return {sku:p.sku,specRevision:p.specRevision,packingRevision:p.packingRevision,unit:p.unit,
    unitsPerCarton:p.unitsPerCarton,outerMm:{length,width,height},grossGrams:p.grossGrams,basis:evidence(p.basis)}
}

export function inspectCup(offer:CatalogOffer,detail:CupDetail) {
  const product=publicProduct(offer.product)
  const dimensions=cupDimensions(product,detail)
  const carton=publicPacking(product,offer.packing)
  const cubicMetres=carton && carton.outerMm.length*carton.outerMm.width*carton.outerMm.height/1e9
  return {product,dimensions,carton,cubicMetres,materialRevision:detail.material.revision,
    materialReference:detail.material.basis.reference,detailReference:detail.basis.reference}
}

// Material, selected factory and revision must agree before the carton can be
// published. An unavailable carton must not carry a stale personal price book.
export function cupReader(source:CupSource):SupplyReader {
  return { async offer(scope,key):Promise<CatalogOffer|null> {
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
        !artworkId.test(p.priceRevision)||!Number.isFinite(Date.parse(p.expiresAt))||p.basis?.kind!=='synthetic'||
        !label(p.basis.reference)||!Array.isArray(p.tiers)||
        p.tiers.some(t=>!artworkId.test(t.quoteId)||t.unit!==p.unit||t.specRevision!==p.specRevision||
          t.priceRevision!==p.priceRevision||!positive(t.unitJpy)||!validQuantity(t.netJpy)||
          !validQuantity(t.quantity)||!validQuantity(t.grossJpy))) return {product,packing,price:null}
    // The consumer still runs reviewTier for quantity, expiry, tax and ambiguity.
    return {product,packing,price:{
      sku:p.sku,specRevision:p.specRevision,packingRevision:p.packingRevision,
      clientId:p.clientId,unit:p.unit,priceRevision:p.priceRevision,expiresAt:p.expiresAt,currency:p.currency,
      basis:evidence(p.basis),tiers:p.tiers.map(t=>({
        specRevision:t.specRevision,priceRevision:t.priceRevision,unit:t.unit,quoteId:t.quoteId,
        quantity:t.quantity,unitJpy:t.unitJpy,netJpy:t.netJpy,grossJpy:t.grossJpy,
      })),
    }}
  }}
}
