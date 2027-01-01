import { staffForLeads } from '../leads/repository'
import type { connectCreativeService } from './creative-owner'
import type { Review } from './review'

export type CaseReviewDesk=Pick<ReturnType<typeof connectCreativeService>['desk'],'recheck'|'decideRevision'>
export type ReviewSource=(login:NonNullable<Awaited<ReturnType<typeof staffForLeads>>>,dealId:string)=>Promise<CaseReviewDesk|null>
const blocked={state:'blocked'} as const

// Resolve the actor again on each server action. Only the assigned, independent
// reviewer can pass the desk's second check, including after a transfer.
async function desk(dealId:string,actor:string,source:ReviewSource){
  const login=await staffForLeads()
  if(!login||login.actor!==actor)return null
  const profile=await login.db.from('profiles').select('role').eq('id',actor).single()
  if(profile.error||profile.data?.role!=='admin')return null
  const deal=await login.db.from('deals').select('id,archived_at').eq('id',dealId).single()
  if(deal.error||deal.data?.id!==dealId||deal.data.archived_at!==null)return null
  return source(login,dealId)
}

export function caseRecheck(dealId:string,actor:string,source:ReviewSource){
  return {
    async lookup(){
      const current=await desk(dealId,actor,source)
      return current?current.recheck(dealId):blocked
    },
    async submit(stamp:string,version:string,review:Review){
      const current=await desk(dealId,actor,source)
      return current?current.decideRevision(dealId,stamp,version,review):blocked
    },
  }
}
