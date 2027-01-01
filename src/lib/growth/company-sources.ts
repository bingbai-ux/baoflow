// Private G02 records only. Neither the account name nor source records
// are sent to a model or included in the sales operator's response.
import type { Product } from '../contracts/catalog'
import { dateInJapan } from '../leads/lead'
import { validCompanyDay, verifyCompany, type CompanyDocuments } from './account'
import { stableRecord } from './archive'
import { databaseTime } from './clock'
import { CrmReadError, type CrmTarget, type readCrmFields } from './crm'
import { requireActive } from './job-store'
import { canonicalId, type Opportunity } from './lead'

type Db=Parameters<typeof readCrmFields>[0]
type Profile={requestId:string;version:number;recordedOn:string}
type Scope=Readonly<{ownerId:string;target:CrmTarget;profile:Profile}>
type Source<T>=Readonly<{scope:Scope;invalidated:AbortSignal;data:T}>
type Declaration=Readonly<{
  access:'self';id:string;revision:number;checkedOn:string;updatedOn:string
  purpose:'internal-sales';stopped:boolean;annualJpy:number
}>
type Company=Readonly<{
  identity:Opportunity['identity'];signal:Opportunity['signal'];product:Pick<Product,'sku'|'specRevision'|'unit'>
  documents:CompanyDocuments
}>

// Resolve the original scope from each record, not by echoing the query.
// Return null for no evidence. Invalidate any change to a record, clearance
// or scope (including withdrawal and reinstatement). Never cache past a login.
export interface CompanyEvidenceReader{
  ownerDb(ownerId:string):Promise<Db|null>
  declaration(scope:Scope):Promise<Source<Declaration>|null>
  company(scope:Scope):Promise<Source<Company>|null>
}

function check(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}

function provenance(row:Declaration|CompanyDocuments['cleared'][number]){
  const {access,revision,updatedOn,checkedOn,purpose}=row
  return {source:access,revision,updatedOn,checkedOn,purpose}
}

export async function companySources(db:Db,reader:CompanyEvidenceReader,ownerId:string,
  target:CrmTarget,declared:number|null){
  // #9's private event payload is not readable by staff. Only open/profile
  // replace potential_sen. A later follow event isn't a declaration date.
  const {rows}=await db.query<Profile>(`
    select e.request_id as "requestId",e.version,
           case when isfinite(e.created_at) and e.created_at<=statement_timestamp()
             then (e.created_at at time zone 'Asia/Tokyo')::date::text end as "recordedOn"
      from public.sales_lead_events e join public.sales_leads l on e.lead_id=l.id
     where l.owner_id=auth.uid() and l.owner_id=$1 and l.id=$2 and l.version=$3
       and e.action in ('open','profile') and e.version<=l.version
     order by e.version desc limit 1`,[ownerId,target.lead.leadId,target.lead.version])
  const profile=rows[0],at=await databaseTime(db),today=dateInJapan(new Date(at))
  check(rows.length===1&&canonicalId(profile.requestId)&&validCompanyDay(profile.recordedOn,today)&&
    Number.isSafeInteger(profile.version)&&profile.version>0&&profile.version<=target.lead.version)
  const scope={ownerId,target,profile}
  const guards:(()=>void)[]=[]
  function observe<T>(row:Source<T>|null){
    if(row===null)return null
    const {invalidated}=row,stamp=stableRecord(row)
    check(row.data&&stableRecord(row.scope)===stableRecord(scope))
    const current=()=>{
      requireActive(invalidated)
      check(row.invalidated===invalidated&&stableRecord(row)===stamp)
    }
    current()
    guards.push(current)
    return row.data
  }
  const self=observe(await reader.declaration(structuredClone(scope)))
  if(self)check(self.access==='self'&&self.purpose==='internal-sales'&&self.stopped===false&&
    canonicalId(self.id)&&Number.isSafeInteger(self.revision)&&self.revision>0&&
    validCompanyDay(self.updatedOn,profile.recordedOn)&&validCompanyDay(self.updatedOn,self.checkedOn)&&
    validCompanyDay(self.checkedOn,today)&&declared!==null&&self.annualJpy===declared)
  const company=observe(await reader.company(structuredClone(scope)))
  const facts=company&&verifyCompany({ref:target.lead,identity:company.identity,
    signal:company.signal},company.product,company.documents,at,'record')
  const result={
    declaration:self?{...provenance(self),annualJpy:self.annualJpy,recordedOn:profile.recordedOn}:null,
    company:facts?{signal:{...provenance(facts.signal),trigger:facts.signal.trigger},
      annual:facts.annual?{...provenance(facts.annual),units:facts.annual.units}:null,
      // The reference is a single documented lot. Neither this amount nor
      // the annual projection is a sale, a price grant or a purchase record.
      reference:facts.reference?{...provenance(facts.reference),unit:facts.reference.unit,
        units:facts.reference.units,netJpy:facts.reference.netJpy}:null,potentialJpy:facts.potentialJpy}:null,
    annualSpendJpy:null,canContact:false,canOrder:false,
  } as const
  return ()=>{
    for(const current of guards)current()
    return result
  }
}
