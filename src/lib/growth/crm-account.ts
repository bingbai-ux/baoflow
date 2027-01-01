import type { StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import { assignedProjectFrom, CrmReadError, readCrmFields, type CrmTarget } from './crm'
import { requireTool } from './engine'
import { canonicalId } from './lead'

type Reader=Parameters<typeof readCrmFields>[0]
type Amount={sen:number|null;permission:string}

// No draft or #11 job is necessary. Derive the initial receipt and versions
// from the selected project, then use the same checked target on both reads.
async function project(db:Reader,actorId:string,dealId:string):Promise<CrmTarget>{
  if(!canonicalId(actorId)||!canonicalId(dealId))throw new CrmReadError('mismatch')
  let result
  try{
    result=await db.query<Omit<CrmTarget,'dealId'>>(`
      select jsonb_build_object('leadId',l.id,'clientId',l.client_id,'contactId',d.contact_id,
               'version',l.version) as lead, o.request_id as "requestId",
             (public.phase1_lead_evidence(l.id,l.client_id,1,null)->>'revision')::integer as "evidenceVersion"
      ${assignedProjectFrom} limit 2`,[dealId,actorId])
  }catch{throw new CrmReadError('unavailable')}
  if(result.rows.length!==1||!canonicalId(result.rows[0]?.lead?.contactId))throw new CrmReadError('mismatch')
  return {...result.rows[0],dealId}
}

// #9's potential_sen belongs to the enquiry, even when it has several deals.
// Compare the two names in PostgreSQL. Neither a name nor a contact leaves it.
const account=`
  select l.potential_sen::double precision as sen,
         public.phase1_lead_growth(l.id,l.client_id,d.contact_id) as permission
    from public.sales_leads l
    join public.profiles p on p.id=auth.uid() and p.id=l.owner_id and p.role='sales'
    join public.clients c on c.id=l.client_id
    join public.sales_lead_cases s on s.lead_id=l.id and s.deal_id=$4
    join public.deals d on d.id=s.deal_id and d.client_id=c.id and d.sales_user_id=p.id
   where p.id=$1 and l.id=$2 and l.client_id=$3 and d.contact_id=$5 and l.version=$6
     and not (s.archived or s.mismatched or s.missing_evidence)
     and public.sales_lead_key_v1(l.company_name)<>''
     and public.sales_lead_key_v1(l.company_name)=public.sales_lead_key_v1(c.company_name)
     and (public.phase1_lead_evidence(l.id,c.id,1,null)->>'revision')::integer=$7
     and current_setting('transaction_isolation')='read committed'`

// Server-side, for the current sales owner and a pinned #9 project only.
// This is a missing-evidence check. It neither supplies companyBrief inputs
// nor converts the declared amount into product demand, a score or actual sales.
export async function readCrmAccount(db:Reader,actor:StaffScope,target:CrmTarget|string){
  if(typeof window!=='undefined'||actor.role!=='sales')throw new CrmReadError('mismatch')
  requireTool('sales','read-lead')
  const scope={...actor}
  const pinned=typeof target==='string'?await project(db,scope.actorId,target):structuredClone(target)
  async function read(){
    const {source}=await readCrmFields(db,scope,pinned)
    const {owner,leadId,clientId,dealId,contactId,version,evidenceVersion}=source
    let result
    try{
      result=await db.query<Amount>(account,[owner,leadId,clientId,dealId,contactId,version,evidenceVersion])
    }catch{throw new CrmReadError('unavailable')}
    const row=result.rows[0]
    if(result.rows.length!==1||!row)throw new CrmReadError('mismatch')
    if(row.permission!=='allowed')throw new CrmReadError('permission')
    const {sen}=row
    if(sen!==null&&(!Number.isSafeInteger(sen)||sen<0||sen%100!==0))
      throw new CrmReadError('unavailable')
    return {source,declaredAnnualJpy:sen===null?null:sen/100}
  }
  const first=await read()
  if(stableRecord(first)!==stableRecord(await read()))throw new CrmReadError('mismatch')
  const {declaredAnnualJpy,source:{version,evidenceVersion}}=first
  return {
    status:'hold',companyNameMatched:true,leadVersion:version,evidenceVersion,
    declaredAnnualJpy,annualUnits:null,annualSpendJpy:null,potentialJpy:null,
    missing:['corporationNumber','signal','annual','reference','annualSpendJpy',
      ...(declaredAnnualJpy===null?['declaredAnnualJpy']:[])],
    canContact:false,canOrder:false,
  } as const
}
