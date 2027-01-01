import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { CrmReadError, type readCrmFields } from './crm'
import { createSalesDesk, hold, type DeskServices, type DeskReceipt, type DeskStatus, type DeskView } from './desk'
import { readSalesIntake, readSalesTask } from './intake'
import { canonicalId } from './lead'
import type { Review } from './review'

// Supplied only by a server that already has an owner-bound #11 reader.
// A missing service or inconclusive match is not evidence of an empty inbox.
export type CaseDrafts=DeskServices & {
  ownerDb:(actor:string)=>Promise<Parameters<typeof readCrmFields>[0]|null>
  // An existing, explicitly assigned review. No owner lookup as an admin.
  reviewRequest?:(actor:string,dealId:string)=>Promise<string|null>
}
type Receipt={
  lead_id:string;client_id:string;contact_id:string;version:number
  intake_id:string;draft_id:string
}

// #11 indexes the consultation and version, not the individual project.
// Never guess among jobs or treat the #9 opening receipt as a job ID.
const lookup=`
  select l.id as lead_id,l.client_id,d.contact_id,l.version,
         o.request_id as intake_id,j.request_id as draft_id
    from public.deals d
    join public.profiles p on p.id=d.sales_user_id and p.id=auth.uid() and p.role='sales'
    join public.sales_lead_deals ld on ld.deal_id=d.id
    join public.sales_leads l on l.id=ld.lead_id and l.owner_id=p.id and l.client_id=d.client_id
    join public.sales_lead_events o on o.lead_id=l.id and o.version=1 and o.action='open'
      and o.actor_id=l.created_by and o.created_at=l.created_at
    join public.sales_lead_events b on b.lead_id=l.id and b.action='project' and b.deal_id=d.id
      and b.actor_id=ld.linked_by and b.created_at=ld.linked_at and b.version<=l.version
    join bao_jobs.work j on j.kind='draft' and j.owner_id=p.id and j.source_id=l.id and j.revision=l.version
   where d.id=$1 and p.id=$2 and d.archived_at is null limit 2`

export type CaseVersion=Readonly<{revision:number;draftVersion:string}>
type Action={kind:'open'|'status'|'openReview'}|{kind:'review';version:CaseVersion;review:Review}|
  {kind:'handoff';version:CaseVersion}

function valid(v:CaseVersion){
  return v&&typeof v==='object'&&Object.keys(v).length===2&&Number.isSafeInteger(v.revision)&&v.revision>0&&
    typeof v.draftVersion==='string'&&/^[a-f0-9]{64}$/.test(v.draftVersion)
}

// No caller-controlled CRM fields, planner, role or receipt IDs.
export function createCaseInbox(drafts:CaseDrafts|null=null,identify:typeof staffForLeads=staffForLeads){
  if(typeof window!=='undefined')throw Error('案件受付はサーバー専用です')
  async function intake(dealId:string){
    if(!canonicalId(dealId))return {status:'hold',reason:'mismatch',permission:null,canContact:false,canOrder:false} as const
    return readSalesIntake(dealId,identify)
  }

  function run(dealId:string,action:{kind:'status'}):Promise<DeskStatus>
  function run(dealId:string,action:{kind:'open'|'openReview'}):Promise<DeskView>
  function run(dealId:string,action:Extract<Action,{version:CaseVersion}>):Promise<DeskReceipt>
  async function run(dealId:string,action:Action):Promise<DeskView|DeskReceipt>{
    if(!canonicalId(dealId))return hold('input')
    try{action=structuredClone(action)}catch{return hold('input')}
    if('version' in action&&!valid(action.version))return hold('input')
    const reviewing=action.kind==='openReview'||action.kind==='review'
    try{
      const staff=await identify()
      if(!staff||!canonicalId(staff.actor))return hold('access')
      if(!drafts)return hold('unavailable')
      const actor=staff.actor
      const assignment=drafts.reviewRequest?.bind(drafts)
      let owned:Receipt|undefined,requestId:string
      if(reviewing){
        if(!assignment)return hold('unavailable')
        const request=await assignment(actor,dealId)
        if(!request||!canonicalId(request))return hold('access')
        requestId=request
      }else{
        const db=await drafts.ownerDb(actor)
        if(!db)return hold('unavailable')
        const {rows}=await db.query<Receipt>(lookup,[dealId,actor])
        const row=rows[0]
        if(rows.length!==1||![row.lead_id,row.client_id,row.contact_id,row.intake_id,row.draft_id].every(canonicalId)||
          row.intake_id===row.draft_id||!Number.isSafeInteger(row.version)||row.version<1)return hold('verification')
        owned=row
        requestId=row.draft_id
      }
      // Reuse the first identity just once. Check the reviewer assignment
      // again on every fresh login. The desk checks the owner-bound receipt.
      let first=true
      const desk=createSalesDesk({
        planner:drafts.planner,policy:drafts.policy,
        async resolve(request,caller){
          if(request!==requestId||caller!==actor)return null
          const task=await drafts.resolve(request,caller)
          if(!task)throw new CrmReadError('unavailable')
          // The host may refresh an assignment in place while current()
          // awaits the source. Keep the verified case, not that mutable alias.
          const target=structuredClone(task.target),event=structuredClone(task.event)
          const lead=target.lead
          if(owned&&(target.requestId!==owned.intake_id||lead.leadId!==owned.lead_id||
            lead.clientId!==owned.client_id||lead.contactId!==owned.contact_id||lead.version!==owned.version))
            throw new CrmReadError('mismatch')
          if(target.dealId!==dealId||!canonicalId(target.requestId)||target.requestId===requestId||
            !Number.isSafeInteger(target.evidenceVersion)||target.evidenceVersion<1||
            event.eventId!==request||event.kind!=='lead.review'||event.sourceId!==lead.leadId||
            event.revision!==lead.version||stableRecord(event.lead)!==stableRecord(lead))throw new CrmReadError('mismatch')
          return {
            event,target,ownerDb:task.ownerDb,archive:task.archive,
            authorizationStamp:()=>task.authorizationStamp(),research:task.research?.bind(task),
            async current(){
              const data=await task.current()
              const assigned=reviewing?data.record.reviewerId:data.record.ownerId
              if(assigned!==actor||data.record.ownerId===data.record.reviewerId||stableRecord(task.target)!==stableRecord(target))
                throw new CrmReadError('mismatch')
              return data
            },
          }
        },
      },async()=>{
        if(first){first=false;return staff}
        const refreshed=await identify()
        if(!refreshed||refreshed.actor!==actor)return null
        if(reviewing&&await assignment?.(actor,dealId)!==requestId)return null
        return refreshed
      },'version' in action?{expected:action.version.draftVersion}:action.kind==='status'?'status':'open')
      if(!('version' in action)){
        const result=await desk.execute({action:'open',requestId})
        if(action.kind==='status'&&'text' in result)return hold('verification')
        return result
      }
      return await desk.execute({action:action.kind,requestId,revision:action.version.revision,
        ...(action.kind==='review'?{review:action.review}:{})})
    }catch{return hold('unavailable')}
  }
  return {
    intake,
    next:(dealId:string)=>readSalesTask(dealId,identify),
    status:(dealId:string)=>run(dealId,{kind:'status'}),
    open:(dealId:string)=>run(dealId,{kind:'open'}),
    openReview:(dealId:string)=>run(dealId,{kind:'openReview'}),
    review:(dealId:string,version:CaseVersion,review:Review)=>run(dealId,{kind:'review',version,review}),
    handoff:(dealId:string,version:CaseVersion)=>run(dealId,{kind:'handoff',version}),
  }
}
