import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fitsProduct, sameProduct, type FactoryPacking, type Product, type ProductKey } from '../contracts/catalog'
import type { ClientScope, StaffScope } from '../contracts/work'
import { customerWorkspace } from '../portal/customer-workspace'
import { artworkId, artworkDigest, type Drawing } from '../process/artwork'
import { cleanSpec, specIssues, type PackageSpec } from '../process/package-spec'
import { validQuantity } from '../process/offer-format'
import { readSupply, type SupplyTerms } from '../process/supply-terms'
import { namedPlace } from './factory-reply'
import { readProductionCheck } from './packing-check'
import { inspectQuoteCup, matchesCatalogMaterial, productTimestamp, type CupDetail, type CupMaterial, type CupRevision } from './catalog'
import { draftFactoryCup, draftFactoryFilm, draftFilmCandidate, type CupCatalogCell, type CupCatalogRow, type FilmCatalogRow } from './catalog-evidence'
import { orderedCupLine, selectedCupLine, selectedCupReply, type CupLineKey, type CupLineSelection } from './catalog-selection'
import { selectedFilmLine, type FilmLineKey, type FilmSelection } from './film-selection'

type Located = CupCatalogRow<'approved'>
type Reading = NonNullable<Parameters<typeof draftFactoryCup>[2]>
type Authority = Pick<Located, 'factoryId'|'specRevision'|'sha256'> & Readonly<{
  id:string; drawingId:string; drawingDigest:string; status:'cleared'|'pending'|'revoked'
}>
// The adapter attests to the current *originals*, including drawing custody
// and the intersection of their validity periods. This is not a form payload.
type RegisteredEdition=Readonly<{id:string;validFrom:string;expiresAt:string}>
type CatalogBasis = RegisteredEdition & Readonly<{
  current:boolean; published:boolean
  row:Pick<Located,'factoryId'|'version'|'page'|'row'>; pdf:Uint8Array|null
  // Only the supplier-side owner may link newly arrived evidence to one
  // registered candidate. Never take this pointer from the reviewer.
  registration?:RegisteredEdition
}>
export type CupCatalogOriginal = CatalogBasis & Readonly<{
  row:Located; reading:Reading; cartonCells:readonly CupCatalogCell<'approved'>[]
  product:Product; carton:FactoryPacking & {materialRevision?:string}; minimumUnits:number
  material?:CupMaterial
  drawing:Drawing|null; rights:Authority|null
  // Optional for ordinary catalog records. If present, these dimensions
  // and the exact material are included in the administrator's fingerprint.
  studio?:Readonly<{shapeRevision:string;detail:CupDetail}>
}>
type Decision = Readonly<{
  id:string; originalId:string; actorId:string; content:string
  action:'adopt'|'return'; reason:string|null
}>
type Entry<T> = Readonly<{ original:T; decision:Decision|null }>
// The quote owner retains these references when the original answer is
// selected. A PO or print lookup has its own independent confirmation.
export type CupReplyPin=Readonly<{
  salesId:string;invitationId:string;confirmationId:string;confirmationRevision:string
}>
type Link = Readonly<{
  key:CupLineKey; originalId:string; decisionId:string; packingRevision:string
  reply?:CupReplyPin;factoryReviewId?:string
}>
export function matchesCupReply(pin:CupReplyPin|undefined,line:NonNullable<Awaited<ReturnType<typeof selectedCupLine>>>){
  if(!('invitationId' in line)||!id(line.invitationId))return false
  return same(pin,{salesId:line.actor,invitationId:line.invitationId,confirmationId:line.confirmationId,
    confirmationRevision:line.revision} satisfies CupReplyPin)
}
// The owner locks the authenticated profile, supplier issue, current
// entry and linked registration together, including absence. Keep them
// current through commit. A null selection means conflict, never a write.
// Append only the selected change once. Throw on an uncertain commit.
type CatalogChange=Readonly<{kind:'register';actorId:string}|{kind:'decide';decision:Decision}>
type CatalogTransaction<T>=(key:Readonly<{id:string;registrationId:string|null}>,select:(locked:Readonly<{
  actor:StaffScope|null;proposal:T|null;entry:Entry<T>|null;registration:Entry<T>|null
}>)=>Promise<CatalogChange|null>)=>Promise<'saved'|'conflict'>

interface CatalogDecisions<T extends CatalogBasis> {
  transaction?:CatalogTransaction<T>
  // Unique current decision and complete originals, never a cached last approval.
  read(id:string):Promise<Entry<T>|null>
  // In one transaction recheck the authenticated admin, original, expiry,
  // prior decision and content, including the linked registration if present.
  // Append once or reject; do not overwrite history.
  decide?(expected:Entry<T>, decision:Decision):Promise<'saved'|'conflict'>
}
export type CupCatalogCandidate=CupCatalogOriginal & Readonly<{material:CupMaterial;carton:CupRevision['carton']}>
interface CatalogRegistration<T extends CatalogBasis>{
  // The same unique, current supplier proposal before and after registration.
  // Resolve the catalog item and material by their keys, never by name.
  proposal?(id:string):Promise<T|null>
  // Under the same lock recheck admin, live proposal, any linked registration
  // and absence of an entry at the new ID.
  // Insert once into read() with decision:null. Never replace a row or decide.
  register?(expected:T,actorId:string):Promise<'saved'|'conflict'>
}
export interface CupCatalogStore extends CatalogDecisions<CupCatalogOriginal>, CatalogRegistration<CupCatalogCandidate> {
  read:AdoptionCatalog['read']
  // The existing quote-side record must pin a decision, never locate it by dimensions.
  forQuote(key:CupLineKey):Promise<readonly Link[]|null>
}

