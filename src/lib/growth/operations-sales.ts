import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { readCrmFields } from './crm'
import type { Transaction } from './crm-save'
import { readAccountOperation } from './intake'
import { draftReceipt, requireActive } from './job-store'
import { operationsHold, type operationsNext } from './operations'
import { createOperationsInbox } from './operations-inbox'
import { connectAssignedSales, type createAssignedSalesCase } from './sales-owner'
import { createSalesWorkflow } from './workflow'

export type SalesOperationSource=Parameters<typeof createAssignedSalesCase>[0]
type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type Deal={id:string;client_id:string|null;sales_user_id:string}
type Next=ReturnType<typeof operationsNext>

function review(leadId:string,action:string,reason:string,dueOn:string|null):Next{
  return {status:'review',canContact:false,canSend:false,canOrder:false,reminder:null,
    next:{party:'us',action,reason,path:'/leads/'+leadId,...(dueOn?{dueOn,zone:'Asia/Tokyo'}:{})}}
}

// The original personal inbox shows its own saved instruction. Case summaries
// only receive fixed guidance, never the instruction, draft or private notes.
export function bindSalesOperation(resolve:SalesOperationSource){
  return (session:Session,deal:Deal,identify:typeof staffForLeads)=>salesTask(resolve,session,deal,identify,false)
}

// One server entry for the selected case. Explicit null is the ordinary #9
// directory route. A missing/failed assigned source never selects it instead.
// Operations owns priority and repeats its snapshot before releasing sales.
export function createCaseNext(resolve:SalesOperationSource|null,identify:typeof staffForLeads=staffForLeads){
  const sales:ReturnType<typeof bindSalesOperation>=(session,deal,login)=>salesTask(resolve,session,deal,login,true)
  return createOperationsInbox({sales},identify).next
}

async function salesTask(resolve:SalesOperationSource|null,session:Session,deal:Deal,
  identify:typeof staffForLeads,summary:boolean){
  const {actor}=session,dealId=deal.id
  if(typeof window!=='undefined'||!deal.client_id||deal.sales_user_id!==actor)return null
  const login=async()=>{
    const current=await identify()
    return current?.actor===actor?current:null
  }
  if(resolve===null){
    const read=await readAccountOperation(dealId,deal.client_id,login)
    if(!read)return null
    return async():Promise<Next>=>{
      const task=await read()
      if(!task||!await login())return operationsHold('changed')
      return review(task.leadId,task.action,'相談記録',task.dueOn)
    }
  }
  const source=await resolve(session,dealId)
  if(!source||!await login()||source.policy.disabled!==false)return null
  const {runtime}=connectAssignedSales({...source,ownerId:actor,dealId,delivery:null})
  const {find,previousFollow}=runtime.storage.registry
  const workflow=createSalesWorkflow(runtime,login)

  // Prefer the actual current ticket over a previous follow. A missing
  // receipt for a registered assignment is never a reason to go back.
  const load=async(tx:Transaction)=>{
    const active=summary?await find(tx,actor,dealId):null
    if(active)return {original:active,receipt:await draftReceipt(tx,active),current:true} as const
    const previous=await previousFollow?.(tx,actor,dealId)
    return previous?{original:previous,receipt:null,current:false} as const:null
  }
  const first=await source.db.transaction(load)
  if(!first||first.current&&!first.receipt)return null
  const {original}=first,{target}=original
  if(original.ownerId!==actor||target.dealId!==dealId||target.lead.clientId!==deal.client_id)return null
  const live=source.current(structuredClone(original))
  requireActive(live)
  const proposed=async()=>{
    if(first.current){
      const task=await workflow.caseGuidance(dealId)
      if(!task||task==='unknown')return null
      return review(target.lead.leadId,task.action,task.note,task.dueOn)
    }
    const entry=await workflow.followUp(dealId)
    if(entry.state!=='recorded'||entry.revision!==target.lead.version+1)return null
    return review(target.lead.leadId,summary?'相談に記録した次の対応を確認':entry.nextAction,
      '営業担当が記録した次の対応',entry.dueOn)
  }
  const candidate=await proposed()
  if(!candidate)return null

  // After the operational snapshot, recheck the assignment, the actual
  // ticket and the same consultation revision. Never submit or claim.
  return async():Promise<Next>=>{
    requireActive(live)
    if(!await login())return operationsHold('access')
    const same=await source.db.transaction(async tx=>{
      if(stableRecord(await load(tx))!==stableRecord(first))return false
      const current=first.current?target:{...target,lead:{...target.lead,version:target.lead.version+1}}
      await readCrmFields(tx,{actorId:actor,role:'sales'},current)
      return true
    })
    if(!same||!await login()||live.aborted||source.policy.disabled!==false)return operationsHold('changed')
    return candidate
  }
}
