import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import type {ProductKey} from '../contracts/catalog'
import type {ClientScope} from '../contracts/work'
import {customerWorkspace} from '../portal/customer-workspace'
import {artworkId,proofState,type Proof} from '../process/artwork'
import type {CupQuoteCheck,ReadCupQuote,readCustomerCupStudio} from './catalog-adoption'
import {checkHistory} from './proof-history'
import {bindCustomerPrintQuote,type PrintQuoteSource} from './print-upload'

type Lookup=Readonly<{buyer:ClientScope;dealId:string;orderId:string;proofId:string}>
// Resolve one registered print and its independent preview permission. Never
// derive a product or a permission from the editor's quantity request.
export type ResolvePrintStudio=(db:SupabaseClient,key:Lookup)=>Promise<Readonly<{
  product:ProductKey;variantId:string;source:PrintQuoteSource
}>|null>

// Keep the shipment page unchanged until an authorised issuer is connected.
export const printStudioSource: ResolvePrintStudio | null = null

const id=(value:unknown):value is string=>typeof value==='string'&&artworkId.test(value)
const held={state:'held',purchase:false,manufacture:false,publish:false} as const

async function pendingProof(db:SupabaseClient,dealId:string,orderId:string){
  const {data,error}=await db.rpc('phase1_proofs',{p_deal_id:dealId,p_order_id:orderId})
  if(error||!Array.isArray(data)||data.length!==1)return null
  const proof:Proof=structuredClone(data[0])
  if(proof?.role!=='client'||proof.dealId!==dealId||proof.orderId!==orderId||proof.started!==false||
     !id(proof.variantId)||!id(proof.revision)||!Array.isArray(proof.history)||checkHistory(proof.history))return null
  const {canReview,latest}=proofState(proof)
  return canReview&&latest&&!latest.decisions.length?proof:null
}

function bindStudio(db:SupabaseClient,orderId:string,resolve:ResolvePrintStudio|null,pendingOnly:boolean){
  // Every read starts from the current login. Keep neither a receipt nor a
  // successful preview across requests, including a change of quantity.
  async function open(displayed:string|null){
    if(typeof window!=='undefined'||!id(orderId)||typeof resolve!=='function'||
       (displayed!==null||!pendingOnly)&&!id(displayed))return null
    const {data,error}=await db.auth.getUser()
    if(error||!id(data.user?.id))return null
    const {actorId,companyId,deals}=await customerWorkspace(db)
    const href='/portal/shipments/'+orderId
    const rows=deals.filter(d=>d.jobs?.some(job=>job.href.split('?')[0]===href))
    if(actorId!==data.user.id||!id(companyId)||rows.length!==1||!id(rows[0].id))return null
    const buyer={role:'client' as const,actorId,clientId:companyId},dealId=rows[0].id
    let pending:Proof|null=null
    if(pendingOnly){
      const tasks=rows[0].jobs?.filter(job=>job.href.split('?')[0]===href)
      if(tasks?.length!==1||tasks[0].href!==href||tasks[0].priority!=='review')return null
      pending=await pendingProof(db,dealId,orderId)
      if(!pending||displayed!==null&&pending.history[0].id!==displayed)return null
    }
    const proofId=pending?.history[0].id??displayed
    if(!id(proofId))return null
    const found=await resolve(db,{buyer:{...buyer},dealId,orderId,proofId})
    if(!found||!id(found.variantId)||!id(found.product.specRevision))return null
    const {source,variantId}=found,product={...found.product}
    if(pending&&(pending.variantId!==variantId||pending.revision!==product.specRevision))return null
    const selected={dealId,orderId,proofId,variantId,specRevision:product.specRevision}
    // The existing quote reader rechecks the submitted proof against the
    // live customer projection. Pin that evidence to the unanswered copy
    // as well. A factory reply alone can leave the client's task open.
    const originals=source.originals
    const pinned:PrintQuoteSource['originals']=pending?{
      get catalog(){return originals.catalog},
      get active(){return originals.active},
      get invalidated(){return originals.invalidated},
      async submitted(target){
        const row=await originals.submitted(target)
        return same(row?.current?.source.evidence?.link.proof,pending)?row:null
      }
    }:originals
    const quote=bindCustomerPrintQuote(db,selected,{
      get originals(){
        if(source.originals!==originals)throw Error('校正の原本を再確認してください')
        return pinned
      },
      async forProof(customer,key,proof){
        if(!same(buyer,customer)||!same(product,key)||!same(selected,proof))return null
        return source.forProof(customer,key,proof)
      }})
    return {product,quote,proofId,version:pending?.history[0].version}
  }
  async function readQuote(proofId:string,input:CupQuoteCheck){
    try{
      if(!id(proofId))return held
      const request=structuredClone(input)
      const current=await open(proofId)
      if(!current||!same(request,input))return held
      const result=await current.quote.readQuote(request)
      return same(request,input)?result:held
    }catch{return held}
  }
  return {open,readQuote}
}

export function bindPrintStudio(db:SupabaseClient,orderId:string,proofId:string,resolve:ResolvePrintStudio){
  const bound=bindStudio(db,orderId,resolve,false)
  async function studio():ReturnType<typeof readCustomerCupStudio>{
    try{
      const current=await bound.open(proofId)
      if(current)return await current.quote.studio(current.product)
    }catch{ /* A missing original or login cannot authorise a preview. */ }
    return {...held,props:null}
  }
  const readQuote:ReadCupQuote=input=>bound.readQuote(proofId,input)
  return {studio,readQuote}
}

export function bindPendingStudio(db:SupabaseClient,orderId:string,resolve:ResolvePrintStudio|null){
  const bound=bindStudio(db,orderId,resolve,true)
  async function open(){
    try{
      const current=await bound.open(null)
      if(!current?.version)return null
      const view=await current.quote.studio(current.product)
      return view.state==='quote'?{proofId:current.proofId,version:current.version,props:view.props}:null
    }catch{return null}
  }
  return {open,readQuote:bound.readQuote}
}
