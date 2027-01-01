import { isDeepStrictEqual as same } from 'node:util'
import type { readProofs } from '../actions/artwork'
import type { FactoryOrderRow } from '../actions/factory-orders'
import type { AgreementRow } from '../actions/order-agreement'
import type { ClientScope } from '../contracts/work'
import { artworkDigest, artworkId, proofState, type Drawing, type Proof } from '../process/artwork'
import type { ShippingOrder } from '../shipping/queue'
import type { InvoiceLine } from '../process/invoice-format'
import { validQuantity } from '../process/offer-format'
import type { Deal, DealProduct, DealProductVariant } from '../types'
import { designForQuote, type Draft } from './artwork'
import { checkMaster, productTimestamp, type CupRevision } from './catalog'
import { compareCupReuse } from './material-reuse'
import { artworkLayout, type Placement } from './placement'
import { inspectCupRecords, cupChecks, type LinkedProof, type RecordOfReview } from './revision'

export type CupSubmissionKey = Readonly<{dealId:string; variantId:string; orderId:string}>
type Artwork = Readonly<{
  draft:Draft; digest:string; originalWidth:number; originalHeight:number; placement:Placement
}>
type Agreement = Pick<AgreementRow,'id'|'seq'|'status'> & {
  deal_id:string; snapshot:{revision?:string; lines:readonly InvoiceLine[]}
}

// The reviewed image and its proof PDF can have different digests. Their
// correspondence must come from a separate review, never from the request.
type Evidence = Readonly<{
  productId:string; agreementId:string; seq:number; agreementRevision:string; line:InvoiceLine
  artwork:Artwork; records:readonly RecordOfReview[]; link:LinkedProof
}>
export type CupSubmissionSource = Readonly<{
  viewer:ClientScope
  deal:Pick<Deal,'id'|'client_id'|'archived_at'>
  product:Pick<DealProduct,'id'|'deal_id'>
  variant:Pick<DealProductVariant,'id'|'product_id'|'spec_revision'|'quantity_unit'|'specification'>
  order:Pick<FactoryOrderRow,'id'|'deal_id'|'factory_id'|'source_quote_id'|'status'|'quantity'|'snapshot'>
  agreement:Agreement|null; master:CupRevision|null; artwork:Artwork|null; evidence:Evidence|null
}>
export type CupSubmissionReader = Readonly<{
  load:(key:CupSubmissionKey)=>Promise<CupSubmissionSource|null>
  readProofs:typeof readProofs
}>

// An original selected before upload has no proof of its own. A current server
// lookup must independently bind the intended print to this order and the
// prior proof (null on first submission). No licence term is derived here.
type PrintSource = Omit<CupSubmissionSource,'evidence'> & {evidence:Omit<Evidence,'link'>|null}
type ActivePrint = PrintSource & Readonly<{
  activeRightsId:string|null
  evidence:Omit<Evidence,'link'> & {orderId:string; previousProofId:string|null}
}>
export type ReadActiveCupPrint = (key:CupSubmissionKey)=>Promise<readonly ActivePrint[]|null>

type Check = keyof typeof cupChecks
type Reason = 'unlinked'|'changed'|'returned'|'pending'|'matched'|'started'
function quote(reason:Reason,missing:Check[]=Object.keys(cupChecks) as Check[]) {
  return {state:'quote' as const,reason,missing,upload:false as const,manufacture:false as const}
}
function blocked() {
  return {state:'blocked' as const,upload:false as const,manufacture:false as const}
}

const id=(value:unknown):value is string=>typeof value==='string'&&artworkId.test(value)
function visible(owner:ClientScope,key:CupSubmissionKey,source:PrintSource|null):source is PrintSource {
  if (!source) return false
  const {viewer,deal,product,variant,order}=source
  return viewer.role==='client'&&viewer.actorId===owner.actorId&&viewer.clientId===owner.clientId&&
    deal.id===key.dealId&&deal.client_id===owner.clientId&&deal.archived_at===null&&
    product.deal_id===deal.id&&id(product.id)&&variant.product_id===product.id&&variant.id===key.variantId&&
    order.id===key.orderId&&order.deal_id===deal.id&&order.status==='ordered'&&
    order.snapshot.variant_id===variant.id
}

