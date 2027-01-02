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
import type {ReadPrintOriginals} from './submission'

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
