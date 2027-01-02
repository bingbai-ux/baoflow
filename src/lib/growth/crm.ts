import type { GrowthDecision, JobRequest, LeadReader, LeadRef, StaffScope } from '../contracts/work'
import { requireTool } from './engine'
import { canonicalId, type Opportunity } from './lead'

// The server supplies the authenticated connection, scope and expected versions.
// This read does not enqueue a job or grant permission to contact anyone.
type Reader = {query<T>(sql:string,values:(string|number)[]):Promise<{rows:T[]}>}
export type CrmTarget = Readonly<{lead:LeadRef;requestId:string;dealId:string;evidenceVersion:number}>
// Shared by the inbound account check and the optional #11 draft lookup.
// $1 is the selected deal, $2 the current sales owner. Only newly created
// projects carry both initial events. Later links have a separate path.
export const assignedProjectFrom=`
    from public.deals d
    join public.profiles p on p.id=d.sales_user_id and p.id=auth.uid() and p.role='sales'
      and d.id=$1 and p.id=$2 and d.archived_at is null
    join public.sales_lead_deals ld on ld.deal_id=d.id
    join public.sales_leads l on l.id=ld.lead_id and l.owner_id=p.id and l.client_id=d.client_id
    join public.sales_lead_events o on o.lead_id=l.id and o.version=1 and o.action='open'
      and o.actor_id=l.created_by and o.created_at=l.created_at
    join public.sales_lead_events b on b.lead_id=l.id and b.action='project' and b.deal_id=d.id
      and b.actor_id=ld.linked_by and b.created_at=ld.linked_at and b.version<=l.version`

type Row = {
  intakeOn:string;intakeOwner:string;owner:string;permission:GrowthDecision
  evidenceVersion:number;recordedAt:string|null
  agreed:boolean;agreementId:string|null;seq:number|null;wonOn:string|null
}

export class CrmReadError extends Error {
  constructor(readonly reason:'permission'|'mismatch'|'unavailable'|'chronology'){
    super(reason==='unavailable'?'顧客台帳を取得できません。再確認まで保留です':
      reason==='chronology'?'原稿・審査・引渡しの時刻が不明または順序が逆です。再審査まで保留です':
        '担当・受付・案件・利用条件を確認できません')
  }
}

async function obtain<T>(read:()=>Promise<T>){
  try{return await read()}catch{throw new CrmReadError('unavailable')}
}

