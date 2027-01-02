import {isDeepStrictEqual as same} from 'node:util'
import type {ClientScope} from '../contracts/work'
import {artworkDigest,artworkId,proofState,type Proof} from '../process/artwork'
import {validQuantity} from '../process/offer-format'
import {quoteArtwork} from './artwork'
import {productTimestamp} from './catalog'
import {readPrintAdoption,type PrintCatalog} from './catalog-adoption'
import type {CupLineKey} from './catalog-selection'
import {finishes,type Finish} from './geometry'
import {readCupMaterialCheck,type readProductionCheck,type ProductionSelection,type ReadCupCatalog} from './packing-check'
import {inspectAdoptedRecords} from './revision'
import {openSubmittedPrint,type CustomerPrintSource,type ReadPrintOriginals} from './submission'

type Selection=Parameters<ReadCupCatalog>[0] & Readonly<{
  actorId:string;priceRevision:string;quantity:number;proofId:string
}>
type Submitted=NonNullable<NonNullable<Awaited<ReturnType<ReadPrintOriginals>>>['adopted']>['print']
// Only a server-side packaging review can supply this projection. Never use
// a campaign permission, a customer declaration, or the studio's default light.
type Use=Pick<Submitted,'key'|'adoption'|'purpose'|'surface'|'rights'|'digest'|'version'|'validFrom'|'validUntil'> &
  Readonly<{scope:'packaging-print';buyer:ClientScope;draft:Submitted['artwork']['draft']
    preview:Readonly<{finish:Finish;lowLight:boolean}>|null}>
export type CupMaterialSource=Readonly<{
  catalog:PrintCatalog
  read(key:Selection):Promise<Readonly<{key:Selection;adopted:Use;current:Use;invalidated:AbortSignal}>|null>
}>

// Resolve the customer's registered proof while that reader is still open.
// The packaging owner separately names the assigned salesperson, order and
// permitted use. Both owners must invalidate on any change, even if restored.
// Later production checks receive only a projection, never the customer's
// reader, upload permissions or an instruction to reopen the old session.
export async function retainPrintMaterials(proof:Proof,registered:CustomerPrintSource,
  permit:Readonly<{key:Selection;use:Use;invalidated:AbortSignal}>|null):Promise<CupMaterialSource|null>{
  if(typeof window!=='undefined'||!permit)return null
  try{
    const {key,use}=structuredClone({key:permit.key,use:permit.use})
    const {actorId,dealId,variantId,orderId,companyId:clientId,specRevision,proofId,quantity}=key
    const {buyer}=use,ref={dealId,variantId,orderId,clientId,specRevision,proofId}
    const {catalog,submitted,invalidated:registration}=registered,grant=permit.invalidated
    const invalidated=AbortSignal.any([registration,grant])
    const live=()=>{
      const now=Date.now()*1000
      return !invalidated.aborted&&permit.invalidated===grant&&same(permit.key,key)&&same(permit.use,use)&&
        productTimestamp(use.validFrom)<=now&&now<productTimestamp(use.validUntil)
    }
    if(!live()||proof.role!=='client'||proof.started||use.scope!=='packaging-print'||
      buyer.role!=='client'||buyer.clientId!==clientId||
      !artworkId.test(actorId)||actorId===buyer.actorId||!same(use.key,ref)||proof.history[0]?.id!==proofId||
      proof.dealId!==dealId||proof.orderId!==orderId||proof.variantId!==variantId||proof.revision!==specRevision)return null
    const lookup={...ref,actorId:buyer.actorId}
    const row=await registered.submitted({...lookup})
    if(!row?.adopted||row.invalidated!==registration||!live())return null
    const {order,product,print}=row.adopted,source=row.current?.source
    if(!source||product.id!==key.productId||order.factory_id!==key.factoryId||order.source_quote_id!==key.quoteId||
      source.evidence?.line.price_revision!==key.priceRevision||source.agreement?.id!==key.agreementId||
      source.agreement.snapshot.revision!==key.agreementRevision||!same(source.viewer,buyer))return null
    const check=await openSubmittedPrint(buyer,{proof,quantity,unit:'個'},
      async request=>same(request,lookup)?row:null,catalog)
    if(!check?.()||!live()||registered.catalog!==catalog||registered.submitted!==submitted||
      registered.invalidated!==registration||!same(print.adoption,use.adoption)||print.purpose!==use.purpose||
      print.digest!==use.digest||print.version!==use.version||!same(print.rights,use.rights)||
      productTimestamp(print.validFrom)!==productTimestamp(use.validFrom)||
      productTimestamp(print.validUntil)!==productTimestamp(use.validUntil))return null
    const {adoption,purpose,surface,rights,digest,version,validFrom,validUntil,artwork}=print
    const adopted:Use=structuredClone({scope:use.scope,key:ref,buyer,draft:artwork.draft,preview:null,
      adoption,purpose,surface,rights,digest,version,validFrom,validUntil})
    return {catalog,async read(selected){
      if(!same(selected,key)||!live())return null
      return {...structuredClone({key,adopted,current:use}),invalidated}
    }}
  }catch{return null}
}

