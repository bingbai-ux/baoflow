import { channels, sources, type Channel, type Source } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import type { CommunicationGuard } from './communication'
import { readCrmFields } from './crm'
import type { Transaction } from './crm-save'
import { readAccountOperation } from './intake'
import { draftReceipt, requireActive } from './job-store'
import { canonicalId } from './lead'
import { operationsHold, type operationsNext } from './operations'
import { createOperationsInbox } from './operations-inbox'
import { connectAssignedSales, type createAssignedSalesCase } from './sales-owner'
import { createSalesWorkflow, type SalesRuntime } from './workflow'

export type SalesOperationSource=Parameters<typeof createAssignedSalesCase>[0]
type CaseSource=SalesOperationSource|SalesRuntime|null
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

// These are registered routes only. No acquisition, contract or fee is
// inferred. The owner and permission check still belongs to salesTask.
async function origin({db,actor}:Session,dealId:string){
  const link=await db.from('sales_lead_deals').select('lead_id,channel').eq('deal_id',dealId).maybeSingle()
  if(link.error)throw Error('案件と相談を照合できません')
  if(!link.data)return null
  const {lead_id:leadId,channel}=link.data
  if(!canonicalId(leadId)||!Object.hasOwn(channels,channel))throw Error('受注経路を確認してください')
  const row=await db.from('sales_lead_queue').select('owner_id,version,source')
    .eq('id',leadId).eq('owner_id',actor).maybeSingle()
  if(row.error)throw Error('相談を照合できません')
  if(row.data?.owner_id!==actor)return null
  const {version,source}=row.data
  if(!Number.isSafeInteger(version)||version<1||!Object.hasOwn(sources,source))throw Error('相談経路を確認してください')
  return {leadId,version,source:source as Source,channel:channel as Channel}
}

type Section={kind:'missing'|'check'}|{kind:'sales';source:Source;channel:Channel}
// A case page asks for the existing route labels only when operations has
// no higher priority work. Keep the route check inside the two reads so a
// stop or transfer while looking up the labels also suppresses the action.
export function createCaseNext(resolve:CaseSource,identify:typeof staffForLeads=staffForLeads,
  options?:{includeOrigin:true}){
  return async(dealId:string):Promise<Next & {section?:Section}>=>{
    let section:Section|undefined
    const sales:ReturnType<typeof bindSalesOperation>=async(session,deal,login)=>{
      if(!options?.includeOrigin)return salesTask(resolve,session,deal,login,true)
      section={kind:'check'}
      const first=await origin(session,dealId)
      if(!first){section={kind:'missing'};return null}
      const follow=await salesTask(resolve,session,deal,login,true,first)
      if(!follow)return null
      return async()=>{
        const latest=await login()
        if(latest?.actor!==session.actor)return operationsHold('access')
        if(stableRecord(await origin(latest,dealId))!==stableRecord(first))return operationsHold('changed')
        const result=await follow()
        if(!result.next)return result
        if(result.next.path!=='/leads/'+first.leadId)return operationsHold('changed')
        section={kind:'sales',source:first.source,channel:first.channel}
        return result
      }
    }
    const result=await createOperationsInbox({sales},identify).next(dealId)
    return section?{...result,section}:result
  }
}

async function salesTask(resolve:CaseSource,session:Session,deal:Deal,
  identify:typeof staffForLeads,summary:boolean,expected?:{leadId:string;version:number}){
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
  // A pre-bound runtime can check its current registered ticket. Recovering
  // a prior follow requires its separate live source, never the directory.
  const source=typeof resolve==='function'?await resolve(session,dealId):null
  const runtime=typeof resolve==='function'
    ?source&&connectAssignedSales({...source,ownerId:actor,dealId,delivery:null}).runtime:resolve
  if(!runtime||!await login()||runtime.policy.disabled!==false)return null
  const db=await runtime.ownerDb(actor)
  if(!db||source&&source.db!==db)return null
  const {find,previousFollow}=runtime.storage.registry
  const workflow=createSalesWorkflow(runtime,login)

  // Prefer the actual current ticket over a previous follow. A missing
  // receipt for a registered assignment is never a reason to go back.
  const load=async(tx:Transaction)=>{
    const active=summary?await find(tx,actor,dealId):null
    if(active)return {original:active,receipt:await draftReceipt(tx,active),current:true} as const
    const previous=source&&await previousFollow?.(tx,actor,dealId)
    return previous?{original:previous,receipt:null,current:false} as const:null
  }
  const first=await db.transaction(load)
  if(!first||first.current&&!first.receipt)return null
  const {original}=first,{target}=original
  if(original.ownerId!==actor||target.dealId!==dealId||target.lead.clientId!==deal.client_id)return null
  if(expected&&(expected.leadId!==target.lead.leadId||
    expected.version!==target.lead.version+Number(!first.current)))return null
  const live=source?source.current(structuredClone(original)):
    await db.transaction(tx=>runtime.storage.registry.pin(tx,structuredClone(original)))
  requireActive(live)
  let contact:CommunicationGuard|undefined
  const proposed=async()=>{
    if(first.current){
      const task=await workflow.caseGuidance(dealId,guard=>{contact=guard})
      if(!task||task==='unknown'||task==='contact-hold')return null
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
    const same=await db.transaction(async tx=>{
      if(stableRecord(await load(tx))!==stableRecord(first))return false
      const current=first.current?target:{...target,lead:{...target.lead,version:target.lead.version+1}}
      await readCrmFields(tx,{actorId:actor,role:'sales'},current)
      return true
    })
    if(!same||live.aborted||!await login())return operationsHold('changed')
    if(contact&&(!contact.current()||!await contact.reread()||!await login()||!contact.current()))
      return operationsHold('changed')
    if(live.aborted||runtime.policy.disabled!==false||source&&source.policy.disabled!==false)
      return operationsHold('changed')
    return candidate
  }
}
