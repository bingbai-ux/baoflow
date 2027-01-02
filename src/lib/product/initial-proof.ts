import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import type {ClientScope} from '../contracts/work'
import {customerWorkspace} from '../portal/customer-workspace'
import {artworkDigest,artworkId,type Drawing,type Proof} from '../process/artwork'
import {positiveAmount,validQuantity} from '../process/offer-format'
import {readSupply,supplyToday,type SupplyTerms} from '../process/supply-terms'
import {quoteArtwork} from './artwork'
import {checkAdoptedMaster,productTimestamp as stamp} from './catalog'
import {matchesCupCarton,matchesCupReply,readAdoptedCup,readPrintAdoption,type CupReplyPin,type PrintCatalog} from './catalog-adoption'
import {selectedCupReply,type CupLineKey} from './catalog-selection'
import {namedPlace} from './factory-reply'
import {specifiedCupPrint} from './material-reuse'
import {artworkLayout} from './placement'
import {checkHistory} from './proof-history'
import {initialCupFit,type Assessment,type ReadInitialCupEvidence} from './quality-quote'
import {inspectAdoptedRecords,type RecordOfReview} from './revision'
import type {CupSubmissionSource,ReadActiveCupPrint} from './submission'

type Selection=Readonly<{buyer:ClientScope;dealId:string;lastActivityAt:string}>
type PurchaseSelection=Pick<CupLineKey,'factoryId'|'quoteId'|'priceRevision'|'quantity'> &
  Readonly<{factoryReviewId?:string}>
type Active=NonNullable<Awaited<ReturnType<ReadActiveCupPrint>>>[number]
type Authority=Readonly<{
  scope:'cup-catalog-adoption';id:string;revision:number;actorId:string;factoryId:string;originalId:string
  status:'approved'|'withdrawn'|'pending';validFrom:string;validUntil:string
}>
// Retained at inspection, never filled in from today's supplier quote.
type Quotation=CupReplyPin & Readonly<{
  key:CupLineKey;unitPriceUsd:number;supply:SupplyTerms;authority:Authority
  // Only an issued factory review can identify the initial checkout supply.
  // Legacy print proofs have no such key and cannot supply this projection.
  factoryReviewId?:string
  quality?:Assessment
}>
type Issued=Selection & Readonly<{
  issuerId:string;inspectionEdition:string;scope:'packaging-print';state:'approved'
  issuedAt:string;validUntil:string;drawing:Drawing;proof:Pick<Proof['history'][number],'id'|'version'|'digest'>
  use:NonNullable<Active['use']>;line:Parameters<typeof specifiedCupPrint>[0]
  artwork:NonNullable<CupSubmissionSource['artwork']>;records:readonly RecordOfReview[]
  quotation?:Quotation
}>
// The selected edition comes from the case, not the request. The issuer
// must resolve today's single edition independently, including original
// artwork and proof custody. Revoke on ANY change to selection, permissions,
// issuer, proof or adoption. The factory reader independently retains
// the current technical assessment through commit.
export type InitialCupSource=Readonly<{
  catalog:Pick<PrintCatalog,'read'>
  // A separate assigned staff login reads the quote. Resolve the current
  // adoption duty independently of the old decision and invalidate on change.
  quotation?:Readonly<{
    sales:SupabaseClient;forQuote:PrintCatalog['forQuote']
    quality?:ReadInitialCupEvidence
    authority(key:Selection):Promise<readonly {record:Authority;invalidated:AbortSignal}[]|null>
  }>
  selected(key:Selection):Promise<readonly Issued[]|null>
  current(key:Selection,issuerId:string):Promise<readonly {
    issued:Issued;history:Proof['history'];invalidated:AbortSignal
  }[]|null>
}>

const id=(s:unknown):s is string=>typeof s==='string'&&artworkId.test(s)
const label=(s:unknown):s is string=>typeof s==='string'&&!!s&&s===s.trim()&&
  !/^(?:未確認|未定|不明|要確認|unknown|pending|tbd|-)$/i.test(s.normalize('NFKC'))

async function target(db:SupabaseClient,dealId:string):Promise<Selection|null>{
  const {data,error}=await db.auth.getUser()
  if(error||!id(data.user?.id))return null
  const {actorId,companyId,deals}=await customerWorkspace(db)
  const rows=deals.filter(d=>d.id===dealId),d=rows[0]
  if(data.user.id!==actorId||!id(companyId)||rows.length!==1||d.simple_status!=='quoting'||
    d.document!==null||d.jobs?.length||!Number.isFinite(stamp(d.last_activity_at)))return null
  return {buyer:{role:'client',actorId,clientId:companyId},dealId,lastActivityAt:d.last_activity_at}
}

