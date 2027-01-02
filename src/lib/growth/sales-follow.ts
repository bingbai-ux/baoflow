// Private continuation of an internal handoff. No outbound action, owner
// selection, draft text, permission or receipt number comes from the form.
import { createHash } from 'node:crypto'
import { validateLeadCommand, type LeadCommand } from '../leads/lead'
import type { staffForLeads } from '../leads/repository'
import { receiptInOrder, stableRecord } from './archive'
import type { bindBrandLibrary } from './brand-library'
import type { createCaseInbox } from './case-inbox'
import type { CommunicationGuard, createCommunicationInbox } from './communication'
import { databaseTime } from './clock'
import { readCrmFields, type CrmTarget } from './crm'
import type { Transaction } from './crm-save'
import { withinRights } from './editorial'
import { draftJob, draftReceipt, pinDraft, requireActive, type DraftAssignment } from './job-store'
import { canonicalId } from './lead'
import { requireReview } from './review'
import { checkSalesQuota } from './sales-quota'
import type { SalesRuntime } from './workflow'

type Scope=Readonly<{assignment:DraftAssignment;requestId:string;receivedAt:number}>
export type FollowAuthority={
  // Authoritative, current delivery evidence and a single unused permission.
  // Unknown outcomes stay unavailable for submission, even after a restart.
  inspect(scope:Scope):Promise<'unsent'|'unknown'|null>
  // In #9's writer order, authenticate the same human, pin the request and
  // unsent state and consume the permission once. Keep an uncertain attempt
  // fenced until resolved. No network calls or commit inside this callback.
  begin(tx:Transaction,scope:Scope):Promise<AbortSignal|null>
}
type Context={db:NonNullable<Awaited<ReturnType<SalesRuntime['ownerDb']>>>
  actor:{actorId:string;role:'sales'};target:CrmTarget}
type Input={version:string;nextAction:string;dueOn:string}
const limits={canContact:false,canOrder:false,canSend:false} as const
const hold=(reason:'access'|'input'|'changed'|'unavailable'|'result-unknown')=>
  ({...limits,state:'hold',reason,action:'followUp'} as const)
const digest=(value:unknown)=>createHash('sha256').update(stableRecord(value)).digest('hex')
const same=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
const note='営業原稿を社内で引き取り、次の対応を記録（未送信）'
function check(ok:unknown):asserts ok{
  if(!ok)throw Error('相談の保存履歴を照合してください')
}

