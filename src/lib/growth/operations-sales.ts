import { isPartner, type Channel, type Source } from '../leads/lead'
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import type { CommunicationGuard } from './communication'
import { CrmReadError, readCrmFields } from './crm'
import type { Transaction } from './crm-save'
import { readAccountOperation, readSalesBrief, readSalesIntake } from './intake'
import { draftReceipt, requireActive } from './job-store'
import { canonicalId } from './lead'
import { registeredOrigin, registeredPartner } from './partner'
import { operationsHold, type operationsNext } from './operations'
import { connectOperationsHandoff, createOperationsInbox, type OperationsHandoffOwner,
  type PendingReviewSource } from './operations-inbox'
import { connectAssignedSales, type createAssignedSalesCase } from './sales-owner'
import { createSalesWorkflow, type SalesRuntime } from './workflow'

export type SalesOperationSource=Parameters<typeof createAssignedSalesCase>[0]
type CaseSource=SalesOperationSource|SalesRuntime|null
type Session=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type Deal={id:string;client_id:string|null;sales_user_id:string}
type Next=ReturnType<typeof operationsNext>
type CaseNext=Next|(Omit<ReturnType<typeof operationsHold>,'reason'>&{reason:'result-unknown'})

// Bound by the authenticated server for this case only. current() must
// resolve a distinct personnel appointment, not infer one from #9 login.
// Revoke its signal on stop, transfer or loss of authority even if restored.
export type CaseOperations=(Pick<OperationsHandoffOwner,'current'|'replacement'>&Readonly<{
  actorId:string;dealId:string;stopped:boolean
}>)|Readonly<{actorId:string;dealId:string;pendingReview:PendingReviewSource}>
// A configured appointment owner selects one existing reader. Missing or
// unreadable appointments cannot authorize the ordinary directory path.
type Route='ordinary'|CaseOperations|SalesOperationSource|null|undefined
export type CaseOperationSource=(actorId:string,dealId:string)=>Route|Promise<Route>

async function assignedCase(source:CaseOperations|null,identify:typeof staffForLeads,dealId:string):Promise<CaseNext>{
  if(!source||typeof window!=='undefined')return operationsHold('unavailable')
  try{
    const {actorId}=source
    if(source.dealId!==dealId||!actorId)return operationsHold('access')
    if('pendingReview' in source){
      const {pendingReview}=source
      const same=()=>source.actorId===actorId&&source.dealId===dealId&&source.pendingReview===pendingReview&&
        !('current' in source||'replacement' in source||'stopped' in source)
      const login=async()=>{
        const session=await identify()
        return same()&&session?.actor===actorId?session:null
      }
      const next=await createOperationsInbox({pendingReview},login).next(dealId)
      return same()?next:operationsHold('changed')
    }
    const {current,replacement}=source
    const enabled=()=>source.stopped===false&&source.actorId===actorId&&source.dealId===dealId&&
      source.current===current&&source.replacement===replacement
    if(!enabled())return operationsHold('stopped')
    const login=async()=>{
      const session=await identify()
      return enabled()&&session?.actor===actorId?session:null
    }
    // Pass no transaction/receive capability, even if a wider host object
    // was supplied. A failed dedicated lookup never reopens the sales path.
    const desk=connectOperationsHandoff({current:current.bind(source),replacement:replacement?.bind(source)},login)
    const result=await desk.caseHandoff(dealId)
    return enabled()?result:operationsHold('stopped')
  }catch{return operationsHold('unavailable')}
}

function review(leadId:string,action:string,reason:string,dueOn:string|null):Next{
  return {status:'review',canContact:false,canSend:false,canOrder:false,reminder:null,
    next:{party:'us',action,reason,path:'/leads/'+leadId,...(dueOn?{dueOn,zone:'Asia/Tokyo'}:{})}}
}

// The original personal inbox shows its own saved instruction. Case summaries
// only receive fixed guidance, never the instruction, draft or private notes.
export function bindSalesOperation(resolve:SalesOperationSource){
  return (session:Session,deal:Deal,identify:typeof staffForLeads)=>salesTask(resolve,session,deal,identify,false)
}