export type PrintCatalog=Pick<CupCatalogStore,'read'|'forQuote'>
export type PrintAdoption=Readonly<{decision:Decision;shapeRevision:string}>
// A live owner can attach one signal per edition, including the earlier
// registration. It is not part of the signed decision or stored evidence.
export type AdoptionCatalog=Readonly<{
  read(id:string):Promise<(Entry<CupCatalogOriginal>&{readonly invalidated?:AbortSignal})|null>
}>

const id = (x:unknown):x is string => typeof x==='string' && artworkId.test(x)
const restricted = { purchase:false, manufacture:false, publish:false } as const
type Issue = 'source'|'drawing'|'rights'|'specification'|'packing'|'expired'|'selection'|'decision'|'changed'
const held = (reason:Issue)=>({state:'held',reason,...restricted} as const)
function currentCatalog(original:Pick<CatalogBasis,'validFrom'|'expiresAt'|'current'|'published'>) {
  const now = Date.now()*1000
  return original.current===true && original.published===true &&
    productTimestamp(original.validFrom)<=now && now<productTimestamp(original.expiresAt)
}

// A server-side permission to display one adopted revision, not permission
// for a customer's artwork, publication, production or purchase.
export type StudioGrant=Pick<CatalogBasis,'validFrom'|'expiresAt'|'current'|'published'> & ProductKey & Readonly<{
  buyer:ClientScope; purpose:'quote-preview'; decision:Decision; factoryId:string; catalogId:string
  drawing:Drawing; rightsId:string; shapeRevision:string; materialRevision:string; packingRevision:string
}>
export interface CustomerCupStudioSource extends Pick<CupCatalogStore,'read'> {
  forBuyer(buyer:ClientScope,key:ProductKey):Promise<readonly StudioGrant[]|null>
}

async function customer(db:SupabaseClient):Promise<ClientScope|null>{
  const {data,error}=await db.auth.getUser()
  if(error||!id(data.user?.id))return null
  const {actorId,companyId}=await customerWorkspace(db)
  return actorId===data.user.id&&id(companyId)?{role:'client',actorId,clientId:companyId}:null
}

// Only explicitly public labels and fields go to the browser. Do not pass
// supplier references, drawings, price books or grants through to the editor.
function studioProps(scope:ClientScope,o:CupCatalogOriginal,grant:StudioGrant) {
  const {studio,product,carton}=o
  if(!studio||!sameProduct(grant,product)||grant.catalogId!==product.catalogId||
    grant.factoryId!==carton.factoryId||grant.packingRevision!==carton.packing.packingRevision||
    !same(grant.drawing,o.drawing)||grant.rightsId!==o.rights?.id||
    grant.materialRevision!==studio.detail.material.revision||grant.shapeRevision!==studio.shapeRevision)return null
  const {detail,shapeRevision}=studio
  const item=inspectQuoteCup({product,packing:carton.packing,price:null},detail)
  const {sku,specRevision}=item.product
  const {material,rollRadiusMm,floorInsetMm}=detail
  const basis=(reference:string)=>({kind:'approved',reference} as const)
  const offer={product:{...item.product,basis:basis(sku)},price:null,
    packing:{...item.carton,basis:basis(item.carton.packingRevision)}}
  const surface:CupDetail={sku,specRevision,rollRadiusMm,floorInsetMm,basis:basis(shapeRevision),
    material:{sku,specRevision,name:material.name,revision:material.revision,coating:material.coating,
      gramsPerSqM:material.gramsPerSqM,thickness:material.thickness,basis:basis(material.revision)}}
  inspectQuoteCup(offer,surface)
  // This is an equality check only. Authenticate and load the active grant
  // again before confirming a quantity, even if these labels still match.
  const quoteEdition=fingerprint([grant,o.validFrom,o.expiresAt])
  return {scope,offer,detail:surface,quoteOnly:true,mark:null,quoteEdition} as const
}

export async function readCustomerCupStudio(db:SupabaseClient,selection:ProductKey,
  source?:CustomerCupStudioSource|null){
  const unavailable={state:'held',props:null,...restricted} as const
  try{
    if(typeof window!=='undefined'||!source)return unavailable
    const key={sku:selection.sku,specRevision:selection.specRevision}
    if(!same(key,selection)||!id(key.specRevision)||!sameProduct(key,key))return unavailable
    const scope=await customer(db)
    if(!scope)return unavailable
    const grants=structuredClone(await source.forBuyer({...scope},{...key}))
    const grant=grants?.[0]
    if(!Array.isArray(grants)||grants.length!==1||!grant||!same(scope,grant.buyer)||
       !sameProduct(grant,key)||grant.purpose!=='quote-preview'||!currentCatalog(grant)||
       grant.decision?.actorId===scope.actorId)return unavailable
    const adopted=await adoptedEdition(source,grant)
    if(!adopted)return unavailable
    const {entry}=adopted,{original}=entry
    const props=studioProps(scope,original,grant)
    if(!props||!await unchangedCup(entry,source)||
       !same(grants,await source.forBuyer({...scope},{...key}))||!same(scope,await customer(db))||
       !same(key,selection)||!currentCatalog(original)||!currentCatalog(grant))return unavailable
    return {state:'quote',props,...restricted} as const
  }catch{return unavailable}
}

