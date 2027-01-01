import { isDeepStrictEqual as same } from 'node:util'
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { customerWorkspace } from '../portal/customer-workspace'
import { artworkDigest, artworkFormat, artworkId, MAX_ARTWORK_BYTES, proofState, type Proof } from '../process/artwork'
import { shippingOrders } from '../shipping/queue'
import type { CupSubmissionKey } from './submission'

// The caller pins the version they opened. Null means no prior proof was shown.
export type CustomerProofKey=CupSubmissionKey & Readonly<{specRevision:string;proofId:string|null}>
type State='blocked'|'unavailable'|'missing'|'duplicate'|'stale'|'changed'|'scopeLost'|
  'initial'|'returned'|'review'|'approved'|'started'
function guidance(state:State,next:'client'|'factory'|null=null){
  return {state,next,upload:false as const,manufacture:false as const}
}
const id=(value:unknown):value is string=>typeof value==='string'&&artworkId.test(value)
const text=(value:unknown):value is string=>typeof value==='string'&&!!value.trim()

// Preserve PostgreSQL microseconds when comparing the replies and their replacement.
function instant(value:string){
  const parts=typeof value==='string' && /^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,6}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
  if(!parts)return NaN
  const day=value.slice(0,10),time=Date.parse(parts[1]+parts[3])*1000+Number((parts[2]??'').padEnd(6,'0'))
  return Number.isSafeInteger(time) && new Date(day).toISOString().slice(0,10)===day?time:NaN
}

// #9 returns newest first. Only a returned proof can have a successor.
function checkHistory(history:Proof['history']):'missing'|'duplicate'|'changed'|null{
  const ids=new Set<string>(),versions=new Set<string>()
  let next=Infinity
  for(const file of history){
    if(!id(file?.id)||!text(file.version)||!artworkDigest.test(file.digest)||!Array.isArray(file.decisions))return 'missing'
    if(ids.has(file.id)||versions.has(file.version))return 'duplicate'
    const at=instant(file.at)
    if(!Number.isFinite(at))return 'missing'
    if(at>=next)return 'changed'
    const parties=new Set<string>()
    let last=at,returned=false
    for(const decision of file.decisions){
      if(!decision || !['client','factory'].includes(decision.party) ||
        !['approve','return'].includes(decision.verdict)||!text(decision.basis))return 'missing'
      if(parties.has(decision.party))return 'duplicate'
      const when=instant(decision.at)
      if(!Number.isFinite(when))return 'missing'
      if(returned || when<last || when>next)return 'changed'
      parties.add(decision.party)
      last=when
      returned=decision.verdict==='return'
    }
    if(ids.size && !returned)return 'changed'
    ids.add(file.id)
    versions.add(file.version)
    next=at
  }
  return null
}

async function viewer(db:SupabaseClient,{dealId,orderId}:CustomerProofKey){
  const {data,error}=await db.auth.getUser()
  if(error||!id(data.user?.id))return null
  const {actorId,companyId,deals}=await customerWorkspace(db)
  const matches=deals.filter(d=>d.id===dealId)
  if(actorId!==data.user.id||!id(companyId)||matches.length!==1)return null
  const tasks=matches[0].jobs?.filter(job=>job.href.split('?')[0]==='/portal/shipments/'+orderId)
  return tasks?.length?{actorId,companyId,tasks}:null
}

