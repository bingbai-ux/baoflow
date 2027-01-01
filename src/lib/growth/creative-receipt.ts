import type { JobRequest } from '../contracts/work'
import { stableRecord } from './archive'
import { assignedProjectFrom, CrmReadError, type CrmTarget, type readCrmFields } from './crm'
import { checkDraft, type DraftLease } from './engine'
import { canonicalId, type LeadEvent } from './lead'

type Assignment=Readonly<{
  campaignId:string;campaignRevision:number;writerId:string;reviewerId:string;directorId:string
}>

function requireMatch(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}

// The lead event retains the CRM source and revision. Only the physical
// receipt uses the campaign as its source, including for a corrected edition.
export function creativeTicket(event:LeadEvent,writerId:string,campaignId:string):JobRequest{
  const {lead,eventId,sourceId,revision}=event
  requireMatch(event.kind==='lead.review'&&sourceId===lead.leadId&&revision===lead.version&&
    Number.isSafeInteger(revision)&&revision>0&&[writerId,campaignId,eventId,sourceId].every(canonicalId)&&
    new Set([campaignId,eventId,sourceId]).size===3)
  return {kind:'draft',owner_id:writerId,request_id:eventId,source_id:campaignId,revision}
}

// No text, assessment, contact details or archive JSON leave this query.
// The caller separately verifies the current CRM consent and medium permit.
export async function readCreativeReceipt(db:Parameters<typeof readCrmFields>[0],target:CrmTarget,
  event:LeadEvent,scope:Assignment){
  const {campaignId,campaignRevision,writerId,reviewerId,directorId}=scope
  const job=creativeTicket(event,writerId,campaignId)
  const {dealId,requestId,lead}=target
  requireMatch(typeof window==='undefined'&&stableRecord(event.lead)===stableRecord(lead)&&
    [dealId,requestId,lead.clientId,lead.contactId,reviewerId,directorId].every(canonicalId)&&
    Number.isSafeInteger(campaignRevision)&&campaignRevision>0&&
    new Set([writerId,reviewerId,directorId]).size===3&&
    new Set([campaignId,job.request_id,requestId,lead.leadId,dealId]).size===5)
  type Row=DraftLease&{id:string;matched:boolean}
  let rows:Row[]
  try{
    const result=await db.query<Row>(`
      select j.id::text as id,j.kind,j.owner_id,j.request_id,j.source_id,j.revision::integer as revision,
             j.status,j.attempts,j.lease_until::text,j.result_id,
             (j.sales_archive is null
              and (j.creative_archive->>'campaignId')=j.source_id::text
              and (j.creative_archive->>'campaignRevision')=$6::integer::text
              and (j.creative_archive->>'dealId')=d.id::text
              and (j.creative_archive->>'intakeId')=o.request_id::text
              and (j.creative_archive->>'leadId')=l.id::text
              and (j.creative_archive->>'clientId')=l.client_id::text
              and (j.creative_archive->>'contactId')=d.contact_id::text
              and (j.creative_archive->>'requestId')=j.request_id::text
              and (j.creative_archive->>'revision')=j.revision::text
              and (j.creative_archive->>'writerId')=j.owner_id::text
              and (j.creative_archive->>'reviewerId')=$7::uuid::text
              and (j.creative_archive->>'directorId')=$8::uuid::text
              and (j.creative_archive->>'attempt')=j.attempts::text) as matched
      ${assignedProjectFrom}
      join bao_jobs.work j on j.kind='draft' and j.owner_id=p.id
        and (j.request_id=$3 or (j.source_id=$4 and j.revision=$5))
      where l.version=$5 and l.id=$9 and l.client_id=$10 and d.contact_id=$11 and o.request_id=$12
      limit 2`,[dealId,writerId,job.request_id,campaignId,job.revision,campaignRevision,
        reviewerId,directorId,lead.leadId,lead.clientId,lead.contactId,requestId])
    rows=result.rows
  }catch{throw new CrmReadError('unavailable')}
  const row=rows[0]
  requireMatch(rows.length===1&&row?.matched===true&&typeof row.id==='string'&&/^[1-9]\d*$/.test(row.id))
  checkDraft(row,job,1)
  return {id:row.id,job,attempts:row.attempts}
}
