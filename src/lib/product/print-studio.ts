import {isDeepStrictEqual as same} from 'node:util'
import type {SupabaseClient} from '@supabase/supabase-js'
import type {ProductKey} from '../contracts/catalog'
import type {ClientScope} from '../contracts/work'
import {customerWorkspace} from '../portal/customer-workspace'
import {artworkId} from '../process/artwork'
import type {ReadCupQuote,readCustomerCupStudio} from './catalog-adoption'
import {bindCustomerPrintQuote,type PrintQuoteSource} from './print-upload'

type Lookup=Readonly<{buyer:ClientScope;dealId:string;orderId:string;proofId:string}>
// Resolve one registered print and its independent preview permission. Never
// derive a product or a permission from the editor's quantity request.
export type ResolvePrintStudio=(db:SupabaseClient,key:Lookup)=>Promise<Readonly<{
  product:ProductKey;variantId:string;source:PrintQuoteSource
}>|null>

const id=(value:unknown):value is string=>typeof value==='string'&&artworkId.test(value)
const held={state:'held',purchase:false,manufacture:false,publish:false} as const

export function bindPrintStudio(db:SupabaseClient,orderId:string,proofId:string,resolve:ResolvePrintStudio){
  // Every read starts from the current login. Keep neither a receipt nor a
  // successful preview across requests, including a change of quantity.
  async function open(){
    if(typeof window!=='undefined'||!id(orderId)||!id(proofId)||typeof resolve!=='function')return null
    const {data,error}=await db.auth.getUser()
    if(error||!id(data.user?.id))return null
    const {actorId,companyId,deals}=await customerWorkspace(db)
    const rows=deals.filter(d=>d.jobs?.some(job=>job.href.split('?')[0]==='/portal/shipments/'+orderId))
    if(actorId!==data.user.id||!id(companyId)||rows.length!==1||!id(rows[0].id))return null
    const buyer={role:'client' as const,actorId,clientId:companyId},dealId=rows[0].id
    const found=await resolve(db,{buyer:{...buyer},dealId,orderId,proofId})
    if(!found||!id(found.variantId)||!id(found.product.specRevision))return null
    const {source,variantId}=found,product={...found.product}
    const selected={dealId,orderId,proofId,variantId,specRevision:product.specRevision}
    const quote=bindCustomerPrintQuote(db,selected,{get originals(){return source.originals},
      async forProof(customer,key,proof){
        if(!same(buyer,customer)||!same(product,key)||!same(selected,proof))return null
        return source.forProof(customer,key,proof)
      }})
    return {product,quote}
  }
  async function studio():ReturnType<typeof readCustomerCupStudio>{
    try{
      const current=await open()
      if(current)return await current.quote.studio(current.product)
    }catch{ /* A missing original or login cannot authorise a preview. */ }
    return {...held,props:null}
  }
  const readQuote:ReadCupQuote=async input=>{
    try{
      const request=structuredClone(input)
      const current=await open()
      if(!current||!same(request,input))return held
      const result=await current.quote.readQuote(request)
      return same(request,input)?result:held
    }catch{return held}
  }
  return {studio,readQuote}
}
