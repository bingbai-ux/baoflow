// Resolve the server login and the live ownership of a case. This is
// necessary but not sufficient for either a decision or an amount.
import type { staffForLeads } from '../leads/repository'
import { canonicalId } from './lead'

type Login=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
export async function assigned(login:Login|null,dealId:string){
  if(!login||!canonicalId(login.actor))return null
  const {actor,db}=login
  const profile=await db.from('profiles').select('id,role').eq('id',actor).single()
  if(profile.error||profile.data?.id!==actor||profile.data.role!=='admin')return null
  const deal=await db.from('deals').select('id,client_id,sales_user_id,archived_at').eq('id',dealId).single()
  const row=deal.data
  if(deal.error||row?.id!==dealId||row.archived_at!==null||!canonicalId(row.client_id)||
    !canonicalId(row.sales_user_id)||row.sales_user_id===actor)return null
  return {actor,client:row.client_id,owner:row.sales_user_id}
}

export const sameAssignment=(first:NonNullable<Awaited<ReturnType<typeof assigned>>>,last:Awaited<ReturnType<typeof assigned>>)=>
  last?.actor===first.actor&&last.client===first.client&&last.owner===first.owner