export async function readCrmFields(db:Reader, actor:StaffScope, target:CrmTarget) {
  requireTool('sales','read-lead')
  const {lead:{leadId,clientId,contactId,version},requestId,dealId,evidenceVersion}=target
  const {actorId,role}=actor
  if(![actorId,leadId,clientId,contactId,requestId,dealId].every(canonicalId) ||
      !Number.isSafeInteger(evidenceVersion) || evidenceVersion<0 ||
      !Number.isSafeInteger(version) || version<1 || !['sales','admin'].includes(role))
    throw Error('担当・受付・案件の指定を確認してください')

  const source:Pick<JobRequest,'owner_id'|'source_id'|'revision'>={
    owner_id:actorId,source_id:leadId,revision:version,
  }
  // #9 project records the binding and its event with the same transaction timestamp.
  // A later link to an existing deal has different chronology and is outside this exercise.
  const {rows}=await obtain(()=>db.query<Row>(`
    select (e.created_at at time zone 'Asia/Tokyo')::date::text as "intakeOn",
           e.owner_id as "intakeOwner", q.owner_id as owner,
           phase1_lead_growth(q.id,q.client_id,d.contact_id) as permission,
           (ev.data->>'revision')::integer as "evidenceVersion",ev.data#>>'{history,0,at}' as "recordedAt",
           c.agreed,a.id as "agreementId",a.seq,(a.agreed_at at time zone 'Asia/Tokyo')::date::text as "wonOn"
      from sales_lead_queue q
      join profiles p on p.id=q.owner_id and p.id=auth.uid() and p.id=$1 and p.role::text=$2
      join sales_lead_events e on e.lead_id=q.id and e.version=1 and e.action='open' and e.request_id=$3
      join sales_lead_cases c on c.lead_id=q.id and c.deal_id=$4
      join sales_lead_events b on b.lead_id=q.id and b.deal_id=c.deal_id and b.action='project'
        and b.version>e.version and b.version<=q.version and b.created_at=c.linked_at
      join deals d on d.id=c.deal_id and d.client_id=q.client_id and d.contact_id=$5
        and (p.role='admin' or d.sales_user_id=q.owner_id)
      cross join lateral phase1_lead_evidence(q.id,q.client_id,null,null) ev(data)
      left join order_agreements a on a.deal_id=d.id and a.status='agreed'
     where q.id=$6 and q.client_id=$7 and q.version=$8 and q.phase in ('deal','quote','contract','repeat')
       and (ev.data->>'leadVersion')::integer=$8 and (ev.data->>'revision')::integer=$9
       and ($9=0 or ((ev.data#>>'{history,0,revision}')::integer=$9
         and (ev.data#>>'{history,0,at}')::timestamptz between e.created_at and statement_timestamp()))
       and not (c.archived or c.mismatched or c.missing_evidence)
       and isfinite(e.created_at) and isfinite(d.created_at) and isfinite(c.linked_at)
       and d.created_at between e.created_at and c.linked_at and c.linked_at<=statement_timestamp()
       and ((not c.agreed and a.id is null)
         or (c.agreed and isfinite(a.agreed_at)
             and a.agreed_at between c.linked_at and statement_timestamp()))`,
    [source.owner_id,role,requestId,dealId,contactId,source.source_id,clientId,source.revision,evidenceVersion]))
  const row=rows[0]
  if(rows.length!==1 || row.owner!==actorId || row.evidenceVersion!==evidenceVersion)
    throw new CrmReadError('mismatch')
  if(row.permission==='unknown' || row.permission==='stopped')throw new CrmReadError('permission')
  if(row.permission!=='allowed' || evidenceVersion===0 || !row.recordedAt || !Number.isFinite(Date.parse(row.recordedAt)))
    throw new CrmReadError('unavailable')
  if(row.agreed && (!row.agreementId || !row.wonOn || !row.seq || !Number.isSafeInteger(row.seq) || row.seq<1))
    throw Error('合意の番号・版・日付を確認できません')

  // Current permission does not establish what was known when the lead arrived.
  return {
    source:{requestId,leadId,version,clientId,contactId,dealId,intakeOwner:row.intakeOwner,
      owner:row.owner,permission:row.permission,evidenceVersion:row.evidenceVersion,recordedAt:row.recordedAt,
      agreementId:row.agreementId,seq:row.seq},
    intake:{intakeOn:row.intakeOn,allowed:'unknown',validThrough:null},
    observation:{
      result:row.agreed && row.wonOn ? {wonOn:row.wonOn,bookedJpy:null,costJpy:null} : 'missing',
      expenses:null,humanSeconds:null,
    },
    missing:['evaluationIds','intakePermission','validThrough','ratings',
      ...(row.agreed ? [] : ['contactOutcome']),'bookedJpy','costJpy','expenses','humanSeconds'],
    status:'hold',
  } as const
}

// Use only on the server. The assigned salesperson's authenticated connection is
// separate from the acting user's permission check. The reviewer gets no CRM fields.
export function crmDraftReader(
  session:Readonly<{actor:StaffScope;db:Reader}>,
  target:CrmTarget,
  assignment:Pick<Opportunity,'ownerId'|'reviewerId'|'ref'|'evidenceVersion'>,
  caller:LeadReader,
):LeadReader & {readonly crmTarget:CrmTarget} {
  const {db,actor:{actorId,role}}=session
  const {ownerId,reviewerId}=assignment
  const pinned=structuredClone(target)
  Object.freeze(pinned.lead)
  Object.freeze(pinned)
  const sameLead=(r:LeadRef)=>r.leadId===pinned.lead.leadId && r.clientId===pinned.lead.clientId &&
    r.contactId===pinned.lead.contactId && r.version===pinned.lead.version
  if(role!=='sales' || ownerId!==actorId || !canonicalId(reviewerId) || ownerId===reviewerId ||
      !sameLead(assignment.ref) || assignment.evidenceVersion!==pinned.evidenceVersion)
    throw new CrmReadError('mismatch')

  return {
    crmTarget:pinned,
    async growth(scope,ref){
      const assigned=scope.role==='sales' && scope.actorId===ownerId
      const reviewing=scope.role==='admin' && scope.actorId===reviewerId
      if((!assigned && !reviewing) || !sameLead(ref))throw new CrmReadError('mismatch')
      const decision=await obtain(()=>caller.growth({...scope},{...ref}))
      if(decision==='stopped' || decision==='unknown')return decision
      if(decision!=='allowed')throw new CrmReadError('unavailable')
      return (await readCrmFields(db,{actorId,role},pinned)).source.permission
    },
  }
}