// Resolve packaging rights only after the packing reader selects a unique
// order. Keep catalogue adoption independent from this composition.
export function readProofMaterialCheck(db:Parameters<typeof readCupMaterialCheck>[0],
  selection:ProductionSelection,source:CupMaterialSource,
  keep?:(receipt:Awaited<ReturnType<typeof readProductionCheck>>,valid:()=>boolean)=>void){
  let valid=()=>false
  return readCupMaterialCheck(db,selection,{
    async open(key,proof){
      const use=await openProofMaterials(source,key,proof)
      if(use)valid=use.valid
      return use
    },
    checked(receipt){keep?.(receipt,valid)},
  })
}

export async function openProofMaterials(source:CupMaterialSource,key:Selection,proof:Proof){
  const {latest,returned,complete}=proofState(proof)
  if(!latest||latest.id!==key.proofId||!proof.diagram)return null
  const entry=await source.read({...key})
  if(!entry||!same(entry.key,key)||!(entry.invalidated instanceof AbortSignal)||entry.invalidated.aborted)return null
  const {invalidated}=entry
  const {adopted,current}=structuredClone({adopted:entry.adopted,current:entry.current})
  const {actorId,dealId,orderId,companyId,variantId,specRevision,productId,factoryId,quoteId,priceRevision,quantity,proofId}=key
  const pin=adopted.adoption
  const line:CupLineKey={dealId,companyId,factoryId,productId,variantId,specRevision,quoteId,priceRevision,quantity}
  if(!pin||!same(pin,current.adoption)||pin.decision.actorId===actorId)return null
  const accepted=await readPrintAdoption(source.catalog,line,pin)
  if(!accepted||!same(accepted.master.diagram,proof.diagram))return null
  const uploaded=productTimestamp(latest.at)
  const valid=(use:Use,at:number)=>{
    const {surface,draft,rights,preview}=use
    if(use.scope!=='packaging-print'||use.buyer.clientId!==companyId||!same(use.buyer,adopted.buyer)||
      !same(use.key,{clientId:companyId,dealId,variantId,orderId,specRevision,proofId})||
      use.version!==latest.version||use.digest!==latest.digest||!use.purpose?.trim()||
      !artworkId.test(surface.id)||surface.id===proof.diagram?.id||!artworkDigest.test(surface.sha256)||
      !surface.version?.trim()||!validQuantity(draft.edition)||
      rights.item!=='rights'||rights.reviewerId===draft.actorId||pin.decision.actorId===draft.actorId||
      !(productTimestamp(use.validFrom)<=at&&at<productTimestamp(use.validUntil))||
      !(preview===null||typeof preview?.lowLight==='boolean'&&Object.hasOwn(finishes,preview.finish)))return false
    const design=quoteArtwork.designForQuote(use.buyer,accepted.master.product,draft.ink,draft,draft.ref.revision)
    return !inspectAdoptedRecords(accepted.master,companyId,design,[rights],null).missing.includes('rights')
  }
  if(!(accepted.validFrom<=uploaded)||!valid(adopted,uploaded)||adopted.purpose!==current.purpose)return null
  const compare=(a:unknown,b:unknown)=>same(a,b)?'same' as const:'changed' as const
  const preview=adopted.preview&&current.preview
  const changes={
    // A combined face/mask reference cannot say which particular side changed.
    surface:compare(adopted.surface,current.surface),design:compare(adopted.draft,current.draft),
    lighting:preview?compare(adopted.preview!.lowLight,preview.lowLight):'unknown' as const,
    appearance:preview?compare(adopted.preview!.finish,preview.finish):'unknown' as const,
  }
  return {master:accepted.master,finish:current.preview?.finish??null,changes,returned,complete,
    async recheck(){
      const next=await source.read({...key})
      return !!next&&next.invalidated===invalidated&&!invalidated.aborted&&same(next.key,key)&&same(adopted,next.adopted)&&
        same(current,next.current)&&await accepted.recheck()
    },
    valid(){
      const now=Date.now()*1000
      return accepted.current()&&entry.invalidated===invalidated&&!invalidated.aborted&&same(entry.key,key)&&same(entry.adopted,adopted)&&
        same(entry.current,current)&&uploaded<=now&&latest.decisions.every(d=>productTimestamp(d.at)<=now)&&
        valid(current,now)
    }}
}
