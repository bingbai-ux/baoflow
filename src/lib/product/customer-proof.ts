import { isDeepStrictEqual as same } from 'node:util'
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { customerShipments } from '../portal/customer-shipping'
import { customerWorkspace } from '../portal/customer-workspace'
import { artworkFormat, artworkId, MAX_ARTWORK_BYTES, proofState, type Proof } from '../process/artwork'
import { shippingOrders, validPlanLink } from '../shipping/queue'
import { imageHeader } from './artwork'
import { checkHistory, versionLabel } from './proof-history'
import { openCupPrintReview, openSubmittedPrint, type CupSubmissionKey, type CustomerPrintSource, type ReadActiveCupPrint,
  type ReadPrintOriginals } from './submission'

// The caller pins the version they opened. Null means no prior proof was shown.
export type CustomerProofKey=CupSubmissionKey & Readonly<{specRevision:string;proofId:string|null}>
// /portal/shipments/[id] selects a purchase order, optionally one of its plans.
type ShipmentPage=Readonly<{id:string;plan?:string|string[]}>
type Target=CustomerProofKey|ShipmentPage
type State='blocked'|'unavailable'|'missing'|'duplicate'|'stale'|'changed'|'scopeLost'|
  'initial'|'returned'|'review'|'approved'|'started'
function guidance(state:State,next:'client'|'factory'|null=null){
  return {state,next,upload:false as const,manufacture:false as const}
}
const id=(value:unknown):value is string=>typeof value==='string'&&artworkId.test(value)
const text=(value:unknown):value is string=>typeof value==='string'&&!!value.trim()

async function viewer(db:SupabaseClient,orderId:string,dealId?:string,plan?:string){
  const {data,error}=await db.auth.getUser()
  if(error||!id(data.user?.id))return null
  const {actorId,companyId,deals}=await customerWorkspace(db)
  const href='/portal/shipments/'+orderId
  const matches=deals.filter(d=>d.jobs?.some(job=>job.href.split('?')[0]===href))
  if(actorId!==data.user.id||!id(companyId)||matches.length!==1)return null
  const [deal]=matches
  if(!id(deal.id)||(dealId!==undefined&&deal.id!==dealId))return null
  const tasks=deal.jobs?.filter(job=>job.href.split('?')[0]===href)
  if(!tasks?.length||(plan!==undefined&&!tasks.some(job=>job.href===href+'?plan='+plan)))return null
  return {actorId,companyId,dealId:deal.id,tasks}
}

// Both projections run as the customer. No staff order, factory price, file
// access, approval or privileged registration call is necessary here.
async function read(db:SupabaseClient,owner:NonNullable<Awaited<ReturnType<typeof viewer>>>,
  orderId:string,plan?:string,pinned?:CustomerProofKey){
  const {dealId,tasks}=owner
  const [queue,proofs]=await Promise.all([
    db.rpc('phase1_shipping_queue',{p_actor:'client',p_order_id:orderId}),
    db.rpc('phase1_proofs',{p_deal_id:dealId,p_order_id:orderId})
  ])
  if(queue.error||proofs.error||!Array.isArray(queue.data)||!Array.isArray(proofs.data))throw Error()
  if(queue.data.length>1 || proofs.data.length>1)return 'duplicate'
  const order=shippingOrders('client',queue.data)?.[0]
  if(!order || order.case_id!==dealId || order.id!==orderId || !validPlanLink(plan,order.plans))return 'blocked'
  if(!proofs.data.length)return 'missing'
  const proof:Proof=structuredClone(proofs.data[0])
  if(!proof || proof.role!=='client' || proof.dealId!==dealId || proof.orderId!==orderId ||
      !id(proof.variantId) || (pinned && proof.variantId!==pinned.variantId))return 'blocked'
  if(!id(proof.revision)||!text(proof.label)||!Array.isArray(proof.history)||typeof proof.started!=='boolean')return 'missing'
  if(pinned && proof.revision!==pinned.specRevision)return 'stale'
  // The workspace and the selected order both project phase1_shipping_queue.
  // Rebuild only this order's tasks before inspecting a selected file.
  if(proof.label!==order.item_name || !same(tasks,customerShipments([dealId],[order]).get(dealId)))return 'changed'
  if(!proof.started){
    const scope=await db.rpc('phase1_upload_scope',{p_deal_id:dealId,p_order_id:orderId,
      p_variant_id:proof.variantId,p_revision:proof.revision})
    if(scope.error || typeof scope.data!=='boolean')throw Error()
    // Loss of scope is observable. The reason (withdrawal, reassignment,
    // version change or production) cannot be inferred from this boolean.
    if(!scope.data)return 'scopeLost'
  }
  return {proof,stage:order.proof,quantity:order.quantity,unit:order.unit}
}

