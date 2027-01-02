import { staffForLeads } from '../leads/repository'
import { connectIssuedCreativeReview, type CreativeReviewIssuer, type KeepReviewGuard, type ReviewGuard } from './creative-issuer'
import type { connectCreativeService } from './creative-owner'
import type { CreativeSession } from './creative-transaction'
import { canonicalId } from './lead'
import { assigned, sameAssignment } from './case-assignment'
import type { Review } from './review'

export type CaseReviewDesk=Pick<ReturnType<typeof connectCreativeService>['desk'],'recheck'|'decideRevision'>
export type ReviewSource=(login:NonNullable<Awaited<ReturnType<typeof staffForLeads>>>,dealId:string,
  keep?:KeepReviewGuard)=>Promise<CaseReviewDesk|null>
const blocked={state:'blocked'} as const

// The server supplies the existing writer lease and current owner binding.
// No login, worker claim, recovery appointment or source comes from a form.
type ResolveReview=(...args:Parameters<ReviewSource>)=>Promise<Readonly<{
  session:CreativeSession;read:()=>CreativeReviewIssuer|null
}>|null>
export function createIssuedReviewSource(resolve:ResolveReview,identify=staffForLeads):ReviewSource{
  return async(login,dealId,keep)=>{
    const actor=login.actor
    if(typeof window!=='undefined'||!canonicalId(actor)||!canonicalId(dealId))return null
    const source=await resolve(login,dealId)
    if(!source)return null
    return connectIssuedCreativeReview(source.session,dealId,()=>source.read(),async()=>{
      const current=await identify()
      return current?.actor===actor?current:null
    },keep)
  }
}

// The server resolves the current login and the selected case on both
// sides of the private call. A closed case may still have a saved decision.
async function desk(dealId:string,actor:string,source:ReviewSource,identify:typeof staffForLeads){
  if(typeof window!=='undefined'||!canonicalId(actor)||!canonicalId(dealId))return null
  const login=await identify()
  if(!login||login.actor!==actor)return null
  const before=await assigned(login,dealId)
  if(!before||before.actor!==actor)return null
  const guards=new Set<ReviewGuard>(),checks:(()=>Promise<void>)[]=[]
  const access=await source(login,dealId,(guard,verify)=>{
    guards.add(guard)
    if(verify)checks.push(verify)
  })
  if(!access)return null
  const active=()=>[...guards].every(valid=>valid(actor,before.owner)===true)
  if(!active())return null
  return {access,active,async sameOwner(){
    if(!sameAssignment(before,await assigned(await identify(),dealId)))return false
    for(const verify of checks)await verify()
    return true
  }}
}

export function caseRecheck(dealId:string,actor:string,source:ReviewSource,identify=staffForLeads){
  const open=()=>desk(dealId,actor,source,identify).catch(()=>null)
  return {
    async lookup(){
      const current=await open()
      if(!current)return blocked
      try{
        const result=await current.access.recheck(dealId)
        return result.state!=='blocked'&&await current.sameOwner()&&current.active()?result:blocked
      }catch{return blocked}
    },
    async submit(stamp:string,version:string,review:Review){
      const current=await open()
      if(!current)return blocked
      // Once submitted, a lost reply or an authority change cannot be
      // reported as a failed save. Withhold the stamp and allow lookup only.
      const unknown={state:'unknown'} as const
      try{
        const result=await current.access.decideRevision(dealId,stamp,version,review)
        if(result.state==='blocked'||result.state==='unknown')return result
        return await current.sameOwner()&&current.active()?result:unknown
      }catch{return unknown}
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
