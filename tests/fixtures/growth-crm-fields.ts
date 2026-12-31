// GROWTH-003: one partial, read-only projection. Never load the ranking or its observations.
import type { PGlite } from '@electric-sql/pglite'
import type { Lead, Observation } from '../growth-priority'
import type { GrowthDecision, LeadRef, StaffScope } from '../../src/lib/contracts/work'
import type { Ledger, Reconcile } from '../../src/lib/operations/records'
import { canonicalId } from '../../src/lib/growth/lead'

type Target = Readonly<{lead:LeadRef;requestId:string;dealId:string}>
type Row = {
  intakeOn:string;intakeOwner:string;owner:string;permission:GrowthDecision
  agreed:boolean;agreementId:string|null;seq:number|null;wonOn:string|null
}

export async function readCrmFields(db:Pick<PGlite,'query'>, actor:StaffScope, target:Target) {
  const {lead:{leadId,clientId,contactId,version},requestId,dealId}=target
  const {actorId,role}=actor
  if(![actorId,leadId,clientId,contactId,requestId,dealId].every(canonicalId) ||
      !Number.isSafeInteger(version) || version<1 || !['sales','admin'].includes(role))
    throw Error('担当・受付・案件の指定を確認してください')

  // #9 project records the binding and its event with the same transaction timestamp.
  // A later link to an existing deal has different chronology and is outside this exercise.
  const {rows}=await db.query<Row>(`
    select (e.created_at at time zone 'Asia/Tokyo')::date::text as "intakeOn",
           e.owner_id as "intakeOwner", q.owner_id as owner,
           phase1_lead_growth(q.id,q.client_id,d.contact_id) as permission,
           c.agreed,a.id as "agreementId",a.seq,(a.agreed_at at time zone 'Asia/Tokyo')::date::text as "wonOn"
      from sales_lead_queue q
      join profiles p on p.id=q.owner_id and p.id=auth.uid() and p.id=$1 and p.role::text=$2
      join sales_lead_events e on e.lead_id=q.id and e.version=1 and e.action='open' and e.request_id=$3
      join sales_lead_cases c on c.lead_id=q.id and c.deal_id=$4
      join sales_lead_events b on b.lead_id=q.id and b.deal_id=c.deal_id and b.action='project'
        and b.version>e.version and b.version<=q.version and b.created_at=c.linked_at
      join deals d on d.id=c.deal_id and d.client_id=q.client_id and d.contact_id=$5
      left join order_agreements a on a.deal_id=d.id and a.status='agreed'
     where q.id=$6 and q.client_id=$7 and q.version=$8 and q.phase in ('deal','quote','contract','repeat')
       and not (c.archived or c.mismatched or c.missing_evidence)
       and isfinite(e.created_at) and isfinite(d.created_at) and isfinite(c.linked_at)
       and d.created_at between e.created_at and c.linked_at and c.linked_at<=statement_timestamp()
       and ((not c.agreed and a.id is null)
         or (c.agreed and isfinite(a.agreed_at)
             and a.agreed_at between c.linked_at and statement_timestamp()))`,
    [actorId,role,requestId,dealId,contactId,leadId,clientId,version])
  if(rows.length!==1 || rows[0].permission!=='allowed')
    throw Error('担当・受付・案件・利用条件を確認できません')
  const row=rows[0]
  if(row.agreed && (!row.agreementId || !row.wonOn || !row.seq || !Number.isSafeInteger(row.seq) || row.seq<1))
    throw Error('合意の番号・版・日付を確認できません')

  // An actual UUID is not the synthetic evaluation key. Keep the two shapes incompatible.
  const intake={intakeOn:row.intakeOn,allowed:'unknown',validThrough:null} satisfies Pick<Lead,'intakeOn'|'allowed'|'validThrough'>
  const observation:Pick<Observation,'result'|'expenses'|'humanSeconds'>={
    result:row.agreed && row.wonOn ? {wonOn:row.wonOn,bookedJpy:null,costJpy:null} : 'missing',
    expenses:null,humanSeconds:null,
  }
  return {
    source:{requestId,leadId,version,clientId,contactId,dealId,intakeOwner:row.intakeOwner,
      owner:row.owner,permission:row.permission,agreementId:row.agreementId,seq:row.seq},
    intake,observation,
    missing:['evaluationIds','intakePermission','validThrough','ratings',
      ...(row.agreed ? [] : ['contactOutcome']),'bookedJpy','costJpy','expenses','humanSeconds'],
    status:'hold',
  } as const
}

type OperationTotals = Pick<Ledger,'revision'|'minutes'|'complete'|'legacy'|'readOnly'> & {
  costs:Pick<Reconcile,'complete'|'actual'|'additional'|'storage'>|null
}

function recordedYen(value:string|null) {
  return typeof value==='string' && /^(0|[1-9]\d{0,11})$/.test(value) ? Number(value) : null
}

// A separate, already-authorized operation_case read. The caller binds the actual
// deal ID to that response. Never infer permission or fetch an operating record here.
export function summarizeCaseOperations(
  expected:{dealId:string;revision:number},
  source:{dealId:string;ledger:OperationTotals}|null,
) {
  const hold={status:'hold',minutes:null,actualJpy:null,includedAdditionalJpy:null,includedStorageJpy:null,
    humanSeconds:null,expenses:null,costJpy:null} as const
  if(!source?.ledger || !canonicalId(expected.dealId) || expected.dealId!==source.dealId ||
      !Number.isSafeInteger(expected.revision) || expected.revision<1 || expected.revision!==source.ledger.revision)
    return hold

  // The RPC has already excluded replaced work. Its history can be paged.
  const {minutes,complete,costs,legacy,readOnly}=source.ledger
  if(readOnly!==false || minutes===null || !Number.isSafeInteger(minutes) || minutes<=0)return hold
  const work={...hold,minutes}
  if(legacy!==false || complete!==true || costs?.complete!=='yes')return work
  const actualJpy=recordedYen(costs.actual)
  const includedAdditionalJpy=recordedYen(costs.additional)
  const includedStorageJpy=recordedYen(costs.storage)
  if(actualJpy===null || includedAdditionalJpy===null || includedStorageJpy===null ||
     includedStorageJpy>includedAdditionalJpy || includedAdditionalJpy>actualJpy)return work
  return {...work,actualJpy,includedAdditionalJpy,includedStorageJpy}
}