type Observation={
  owner:NonNullable<Awaited<ReturnType<typeof viewer>>>
  record:Exclude<Awaited<ReturnType<typeof read>>,string>
}

// Keep file inspection between the two reads. The callback is private: neither
// the viewer nor any original proof is exposed by the public projection.
async function inspect(db:SupabaseClient,requested:Target,between?:(seen:Observation)=>void|Promise<void>){
  try{
    const page='id' in requested
    const pinned=page?undefined:{...requested}
    const orderId=page?requested.id:requested.orderId
    const plan=page?requested.plan:undefined
    if(!id(orderId)||(plan!==undefined&&!id(plan)) ||
      (page && Object.keys(requested).some(k=>k!=='id'&&k!=='plan')) ||
      (pinned && (![pinned.dealId,pinned.variantId,pinned.specRevision].every(id) ||
        (pinned.proofId!==null&&!id(pinned.proofId)))))return guidance('blocked')
    const owner=await viewer(db,orderId,pinned?.dealId,plan)
    if(!owner)return guidance('blocked')
    const first=await read(db,owner,orderId,plan,pinned)
    if(typeof first==='string')return guidance(first)
    // Reuse the first scoped observation. A later read must match the exact
    // variant, specification and latest proof, never silently follow a newer one.
    const key=pinned??{dealId:owner.dealId,orderId,variantId:first.proof.variantId,
      specRevision:first.proof.revision,proofId:first.proof.history[0]?.id??null}
    if(between)await between({owner,record:first})
    const current=await read(db,owner,orderId,plan,key)
    const after=await viewer(db,orderId,owner.dealId,plan)
    if(!after || owner.actorId!==after.actorId || owner.companyId!==after.companyId)return guidance('blocked')
    if(typeof current==='string')return guidance(current==='blocked'?'blocked':current==='scopeLost'?'scopeLost':'changed')
    if(!same(first,current)||!same(owner.tasks,after.tasks))return guidance('changed')
    const {proof,stage}=current
    const error=checkHistory(proof.history)
    if(error)return guidance(error)
    const {latest,complete,returned,waiting}=proofState(proof)
    if(key.proofId!==null && !proof.history.some(file=>file.id===key.proofId))return guidance('missing')
    if((latest?.id??null)!==key.proofId)return guidance('stale')
    if(proof.started)return guidance(complete&&stage===null?'started':'changed')
    const expected=!latest?'upload':returned?'returned':complete?'approved':waiting.includes('client')?'review':'factory'
    if(expected!==stage)return guidance('changed')
    if(!latest)return guidance('initial','client')
    if(returned)return guidance('returned','client')
    if(complete)return guidance('approved')
    return guidance('review',waiting.includes('client')?'client':'factory')
  }catch{
    return guidance('unavailable')
  }
}

export function readCustomerProof(db:SupabaseClient,requested:CustomerProofKey){
  return inspect(db,requested)
}

// A status lookup for the customer's selected shipment. It deliberately
// grants no approval, upload, manufacturing or order action.
export function readCustomerPrintValidity(db:SupabaseClient,requested:Target,read?:ReadPrintOriginals|CustomerPrintSource){
  return printStatus(db,requested,read)
}