function matchesAgreement(agreement:Agreement,evidence:Omit<Evidence,'link'>,order:CupSubmissionSource['order']) {
  const {revision,lines}=agreement.snapshot
  if (agreement.status!=='agreed'||agreement.deal_id!==order.deal_id||!id(agreement.id)||
      agreement.id!==evidence.agreementId||!validQuantity(agreement.seq)||agreement.seq!==evidence.seq||
      !id(revision)||revision!==order.snapshot.agreement_revision||revision!==evidence.agreementRevision||
      !id(order.source_quote_id)||!Array.isArray(lines)) return false
  const found=lines.filter(line=>line.quote_id===order.source_quote_id)
  const [line]=found
  return found.length===1&&id(line.price_revision)&&line.quantity===order.quantity&&
    line.quantity_unit===order.snapshot.quantity_unit&&same(line,evidence.line)
}

function matchesPacking(master:CupRevision,order:CupSubmissionSource['order']) {
  const {packing,factoryId}=master.carton
  const {snapshot}=order
  return order.factory_id===factoryId&&order.quantity>=master.minimumUnits&&
    snapshot.pcs_per_carton===packing.unitsPerCarton&&snapshot.carton_width_cm===packing.outerMm.width/10&&
    snapshot.carton_depth_cm===packing.outerMm.length/10&&snapshot.carton_height_cm===packing.outerMm.height/10&&
    snapshot.gross_weight_kg===packing.grossGrams/1000
}

function matchesOrder({variant,order}:PrintSource,proof:Proof) {
  const {snapshot}=order
  return id(variant.spec_revision)&&variant.spec_revision===snapshot.spec_revision&&
    !!variant.specification&&same(variant.specification,snapshot.specification)&&
    !!variant.quantity_unit&&variant.quantity_unit===snapshot.quantity_unit&&
    validQuantity(order.quantity)&&order.quantity===snapshot.quantity&&
    proof.revision===variant.spec_revision&&same(proof.diagram,snapshot.diagram)&&
    !!proof.label?.trim()&&proof.label===snapshot.item_name
}

function reviewPrint(source:PrintSource,proof:Proof,link:LinkedProof|null) {
  const {viewer,variant,product,order,agreement,master,artwork,evidence}=source
  if (!agreement||!master||!artwork||!evidence) return null
  const {draft,digest,originalWidth,originalHeight,placement}=artwork
  if (evidence.productId!==product.id||!matchesAgreement(agreement,evidence,order)||
      !matchesPacking(master,order)||master.product.specRevision!==variant.spec_revision||
      master.product.unit!==variant.quantity_unit||!same(master.product.specification,variant.specification)||
      !master.diagram||!same(master.diagram,proof.diagram)||
      !same(artwork,evidence.artwork)||typeof digest!=='string'||!artworkDigest.test(digest)||
      originalWidth*originalHeight>16_000_000||draft.declared!==true||!validQuantity(draft.edition)) return null

  try {
    artworkLayout(checkMaster(master).dimensions,artwork,placement)
    const design=designForQuote(viewer,master.product,draft.ink,draft,evidence.artwork.draft.ref.revision)
    return inspectCupRecords(master,viewer.clientId,design,evidence.records,link)
  } catch {
    return null
  }
}

function compare(source:CupSubmissionSource,proof:Proof,requireLink=false) {
  if (!matchesOrder(source,proof)) return quote('changed')
  if (proof.started) return quote('started')
  if (proofState(proof).returned) return quote('returned')
  const {agreement,master,artwork,evidence}=source
  if (!agreement||!master||!artwork||!evidence) return quote('unlinked')
  if (!same(evidence.link.proof,proof)) return quote('changed')
  const result=reviewPrint(source,proof,evidence.link)
  if(!result||(requireLink&&!result.linked))return quote('changed')
  return quote(result.missing.length?'pending':'matched',result.missing)
}

