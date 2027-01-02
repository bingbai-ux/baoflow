import { isDeepStrictEqual as same } from 'node:util'
import { sameProduct, type Product, type ProductKey } from '../contracts/catalog'
import type { StaffScope } from '../contracts/work'
import { artworkDigest, artworkId, type Drawing } from '../process/artwork'
import { checkAdoptedMaster, productTimestamp } from './catalog'
import { readAdoptedCup, type AdoptionCatalog, type PrintAdoption } from './catalog-adoption'

// Keep the entire assigned subject (including brand and medium) when comparing
// the two originals. Only these fields are interpreted by the product reader.
type Subject=ProductKey & Readonly<{
  clientId:string;dealId:string;campaignId:string;requestId:string
  draftRevision:number;adoptedVersion:number;adoptedSeal:string
}>
type FileEdition=Readonly<{
  reference:string;kind:'photo'|'video'|'3d';revision:number;sha256:string;permissionRevision:number
}>
// The file inspected by the private library can be reused as evidence of
// the generation, never as the next viewer's permission.
type RegisteredPhoto=Readonly<{
  subject:Subject & Readonly<{writerId:string;reviewerId:string;directorId:string}>
  materials:readonly Omit<FileEdition,'permissionRevision'>[];invalidated:AbortSignal
}>
type Grant<S extends Subject>=Readonly<{
  actorId:string;subject:S;invalidated:AbortSignal
  materials:readonly (FileEdition & {use:'internal-review';approved:boolean;validUntil:string})[]
}>
type Use=Readonly<{
  scope:'internal-review';state:'approved'|'withdrawn'|'pending';validFrom:string;validUntil:string
  subject:Subject;materials:readonly FileEdition[]
  adoption:PrintAdoption;drawing:Drawing;materialRevision:string;materialReference?:string
}>
export type CupReviewSource=Readonly<{
  catalog:AdoptionCatalog
  // Independent record of which files used this drawing and paper edition.
  // Invalidate on any source change, including an undo or a catalogue change.
  current(actor:StaffScope,dealId:string,campaignId:string):
    Promise<readonly (Use & {invalidated:AbortSignal})[]|null>
}>

const positive=(n:number)=>Number.isSafeInteger(n)&&n>0
function editions(items:readonly FileEdition[]){
  return items.map(({reference,kind,revision,sha256,permissionRevision})=>
    ({reference,kind,revision,sha256,permissionRevision})).sort((a,b)=>a.reference<b.reference?-1:a.reference>b.reference?1:0)
}

// The campaign owner supplies the item already selected for the manuscript.
// These descriptive fields narrow the grant, never certify the catalogue.
type Item=Pick<Product,'sku'|'specRevision'|'catalogId'|'specification'|'material'>
const selected=({sku,specRevision,catalogId,specification,material}:Item)=>
  ({sku,specRevision,catalogId,specification,material})

function photoEdition<S extends Subject>(files:{subject:S;materials:RegisteredPhoto['materials']}){
  if(!files?.subject||!Array.isArray(files.materials)||files.materials.length!==1)return null
  const file=files.materials[0]
  if(file?.kind!=='photo'||!artworkId.test(file.reference))return null
  return {subject:files.subject,reference:file.reference,revision:file.revision,sha256:file.sha256}
}

// Server callback for CreativeAssetReader.reviewUse. Keep it installed even
// when either source is missing. Never fall back to file permission alone.
export function bindCupReviewUse(product:Item|null,source:CupReviewSource|null,...registration:[]|[photo:RegisteredPhoto|null]){
  const catalog=source?.catalog,lookup=catalog?.read,current=source?.current
  const [files]=registration,withdrawn=files?.invalidated
  const photo=files&&structuredClone(photoEdition(files))
  return async function reviewUse<S extends Subject>(actor:StaffScope,dealId:string,campaignId:string,grant:Grant<S>){
    if(!product||!source||!catalog||source.catalog!==catalog||catalog.read!==lookup||source.current!==current)return null
    if(!registration.length)return reviewPermissions(actor,dealId,campaignId,grant,source,product)
    if(!files||!photo||!(withdrawn instanceof AbortSignal))return null
    const {writerId,reviewerId,directorId}=photo.subject
    const assigned=actor.role==='sales'?actor.actorId===writerId:
      actor.role==='admin'&&(actor.actorId===reviewerId||actor.actorId===directorId)
    const valid=()=>!withdrawn.aborted&&files.invalidated===withdrawn&&same(photo,photoEdition(files))
    if(!assigned||!valid()||!same(photo,photoEdition(grant)))return null
    const checked=await reviewPermissions(actor,dealId,campaignId,grant,source,product)
    if(!checked||!valid()||checked.invalidated.aborted)return null
    return {...checked,invalidated:AbortSignal.any([checked.invalidated,withdrawn])}
  }
}