type OpenReview=NonNullable<Awaited<ReturnType<typeof openCupPrintReview>>>
async function printStatus(db:SupabaseClient,requested:Target,read?:ReadPrintOriginals|CustomerPrintSource,
  opening?:{displayed:DisplayedProof;capture:(seen:Observation,review:OpenReview)=>void}){
  const actions={approve:false,upload:false,manufacture:false,order:false} as const
  const withheld=(state:'held'|'initial'|'returned'|'started'='held')=>({
    ...actions,state,clientProof:'held' as const,factoryProof:'held' as const,physicalSample:'unknown' as const
  })
  if(typeof window!=='undefined')return withheld()
  try{
    const key=structuredClone(requested)
    const source=typeof read==='function'?undefined:read
    const signal=source?.invalidated
    const valid=()=>!source||(!!source.catalog&&signal instanceof AbortSignal&&!signal.aborted&&signal===source.invalidated)
    if((opening&&!source)||!valid())return withheld()
    let finish:Awaited<ReturnType<typeof openSubmittedPrint>>|undefined
    let review:OpenReview|null|undefined
    let observed:Observation|undefined
    const {state}=await inspect(db,key,async seen=>{
      const {owner,record}=seen
      if(!read||checkHistory(record.proof.history)||
          ('proofId' in key&&key.proofId!==(record.proof.history[0]?.id??null))||
          (opening&&(owner.actorId!==opening.displayed.actorId||owner.companyId!==opening.displayed.companyId)))return
      const client={role:'client' as const,actorId:owner.actorId,clientId:owner.companyId}
      if(source&&proofState(record.proof).canUpload){
        observed=structuredClone(seen)
        review=await openCupPrintReview(client,record,source.active,source.catalog)
      }else{
        finish=await openSubmittedPrint(client,record,typeof read==='function'?read:read.submitted,source?.catalog)
      }
    })
    if(!valid()||!same(key,requested))return withheld()
    if(state==='initial'||state==='returned'){
      if(source){
        if(!observed||!review?.current())return withheld()
        opening?.capture(observed,review)
      }
      return withheld(state)
    }
    if(state==='started')return withheld(state)
    if(state!=='review'&&state!=='approved')return withheld()
    const evidence=finish?.()
    if(!evidence)return withheld()
    return {...actions,...evidence,state:state==='approved'?'matched' as const:'pending' as const}
  }catch{
    return withheld()
  }
}

type Selection=Readonly<{version:string;file:File}>
type Finding='held'|'invalidVersion'|'invalidFile'|'duplicateVersion'|'sameContent'|'initial'|'replacement'
function finding(state:Finding){
  return {state,rights:'unknown' as const,upload:false as const,manufacture:false as const}
}

type Format=NonNullable<ReturnType<typeof artworkFormat>>
type Size={width:number;height:number}
type Details=({kind:'imageHeader';format:'png'|'jpg';unit:'px'} & Size) |
  {kind:'pdf';pageCount:number;unit:'pt';mediaBoxes:(Size|null)[]} | {kind:'unverified'}

// Metadata only. Do not render, extract text, save the document or infer
// artwork rights, physical print size or fitness for a particular drawing.
async function measure(bytes:Uint8Array,format:Format,file:File):Promise<Details>{
  try{
    if(format!=='pdf')return {kind:'imageHeader',format,unit:'px',...imageHeader(bytes,file.type,file.name)}
    const {PDFDocument,PDFName}=await import('pdf-lib')
    const doc=await PDFDocument.load(bytes,{updateMetadata:false,throwOnInvalidObject:true})
    const pages=doc.getPages()
    if(doc.catalog.Pages().Count().asNumber()!==pages.length)return {kind:'unverified'}
    const mediaBoxes=pages.map(page=>{
      // Do not assume a point per PDF unit for a custom scale.
      if(page.node.has(PDFName.of('UserUnit')))return null
      try{
        const {width,height}=page.getMediaBox()
        return Number.isFinite(width)&&width>0&&Number.isFinite(height)&&height>0?{width,height}:null
      }catch{return null}
    })
    return {kind:'pdf',pageCount:pages.length,unit:'pt',mediaBoxes}
  }catch{return {kind:'unverified'}}
}

