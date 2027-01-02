import {createHash} from 'node:crypto'
import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import type {ClientScope} from '../contracts/work'
import {customerWorkspace} from '../portal/customer-workspace'
import {artworkDigest,artworkFormat,artworkId,MAX_ARTWORK_BYTES,proofState,type Proof} from '../process/artwork'
import {productTimestamp} from './catalog'
import type {CustomerProofKey} from './customer-proof'
import {bindCustomerPrintQuote,type ResolvePrintUpload,type PrintQuoteSource} from './print-upload'
import {checkHistory,versionLabel} from './proof-history'
import type {LinkedProof} from './revision'
import type {CustomerPrintSource} from './submission'

type Receipt=Parameters<ResolvePrintUpload>[1]
type Selection=CustomerProofKey & {proofId:string}
type Active=NonNullable<Awaited<ReturnType<CustomerPrintSource['active']>>>[number]
type Submitted=NonNullable<Awaited<ReturnType<CustomerPrintSource['submitted']>>>
type Files=Pick<SupabaseClient,'rpc'|'storage'>

// The assigned owner's retained grant, not a client claim. A first attempt
// requires an exclusive reservation for this invocation. A later request
// must read the same receipt even if the registration result was lost.
export type PrintReview=Readonly<{
  scope:'packaging-print';receipt:Receipt;previous:Proof['history']
  registration:'reserved'|'unknown'|'registered'
  active:Active;adopted:NonNullable<Submitted['adopted']>
  link:Omit<LinkedProof,'proof'>;sample:NonNullable<Submitted['current']>['sample']
  invalidated:AbortSignal
}>
export type PrintOwner=Readonly<{
  catalog:CustomerPrintSource['catalog']
  // Recheck the assignment, current approval and permission at each read.
  // Invalidate the signal on replacement or withdrawal, even if restored.
  read(buyer:ClientScope,key:Selection):Promise<readonly PrintReview[]|null>
  forProof?:PrintQuoteSource['forProof']
}>

const id=(x:unknown):x is string=>typeof x==='string'&&artworkId.test(x)

// #9 resolves this actor's file path. Never accept a storage key from a
// request, mark a customer download, update custody or expose file contents.
async function original(files:Files,r:Receipt,fileId:string,digest:string,proof:boolean){
  if(!id(fileId)||!artworkDigest.test(digest))return null
  async function scope(){
    const {data,error}=await files.rpc('phase1_file_path',{p_id:fileId,p_actor:r.actorId,p_token:null})
    if(error||!data||data.proof!==proof||data.digest!==digest||!id(data.stamp?.object)||
      typeof data.stamp.generation!=='string'||!data.stamp.generation.trim()||
      !['pdf','jpg','png'].some(ext=>data.path===r.dealId+'/'+r.variantId+'/'+fileId+'.'+ext))return null
    return structuredClone(data)
  }
  const first=await scope()
  if(!first)return null
  const {data,error}=await files.storage.from('bao-spec-proofs').download(first.path)
  if(error||!(data instanceof Blob)||data.size>MAX_ARTWORK_BYTES)return null
  const bytes=new Uint8Array(await data.arrayBuffer())
  const kind=artworkFormat(bytes)
  if(!kind||!first.path.endsWith('.'+kind)||createHash('sha256').update(bytes).digest('hex')!==digest)return null
  const current=async()=>same(first,await scope())
  return await current()?current:null
}

async function select(db:SupabaseClient,key:Selection,actor?:string){
  const {dealId,orderId,variantId,specRevision,proofId}=key
  if(![dealId,orderId,variantId,specRevision,proofId].every(id))return null
  const {data,error}=await db.auth.getUser()
  if(error||!id(data.user?.id)||(actor!==undefined&&data.user.id!==actor))return null
  const {actorId,companyId,deals}=await customerWorkspace(db)
  const rows=deals.filter(d=>d.jobs?.some(job=>job.href.split('?')[0]==='/portal/shipments/'+orderId))
  if(data.user.id!==actorId||!id(companyId)||rows.length!==1||rows[0].id!==dealId)return null
  const result=await db.rpc('phase1_proofs',{p_deal_id:dealId,p_order_id:orderId})
  if(result.error||!Array.isArray(result.data)||result.data.length!==1)return null
  const proof:Proof=structuredClone(result.data[0])
  if(proof.role!=='client'||proof.dealId!==dealId||proof.orderId!==orderId||proof.variantId!==variantId||
    proof.revision!==specRevision||proof.started!==false||!proof.diagram||checkHistory(proof.history))return null
  return {buyer:{role:'client' as const,actorId,clientId:companyId},proof}
}

