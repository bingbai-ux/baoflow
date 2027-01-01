import { staffForLeads } from '../leads/repository'
import { connectIssuedCreativeReview, type CreativeReviewIssuer } from './creative-issuer'
import type { connectCreativeService } from './creative-owner'
import type { CreativeSession } from './creative-transaction'
import { canonicalId } from './lead'
import type { Review } from './review'

export type CaseReviewDesk=Pick<ReturnType<typeof connectCreativeService>['desk'],'recheck'|'decideRevision'>
export type ReviewSource=(login:NonNullable<Awaited<ReturnType<typeof staffForLeads>>>,dealId:string)=>Promise<CaseReviewDesk|null>
const blocked={state:'blocked'} as const

// The server supplies the existing writer lease and current owner binding.
// No login, worker claim, recovery appointment or source comes from a form.
type ResolveReview=(...args:Parameters<ReviewSource>)=>Promise<Readonly<{
  session:CreativeSession;read:()=>CreativeReviewIssuer|null
}>|null>
export function createIssuedReviewSource(resolve:ResolveReview,identify=staffForLeads):ReviewSource{
  return async(login,dealId)=>{
    const actor=login.actor
    if(typeof window!=='undefined'||!canonicalId(actor)||!canonicalId(dealId))return null
    const source=await resolve(login,dealId)
    if(!source)return null
    return connectIssuedCreativeReview(source.session,dealId,()=>source.read(),async()=>{
      const current=await identify()
      return current?.actor===actor?current:null
    })
  }
}

// Resolve the actor again on each server action. Only the assigned, independent
// reviewer can pass the desk's second check, including after a transfer.
async function desk(dealId:string,actor:string,source:ReviewSource,identify:typeof staffForLeads){
  if(typeof window!=='undefined'||!canonicalId(actor)||!canonicalId(dealId))return null
  const login=await identify()
  if(!login||login.actor!==actor)return null
  const profile=await login.db.from('profiles').select('role').eq('id',actor).single()
  if(profile.error||profile.data?.role!=='admin')return null
  const deal=await login.db.from('deals').select('id,archived_at').eq('id',dealId).single()
  if(deal.error||deal.data?.id!==dealId||deal.data.archived_at!==null)return null
  return source(login,dealId)
}

export function caseRecheck(dealId:string,actor:string,source:ReviewSource,identify=staffForLeads){
  // A missing authority blocks before a decision starts. The desk itself
  // preserves an unknown acknowledgement after a submitted write.
  const open=()=>desk(dealId,actor,source,identify).catch(()=>null)
  return {
    async lookup(){
      const current=await open()
      return current?current.recheck(dealId):blocked
    },
    async submit(stamp:string,version:string,review:Review){
      const current=await open()
      return current?current.decideRevision(dealId,stamp,version,review):blocked
    },
  }
}

// Plug the two review operations into the existing case service together.
// Both use the same independent appointment and the same source resolver.
// Never fall back to the worker's general desk on a transfer or a missing
// issuer. The operator and the selected case are fixed by the server.
export function connectCaseRecheck(dealId:string,reviewer:string,resolve:ResolveReview,
  identify=staffForLeads):CaseReviewDesk{
  const route=caseRecheck(dealId,reviewer,createIssuedReviewSource(resolve,identify),identify)
  return {
    async recheck(selected){
      return arguments.length===1&&selected===dealId?route.lookup():blocked
    },
    async decideRevision(selected,stamp,version,decision){
      return arguments.length===4&&selected===dealId?route.submit(stamp,version,decision):blocked
    },
  }
}