async function compareFile(proof:Proof,{version,file}:Selection,
  inspectNew?:(bytes:Uint8Array,format:Format,digest:string)=>Promise<void>):Promise<Finding>{
  const label=versionLabel(version)
  if(!label)return 'invalidVersion'
  if(proof.history.some(row=>row.version===label))return 'duplicateVersion'
  if(!(file instanceof File) || file.size>MAX_ARTWORK_BYTES)return 'invalidFile'
  const bytes=new Uint8Array(await file.arrayBuffer())
  if(bytes.length!==file.size)return 'invalidFile'
  const format=artworkFormat(bytes,file.type)
  if(!format)return 'invalidFile'
  const digest=createHash('sha256').update(bytes).digest('hex')
  // Matching bytes are a warning about the selected file, not an additional
  // database constraint. A different digest does not establish usage rights.
  if(proof.history.some(row=>row.digest===digest))return 'sameContent'
  if(inspectNew)await inspectNew(bytes,format,digest)
  return proof.history.length?'replacement':'initial'
}

// Keep check on the server only, for this opening. Pass a fresh customer
// connection and the currently displayed key when a file is selected.
export async function openCustomerProofSelection(db:SupabaseClient,requested:Target){
  const key={...requested}
  let opened:Observation|undefined
  const result=await inspect(db,key,seen=>{opened=seen})
  const view=same(key,requested)?result:guidance('changed')
  if(view.state!=='initial' && view.state!=='returned')opened=undefined
  let latest=0
  async function examine(current:SupabaseClient,target:Target,selection:Selection,withDetails:boolean,readActive?:ReadActiveCupPrint)
    :Promise<{result:ReturnType<typeof finding>;details:Details|null}>{
    const turn=++latest
    const held={result:finding('held'),details:null}
    if(!same(key,target))opened=undefined
    if(!opened || !selection || (withDetails && typeof window!=='undefined'))return held
    const {version,file}=selection
    let match:Finding='held'
    let details:Details|null=null
    let observed=false,matched=false
    const after=await inspect(current,key,async seen=>{
      if(!same(opened,seen))return
      observed=true
      const {owner,record:{proof}}=seen
      const review=readActive && await openCupPrintReview(
        {role:'client',actorId:owner.actorId,clientId:owner.companyId},seen.record,readActive)
      if((readActive && !review) || turn!==latest || selection.version!==version || selection.file!==file)return
      match=await compareFile(proof,{version,file},withDetails?async(bytes,format,digest)=>{
        details=await measure(bytes,format,file)
        if(review && details.kind==='imageHeader')matched=await review(digest,details.width,details.height)
      }:undefined)
    })
    if(after.state!==view.state || !same(key,target) || !observed)opened=undefined
    if(!opened || turn!==latest || selection.version!==version || selection.file!==file || (readActive && !matched))return held
    return {result:finding(match),details}
  }
  async function check(current:SupabaseClient,target:Target,selection:Selection){
    return (await examine(current,target,selection,false)).result
  }
  async function preflight(current:SupabaseClient,target:Target,selection:Selection){
    const {result,details}=await examine(current,target,selection,true)
    return {...result,details,printFit:'unknown' as const}
  }
  // The server binds the current independent review. Never accept an approval,
  // a claim of use or an image digest from the selection or the browser.
  async function preflightWithReview(current:SupabaseClient,target:Target,selection:Selection,
    readActive:ReadActiveCupPrint){
    const held={...finding('held'),details:null,printFit:'unknown' as const,rightsRecord:'held' as const}
    if(typeof readActive!=='function'){++latest;return held}
    const {result,details}=await examine(current,target,selection,true,readActive)
    if(!details || (result.state!=='initial' && result.state!=='replacement'))return held
    return {...result,details,printFit:'unknown' as const,rightsRecord:'matched' as const}
  }
  return {guidance:{...view,rights:'unknown' as const},check,preflight,preflightWithReview}
}