function matches(r:PrintReview,buyer:ClientScope,key:Selection,proof:Proof){
  const {receipt,active,adopted,link,previous}=r
  const {fileId,actorId,version,digest,requestId,...line}=receipt
  const {artwork,use,order,product,master,evidence}=active
  const latest=proof.history[0]
  const registered=latest?.id===fileId
  const before=registered?proof.history.slice(1):proof.history
  if(r.scope!=='packaging-print'||!['reserved','registered','unknown'].includes(r.registration)||
    !id(requestId)||versionLabel(version)!==version||!artworkDigest.test(digest)||actorId!==buyer.actorId||
    !same({...line,proofId:fileId},key)||!same(active.viewer,buyer)||!artwork||artwork.digest!==digest||
    !use||!master?.diagram||!same(master.diagram,proof.diagram)||!same(order.snapshot.diagram,proof.diagram)||
    !same(previous,before)||previous.some(p=>p.version===version||p.id===fileId)||
    evidence.previousProofId!==(before[0]?.id??null)||evidence.orderId!==key.orderId||
    link.proofId!==fileId||link.digest!==digest||link.clientId!==buyer.clientId||link.dealId!==key.dealId||
    link.variantId!==key.variantId||link.orderId!==key.orderId||link.specRevision!==key.specRevision||
    link.designId!==artwork.draft.ref.id||link.designRevision!==artwork.draft.ref.revision||
    link.content!==use.rights.content||link.factoryId!==use.rights.factoryId||
    link.materialRevision!==use.rights.materialRevision||link.packingRevision!==use.rights.packingRevision||
    use.rights.recordId!==active.activeRightsId||
    use.rights.state!=='verified'||use.rights.item!=='rights'||use.rights.reviewerId===actorId||
    !same(adopted,{order,product,master,print:{...use,artwork,digest,version,key:{...key,clientId:buyer.clientId}}}))
    return false
  const now=Date.now()*1000
  if(!(productTimestamp(use.validFrom)<=now&&now<productTimestamp(use.validUntil)))return false
  return registered?latest.digest===digest&&latest.version===version&&!proofState(proof).returned:
    r.registration==='reserved'&&proofState(proof).canUpload
}

// Server composition. No implicit 'ordinary' classification, fixture, or
// service client creation. The existing route owns all storage and writes.
export function connectPrintOwner(files?:Files|null,owner?:PrintOwner|null){
  async function open(db:SupabaseClient,key:Selection,request?:Receipt){
    if(typeof window!=='undefined'||!files||!owner)return null
    const selected=await select(db,key,request?.actorId)
    if(!selected)return null
    const {buyer,proof}=selected
    const rows=await owner.read({...buyer},{...key})
    if(!rows||rows.length!==1)return null
    const {invalidated,registration,...values}=rows[0]
    const stable=structuredClone(values)
    const {receipt,active,adopted,previous,link,sample}=stable
    const {dealId,orderId,variantId,proofId}=key
    const registered=proof.history[0]?.id===proofId
    const valid=()=>invalidated instanceof AbortSignal&&!invalidated.aborted&&rows[0].invalidated===invalidated
    if(!valid()||!matches(rows[0],buyer,key,proof)||(request?!same(request,receipt):!registered))return null
    const diagram=proof.diagram!
    const drawing=await original(files,receipt,diagram.id,diagram.sha256,false)
    if(!drawing||!valid())return null
    async function current(submitted:boolean){
      if(!valid())return null
      const seen=await select(db,key,buyer.actorId)
      if(!seen||!same(seen.buyer,buyer)||submitted!==(seen.proof.history[0]?.id===proofId))return null
      const list=await owner!.read({...buyer},{...key})
      if(!list||list.length!==1)return null
      const {invalidated:signal,registration:state,...rest}=list[0]
      if(signal!==invalidated||!same(stable,rest)||!matches(list[0],buyer,key,seen.proof)||
        (!submitted&&(registered||state!==registration)))return null
      if(submitted&&!await original(files!,receipt,proofId,receipt.digest,true))return null
      return await drawing!()&&valid()?seen.proof:null
    }
    const originals:CustomerPrintSource={catalog:owner.catalog,invalidated,
      async active(target){
        if(!same(target,{dealId,variantId,orderId})||!await current(false))return null
        return [structuredClone(active)]
      },
      async submitted(target){
        if(!same(target,{...key,clientId:buyer.clientId,actorId:buyer.actorId}))return null
        const now=await current(true)
        if(!now)return null
        const source={...active,evidence:{...active.evidence,link:{...link,proof:now}}}
        return {invalidated,adopted:structuredClone(adopted),
          current:structuredClone({source,print:adopted.print,sample})}
      }}
    return {mode:registered?'receipt' as const:'submission' as const,originals,
      companyId:buyer.clientId,previousProofId:previous[0]?.id??null}
  }

  const resolve:ResolvePrintUpload=async(db,input)=>{
    try{
      const {dealId,orderId,variantId,specRevision,fileId}=input
      return await open(db,{dealId,orderId,variantId,specRevision,proofId:fileId},{...input})
    }catch{return null}
  }
  async function quote(db:SupabaseClient,selection:CustomerProofKey){
    try{
      const key={...selection}
      if(owner?.forProof&&id(key.proofId)){
        const result=await open(db,{...key,proofId:key.proofId})
        if(result&&same(key,selection))return bindCustomerPrintQuote(db,selection,
          {originals:result.originals,forProof:(...args)=>owner.forProof!(...args)})
      }
    }catch{ /* An unresolved original cannot grant a preview. */ }
    return bindCustomerPrintQuote(db,selection)
  }
  return {resolve,quote}
}
