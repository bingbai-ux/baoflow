import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import { CrmReadError, type readCrmFields } from './crm'
import { createSalesDesk, hold, type DeskServices } from './desk'
import { readSalesIntake } from './intake'
import { canonicalId } from './lead'

// Supplied only by a server that already has an owner-bound #11 reader.
// A missing service or inconclusive match is not evidence of an empty inbox.
export type CaseDrafts=DeskServices & {
  ownerDb:(actor:string)=>Promise<Parameters<typeof readCrmFields>[0]|null>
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

// The only input from the case is its ID. No caller-controlled CRM fields,
// planner, action, role or request ID are forwarded to the desk.
export function createCaseInbox(drafts:CaseDrafts|null=null,identify:typeof staffForLeads=staffForLeads){
  if(typeof window!=='undefined')throw Error('案件受付はサーバー専用です')
  async function intake(dealId:string){
    if(!canonicalId(dealId))return {status:'hold',reason:'mismatch',permission:null,canContact:false,canOrder:false} as const
    return readSalesIntake(dealId,identify)
  }

  async function open(dealId:string){
    if(!canonicalId(dealId))return hold('input')
    try{
      const staff=await identify()
      if(!staff||!canonicalId(staff.actor))return hold('access')
      if(!drafts)return hold('unavailable')
      const actor=staff.actor
      const db=await drafts.ownerDb(actor)
      if(!db)return hold('unavailable')
      const {rows}=await db.query<Receipt>(lookup,[dealId,actor])
      const row=rows[0]
      if(rows.length!==1||![row.lead_id,row.client_id,row.contact_id,row.intake_id,row.draft_id].every(canonicalId)||
        row.intake_id===row.draft_id||!Number.isSafeInteger(row.version)||row.version<1)return hold('verification')
      const lead={leadId:row.lead_id,clientId:row.client_id,contactId:row.contact_id,version:row.version}
      // Reuse the initial identity just once. The desk independently renews
      // it and rechecks the binding, completed job and consent on explicit open.
      let first=true
      const desk=createSalesDesk({
        planner:drafts.planner,policy:drafts.policy,
        async resolve(request,caller){
          if(request!==row.draft_id||caller!==actor)return null
          const task=await drafts.resolve(request,caller)
          if(!task)throw new CrmReadError('unavailable')
          // The host may refresh an assignment in place while current()
          // awaits the source. Keep the verified case, not that mutable alias.
          const target=structuredClone(task.target),event=structuredClone(task.event)
          if(target.dealId!==dealId||target.requestId!==row.intake_id||stableRecord(target.lead)!==stableRecord(lead)||
            !Number.isSafeInteger(target.evidenceVersion)||target.evidenceVersion<1||
            event.eventId!==request||event.kind!=='lead.review'||event.sourceId!==lead.leadId||
            event.revision!==lead.version||stableRecord(event.lead)!==stableRecord(lead))throw new CrmReadError('mismatch')
          return {
            event,target,ownerDb:task.ownerDb,archive:task.archive,
            authorizationStamp:()=>task.authorizationStamp(),research:task.research?.bind(task),
            async current(){
              const data=await task.current()
              if(data.record.ownerId!==actor||stableRecord(task.target)!==stableRecord(target))
                throw new CrmReadError('mismatch')
              return data
            },
          }
        },
      },async()=>{
        if(!first)return identify()
        first=false
        return staff
      })
      return await desk.execute({action:'open',requestId:row.draft_id})
    }catch{return hold('unavailable')}
  }
  return {intake,open}
}
