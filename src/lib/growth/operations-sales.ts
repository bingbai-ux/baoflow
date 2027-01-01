import type { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { readCrmFields } from './crm'
import { requireActive } from './job-store'
import { operationsHold, type operationsNext } from './operations'
import { connectAssignedSales, type createAssignedSalesCase } from './sales-owner'
import { createSalesWorkflow } from './workflow'

export type SalesOperationSource=Parameters<typeof createAssignedSalesCase>[0]
type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type Deal={id:string;client_id:string|null;sales_user_id:string}

// Use the same owner-bound resolver as the sales case. A follow belongs
// to the consultation, not every deal in it. Never pick the newest note.
export function bindSalesOperation(resolve:SalesOperationSource){
  return (session:Session,deal:Deal,identify:typeof staffForLeads)=>recordedSalesTask(resolve,session,deal,identify)
}

async function recordedSalesTask(resolve:SalesOperationSource,session:Session,deal:Deal,
  identify:typeof staffForLeads){
  const {actor}=session,dealId=deal.id
  if(typeof window!=='undefined'||!deal.client_id||deal.sales_user_id!==actor)return null
  const login=async()=>{
    const current=await identify()
    return current?.actor===actor?current:null
  }
  const source=await resolve(session,dealId)
  if(!source||!await login())return null
  const {runtime}=connectAssignedSales({...source,ownerId:actor,dealId,delivery:null})
  const previous=runtime.storage.registry.previousFollow
  if(!previous)return null
  const original=await source.db.transaction(tx=>previous(tx,actor,dealId))
  if(!original||original.ownerId!==actor||original.target.dealId!==dealId||
    original.target.lead.clientId!==deal.client_id)return null
  const live=source.current(structuredClone(original))
  requireActive(live)
  const {target}=original
  const entry=await createSalesWorkflow(runtime,login).followUp(dealId)
  if(entry.state!=='recorded'||entry.revision!==target.lead.version+1)return null

  // After the inbox has re-read the operational snapshot, check the same
  // receipt, current owner, consent and edition again. No draft or write.
  return async():Promise<ReturnType<typeof operationsNext>>=>{
    requireActive(live)
    if(!await login())return operationsHold('access')
    const same=await source.db.transaction(async tx=>{
      const active=await previous(tx,actor,dealId)
      if(!active||stableRecord(active)!==stableRecord(original))return false
      await readCrmFields(tx,{actorId:actor,role:'sales'},
        {...target,lead:{...target.lead,version:entry.revision}})
      return true
    })
    if(!same||!await login()||live.aborted)return operationsHold('changed')
    return {status:'review',canContact:false,canSend:false,canOrder:false,reminder:null,
      next:{party:'us',action:entry.nextAction,reason:'営業担当が記録した次の対応',dueOn:entry.dueOn,
        zone:'Asia/Tokyo',path:'/leads/'+target.lead.leadId}} as const
  }
}