export function readCupReviewPermissions<S extends Subject>(actor:StaffScope,dealId:string,campaignId:string,
  grant:Grant<S>|null,source?:CupReviewSource|null){
  return reviewPermissions(actor,dealId,campaignId,grant,source)
}

// Server-only filter for the existing library's permissions read. Never use
// an order, print proof or catalogue adoption to issue a new review grant.
async function reviewPermissions<S extends Subject>(actor:StaffScope,dealId:string,campaignId:string,
  grant:Grant<S>|null,source?:CupReviewSource|null,product?:Item):Promise<Grant<S>|null>{
  try{
    if(typeof window!=='undefined'||!source||!grant||!['admin','sales'].includes(actor.role))return null
    const {actorId,invalidated}=grant
    const {subject,materials}=structuredClone({subject:grant.subject,materials:grant.materials})
    if(actor.actorId!==actorId||subject.dealId!==dealId||subject.campaignId!==campaignId||
      ![actorId,dealId,campaignId,subject.clientId,subject.requestId].every(id=>artworkId.test(id))||
      !positive(subject.draftRevision)||!positive(subject.adoptedVersion)||!artworkDigest.test(subject.adoptedSeal)||
      !(invalidated instanceof AbortSignal)||invalidated.aborted||!Array.isArray(materials)||!materials.length||
      new Set(materials.map(m=>m.reference)).size!==materials.length)return null
    const active=(at:number)=>materials.every(m=>m.use==='internal-review'&&m.approved===true&&
      m.reference.trim()&&['photo','video','3d'].includes(m.kind)&&positive(m.revision)&&
      artworkDigest.test(m.sha256)&&positive(m.permissionRevision)&&at<productTimestamp(m.validUntil))
    if(!active(Date.now()*1000))return null
    const item=product&&structuredClone(selected(product))
    if(item&&!sameProduct(subject,item))return null
    const viewer={...actor}
    const {catalog,current}=source,lookup=catalog.read
    const bound=()=>source.current===current&&source.catalog===catalog&&catalog.read===lookup&&
      (!product||same(item,selected(product)))
    const read=()=>current.call(source,{...viewer},dealId,campaignId)
    const rows=await read()
    if(!Array.isArray(rows)||rows.length!==1)return null
    const {invalidated:withdrawn,...record}=rows[0]
    const pin:Use=structuredClone(record)
    const start=Date.now()*1000
    if(!(withdrawn instanceof AbortSignal)||withdrawn.aborted||pin.scope!=='internal-review'||pin.state!=='approved'||
      !(productTimestamp(pin.validFrom)<=start&&start<productTimestamp(pin.validUntil))||invalidated.aborted||
      !same(pin.subject,subject)||!same(editions(pin.materials),editions(materials)))return null
    if(!bound())return null
    const adopted=await readAdoptedCup(catalog,pin.adoption)
    if(!adopted||!sameProduct(subject,adopted.master.product)||!same(pin.drawing,adopted.master.diagram)||
       (item&&!same(item,selected(adopted.master.product))))return null
    const master=checkAdoptedMaster(adopted.master)
    if(pin.materialRevision!==master.materialRevision||!bound()||
       ((item||'materialReference' in pin)&&pin.materialReference!==master.materialReference))return null
    const latest=await read()
    // A new registration or withdrawal during the final permissions read
    // must also invalidate the exact paper, drawing and supplier decision.
    if(!bound()||withdrawn.aborted||invalidated.aborted||!await adopted.recheck()||!bound())return null
    const now=Date.now()*1000
    const until=Math.min(productTimestamp(pin.validUntil),productTimestamp(adopted.expiresAt))
    if(!Array.isArray(latest)||latest.length!==1||latest[0].invalidated!==withdrawn||
      !same(latest[0],{...pin,invalidated:withdrawn})||!same(actor,viewer)||
      grant.invalidated!==invalidated||!same(grant,{subject,actorId,materials,invalidated})||
      withdrawn.aborted||invalidated.aborted||!active(now)||!adopted.current()||
      !(productTimestamp(pin.validFrom)<=now&&now<until))return null
    // The library checks these limits again against its own clock while
    // reading the bytes. A later advertising decision is independent.
    const guards=[invalidated,withdrawn]
    if(adopted.invalidated)guards.push(adopted.invalidated)
    return {subject,actorId,invalidated:AbortSignal.any(guards),
      materials:materials.map(({reference,kind,revision,sha256,permissionRevision,use,approved,validUntil})=>
        ({reference,kind,revision,sha256,permissionRevision,use,approved,
          validUntil:productTimestamp(validUntil)<=until?validUntil:new Date(Math.floor(until/1000)).toISOString()}))}
  }catch{return null}
}