async function quotedCup(source:InitialCupSource,selection:Selection,issued:Issued,purchase?:PurchaseSelection){
  const provider=source.quotation,pin=issued.quotation
  if(!provider||!pin||!purchase)return null
  const {authority,key,factoryReviewId,quality,unitPriceUsd,supply:terms,...retained}=pin,{adoption}=issued.use
  const {factoryId,quoteId,priceRevision,quantity}=key
  const {factoryReviewId:expected,...line}=purchase
  if(!same(line,{factoryId,quoteId,priceRevision,quantity})||expected!==factoryReviewId)return null
  if(factoryReviewId!==undefined&&(!id(factoryReviewId)||[...Object.values(key),...Object.values(retained),
    selection.buyer.actorId,adoption.decision.id,adoption.decision.originalId,authority.id,issued.issuerId,
    issued.inspectionEdition,issued.proof.id].includes(factoryReviewId)))return null
  const supply=readSupply(terms)
  if(key.dealId!==selection.dealId||key.companyId!==selection.buyer.clientId||
    !positiveAmount(unitPriceUsd)||!supply||!namedPlace(supply.named_place)||
    !id(authority.id)||!validQuantity(authority.revision)||authority.scope!=='cup-catalog-adoption'||
    authority.status!=='approved'||authority.actorId!==adoption.decision.actorId||
    authority.factoryId!==key.factoryId||authority.originalId!==adoption.decision.originalId||
    !(stamp(authority.validFrom)<=stamp(issued.issuedAt)))return null
  const reply=()=>selectedCupReply(provider.sales,{id:key.dealId,quote:key.quoteId},unitPriceUsd)
  const first=await reply()
  if(!first||!same(first.key,key)||!matchesCupReply(retained,first)||
    !same(first.supply,supply)||key.quantity<first.minimumUnits)return null
  const duty=async()=>{
    const rows=await provider.authority(structuredClone(selection))
    if(!Array.isArray(rows)||rows.length!==1||!same(rows[0].record,authority))return null
    return rows[0].invalidated
  }
  const signal=await duty()
  if(!(signal instanceof AbortSignal)||signal.aborted)return null
  const adopted=await readPrintAdoption({read:id=>source.catalog.read(id),forQuote:k=>provider.forQuote(k)},
    key,adoption,retained,factoryReviewId)
  if(!adopted||!same(first.diagram,adopted.master.diagram)||
    !same(first.specification,adopted.master.product.specification)||
    !matchesCupCarton(first,adopted.master.carton.packing,adopted.master.minimumUnits))return null
  const {sales,quality:read}=provider
  const fit=factoryReviewId&&quality&&read?
    await initialCupFit(sales,first,quality,read.bind(provider),supplyToday(new Date(issued.issuedAt))):null
  if(factoryReviewId!==undefined&&!fit)return null
  const end=(day:string)=>new Date(Date.parse(day+'T00:00:00+09:00')+86400000).toISOString()
  const deadlines=[end(supply.valid_until),authority.validUntil]
  if(fit)deadlines.push(end(fit.through))
  const invalidated=fit?AbortSignal.any([signal,fit.invalidated]):signal
  return {...adopted,signal:invalidated,deadlines,factoryCheckedOn:fit?.checkedOn,async recheck(){
    return !invalidated.aborted&&await adopted.recheck()&&same(first,await reply())&&
      await duty()===signal&&(!fit||await fit.recheck())&&!invalidated.aborted&&source.quotation===provider&&
      provider.sales===sales&&provider.quality===read
  }}
}

