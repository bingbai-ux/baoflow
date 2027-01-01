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
// The issuer supplies the complete annual total on its own documented
// basis. The separate clearance names that exact edition and authorizes
// the company match. Neither reader receives an amount or a chosen period.
type PurchaseEdition=Readonly<{
  kind:'annual-purchases';id:string;revision:number;issuerId:string;basisRevision:string
  clientId:string;corporationNumber:string;period:{from:string;through:string}
  currency:'JPY';tax:'included'|'excluded'
}>
type PurchaseClearance=Readonly<{
  id:string;revision:number;checkedOn:string;access:'permitted';purpose:'internal-sales'
  matching:'allowed';stopped:boolean;edition:PurchaseEdition
}>
type Purchases=Readonly<{edition:PurchaseEdition;updatedOn:string;complete:true;annualSpendJpy:number}>
export type AnnualSpendReader=Readonly<{
  clearance(scope:Scope):Promise<Source<PurchaseClearance>|null>
  statement(scope:Scope):Promise<Source<Purchases>|null>
}>

// Resolve the original scope from each record, not by echoing the query.
// Return null for no evidence. Invalidate any change to a record, clearance
// or scope (including withdrawal and reinstatement). Never cache past a login.
export interface CompanyEvidenceReader{
  ownerDb(ownerId:string):Promise<Db|null>
  declaration(scope:Scope):Promise<Source<Declaration>|null>
  company(scope:Scope):Promise<Source<Company>|null>
  annualSpend?:AnnualSpendReader|null
}

function check(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('mismatch')
}

function provenance(row:Declaration|CompanyDocuments['cleared'][number]){
  const {access,revision,updatedOn,checkedOn,purpose}=row
  return {source:access,revision,updatedOn,checkedOn,purpose}
}

function observeSource(scope:Scope,guards:(()=>void)[]){
  return function observe<T>(row:Source<T>|null){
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
}

// The issuer chooses the start of the annual period. Never annualize one
// invoice, convert currencies or supply a tax treatment when it is absent.
async function purchases(reader:CompanyEvidenceReader,scope:Scope,company:Company|null,
  self:Declaration|null,today:string,companyGuards:readonly (()=>void)[]){
  const held=()=>({annualSpendJpy:null,annualSpend:{status:'hold'}} as const)
  try{
    const source=reader.annualSpend
    if(source===undefined)return ()=>({annualSpendJpy:null} as const)
    check(source&&company&&company.identity.state==='matched')
    const {clearance,statement}=source
    const guards=[...companyGuards,()=>check(reader.annualSpend===source&&source.clearance===clearance&&source.statement===statement)]
    const observe=observeSource(scope,guards)
    for(const current of guards)current()
    const permission=observe(await clearance.call(source,structuredClone(scope)))
    check(permission&&permission.access==='permitted'&&permission.purpose==='internal-sales'&&
      permission.matching==='allowed'&&permission.stopped===false&&validCompanyDay(permission.checkedOn,today))
    const {edition}=permission
    const {period:{from,through},currency,tax}=edition
    const known=[self?.id,...company.documents.cleared.flatMap(row=>[row.id,row.clearanceId])]
    check(edition.kind==='annual-purchases'&&edition.clientId===scope.target.lead.clientId&&
      edition.corporationNumber===company.identity.registered.corporationNumber&&
      [edition.id,permission.id,edition.issuerId].every(canonicalId)&&permission.id!==edition.id&&
      !known.includes(edition.id)&&!known.includes(permission.id)&&
      [edition.revision,permission.revision].every(n=>Number.isSafeInteger(n)&&n>0)&&
      typeof edition.basisRevision==='string'&&edition.basisRevision.trim()&&
      currency==='JPY'&&(tax==='included'||tax==='excluded')&&
      validCompanyDay(from,through)&&validCompanyDay(through,permission.checkedOn))
    const next=new Date(from)
    next.setUTCFullYear(next.getUTCFullYear()+1)
    check(Date.parse(through)+86400000===next.getTime())
    for(const current of guards)current()
    const actual=observe(await statement.call(source,structuredClone(scope)))
    check(actual&&actual.complete===true&&stableRecord(actual.edition)===stableRecord(edition)&&
      validCompanyDay(actual.updatedOn,permission.checkedOn)&&through<=actual.updatedOn&&
      Number.isSafeInteger(actual.annualSpendJpy)&&actual.annualSpendJpy>=0)
    return ()=>{
      try{
        for(const current of guards)current()
        return {annualSpendJpy:actual.annualSpendJpy,annualSpend:{status:'checked',period:{from,through},
          currency,tax,revision:edition.revision,updatedOn:actual.updatedOn,checkedOn:permission.checkedOn}} as const
      }catch{return held()}
    }
  }catch{return held}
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
  const observe=observeSource(scope,guards)
  const self=observe(await reader.declaration(structuredClone(scope)))
  if(self)check(self.access==='self'&&self.purpose==='internal-sales'&&self.stopped===false&&
    canonicalId(self.id)&&Number.isSafeInteger(self.revision)&&self.revision>0&&
    validCompanyDay(self.updatedOn,profile.recordedOn)&&validCompanyDay(self.updatedOn,self.checkedOn)&&
    validCompanyDay(self.checkedOn,today)&&declared!==null&&self.annualJpy===declared)
  const company=observe(await reader.company(structuredClone(scope)))
  const facts=company&&verifyCompany({ref:target.lead,identity:company.identity,
    signal:company.signal},company.product,company.documents,at,'record')
  const spend=await purchases(reader,scope,company,self,today,guards)
  const result={
    declaration:self?{...provenance(self),annualJpy:self.annualJpy,recordedOn:profile.recordedOn}:null,
    company:facts?{signal:{...provenance(facts.signal),trigger:facts.signal.trigger},
      annual:facts.annual?{...provenance(facts.annual),units:facts.annual.units}:null,
      // The reference is a single documented lot. Neither this amount nor
      // the annual projection is a sale, a price grant or a purchase record.
      reference:facts.reference?{...provenance(facts.reference),unit:facts.reference.unit,
        units:facts.reference.units,netJpy:facts.reference.netJpy}:null,potentialJpy:facts.potentialJpy}:null,
    canContact:false,canOrder:false,
  } as const
  return ()=>{
    for(const current of guards)current()
    return {...result,...spend()}
  }
}