// A distinct, reproducible #9 request for this handoff. Neither the intake
// nor the #11 receipt is reused. Changing the form cannot issue another ID.
function followId(a:DraftAssignment){
  const h=digest(['sales.follow',a])
  return [h.slice(0,8),h.slice(8,12),'8'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-')
}
const advanced=(a:DraftAssignment)=>({...a.target,lead:{...a.target.lead,version:a.target.lead.version+1}})
function command(a:DraftAssignment,nextAction:string,dueOn:string){
  return validateLeadCommand({action:'follow',owner_id:a.ownerId,lead_id:a.target.lead.leadId,
    version:String(a.target.lead.version),next_action:nextAction,due_on:dueOn,note})
}

// #9 follow events are consultation-wide. deal_id is null. Recover by the
// exact actor and request like recoverLeadRequest, then check the current
// assignment and values. Never re-open an old draft to recover a receipt.
async function history(tx:Transaction,a:DraftAssignment,expected?:LeadCommand){
  const current=advanced(a)
  const {rows}=await tx.query<{next_action:string;due_on:string}>(`
    select e.next_action,e.due_on::text from public.sales_lead_events e
    join public.sales_lead_queue q on q.id=e.lead_id and q.version=e.version and q.owner_id=e.owner_id
      and q.next_action=e.next_action and q.due_on=e.due_on
    where e.request_id=$1 and e.actor_id=$2 and e.actor_id=auth.uid() and e.owner_id=e.actor_id
      and e.lead_id=$3 and e.version=$4 and e.action='follow' and e.deal_id is null and e.note=$5`,
    [followId(a),a.ownerId,current.lead.leadId,current.lead.version,note])
  check(rows.length===1)
  const entry=command(a,rows[0].next_action,rows[0].due_on)
  check(!expected||same(entry,expected))
  await readCrmFields(tx,{actorId:a.ownerId,role:'sales'},current)
  return {...limits,state:'recorded',revision:current.lead.version,nextAction:entry.next_action,dueOn:entry.due_on} as const
}

// Read only a handoff already verified by the assignment owner. A missing
// follow result never authorizes another save. Only return its ID after
// matching the actual #9 event, not merely the ID we would have submitted.
export async function readSalesReceipts(tx:Transaction,a:DraftAssignment,advancedLead:boolean,
  record:Readonly<{handoff:string;schedule:string|null}>){
  const {handoff,schedule:storedId}=record
  check(handoff===a.requestId)
  const target=advancedLead?advanced(a):a.target
  check(advancedLead?storedId===followId(a):storedId===null)
  const saved=advancedLead?await history(tx,a):null
  if(!advancedLead)await readCrmFields(tx,{actorId:a.ownerId,role:'sales'},target)
  return {target,dueOn:saved?.dueOn,receipt:{
    state:'receipts',handoff:{state:'saved',requestId:handoff},
    schedule:storedId===null?{state:'unknown',requestId:null} as const:{state:'saved',requestId:storedId} as const,
  }} as const
}

export function bindSalesFollow(runtime:SalesRuntime|null,authority:FollowAuthority|undefined,
  identify:typeof staffForLeads,context:(dealId:string)=>Promise<Context|null>,
  salesResult:ReturnType<typeof createCaseInbox>['salesResult'],
  consultation:ReturnType<typeof createCommunicationInbox>['review'],
  brandFor?:(a:DraftAssignment)=>Awaited<ReturnType<typeof bindBrandLibrary>>['guard']|null|undefined){
  const registered=runtime?.communication,library=runtime?.brandLibrary
  async function run(dealId:string,input?:Input,retain?:(current:()=>boolean)=>void){
    if(!runtime||!canonicalId(dealId))return hold('unavailable')
    const {storage}=runtime
    let writing=false
    try{
      const active=await context(dealId)
      if(!active)return hold('access')
      const {actor,db,target}=active
      const initial=await db.transaction(async tx=>{
        const current=await storage.registry.find(tx,actor.actorId,dealId)
        // If the next edition is only proposed, a signed-in operator may
        // still recover the exact last #9 follow. Never use it as a new job.
        const row=current??(!input?await storage.registry.previousFollow?.(tx,actor.actorId,dealId):null)
        if(!row||row.ownerId!==actor.actorId||row.target.dealId!==dealId)return null
        const a=structuredClone(row)
        draftJob(a)
        if(same(target,advanced(a)))return {saved:await history(tx,a)}
        return same(target,a.target)?{assignment:a}:null
      })
      if(!initial||(await identify())?.actor!==actor.actorId)return hold('changed')
      if(initial.saved)return input?hold('changed'):initial.saved
      const a=initial.assignment
      const result=await salesResult(dealId)
      if(result.state!=='recorded'||result.decision!=='recommend'||result.receivedAt===null||
        result.revision!==target.lead.version||result.unconfirmed.length)return hold('changed')
      if(!authority||runtime.communication!==registered||runtime.brandLibrary!==library)return hold('unavailable')
      // The existing result resolved this exact draft. Do not require a
      // new material grant to recover an already saved event above.
      const brand=library&&brandFor?.(a)
      if(library&&!brand?.current())return hold('access')
      // The #9 note explicitly says "unsent". A registered communication
      // record can veto it, never issue a concession on the owner's behalf.
      let contact:CommunicationGuard|undefined,edition:string|undefined
      if(registered){
        const history=await consultation(dealId,undefined,{handoff:result,follow:{
          key:{actorId:actor.actorId,target,draftId:a.requestId,receivedAt:result.receivedAt,brandVersion:result.brandVersion},
          pin(guard,mark){contact=guard;edition=mark},
        }})
        if(history.state!=='review'||!contact||!contact.current())return hold('access')
      }
      const current=()=>runtime.communication===registered&&(!contact||contact.current())&&
        runtime.brandLibrary===library&&(!brand||brand.current())
      const requestId=followId(a)
      const scope={requestId,assignment:a,receivedAt:result.receivedAt}
      const eligible=await authority.inspect(structuredClone(scope))
      if(eligible==='unknown')return hold('result-unknown')
      if(eligible!=='unsent'||(await identify())?.actor!==actor.actorId)return hold('access')
      await readCrmFields(db,actor,target)
      // Reread before entering the owner's transaction. Only synchronous
      // invalidation checks are permitted while holding its locks.
      if((contact&&!await contact.reread())||!current())return hold('access')
      const version=digest([scope,result,...(edition?[edition]:[]),...(brand?[{brand:brand.stamp}]:[])])
      if(!input){
        retain?.(current)
        return {...limits,state:'ready',version,dueOn:result.dueOn} as const
      }
      if(input.version!==version)return hold('changed')
      let follow
      try{follow=command(a,input.nextAction,input.dueOn)}catch{return hold('input')}
      const saved=await db.transaction(async tx=>{
        check(current())
        const gate=await authority.begin(tx,structuredClone(scope))
        check(gate&&current())
        requireActive(gate)
        const locked=await storage.registry.lockScope(tx,a)
        requireActive(gate,locked)
        const pin=await pinDraft(tx,storage.registry,a)
        if(brand)await brand.pin(tx)
        const work=await draftReceipt(tx,a)
        const snapshot=await storage.lock(tx,a)
        const {receipt:r,stopped,policy}=snapshot
        check(work?.lease.status==='done'&&work.started!==null&&r?.state==='received'&&
          r.withdrawn===false&&stopped===false&&same(policy,runtime.policy)&&policy.disabled===false&&
          r.requestId===a.requestId&&r.jobId===work.id&&r.attempt===1&&work.lease.attempts===1&&
          r.clientId===target.lead.clientId&&r.draft?.writerId===a.ownerId&&r.draft.assignment==='sales'&&
          r.draft.requestId===a.requestId&&r.draft.revision===result.revision&&
          r.assessment?.reviewerId===a.reviewerId&&r.assessment.requestId===a.requestId&&
          r.assessment.decision==='recommend'&&r.recorded===result.recordedAt&&r.handed===scope.receivedAt)
        requireReview(r.assessment)
        await readCrmFields(tx,actor,target)
        const read=await databaseTime(tx)
        const {terms}=checkSalesQuota(a,snapshot,read)
        check(withinRights(result.rightsUntil,read)&&receiptInOrder({attempt:1,draft:r.draft,
          assessment:r.assessment,previous:null,prior:null,times:{started:work.started,finished:work.finished,
            recorded:r.recorded,handed:r.handed,read}}))
        requireActive(gate,locked,pin)
        check(current())
        writing=true
        // Same procedure as saveSalesLead, on the already guarded connection.
        const {rows}=await tx.query<{result:{lead_id:string;version:number;deal_id:null}}>(
          'select public.save_sales_lead_v1($1::uuid,$2::jsonb) as result',[requestId,follow])
        check(rows.length===1&&rows[0].result.lead_id===target.lead.leadId&&
          rows[0].result.version===target.lead.version+1&&rows[0].result.deal_id===null)
        const observed=await history(tx,a,follow)
        const at=await databaseTime(tx)
        check(at>=read&&at<terms.validUntil&&withinRights(result.rightsUntil,at))
        requireActive(gate,locked,pin)
        check(current())
        return observed
      })
      if((await identify())?.actor!==actor.actorId)return hold('result-unknown')
      return {...limits,state:'saved',revision:saved.revision,action:'followUp'} as const
    }catch{return hold(writing?'result-unknown':'unavailable')}
  }
  return {
    followUp:(dealId:string,retain?:(current:()=>boolean)=>void)=>run(dealId,undefined,retain),
    recordFollowUp:(dealId:string,input:Input)=>{
      if(!input||!same(Object.keys(input).sort(),['dueOn','nextAction','version'])||
        !Object.values(input).every(v=>typeof v==='string'))return Promise.resolve(hold('input'))
      return run(dealId,structuredClone(input))
    },
  }
}