// Both projections run as the customer. No staff order, factory price, file
// access, approval or privileged registration call is necessary here.
async function read(db:SupabaseClient,key:CustomerProofKey){
  const {dealId,orderId,variantId,specRevision}=key
  const [queue,proofs]=await Promise.all([
    db.rpc('phase1_shipping_queue',{p_actor:'client',p_order_id:orderId}),
    db.rpc('phase1_proofs',{p_deal_id:dealId,p_order_id:orderId})
  ])
  if(queue.error||proofs.error||!Array.isArray(queue.data)||!Array.isArray(proofs.data))throw Error()
  if(queue.data.length>1 || proofs.data.length>1)return 'duplicate'
  const order=shippingOrders('client',queue.data)?.[0]
  if(!order || order.case_id!==dealId || order.id!==orderId)return 'blocked'
  if(!proofs.data.length)return 'missing'
  const proof:Proof=structuredClone(proofs.data[0])
  if(!proof || proof.role!=='client' || proof.dealId!==dealId || proof.orderId!==orderId ||
      proof.variantId!==variantId)return 'blocked'
  if(!id(proof.revision)||!text(proof.label)||!Array.isArray(proof.history)||typeof proof.started!=='boolean')return 'missing'
  if(proof.revision!==specRevision)return 'stale'
  if(proof.label!==order.item_name)return 'changed'
  if(!proof.started){
    const scope=await db.rpc('phase1_upload_scope',{p_deal_id:dealId,p_order_id:orderId,
      p_variant_id:variantId,p_revision:specRevision})
    if(scope.error || typeof scope.data!=='boolean')throw Error()
    // Loss of scope is observable. The reason (withdrawal, reassignment,
    // version change or production) cannot be inferred from this boolean.
    if(!scope.data)return 'scopeLost'
  }
  return {proof,stage:order.proof}
}

type Observation={
  owner:NonNullable<Awaited<ReturnType<typeof viewer>>>
  record:Exclude<Awaited<ReturnType<typeof read>>,string>
}

// Keep file inspection between the two reads. The callback is private: neither
// the viewer nor any original proof is exposed by the public projection.
async function inspect(db:SupabaseClient,requested:CustomerProofKey,between?:(seen:Observation)=>void|Promise<void>){
  try{
    const key={...requested}
    if(![key.dealId,key.orderId,key.variantId,key.specRevision].every(id) ||
      (key.proofId!==null&&!id(key.proofId)))return guidance('blocked')
    const owner=await viewer(db,key)
    if(!owner)return guidance('blocked')
    const first=await read(db,key)
    if(typeof first==='string')return guidance(first)
    if(between)await between({owner,record:first})
    const current=await read(db,key)
    const after=await viewer(db,key)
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

type Selection=Readonly<{version:string;file:File}>
type Finding='held'|'invalidVersion'|'invalidFile'|'duplicateVersion'|'sameContent'|'initial'|'replacement'
function finding(state:Finding){
  return {state,rights:'unknown' as const,upload:false as const,manufacture:false as const}
}

async function compareFile(proof:Proof,{version,file}:Selection):Promise<Finding>{
  const label=typeof version==='string' && version.trim()
  if(!label || label.length>80 || /:\/\/|[<>]/.test(label))return 'invalidVersion'
  if(proof.history.some(row=>row.version===label))return 'duplicateVersion'
  if(!(file instanceof File) || file.size>MAX_ARTWORK_BYTES)return 'invalidFile'
  const bytes=new Uint8Array(await file.arrayBuffer())
  if(bytes.length!==file.size || !artworkFormat(bytes,file.type))return 'invalidFile'
  const digest=createHash('sha256').update(bytes).digest('hex')
  // Matching bytes are a warning about the selected file, not an additional
  // database constraint. A different digest does not establish usage rights.
  if(proof.history.some(row=>row.digest===digest))return 'sameContent'
  return proof.history.length?'replacement':'initial'
}

// Keep check on the server only, for this opening. Pass a fresh customer
// connection and the currently displayed key when a file is selected.
export async function openCustomerProofSelection(db:SupabaseClient,requested:CustomerProofKey){
  const key={...requested}
  let opened:Observation|undefined
  const result=await inspect(db,key,seen=>{opened=seen})
  const view=same(key,requested)?result:guidance('changed')
  if(view.state!=='initial' && view.state!=='returned')opened=undefined
  let latest=0
  async function check(current:SupabaseClient,target:CustomerProofKey,selection:Selection){
    const turn=++latest
    if(!same(key,target))opened=undefined
    if(!opened || !selection)return finding('held')
    const {version,file}=selection
    let match:Finding='held'
    const after=await inspect(current,key,async seen=>{
      if(!same(opened,seen))return
      match=await compareFile(seen.record.proof,{version,file})
    })
    if(after.state!==view.state || !same(key,target) || match==='held')opened=undefined
    return finding(opened && turn===latest && selection.version===version && selection.file===file?match:'held')
  }
  return {guidance:{...view,rights:'unknown' as const},check}
}
