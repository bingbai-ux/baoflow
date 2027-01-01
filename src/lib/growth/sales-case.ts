import { staffForLeads } from '../leads/repository'
import type { CaseVersion } from './case-inbox'
import type { CommunicationEdition, createCommunicationInbox } from './communication'
import { readSalesIntake } from './intake'
import { canonicalId } from './lead'
import type { FollowAuthority, readSalesReceipts } from './sales-follow'
import { createSalesWorkflow, type SalesRuntime } from './workflow'

// This is a server composition, not a server action. Only the command is
// supplied by the page. Resolve a fresh, owner-bound connection per request.
export type SalesCaseFactory=(staff:NonNullable<Awaited<ReturnType<typeof staffForLeads>>>,dealId:string)=>
  Promise<{
    runtime:SalesRuntime;follow:FollowAuthority|null
    receipts?:()=>ReturnType<typeof readSalesReceipts>
    verifyLookup?:(expected:CommunicationEdition,recorded:boolean)=>void
    communication?:(login:typeof staffForLeads,expected:CommunicationEdition)=>
      ReturnType<ReturnType<typeof createCommunicationInbox>['review']>
  }|null>
export type SalesCaseCommand=
  | {dealId:string;action:'open'}
  | {dealId:string;action:'lookup'}
  | {dealId:string;action:'receipts'}
  | {dealId:string;action:'communication'}
  | {dealId:string;action:'handoff';version:CaseVersion}
  | {dealId:string;action:'record';version:string;nextAction:string;dueOn:string}

const held={state:'hold',action:null} as const
const unknown={state:'unknown',action:'lookup'} as const
const saved={state:'saved',action:'lookup'} as const

function valid(input:SalesCaseCommand){
  if(!input||!canonicalId(input.dealId))return false
  const keys=Object.keys(input).sort().join(',')
  switch(input.action){
    case 'open':case 'lookup':case 'receipts':case 'communication':return keys==='action,dealId'
    case 'handoff':return keys==='action,dealId,version'
    case 'record':return keys==='action,dealId,dueOn,nextAction,version' &&
      typeof input.version==='string' && /^[a-f0-9]{64}$/.test(input.version) &&
      typeof input.nextAction==='string' && typeof input.dueOn==='string'
    default:return false
  }
}

export function createSalesCase(factory:SalesCaseFactory|null=null,identify:typeof staffForLeads=staffForLeads){
  if(typeof window!=='undefined')throw Error('営業相談はサーバー専用です')
  return async function salesCase(command:SalesCaseCommand){
    let writing=false
    try{
      const input=structuredClone(command)
      if(!factory||!valid(input))return held
      const {dealId,action}=input
      const session=await identify()
      if(!session||!canonicalId(session.actor))return held
      const actor=session.actor
      const login=async()=>{
        const staff=await identify()
        return staff?.actor===actor?staff:null
      }
      // Same deal, lead, current owner and consent as CaseIntake. A staff
      // login alone cannot open the private storage or select another actor.
      const intake=await readSalesIntake(dealId,login)
      if(intake.status!=='checked'||intake.permission!=='allowed')return held
      const services=await factory(session,dealId)
      if(!services?.runtime||!await login())return held
      // Both receipts are private to this owner. Recheck the exact opening
      // and permission after reading, even when no follow form is available.
      if(action==='receipts'){
        if(!services.receipts||!services.verifyLookup)return held
        const {target,receipt,dueOn}=await services.receipts()
        const latest=await readSalesIntake(target,login)
        if(target.dealId!==dealId||latest.status!=='checked'||latest.permission!=='allowed'||
          latest.leadVersion!==intake.leadVersion||latest.evidenceVersion!==intake.evidenceVersion||
          latest.dueOn!==intake.dueOn||receipt.schedule.state==='saved'&&latest.dueOn!==dueOn||
          !await login()||services.runtime.policy.disabled!==false)return held
        services.verifyLookup(latest,receipt.schedule.state==='saved')
        return receipt
      }
      // The owner's reader reopens workflow.inbox.salesResult and checks
      // the current attribution through its last login. No follow-up permit
      // or write is needed, and an acceptance never proves delivery.
      if(action==='communication'){
        if(!services.communication)return held
        return await services.communication(login,{
          leadVersion:intake.leadVersion,evidenceVersion:intake.evidenceVersion,
        })
      }
      const {runtime,follow}=services
      const connected=follow&&typeof follow.inspect==='function'&&typeof follow.begin==='function'
      const workflow=createSalesWorkflow(runtime,login,connected?follow:undefined)
      if(action==='lookup'){
        // After a saved follow, the lead has advanced. Recover by the exact
        // #9 event before consulting the now obsolete #11 draft.
        let current=()=>true
        const result=await workflow.followUp(dealId,verify=>{current=verify})
        if(!await login()||!current())return held
        if(result.state==='recorded'||result.state==='ready'){
          services.verifyLookup?.(intake,result.state==='recorded')
          if(result.dueOn!==intake.dueOn)return held
        }
        if(result.state==='recorded'&&result.revision===intake.leadVersion)
          return {state:'recorded',nextAction:result.nextAction,dueOn:result.dueOn} as const
        if(result.state==='ready')return {state:'follow',version:result.version,dueOn:result.dueOn} as const
        if(result.state!=='hold')return held
        if(result.reason==='result-unknown')return unknown
        if(result.reason!=='changed'||(!connected&&!runtime.storage.registry.recovery))return held
        const status=await workflow.lookup(dealId,connected?undefined:'recovery')
        // The interrupted branch already checked this same login and all
        // revocations immediately before returning. Do not await again.
        if(status.state==='hold'&&'next' in status&&status.next==='recovery'){
          const routed={...unknown,next:'recovery'} as const
          return 'recovery' in status&&status.recovery==='pending'?{...routed,recovery:'pending'} as const:routed
        }
        if(!connected||!await login())return held
        if(status.state==='ready')return {state:'ready',action:'open'} as const
        if(status.state==='queued'||status.state==='reserved'||status.state==='review')
          return {state:'pending',action:'lookup'} as const
        return status.state==='hold'&&status.reason==='result-unknown'?unknown:held
      }
      if(!connected)return held
      if(action==='open'){
        const draft=await workflow.inbox.open(dealId)
        if(draft.state!=='ready'||!('draftVersion' in draft)||draft.revision!==intake.leadVersion)return held
        const latest=await readSalesIntake(dealId,login)
        if(latest.status!=='checked'||latest.permission!=='allowed'||latest.leadVersion!==draft.revision||
          latest.evidenceVersion!==intake.evidenceVersion||!await login())return held
        return {state:'draft',text:draft.text,version:{revision:draft.revision,draftVersion:draft.draftVersion}} as const
      }
      // A write returns only a receipt, never a new editable form. Both
      // operations pin the original assignment inside the existing writer.
      writing=true
      const result=input.action==='handoff'?await workflow.inbox.handoff(dealId,input.version):
        await workflow.recordFollowUp(dealId,{version:input.version,nextAction:input.nextAction,dueOn:input.dueOn})
      if(!await login())return unknown
      if(result.state==='saved')return saved
      return result.state==='hold'&&(result.reason==='result-unknown'||result.reason==='unavailable')?unknown:held
    }catch{return writing?unknown:held}
  }
}