// The editor only asks for the current product and quantity. Local graphics,
// ink settings and customer declarations never leave the device. This is not
// a submission, a manufacturing approval or an entry into the order cart.
export type CupQuoteCheck=ProductKey & Readonly<{edition:string;quantity:number}>
export type ReadCupQuote=(input:CupQuoteCheck)=>ReturnType<typeof readCustomerCupQuote>
export async function readCustomerCupQuote(db:SupabaseClient,input:CupQuoteCheck,
  source?:CustomerCupStudioSource|null) {
  const unavailable={state:'held',...restricted} as const
  try {
    if(typeof window!=='undefined'||!source)return unavailable
    const {sku,specRevision,edition,quantity}=input
    const request={sku,specRevision,edition,quantity}
    if(!same(request,input)||typeof edition!=='string'||!/^[0-9a-f]{64}$/.test(edition)||
       !validQuantity(quantity))return unavailable
    const current=await readCustomerCupStudio(db,{sku,specRevision},source)
    if(current.state!=='quote'||current.props.quoteEdition!==edition||!same(request,input))return unavailable
    const {unit,unitsPerCarton}=current.props.offer.packing
    // A partial carton is a request for review. Never increase the number
    // of units to the next full carton or infer prices from another tier.
    return {state:'draft',...request,unit,cartons:Math.floor((quantity-1)/unitsPerCarton)+1,
      partial:quantity%unitsPerCarton!==0,...restricted} as const
  } catch {return unavailable}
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

async function inspectSpecification(o:CupCatalogOriginal) {
  if(!o.published || !o.current)return held('source')
  if(!currentCatalog(o))return held('expired')
  const {row,reading,product}=o
  const draft=await draftFactoryCup(row,o.pdf,reading)
  if(draft.state!=='draft')return held('source')
  const s=product.specification
  if(!id(product.catalogId) || !sameProduct(product,row) || product.unit!=='個' || product.standard!==true ||
    product.basis.kind!=='approved' || !product.basis.reference.trim() || !product.material.trim() ||
    s.schema_version!==1 || s.template!=='cup' || s.extra.length!==0 || specIssues(s).length ||
    !same(cleanSpec(s),s) || Object.entries(draft.fields.specification.fields).some(([k,v])=>s.fields[k]!==v) ||
    Object.entries(s.fields).some(([k,v])=>typeof v==='number' && !draft.evidence.some(e=>e.field===k)))return held('specification')
  if(!packed(o,draft.evidence.map(item=>item.column)))return held('packing')
  if(o.material!==undefined || o.carton.materialRevision!==undefined){
    if(!o.material || !matchesCatalogMaterial(product,o.material) ||
       (o.studio && !same(o.studio.detail.material,o.material)))return held('specification')
    if(o.carton.materialRevision!==o.material.revision)return held('packing')
  }
  return null
}

// Only add previously missing evidence. Compare the complete registered row,
// including the actual PDF, material and carton, not just the SKU or labels.
async function linkedEdition<T extends CatalogBasis>(o:T,store:Pick<CatalogDecisions<T>,'read'>,
  additions:(base:T)=>Partial<T>|null){
  const {registration,...edition}=o
  if(registration===undefined)return true
  if(!registration||!id(registration.id)||registration.id===o.id||
    !(productTimestamp(registration.validFrom)<=productTimestamp(o.validFrom)&&
      productTimestamp(o.expiresAt)<=productTimestamp(registration.expiresAt)))return false
  const prior=structuredClone(await store.read(registration.id))
  if(!prior||prior.decision!==null||!currentCatalog(prior.original))return false
  const base=prior.original
  if(base.registration!==undefined||!same(registration,{id:base.id,validFrom:base.validFrom,expiresAt:base.expiresAt}))return false
  const extra=additions(base)
  return !!extra&&same(edition,{...base,id:o.id,validFrom:o.validFrom,expiresAt:o.expiresAt,...extra})
}

function matchesRegistration(o:CupCatalogOriginal,store:Pick<PrintCatalog,'read'>){
  return linkedEdition(o,store,base=>{
    if(!o.material||base.drawing!==null||base.rights!==null||base.product.specification.drawing!==null||
      (base.studio&&!same(base.studio,o.studio)))return null
    return {drawing:o.drawing,rights:o.rights,
      product:{...base.product,specification:{...base.product.specification,drawing:o.product.specification.drawing}},
      ...(o.studio?{studio:o.studio}:{})}
  })
}

async function unchangedCup(entry:Entry<CupCatalogOriginal>,store:Pick<PrintCatalog,'read'>){
  return same(entry,structuredClone(await store.read(entry.original.id)))&&await matchesRegistration(entry.original,store)
}

async function inspect(o:CupCatalogOriginal,store:Pick<PrintCatalog,'read'>) {
  const issue=await inspectSpecification(o)
  if(issue)return issue
  const {row,product,drawing,rights}=o
  const s=product.specification
  if(!drawing || !id(drawing.id) || !artworkDigest.test(drawing.sha256) || !s.drawing ||
     drawing.version!==s.drawing.version)return held('drawing')
  if(!rights || !id(rights.id) || rights.status!=='cleared' || rights.factoryId!==row.factoryId ||
     rights.specRevision!==row.specRevision || rights.sha256!==row.sha256 ||
     rights.drawingId!==drawing.id || rights.drawingDigest!==drawing.sha256)return held('rights')
  if(!await matchesRegistration(o,store))return held('changed')
  return {state:'checked',spec:{...specificationSummary(o),material:product.material,drawing:{...s.drawing}}} as const
}

// Never return PDF bytes, permission evidence, prices, a path to a supplier
// document or a drawing digest to either screen.
function specificationSummary({row,product,carton:{packing},minimumUnits}:CupCatalogOriginal){
  const {length,width,height}=packing.outerMm
  return {sku:row.sku,specRevision:row.specRevision,catalogId:product.catalogId,unit:'個',
    fields:{...product.specification.fields},minimumUnits,
    packing:{packingRevision:packing.packingRevision,unitsPerCarton:packing.unitsPerCarton,
      outerMm:{length,width,height},grossGrams:packing.grossGrams}} as const
}

async function admin(db:SupabaseClient) {
  const {data,error}=await db.auth.getUser()
  const actor=data?.user?.id
  if(error || !id(actor))return null
  const profile=await db.from('profiles').select('id,role',{count:'exact'}).eq('id',actor)
  return !profile.error && profile.count===1 && profile.data?.length===1 &&
    profile.data[0].id===actor && profile.data[0].role==='admin' ? actor : null
}

async function load<T extends CatalogBasis,C>(store:CatalogDecisions<T>, originalId:string,
  inspect:(o:T,store:CatalogDecisions<T>)=>Promise<C>) {
  const entry=structuredClone(await store.read(originalId))
  if(!entry || entry.original.id!==originalId || (entry.decision!==null &&
    (entry.decision.originalId!==originalId || !id(entry.decision.id) || !id(entry.decision.actorId))))return null
  const {pdf,...metadata}=entry.original
  const content=fingerprint(metadata)
  const checked=await inspect(entry.original,store)
  return {entry,content,checked,reviewKey:fingerprint([content,entry.decision])}
}

function adoptionPin(pin:PrintAdoption){
  return typeof window==='undefined'&&!!pin?.shapeRevision?.trim()&&pin.decision?.action==='adopt'&&
    pin.decision.reason===null&&id(pin.decision.originalId)
}

// Preview, proof and initial purchase must resolve the same clean adoption.
// A buyer's display grant does not override a return or replace the original.
async function adoptedEdition(store:Pick<PrintCatalog,'read'>,pin:PrintAdoption){
  if(!adoptionPin(pin))return null
  const current=await load(store,pin.decision.originalId,inspect)
  if(!current||current.checked.state!=='checked'||!same(current.entry.decision,pin.decision)||
     current.content!==pin.decision.content)return null
  const {entry}=current,{studio}=entry.original
  return studio&&studio.shapeRevision===pin.shapeRevision?{entry,studio}:null
}

function watchCup(store:AdoptionCatalog){
  const lookup=store.read
  const pins=new Map<string,{signal:AbortSignal|undefined;valid:()=>boolean}>()
  const current=()=>store.read===lookup&&[...pins.values()].every(pin=>pin.valid())
  // Keep live signals outside the cloned originals. A reissue with identical
  // contents cannot replace either owner during the final read.
  const catalog:Pick<PrintCatalog,'read'>={async read(id){
    if(!current())return null
    const row=await lookup.call(store,id)
    if(!row||!current())return null
    const {invalidated,...entry}=row
    if(('invalidated' in row&&(!(invalidated instanceof AbortSignal)||invalidated.aborted))||
      (pins.has(id)&&pins.get(id)?.signal!==invalidated))return null
    pins.set(id,{signal:invalidated,valid:()=>invalidated?
      row.invalidated===invalidated&&!invalidated.aborted:!('invalidated' in row)})
    return entry
  }}
  function signal(){
    const signals=[...pins.values()].flatMap(pin=>pin.signal?[pin.signal]:[])
    return signals.length>1?AbortSignal.any(signals):signals[0]??null
  }
  return {catalog,current,signal}
}

// Common supplier original for an initial proof and an existing order.
// This checks the administrator's adoption only, never a customer grant.
export async function readAdoptedCup(store:AdoptionCatalog,pin:PrintAdoption){
  const watch=watchCup(store),{catalog}=watch
  const current=await adoptedEdition(catalog,pin)
  if(!current)return null
  const invalidated=watch.signal()
  const o=current.entry.original
  const active=()=>watch.current()&&currentCatalog(o)
  if(!active())return null
  const {detail}=current.studio
  const master:CupRevision={product:o.product,detail,diagram:o.drawing,minimumUnits:o.minimumUnits,
    carton:{...o.carton,materialRevision:detail.material.revision}}
  return {master,current:active,invalidated,validFrom:productTimestamp(o.validFrom),expiresAt:o.expiresAt,async recheck(){
    return active()&&await unchangedCup(current.entry,catalog)&&active()
  }}
}

// The selected quote, not the print reader or the purchaser, owns this
// reference. A customer specification confirmation or invitation is never
// the factory review, even if both refer to the same item.
function selectedFactoryReview(link:Link){
  const {key,reply,factoryReviewId}=link
  if(!reply||!id(factoryReviewId)||[...Object.values(key),...Object.values(reply),
    link.decisionId,link.originalId,link.packingRevision].includes(factoryReviewId))return null
  const {factoryId,quoteId,priceRevision,quantity}=key
  return {factoryId,factoryReviewId,quoteId,priceRevision,quantity} as const
}

// Existing orders have their own confirmation. Initial purchase instead
// requires the independently retained reply on this very same quote link.
export async function readPrintAdoption(store:PrintCatalog,key:CupLineKey,pin:PrintAdoption,reply?:CupReplyPin,
  factoryReviewId?:string){
  if(!adoptionPin(pin))return null
  const links=structuredClone(await store.forQuote({...key}))
  const link=links?.[0]
  if(!Array.isArray(links)||links.length!==1||!link||!same(link.key,key)||
     link.originalId!==pin.decision.originalId||link.decisionId!==pin.decision.id)return null
  if(reply!==undefined){
    if(!same(link.reply,reply)||link.factoryReviewId!==factoryReviewId)return null
    if(factoryReviewId!==undefined&&!selectedFactoryReview(link))return null
  }
  const adopted=await readAdoptedCup(store,pin)
  if(!adopted||adopted.master.carton.factoryId!==key.factoryId||
     adopted.master.product.specRevision!==key.specRevision||
     adopted.master.carton.packing.packingRevision!==link.packingRevision)return null
  return {master:adopted.master,current:adopted.current,validFrom:adopted.validFrom,expiresAt:adopted.expiresAt,async recheck(){
    return same(links,await store.forQuote({...key}))&&await adopted.recheck()
  }}
}

type Intent = Readonly<{id:string} & (
  { action:'inspect' } | { action:'adopt'; reviewKey:string } | { action:'return'; reviewKey:string; reason:string }
)>

// Compare the full original (including source bytes) checked by the
// ordinary candidate/review path. The earlier decision is part of the
// expectation; the supplier, not the form, identifies the registered row.
async function appendCatalog<O extends CatalogBasis,T extends O>(
  store:CatalogDecisions<O>,transaction:CatalogTransaction<O>,original:T,prior:Entry<O>|null,
  change:CatalogChange,linked:(o:T,store:CatalogDecisions<O>)=>Promise<boolean>){
  const actorId=change.kind==='register'?change.actorId:change.decision.actorId
  const registrationId=original.registration?.id??null
  const key=Object.freeze({id:original.id,registrationId})
  return transaction.call(store,key,async locked=>{
    const {actor,proposal,entry,registration}=locked
    if(actor?.role!=='admin'||actor.actorId!==actorId||!same(proposal,original)||!same(entry,prior)||
      (registrationId===null?registration!==null:!registration))return null
    const source={read:async (id:string)=>id===registrationId?registration:null}
    if(!await linked(original,source)||!currentCatalog(original)||transaction!==store.transaction)return null
    return structuredClone(change)
  })
}

/** Common administrator decision and post-write verification. */
function catalogDecisions<T extends CatalogBasis,C extends {state:'checked'|'held'}>(
  db:SupabaseClient,store:CatalogDecisions<T>|null|undefined,inspect:(o:T,store:CatalogDecisions<T>)=>Promise<C>,
  linked:(o:T,store:CatalogDecisions<T>)=>Promise<boolean>) {
  async function review(request:Intent) {
    let pending:string|null=null
    const unknown=()=>({state:'unknown',decisionId:pending,...restricted} as const)
    try {
      if(typeof window!=='undefined' || !store || !id(request?.id))return held('source')
      const intent={...request}
      const transaction=store.transaction
      const actorId=await admin(db)
      if(!actorId)return held('selection')
      const before=await load(store,intent.id,inspect)
      if(!before || !same(intent,request) || actorId!==await admin(db))return held('changed')
      const {entry,checked,content}=before
      const reviewKey=transaction || 'purpose' in entry.original && entry.original.purpose==='film-comparison'
        ? fingerprint([before.reviewKey,actorId]) : before.reviewKey
      if(intent.action==='inspect'){
        const {factoryId,version,page,row}=entry.original.row
        return {state:'review',reviewKey,factoryId,version,page,row,checked,
          decision:entry.decision?.action??null,...restricted} as const
      }
      if(transaction!==store.transaction || ('transaction' in store ? !transaction || !!store.decide : !store.decide) ||
         intent.reviewKey!==reviewKey ||
         (intent.action!=='adopt' && intent.action!=='return') || entry.decision?.action==='return')return held('decision')
      if(intent.action==='adopt'){
        if(checked.state==='held')return checked
        if(entry.decision || !currentCatalog(entry.original))return held('decision')
      }else if(typeof intent.reason!=='string' || !intent.reason.trim() || intent.reason.length>1000)return held('decision')
      const decision:Decision={id:randomUUID(),actorId,originalId:intent.id,action:intent.action,
        content,reason:intent.action==='return'?intent.reason.trim():null}
      pending=decision.id
      const saved=transaction
        ? await appendCatalog(store,transaction,entry.original,entry,{kind:'decide',decision},linked)
        : await store.decide!(entry,structuredClone(decision))
      if(saved==='conflict')return held('changed')
      const after=await load(store,intent.id,inspect)
      if(saved!=='saved' || !after || !same(decision,after.entry.decision) || after.content!==content ||
         actorId!==await admin(db) || (decision.action==='adopt' && after.checked.state!=='checked'))return unknown()
      return {state:decision.action==='adopt'?'adopted':'returned',decisionId:decision.id,...restricted} as const
    }catch{return pending?unknown():held('source')}
  }
  return {review,load:async(id:string)=>store?load(store,id,inspect):null}
}

// Compare the count, weight and each axis against the same supplier carton.
export function matchesCupCarton(line:NonNullable<Awaited<ReturnType<typeof selectedCupLine>>>,
  packing:FactoryPacking['packing'],minimumUnits:number){
  const {unitsPerCarton,outerMm,grossGrams}=packing
  return line.minimumUnits===minimumUnits&&same(line.packing,{count:unitsPerCarton,
    widthCm:outerMm.width/10,depthCm:outerMm.length/10,heightCm:outerMm.height/10,grossKg:grossGrams/1000})
}

type CandidateIntent=Readonly<{id:string} & (
  {action:'inspect'} | {action:'register'; candidateKey:string}
)>

// Record the supplier specification in the ordinary catalog. No studio
// measurements, drawing or rights decision are required to register it.
async function catalogCandidate<O extends CatalogBasis,T extends O,S>(
  db:SupabaseClient,store:(CatalogDecisions<O>&CatalogRegistration<T>)|null|undefined,input:CandidateIntent,
  kind:'cup-candidate'|'film-candidate',
  inspectCandidate:(o:T,source:CatalogDecisions<O>)=>Promise<{state:'checked'}|ReturnType<typeof held>|null>,
  summary:(o:T)=>S,
  linked:(o:T,source:CatalogDecisions<O>)=>Promise<boolean>) {
  const unknown={state:'unknown',...restricted} as const
  let writing=false
  try {
    if(typeof window!=='undefined'||!store?.proposal||!id(input?.id))return held('source')
    const transaction=store.transaction
    const {id:originalId,action}=input
    const request=action==='inspect'?{id:originalId,action}:{id:originalId,action,candidateKey:input.candidateKey}
    if(!same(input,request)||(action!=='inspect'&&action!=='register'))return held('selection')
    const actorId=await admin(db)
    if(!actorId)return held('selection')
    const original=structuredClone(await store.proposal(originalId))
    if(!original||original.id!==originalId||'decision' in original)return held('source')
    const issue=await inspectCandidate(original,store)
    if(issue?.state==='held')return issue
    const {pdf,...metadata}=original
    // Both readers have already compared the bytes to row.sha256.
    const candidateKey=fingerprint([kind,actorId,metadata])
    if(request.action==='register'&&request.candidateKey!==candidateKey)return held('changed')
    const entry=structuredClone(await store.read(originalId))
    const pending={original,decision:null}
    if(entry!==null&&!same(entry,pending))return held('changed')
    const current=async(expected:typeof entry)=>same(original,structuredClone(await store.proposal!(originalId)))&&
      same(expected,structuredClone(await store.read(originalId)))&&await linked(original,store)&&
      actorId===await admin(db)&&
      same(request,input)&&currentCatalog(original)
    if(!pdf||!await current(entry))return held('changed')
    if(!entry&&action==='register'){
      if(transaction!==store.transaction || ('transaction' in store ? !transaction || !!store.register : !store.register))
        return held('source')
      writing=true
      const result=transaction
        ? await appendCatalog(store,transaction,original,null,{kind:'register',actorId},linked)
        : await store.register!(structuredClone(original),actorId)
      if(result==='conflict')return held('changed')
      if(result!=='saved'||!await current(pending))return unknown
    }
    return {state:entry||writing?'registered':'candidate',candidateKey,...restricted,spec:summary(original)} as const
  }catch{return writing?unknown:held('source')}
}

function cupCandidate(db:SupabaseClient,store:CupCatalogStore|null|undefined,input:CandidateIntent){
  return catalogCandidate(db,store,input,'cup-candidate',async(original,source)=>{
    if(!original.material)return held('source')
    return original.registration===undefined?inspectSpecification(original):inspect(original,source)
  },original=>{
    const {material}=original
    return {...specificationSummary(original),material:{revision:material.revision,name:material.name,
      coating:material.coating,thickness:material.thickness,gramsPerSqM:material.gramsPerSqM}}
  },matchesRegistration)
}

/** Server composition only. A missing store cannot enable writes or reuse. */
export function bindCupCatalog(db:SupabaseClient, store?:CupCatalogStore|null) {
  const {review}=catalogDecisions(db,store,inspect,matchesRegistration)
  async function resolve(selection:CupLineSelection,stock=false) {
    try {
      if(typeof window!=='undefined' || !store)return held('source')
      const key={...selection}
      // Only the warehouse may follow an already placed order beyond the
      // quote deadline. Keep both reads of the same PO on that path.
      const selected=()=> 'quote' in key ? selectedCupReply(db,key) :
        stock ? orderedCupLine(db,key) : selectedCupLine(db,key)
      const line=await selected()
      if(!line)return held('selection')
      const links=structuredClone(await store.forQuote({...line.key}))
      const link=links?.[0]
      if(!Array.isArray(links) || links.length!==1 || !link || !same(link.key,line.key) ||
        !id(link.originalId) || !id(link.decisionId))return held('decision')
      if('quote' in key){
        // The immutable RFQ answer is identified by the invitation and
        // the selected quote/price edition. Never disclose cost or terms.
        if(!('supply' in line)||!matchesCupReply(link.reply,line))return held('decision')
        const terms=readSupply(line.supply)
        if(!terms||!namedPlace(terms.named_place)||line.key.quantity<line.minimumUnits)return held('selection')
      }
      const watch=watchCup(store)
      const current=await load(watch.catalog,link.originalId,inspect)
      if(!current)return held('source')
      const {checked,entry,content}=current
      if(checked.state==='held')return checked
      const {original,decision}=entry
      if(decision?.action!=='adopt' || decision.reason!==null || decision.id!==link.decisionId || decision.content!==content ||
         original.row.factoryId!==line.key.factoryId || original.row.specRevision!==line.key.specRevision ||
         original.carton.packing.packingRevision!==link.packingRevision)return held('decision')
      if(!same(line.specification,original.product.specification) || !same(line.diagram,original.drawing))return held('specification')
      if(!matchesCupCarton(line,original.carton.packing,original.minimumUnits))return held('packing')
      if('order' in key && (await readProductionCheck(db,key,line)).packing.state!=='match')return held('packing')
      if(!same(links,await store.forQuote({...line.key})) || !await unchangedCup(entry,watch.catalog) ||
         !same(line,await selected()) || !same(selection,key) || !currentCatalog(original)||!watch.current())return held('changed')
      const view={state:'adopted',decisionId:decision.id,spec:checked.spec,...restricted} as const
      return {view,link,line,original,invalidated:stock?watch.signal():null}
    }catch{return held('source')}
  }
  async function read(selection:CupLineSelection){
    const result=await resolve(selection)
    return 'view' in result?result.view:result
  }
  // Private input to the separate purchase review. Keep the ordinary
  // catalogue projection free of supplier and customer identifiers.
  async function readForInitial(selection:Readonly<{id:string;quote:string}>){
    if(!selection||!id(selection.quote)||'order' in selection)return held('selection')
    const result=await resolve(selection)
    if(!('view' in result))return result
    const {view,link}=result
    const selected=selectedFactoryReview(link)
    if(!selected)return held('decision')
    return {...view,companyId:link.key.companyId,selected} as const
  }
  // Server-only input for the separate stock owner. The deal's client ID
  // identifies the buyer, not a billing entity or a grant to access stock.
  async function readForStock(selection:Readonly<{id:string;order:string}>){
    if(!store||!selection||!id(selection.order)||'quote' in selection)return null
    const {order:orderId}=selection,{read,forQuote}=store
    const result=await resolve(selection,true)
    if(!('view' in result)||selection.order!==orderId||store.read!==read||store.forQuote!==forQuote)return null
    const {line,link,original,view:{spec},invalidated}=result
    if(invalidated?.aborted)return null
    const {sku,specRevision,catalogId,unit,material,fields,drawing}=spec
    const {name,standard,basis}=original.product
    if(typeof name!=='string'||!name.trim())return null
    const carton=original.carton.packing
    const product:Product={sku,specRevision,catalogId,name,unit,material,standard,
      basis:{kind:basis.kind,reference:basis.reference},
      specification:{schema_version:1,template:'cup',fields,drawing,extra:[]}}
    const packing:FactoryPacking['packing']={sku,specRevision,unit,...spec.packing,
      basis:{kind:carton.basis.kind,reference:carton.basis.reference}}
    return {salesId:line.actor,key:line.key,orderId,agreementRevision:line.revision,
      originalId:link.originalId,decisionId:link.decisionId,product,packing,...(invalidated?{invalidated}:{})} as const
  }
  return {review,read,readForInitial,readForStock,candidate:(input:CandidateIntent)=>cupCandidate(db,store,input)}
}

// A film comparison is a private reference to a supplier specification.
// It is never a drawing clearance, material inspection or grant of rights.
export type FilmCatalogOriginal=CatalogBasis & Readonly<{
  purpose:'film-comparison';row:FilmCatalogRow;reading:Parameters<typeof draftFactoryFilm>[2]
  specification:PackageSpec;diagram:Drawing|null;minimumUnits:number
}>
// Internal comparison permission is specific to one supplier row, later
// drawing and assigned offer. It cannot authorize customer use or printing.
type ComparisonPin=Readonly<{id:string;revision:string}>
export type FilmComparison=ComparisonPin & Readonly<{
  purpose:'film-comparison';salesId:string;key:FilmLineKey;row:FilmCatalogRow
  registeredId:string;originalId:string;decisionId:string;drawing:Drawing
  validFrom:string;expiresAt:string
}>
type FilmLink=Readonly<{
  key:FilmLineKey;decision:Decision
  // Retained separately with the original quote. Mandatory when linking
  // the drawing back to a registered roll, never inferred on a later read.
  salesId?:string;supply?:SupplyTerms;comparison?:ComparisonPin
}>
export interface FilmCatalogStore extends CatalogDecisions<FilmCatalogOriginal>, CatalogRegistration<FilmCatalogOriginal>{
  // The exact decision retained when the quote was prepared, not a newly
  // constructed link to whichever document happens to be current now.
  forQuote(key:FilmLineKey):Promise<readonly FilmLink[]|null>
  // Independent current issue. Retire on correction, transfer or withdrawal,
  // even if the original terms are subsequently restored.
  comparison?(key:FilmLineKey):Promise<Readonly<{grant:FilmComparison;invalidated:AbortSignal}>|null>
}
async function comparisonGuard(store:FilmCatalogStore,link:FilmLink,original:FilmCatalogOriginal){
  const read=store.comparison,pin=link.comparison
  if(!read||!original.registration||!original.diagram||!pin||!id(pin.id)||!id(pin.revision)||!id(link.salesId))return null
  const issue=await read.call(store,{...link.key})
  if(!issue||!(issue.invalidated instanceof AbortSignal)||issue.invalidated.aborted)return null
  const {invalidated}=issue
  const {validFrom,expiresAt}=issue.grant
  const expected:FilmComparison={id:pin.id,revision:pin.revision,purpose:'film-comparison',
    key:link.key,salesId:link.salesId,row:original.row,registeredId:original.registration.id,
    originalId:original.id,decisionId:link.decision.id,drawing:original.diagram,validFrom,expiresAt}
  const current=()=>{
    const now=Date.now()*1000
    return store.comparison===read&&issue.invalidated===invalidated&&!invalidated.aborted&&
      same(issue.grant,expected)&&productTimestamp(validFrom)<=now&&now<productTimestamp(expiresAt)
  }
  if(!current())return null
  return async()=>{
    const latest=await read.call(store,{...link.key})
    return current()&&latest?.invalidated instanceof AbortSignal&&!latest.invalidated.aborted&&same(latest.grant,expected)
  }
}
const filmOnly={...restricted,drawingVerified:false,physicalVerified:false,rightsVerified:false} as const
function matchesFilmRegistration(o:FilmCatalogOriginal,store:Pick<FilmCatalogStore,'read'>){
  return linkedEdition(o,store,base=>{
    if(base.diagram!==null||base.specification.drawing!==null)return null
    // A drawing does not fill in missing roll properties or change the unit.
    return {diagram:o.diagram,specification:{...base.specification,drawing:o.specification.drawing}}
  })
}

async function inspectFilm(o:FilmCatalogOriginal,store:Pick<FilmCatalogStore,'read'>){
  if(o.purpose!=='film-comparison' || !currentCatalog(o))return held('source')
  const {row,diagram,specification,minimumUnits}=o
  const draft=await draftFactoryFilm(row,o.pdf,o.reading,specification,minimumUnits)
  if(draft.state!=='draft')return held('specification')
  if(!diagram || !id(diagram.id) || typeof diagram.sha256!=='string' ||
    !artworkDigest.test(diagram.sha256) || diagram.version!==specification.drawing?.version)return held('drawing')
  if(!await matchesFilmRegistration(o,store))return held('changed')
  return {state:'checked',unit:row.quantityUnit,minimumUnits,sku:row.sku,
    fields:{...specification.fields},...filmOnly} as const
}

export function bindFilmCatalog(db:SupabaseClient,store?:FilmCatalogStore|null){
  const decisions=catalogDecisions(db,store,inspectFilm,matchesFilmRegistration)
  async function candidate(input:CandidateIntent){
    const result=await catalogCandidate(db,store,input,'film-candidate',async(o,source)=>{
      if(o.registration!==undefined)return inspectFilm(o,source)
      if(o.purpose!=='film-comparison'||o.diagram!==null||!o.pdf||!o.reading||!o.current||!o.published)return held('source')
      if(!currentCatalog(o))return held('expired')
      const draft=await draftFilmCandidate(o.row,o.pdf,o.reading,o.specification,o.minimumUnits)
      return draft.state==='draft'?null:held(draft.reason==='source'?'source':'specification')
    },({row,specification,minimumUnits})=>{
      const {layers,width,thickness}=specification.fields
      return {sku:row.sku,specRevision:row.specRevision,unit:row.quantityUnit,minimumUnits,
        fields:{layers,width,thickness},pendingFields:specIssues(specification)}
    },matchesFilmRegistration)
    return {...result,...filmOnly}
  }
  async function review(intent:Intent){
    return {...await decisions.review(intent),...filmOnly}
  }
  async function read(selection:FilmSelection,requirement?:'registered'){
    const blocked={state:'held',...filmOnly} as const
    try{
      if(typeof window!=='undefined' || !store)return blocked
      const selected={...selection}
      const line=await selectedFilmLine(db,selected)
      if(!line)return blocked
      const links=structuredClone(await store.forQuote({...line.key}))
      if(!Array.isArray(links) || links.length!==1 || !same(links[0].key,line.key))return blocked
      const decision=links[0].decision
      if(!id(decision.originalId) || !id(decision.id) || !id(decision.actorId) ||
        decision.action!=='adopt' || decision.reason!==null)return blocked
      const current=await decisions.load(decision.originalId)
      if(!current || current.checked.state!=='checked' || !same(current.entry.decision,decision) ||
        decision.content!==current.content)return blocked
      const {original}=current.entry
      if(requirement==='registered'&&!original.registration)return blocked
      if(original.registration||'salesId' in links[0]||'supply' in links[0]){
        const supply=readSupply(links[0].supply)
        if(links[0].salesId!==line.actor||!supply||!namedPlace(supply.named_place)||!same(supply,line.terms))return blocked
      }
      if(original.row.factoryId!==line.key.factoryId || original.row.specRevision!==line.key.specRevision ||
        original.row.quantityUnit!==line.key.quantityUnit || original.minimumUnits!==line.minimumUnits ||
        !same(original.specification,line.specification) || !same(original.diagram,line.diagram))return blocked
      const needsGrant=!!original.registration||'comparison' in links[0]||'comparison' in store
      const compare=needsGrant?await comparisonGuard(store,links[0],original):null
      if(needsGrant&&!compare)return blocked
      if(!same(links,await store.forQuote({...line.key})) || !same(current.entry,await store.read(decision.originalId)) ||
        !await matchesFilmRegistration(original,store) || !same(line,await selectedFilmLine(db,selected)) ||
        (compare&&!await compare()) || !same(selection,selected) || !currentCatalog(original))return blocked
      return {state:'adopted',decisionId:decision.id,questions:line.questions,...filmOnly} as const
    }catch{return blocked}
  }
  return {review,read,candidate}
}
