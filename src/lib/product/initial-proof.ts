import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import type {ClientScope} from '../contracts/work'
import {customerWorkspace} from '../portal/customer-workspace'
import {artworkDigest,artworkId,type Drawing,type Proof} from '../process/artwork'
import {validQuantity} from '../process/offer-format'
import {quoteArtwork} from './artwork'
import {checkAdoptedMaster,productTimestamp as stamp} from './catalog'
import {readAdoptedCup,type PrintCatalog} from './catalog-adoption'
import {specifiedCupPrint} from './material-reuse'
import {artworkLayout} from './placement'
import {checkHistory} from './proof-history'
import {inspectAdoptedRecords,type RecordOfReview} from './revision'
import type {CupSubmissionSource,ReadActiveCupPrint} from './submission'

type Selection=Readonly<{buyer:ClientScope;dealId:string;lastActivityAt:string}>
type Active=NonNullable<Awaited<ReturnType<ReadActiveCupPrint>>>[number]
type Issued=Selection & Readonly<{
  issuerId:string;inspectionEdition:string;scope:'packaging-print';state:'approved'
  issuedAt:string;validUntil:string;drawing:Drawing;proof:Pick<Proof['history'][number],'id'|'version'|'digest'>
  use:NonNullable<Active['use']>;line:Parameters<typeof specifiedCupPrint>[0]
  artwork:NonNullable<CupSubmissionSource['artwork']>;records:readonly RecordOfReview[]
}>
// The selected edition comes from the case, not the request. The issuer
// must resolve today's single edition independently, including original
// artwork and proof custody. Revoke on ANY change to selection, permissions,
// issuer, proof or adoption, even on subsequent restoration.
export type InitialCupSource=Readonly<{
  catalog:Pick<PrintCatalog,'read'>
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

// No purchase order exists on an initial quote. Do not generate a dummy
// order or transfer approvals from a shipment. The private projection is
// for matching a separate purchase review, never a grant of purchase rights.
export async function readInitialCupProof(db:SupabaseClient,dealId:string,source?:InitialCupSource|null){
  try{
    if(typeof window!=='undefined'||!source||!id(dealId))return null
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
    const accepted=await readAdoptedCup(source.catalog,adoption)
    if(!accepted||!same(record.drawing,accepted.master.diagram)||accepted.master.product.material!==line.material||
      !(accepted.validFrom<=stamp(latest.at)&&stamp(use.validFrom)<=stamp(latest.at)))return null
    const {master}=accepted
    const {draft}=artwork
    const ref=quoteArtwork.designForQuote(buyer,master.product,draft.ink,draft,draft.ref.revision)
    artworkLayout(checkAdoptedMaster(master).dimensions,artwork,artwork.placement)
    // The two proof decisions above are anchored to the issuer's actual
    // edition. There is deliberately no #9 order link to manufacture here.
    const {missing}=inspectAdoptedRecords(master,buyer.clientId,ref,records,null)
    if(missing.some(k=>k!=='clientProof'&&k!=='factoryProof'))return null
    const next=await read()
    if(next?.length!==1||next[0].invalidated!==invalidated||!same(next[0].history,history)||
      !same(next[0].issued,record)||!same(rows,await source.selected(structuredClone(selected)))||
      !await accepted.recheck()||!same(selected,await target(db,dealId)))return null
    const until=[validUntil,use.validUntil,accepted.expiresAt]
    const now=Date.now()*1000
    if(invalidated.aborted||!accepted.current()||!(stamp(issuedAt)<=now)||
      !until.every(t=>now<stamp(t))||!same(initial[0].issued,record)||!same(initial[0].history,history))return null
    const {id:designId,revision,sku,specRevision,clientId}=ref
    return {buyer,dealId,lastActivityAt,issuerId,inspectionEdition,proofId:proof.id,proofVersion:proof.version,
      design:{id:designId,revision,sku,specRevision,clientId},decisionId:adoption.decision.id,
      materialRevision:master.detail.material.revision,packingRevision:master.carton.packing.packingRevision,
      validFrom:issuedAt,validUntil:until.reduce((a,b)=>stamp(a)<=stamp(b)?a:b),invalidated}
  }catch{return null}
}