type SubmittedKey=CupSubmissionKey & Readonly<{clientId:string;specRevision:string;proofId:string}>
// Surface identifies the reviewed print sides AND printable mask. A drawing
// position or a studio preview alone cannot establish either of them.
type SubmittedPrint=Readonly<{
  key:SubmittedKey;version:string;digest:string;artwork:Artwork
  purpose:string;surface:Drawing;rights:RecordOfReview;validFrom:string;validUntil:string
}>
// Server originals only. Resolve one frozen adoption and one active grant for
// the actual current use. Invalidate on any replacement or withdrawal, even
// when the same values are subsequently restored. No grant means no match.
export type ReadPrintOriginals=(key:SubmittedKey & {actorId:string})=>Promise<{
  adopted:(Parameters<typeof compareCupReuse>[0] & {print:SubmittedPrint})|null
  current:Readonly<{
    source:CupSubmissionSource & {variant:Parameters<typeof compareCupReuse>[1]}
    print:SubmittedPrint|null
    sample:{recordId:string;print:SubmittedPrint;state:'verified'|'pending'|'rejected'}|null
  }>|null
  invalidated:AbortSignal
}|null>

export async function openSubmittedPrint(owner:ClientScope,
  {proof,quantity,unit}:Pick<ShippingOrder,'quantity'|'unit'> & {proof:Proof},read:ReadPrintOriginals){
  const {dealId,orderId,variantId,revision:specRevision}=proof
  const {latest,waiting,returned}=proofState(proof)
  if(!latest||returned||proof.started||proof.role!=='client'||owner.role!=='client')return null
  const key={clientId:owner.clientId,dealId,orderId,variantId,specRevision,proofId:latest.id}
  if(![owner.actorId,...Object.values(key)].every(id))return null
  const originals=await read({...key,actorId:owner.actorId})
  if(!originals?.current||!originals.adopted)return null
  const {invalidated}=originals
  const {current,adopted}=structuredClone({current:originals.current,adopted:originals.adopted})
  const {source,print,sample}=current
  if(!print||!same(adopted.print,print)||!same(print.key,key)||print.version!==latest.version||
      print.digest!==latest.digest||!visible(owner,key,source)||!same(adopted.order,source.order)||
      !same(adopted.product,source.product)||source.order.quantity!==quantity||source.order.snapshot.quantity_unit!==unit||
      !same(print.artwork,source.artwork)||!source.evidence)return null
  const {rights,surface,purpose}=print
  const active=source.evidence.records.filter(r=>r.item==='rights')
  if(active.length!==1||!same(rights,active[0])||rights.reviewerId===owner.actorId||
      !id(surface.id)||surface.id===proof.diagram?.id||!artworkDigest.test(surface.sha256)||
      ![purpose,surface.version,source.variant.print_method].every(s=>typeof s==='string'&&s.trim()&&
        !/^(?:未確認|不明|未定|要確認|unknown|pending|tbd|-)$/i.test(s.trim()))||
      source.variant.print_color_count!=='1色')return null
  const reuse=compareCupReuse(adopted,source.variant,source.master,null)
  if([reuse.shape,reuse.material,reuse.materialRevision,reuse.drawingPosition,reuse.drawingRevision,
      reuse.revision,reuse.processing].some(v=>v!=='same'))return null
  if(sample&&(sample.state==='rejected'||!id(sample.recordId)||!same(sample.print,print)))return null
  const {reason,missing}=compare(source,proof,true)
  if((reason!=='matched'&&reason!=='pending')||missing.length!==waiting.length||
      missing.includes('clientProof')!==waiting.includes('client')||
      missing.includes('factoryProof')!==waiting.includes('factory'))return null
  // This closure is evaluated after the customer's session and order are re-read.
  return ()=>{
    const now=Date.now()*1000,uploaded=productTimestamp(latest.at)
    if(!(invalidated instanceof AbortSignal)||invalidated.aborted||invalidated!==originals.invalidated||
        !same(adopted,originals.adopted)||!same(current,originals.current)||
        !(productTimestamp(print.validFrom)<=uploaded&&uploaded<=now&&now<productTimestamp(print.validUntil))||
        !latest.decisions.every(d=>productTimestamp(d.at)<=now))return null
    return {
      clientProof:waiting.includes('client')?'pending':'matched',
      factoryProof:waiting.includes('factory')?'pending':'matched',
      physicalSample:sample?.state==='verified'?'matched':'unknown'
    } as const
  }
}