type Section={kind:'missing'|'check'|'contact-stopped'}|{kind:'sales';source:Source;channel:Channel}
// A case page asks for the existing route labels only when operations has
// no higher priority work. Keep the route check inside the two reads so a
// stop or transfer while looking up the labels also suppresses the action.
export function createCaseNext(source:CaseSource,login:typeof staffForLeads=staffForLeads,
  options?:{includeOrigin?:true;operations?:CaseOperations|null;assignment?:CaseOperationSource|null}){
  const dedicated=options?.operations
  const configured=()=>options&&'assignment' in options?options.assignment:null
  const assignment=configured()
  const current=()=>options?.operations===dedicated&&configured()===assignment
  return async(dealId:string):Promise<CaseNext & {section?:Section}>=>{
    if(!current())return operationsHold('changed')
    let resolve=source,identify=login,operations=dedicated
    if(assignment!==null){
      if(typeof window!=='undefined'||!canonicalId(dealId)||typeof assignment!=='function'||
        dedicated!==undefined||source!==null)return operationsHold('unavailable')
      try{
        const session=await login()
        if(!session||!canonicalId(session.actor)||!current())return operationsHold('access')
        const {actor}=session
        const route=await assignment(actor,dealId)
        if(!current())return operationsHold('changed')
        if(!route)return operationsHold('unavailable')
        if(typeof route==='function')resolve=route
        else if(route!=='ordinary'){
          if(route.actorId!==actor||route.dealId!==dealId)return operationsHold('access')
          operations=route
        }
        // Reuse just the opening login. Both desks still refresh the
        // authenticated owner and their own records before returning.
        let first:Session|null=session
        identify=async()=>{
          const staff=first??await login()
          first=null
          return current()&&staff?.actor===actor?staff:null
        }
      }catch{return operationsHold('unavailable')}
    }
    if(operations!==undefined){
      const result=await assignedCase(operations,identify,dealId)
      return current()?result:operationsHold('changed')
    }
    let section:Section|undefined
    const sales:ReturnType<typeof bindSalesOperation>=async(session,deal,login)=>{
      if(!options?.includeOrigin)return salesTask(resolve,session,deal,login,true)
      section={kind:'check'}
      const origin=async(staff:Session)=>{
        const route=await registeredOrigin(staff,dealId)
        if(!route||route.clientId!==deal.client_id)return null
        // A dedicated sales assignment (including an unknown outcome)
        // always wins. Never substitute this route after a failed lookup.
        const registration=resolve===null&&isPartner(route.source)
          ?await registeredPartner(dealId,staff,login,route):null
        return {...route,registration}
      }
      const first=await origin(session)
      if(!first){section={kind:'missing'};return null}
      const mark=first.registration?.mark
      const follow=mark?async()=>review(first.leadId,
        mark.cancelled?'相談記録の「商談の履歴」で取消内容を確認':'相談記録の「紹介・営業代行」で条件を確認',
        '紹介条件 第'+mark.revision+'版の候補を'+(mark.cancelled?'取消済み':'登録済み'),null)
        :await salesTask(resolve,session,deal,login,true,first)
      if(!follow&&resolve!==null)return null
      return async()=>{
        const latest=await login()
        if(latest?.actor!==session.actor)return operationsHold('access')
        if(stableRecord(await origin(latest))!==stableRecord(first))return operationsHold('changed')
        if(!follow){
          // Only the ordinary case page may distinguish an explicit contact
          // stop. Missing directory guidance alone is never evidence of one.
          const {leadId,clientId,version}=first
          const {intake}=await readSalesBrief(dealId,async()=>{
            const current=await login()
            return current?.actor===session.actor?current:null
          },{leadId,clientId,version,async read(){ /* No referral or other private content. */ }})
          if(intake.status!=='checked'||intake.permission!=='stopped')return operationsHold('changed')
          section={kind:'contact-stopped'}
          return operationsHold('stopped')
        }
        const result=await follow()
        if(!result.next)return result
        if(result.next.path!=='/leads/'+first.leadId)return operationsHold('changed')
        section={kind:'sales',source:first.source,channel:first.channel}
        return result
      }
    }
    const result=await createOperationsInbox({sales},identify).next(dealId)
    if(!current())return operationsHold('changed')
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
  if(source&&('ownerId' in source&&source.ownerId!==actor||'dealId' in source&&source.dealId!==dealId))return null
  const current=source?.current,grants=new Set<AbortSignal>()
  let assignment:string|undefined
  const services=source&&connectAssignedSales({...source,ownerId:actor,dealId,delivery:null,current(a){
    assignment??=stableRecord(a)
    if(source.current!==current||assignment!==stableRecord(a))throw new CrmReadError('mismatch')
    const signal=source.current(a)
    grants.add(signal)
    return signal
  }})
  const runtime=typeof resolve==='function'?services?.runtime:resolve
  if(!runtime||!await login()||runtime.policy.disabled!==false)return null
  const db=await runtime.ownerDb(actor)
  if(!db||source&&source.db!==db)return null
  const {find,previousFollow}=runtime.storage.registry
  const workflow=createSalesWorkflow(runtime,login)

  // Both views follow the current ticket. Only the wording of a verified
  // previous follow differs. A missing receipt never reopens older work.
  const load=async(tx:Transaction)=>{
    const active=await find(tx,actor,dealId)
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
  const live=source?AbortSignal.any([...grants]):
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
    if(first.current){
      const same=await db.transaction(async tx=>{
        if(stableRecord(await load(tx))!==stableRecord(first))return false
        await readCrmFields(tx,{actorId:actor,role:'sales'},target)
        return true
      })
      if(!same)return operationsHold('changed')
    }else{
      // After a lost save reply, recover only the already committed pair.
      // Recheck the owner's queue date against the exact follow event.
      const saved=await services?.receipts()
      if(!saved||saved.receipt.handoff.requestId!==original.requestId||
        saved.receipt.schedule.state!=='saved'||saved.dueOn!==candidate.next?.dueOn)
        return operationsHold('changed')
      const intake=await readSalesIntake(saved.target,login)
      if(intake.status!=='checked'||intake.permission!=='allowed'||intake.dueOn!==saved.dueOn||
        intake.leadVersion!==target.lead.version+1||intake.evidenceVersion!==target.evidenceVersion)
        return operationsHold('changed')
    }
    if(live.aborted||!await login())return operationsHold('changed')
    if(contact&&(!contact.current()||!await contact.reread()||!await login()||!contact.current()))
      return operationsHold('changed')
    // A new admission can supersede the saved follow without another #9
    // revision while its queue date and consent are being read.
    if(!first.current&&stableRecord(await db.transaction(load))!==stableRecord(first))
      return operationsHold('changed')
    requireActive(...grants)
    if(live.aborted||runtime.policy.disabled!==false||source&&(source.current!==current||
      source.policy.disabled!==false||source.db!==db))
      return operationsHold('changed')
    return candidate
  }
}