// No purchase order exists on an initial quote. Do not generate a dummy
// order or transfer approvals from a shipment. The private projection is
// for matching a separate purchase review, never a grant of purchase rights.
async function inspectInitialCup(db:SupabaseClient,dealId:string,source?:InitialCupSource|null,
  purchase?:PurchaseSelection){
  try{
    if(typeof window!=='undefined'||!source||!id(dealId))return null
    // The purchase reviewer supplies this selection independently of the
    // product issuer. Never infer a missing selection from the current reply.
    const startedOn=supplyToday()
    const reviewed=structuredClone(purchase),hasProvider='quotation' in source
    const selected=await target(db,dealId)
    if(!selected)return null
    const {buyer,lastActivityAt}=selected
    const rows=structuredClone(await source.selected(structuredClone(selected)))
    if(!Array.isArray(rows)||rows.length!==1)return null
    const record:Issued=rows[0]
    const {issuerId,inspectionEdition,issuedAt,validUntil,proof,line,use,artwork,records}=record
    if(record.state!=='approved'||record.scope!=='packaging-print'||!same(record.buyer,buyer)||
      record.dealId!==dealId||record.lastActivityAt!==lastActivityAt||!label(issuerId)||
      issuerId===buyer.actorId||!label(inspectionEdition)||!specifiedCupPrint(line))return null
    const read=()=>source.current(structuredClone(selected),issuerId)
    const initial=await read()
    if(!Array.isArray(initial)||initial.length!==1||!same(initial[0].issued,record))return null
    const {invalidated}=initial[0]
    if(!(invalidated instanceof AbortSignal)||invalidated.aborted)return null
    const history:Proof['history']=structuredClone(initial[0].history)
    const latest=history[0]
    if(!latest||checkHistory(history)||latest.id!==proof.id||latest.digest!==proof.digest||
      latest.version!==proof.version||latest.decisions.length!==2||
      !latest.decisions.every(d=>d.verdict==='approve'&&stamp(d.at)<=stamp(issuedAt)))return null
    const {adoption,rights,surface}=use
    if(!label(use.purpose)||!id(surface.id)||surface.id===record.drawing.id||
      !label(surface.version)||!artworkDigest.test(surface.sha256)||!artworkDigest.test(artwork.digest)||
      !validQuantity(artwork.draft.edition)||artwork.originalWidth*artwork.originalHeight>16_000_000||
      rights.item!=='rights'||rights.reviewerId===buyer.actorId||adoption.decision.actorId===buyer.actorId||
      !Array.isArray(records)||records.length!==5||!same(records.filter(r=>r.item==='rights'),[rights]))return null
    // A proof without a quote remains a proof only. Never downgrade an
    // assigned quotation to a catalog-only read when either side is missing.
    const quoted=hasProvider||'quotation' in record||reviewed!==undefined
    const match=quoted?await quotedCup(source,selected,record,reviewed):null
    const accepted=quoted?match:await readAdoptedCup(source.catalog,adoption)
    if(!accepted||!same(record.drawing,accepted.master.diagram)||accepted.master.product.material!==line.material||
      !(accepted.validFrom<=stamp(latest.at)&&stamp(use.validFrom)<=stamp(latest.at)))return null
    const {master}=accepted
    const {draft}=artwork
    const ref=quoteArtwork.designForQuote(buyer,master.product,draft.ink,draft,draft.ref.revision)
    const inspected=checkAdoptedMaster(master)
    artworkLayout(inspected.dimensions,artwork,artwork.placement)
    // The two proof decisions above are anchored to the issuer's actual
    // edition. There is deliberately no #9 order link to manufacture here.
    const {missing}=inspectAdoptedRecords(master,buyer.clientId,ref,records,null)
    if(missing.some(k=>k!=='clientProof'&&k!=='factoryProof'))return null
    const next=await read()
    if(next?.length!==1||next[0].invalidated!==invalidated||!same(next[0].history,history)||
      !same(next[0].issued,record)||!same(rows,await source.selected(structuredClone(selected)))||
      !await accepted.recheck()||!same(selected,await target(db,dealId)))return null
    const until=[validUntil,use.validUntil,accepted.expiresAt,...(match?.deadlines??[])]
    const now=Date.now()*1000
    if(!same(reviewed,purchase)||hasProvider!==('quotation' in source)||
      invalidated.aborted||match?.signal.aborted||!accepted.current()||!(stamp(issuedAt)<=now)||
      !until.every(t=>now<stamp(t))||!same(initial[0].issued,record)||!same(initial[0].history,history))return null
    const {id:designId,revision,sku,specRevision,clientId}=ref
    const evidence={buyer,dealId,lastActivityAt,issuerId,inspectionEdition,proofId:proof.id,proofVersion:proof.version,
      design:{id:designId,revision,sku,specRevision,clientId},decisionId:adoption.decision.id,
      materialRevision:master.detail.material.revision,packingRevision:master.carton.packing.packingRevision,
      validFrom:issuedAt,validUntil:until.reduce((a,b)=>stamp(a)<=stamp(b)?a:b),
      invalidated:match?AbortSignal.any([invalidated,match.signal]):invalidated}
    const factoryReviewId=record.quotation?.factoryReviewId
    if(!match||!factoryReviewId)return {proof:evidence,supply:null}
    // A daily check belongs to this read, not to the lifetime of the approval.
    if(match.factoryCheckedOn!==startedOn||supplyToday()!==startedOn)return null
    const supply={factoryReviewId,product:inspected.product,minimumUnits:master.minimumUnits,
      factory:{factoryId:master.carton.factoryId,packing:inspected.carton}}
    return {proof:{...evidence,factoryCheckedOn:startedOn},supply}
  }catch{return null}
}

export async function readInitialCupProof(db:SupabaseClient,dealId:string,source?:InitialCupSource|null,
  purchase?:PurchaseSelection){
  const result=await inspectInitialCup(db,dealId,source,purchase)
  if(!result||result.proof.invalidated.aborted||result.supply&&result.proof.factoryCheckedOn!==supplyToday())return null
  return result.proof
}

// Server-only. Use the reference retained by the purchase reviewer, never
// an ID assigned on read. The price and the grant to buy are separate issues.
// At commit verify factoryCheckedOn against the current Japan date alongside
// proof.invalidated and validUntil. A new day requires a fresh factory read.
export async function readInitialCupRelease(db:SupabaseClient,dealId:string,source:InitialCupSource|null,
  purchase:PurchaseSelection & {readonly factoryReviewId:string}){
  if(!id(purchase?.factoryReviewId))return null
  const result=await inspectInitialCup(db,dealId,source,purchase)
  if(!result?.supply||result.proof.invalidated.aborted||result.proof.factoryCheckedOn!==supplyToday())return null
  return {...result.supply,proof:result.proof}
}