// The existing DocumentUpload fields arrive together. The caller supplies
// the displayed customer, order and last proof separately. They are stale-view
// checks only. All authority comes from this request's customer session.
type DisplayedProof=CustomerProofKey & Readonly<{actorId:string;companyId:string}>
export function preflightCustomerForm(db:SupabaseClient,displayed:DisplayedProof,form:FormData){
  return inspectForm(db,displayed,form)
}
async function inspectForm(db:SupabaseClient,displayed:DisplayedProof,form:FormData,
  verify?:(seen:Observation,digest:string,details:Details)=>Promise<boolean>)
  :Promise<ReturnType<typeof finding> & {details:Details|null;printFit:'unknown'}>{
  const held={...finding('held'),details:null,printFit:'unknown' as const}
  if(typeof window!=='undefined'||!displayed||!(form instanceof FormData))return held
  const {actorId,companyId,dealId,orderId,variantId,specRevision,proofId}=displayed
  const key={dealId,orderId,variantId,specRevision,proofId}
  const requestId=form.get('requestId'),version=form.get('version'),file=form.get('file')
  if(!id(actorId)||!id(companyId)||!id(requestId)||typeof version!=='string'||!(file instanceof File))return held
  const fields={dealId,orderId,variantId,revision:specRevision,requestId,version,file}
  function unchanged(){
    return Object.keys(fields).length===Array.from(form.keys()).length &&
      Object.entries(fields).every(([name,value])=>form.get(name)===value) &&
      same(displayed,{actorId,companyId,...key})
  }
  if(!unchanged())return held
  let details:Details|null=null
  let result:Finding='held'
  let matched=!verify
  const verified=await inspect(db,key,async seen=>{
    const {owner,record:{proof,stage}}=seen
    if(owner.actorId!==actorId||owner.companyId!==companyId||!unchanged()||
      checkHistory(proof.history)||(proof.history[0]?.id??null)!==proofId||
      !proofState(proof).canUpload||stage!==(proofId===null?'upload':'returned'))return
    result=await compareFile(proof,{version,file},async(bytes,format,digest)=>{
      details=await measure(bytes,format,file)
      if(verify)matched=await verify(seen,digest,details)
    })
  })
  if(!matched||verified.state!==(proofId===null?'initial':'returned')||!unchanged())return held
  return {...finding(result),details,printFit:'unknown' as const}
}

// Server-only opening. The caller keeps the closure, never returns it to a
// browser. Check the same multipart form against the digest of the actual
// bytes about to be saved. Existing storage and registration rules still apply.
export async function openCustomerPrintForm(db:SupabaseClient,displayed:DisplayedProof,source?:CustomerPrintSource){
  const pin={...displayed}
  const {actorId,companyId,...key}=pin
  const signal=source?.invalidated
  let pending:{seen:Observation;review:OpenReview}|undefined
  const validity=await printStatus(db,key,source,{displayed:pin,capture:(seen,review)=>{pending={seen,review}}})
  async function beforeSave(current:SupabaseClient,form:FormData,storedDigest:string){
    const active=pending
    pending=undefined
    const held={state:'held',order:false,manufacture:false,upload:false} as const
    const valid=()=>source&&source.invalidated===signal&&signal&&!signal.aborted&&same(displayed,pin)&&active?.review.current()
    if(!active||!valid()||!id(actorId)||!id(companyId))return held
    const result=await inspectForm(current,pin,form,async(seen,digest,details)=>
      same(active.seen,seen)&&digest===storedDigest&&details.kind==='imageHeader'&&
      active.review(digest,details.width,details.height))
    if(!valid()||result.state!==(pin.proofId===null?'initial':'replacement'))return held
    return {...held,state:'matched' as const}
  }
  return {validity,beforeSave}
}