// Server-only. Recheck the active record after the file is read. A matching
// review is not permission to use the work or either party's proof approval.
export async function openCupPrintReview(owner:ClientScope,
  {proof,quantity,unit}:Pick<ShippingOrder,'quantity'|'unit'> & {proof:Proof},read:ReadActiveCupPrint) {
  const {dealId,orderId,variantId}=proof
  if (owner.role!=='client'||proof.role!=='client'||proof.started||
      ![owner.actorId,owner.clientId,dealId,orderId,variantId].every(id)||
      (proof.history.length&&!proofState(proof).returned)) return null
  const key={dealId,orderId,variantId}
  const rows=structuredClone(await read({...key}))
  if (!Array.isArray(rows)||rows.length!==1) return null
  const source:ActivePrint=rows[0]
  if (!visible(owner,key,source)||!matchesOrder(source,proof)||!source.artwork||!source.evidence) return null
  const {evidence,artwork,activeRightsId}=source
  const rights=evidence.records.filter(r=>r.item==='rights')
  if (source.order.quantity!==quantity||source.order.snapshot.quantity_unit!==unit||
      'link' in evidence || evidence.orderId!==orderId || evidence.previousProofId!==(proof.history[0]?.id??null) ||
      !id(activeRightsId)||rights.length!==1||rights[0].recordId!==activeRightsId||
      !id(rights[0].reviewerId)||rights[0].reviewerId===owner.actorId) return null
  const result=reviewPrint(source,proof,null)
  if (!result||result.missing.includes('rights')) return null
  return async (digest:string,width:number,height:number)=>
    digest===artwork.digest&&width===artwork.originalWidth&&height===artwork.originalHeight&&
    same(rows,await read({...key}))
}

async function customerProof(reader:CupSubmissionReader,{dealId,orderId,variantId}:CupSubmissionKey){
  const {rows,error}=structuredClone(await reader.readProofs(dealId,orderId))
  if(error!==null||!Array.isArray(rows)||rows.length!==1)return null
  const [proof]=rows
  if(proof.role!=='client'||proof.dealId!==dealId||proof.orderId!==orderId||proof.variantId!==variantId||
    typeof proof.started!=='boolean'||!Array.isArray(proof.history))return null
  return proof
}

// Both readers must use the same authenticated customer throughout. Production
// starts and proof decisions can change independently of the purchase order.
export async function readCupSubmission(owner:ClientScope,key:CupSubmissionKey,reader:CupSubmissionReader) {
  try {
    const {dealId,variantId,orderId}=key
    if (owner.role!=='client'||![owner.actorId,owner.clientId,dealId,variantId,orderId].every(id)) return blocked()
    const who={...owner}, target={dealId,variantId,orderId}
    const initial=structuredClone(await reader.load({...target}))
    if (!same(who,owner)||!visible(who,target,initial)) return blocked()
    const proof=await customerProof(reader,target)
    if (!proof||!same(who,owner)) return blocked()
    const current=await reader.load({...target})
    if (!same(who,owner)||!visible(who,target,current)) return blocked()
    if (!same(initial,current)) return quote('changed')
    const latest=await customerProof(reader,target)
    if (!latest||!same(who,owner)||!visible(who,target,current)) return blocked()
    if (!same(initial,current)||!same(proof,latest)) return quote('changed')
    return compare(initial,latest)
  } catch {
    return blocked()
  }
}
