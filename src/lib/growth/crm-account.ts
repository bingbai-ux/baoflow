import type { StaffScope } from '../contracts/work'
import { staffForLeads } from '../leads/repository'
import { companySources, type CompanyEvidenceReader } from './company-sources'
import { stableRecord } from './archive'
import { assignedProjectFrom, CrmReadError, readCrmFields, type CrmTarget } from './crm'
import { requireTool } from './engine'
import { canonicalId } from './lead'

type Reader=Parameters<typeof readCrmFields>[0]
const brands=['unspecified','projectOnly','evidenceOnly','matched','different'] as const
type Amount={sen:number|null;permission:string;brand:typeof brands[number];site:boolean;marker:string}

// No draft or #11 job is necessary. Derive the initial receipt and versions
// from the selected project, then use the same checked target on both reads.
export async function assignedCrmTarget(db:Reader,actorId:string,dealId:string):Promise<CrmTarget>{
  if(typeof window!=='undefined'||!canonicalId(actorId)||!canonicalId(dealId))throw new CrmReadError('mismatch')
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
// The latest #9 permission checks the contact and tag, and verifies that
// any evidence brand or address belongs to this client. Check the project's
// own brand separately. No directory, address, contact or history leaves SQL.
const account=`
  select l.potential_sen::double precision as sen,
         ev.data->>'decision' as permission,
         case when d.brand_id is null and x.brand is null then 'unspecified'
              when d.brand_id is null then 'evidenceOnly'
              when x.brand is null then 'projectOnly'
              when d.brand_id::text=x.brand then 'matched' else 'different' end as brand,
         x.site is not null as site,
         encode(sha256(convert_to(jsonb_build_array(pb.item,eb.item,es.item)::text,'UTF8')),'hex') as marker
    from public.sales_leads l
    join public.profiles p on p.id=auth.uid() and p.id=l.owner_id and p.role='sales'
    join public.clients c on c.id=l.client_id
    join public.sales_lead_cases s on s.lead_id=l.id and s.deal_id=$4
    join public.deals d on d.id=s.deal_id and d.client_id=c.id and d.sales_user_id=p.id
    cross join lateral public.phase1_lead_evidence(l.id,c.id,null,null) ev(data)
    cross join lateral (select lower(ev.data#>>'{history,0,data,brand_id}') as brand,
                               lower(ev.data#>>'{history,0,data,address_id}') as site) x
    left join lateral jsonb_array_elements(ev.data->'brands') pb(item) on pb.item->>'id'=d.brand_id::text
    left join lateral jsonb_array_elements(ev.data->'brands') eb(item) on eb.item->>'id'=x.brand
    left join lateral jsonb_array_elements(ev.data->'addresses') es(item) on es.item->>'id'=x.site
   where p.id=$1 and l.id=$2 and l.client_id=$3 and d.contact_id=$5 and l.version=$6
     and not (s.archived or s.mismatched or s.missing_evidence)
     and public.sales_lead_key_v1(l.company_name)<>''
     and public.sales_lead_key_v1(l.company_name)=public.sales_lead_key_v1(c.company_name)
     and (ev.data->>'leadVersion')::integer=$6
     and (ev.data->>'revision')::integer=$7 and (ev.data#>>'{history,0,revision}')::integer=$7
     and ev.data#>>'{history,0,data,contact_id}'=d.contact_id::text
     and (d.brand_id is null or pb.item is not null)
     and (x.brand is null or eb.item is not null) and (x.site is null or es.item is not null)
     and current_setting('transaction_isolation')='read committed'`

// Server-side, for the current sales owner and a pinned #9 project only.
// This is a missing-evidence check. It neither supplies companyBrief inputs
// nor converts the declared amount into product demand, a score or actual sales.
async function inspect(db:Reader,actor:StaffScope,target:CrmTarget|string,refresh?:()=>Promise<Reader>,
  observe?:(target:CrmTarget,amount:number|null)=>Promise<void>){
  if(typeof window!=='undefined'||actor.role!=='sales')throw new CrmReadError('mismatch')
  requireTool('sales','read-lead')
  const scope={...actor}
  const pinned=typeof target==='string'?await assignedCrmTarget(db,scope.actorId,target):structuredClone(target)
  async function read(connection:Reader){
    const {source}=await readCrmFields(connection,scope,pinned)
    const {owner,leadId,clientId,dealId,contactId,version,evidenceVersion}=source
    let result
    try{
      result=await connection.query<Amount>(account,[owner,leadId,clientId,dealId,contactId,version,evidenceVersion])
    }catch{throw new CrmReadError('unavailable')}
    const row=result.rows[0]
    if(result.rows.length!==1||!row)throw new CrmReadError('mismatch')
    if(row.permission!=='allowed')throw new CrmReadError('permission')
    const {sen,brand,site,marker}=row
    if(!brands.includes(brand)||typeof site!=='boolean'||!/^[a-f0-9]{64}$/.test(marker))
      throw new CrmReadError('unavailable')
    if(sen!==null&&(!Number.isSafeInteger(sen)||sen<0||sen%100!==0))
      throw new CrmReadError('unavailable')
    return {source,brand,site,marker,declaredAnnualJpy:sen===null?null:sen/100}
  }
  const first=await read(db)
  if(observe){
    if(first.brand==='different')throw new CrmReadError('mismatch')
    await observe(structuredClone(pinned),first.declaredAnnualJpy)
  }
  // The case inbox reauthenticates between the existing two checks. The
  // refreshed connection must still own the original enquiry and revision.
  const latest=await read(refresh?await refresh():db)
  if(stableRecord(first)!==stableRecord(latest)||actor.actorId!==scope.actorId||actor.role!==scope.role)
    throw new CrmReadError('mismatch')
  return first
}

function summary(first:Awaited<ReturnType<typeof inspect>>){
  const {declaredAnnualJpy,source:{version,evidenceVersion}}=first
  return {
    status:'hold',companyNameMatched:true,leadVersion:version,evidenceVersion,
    declaredAnnualJpy,annualUnits:null,annualSpendJpy:null,potentialJpy:null,
    missing:['corporationNumber','signal','annual','reference','annualSpendJpy',
      ...(declaredAnnualJpy===null?['declaredAnnualJpy']:[])],
    canContact:false,canOrder:false,
  } as const
}

export async function readCrmAccount(db:Reader,actor:StaffScope,target:CrmTarget|string){
  const checked=await inspect(db,actor,target)
  if(checked.brand==='different')throw new CrmReadError('mismatch')
  return summary(checked)
}

// The server supplies the sales session. A registered site in evidence is
// not proof that the deal, shipment or annual amount belongs to that site.
export async function readCrmAccountTask(db:Reader,actor:StaffScope,dealId:string,refresh?:()=>Promise<Reader>){
  if(!canonicalId(dealId))throw new CrmReadError('mismatch')
  const checked=await inspect(db,actor,dealId,refresh)
  const {brand,site,source,declaredAnnualJpy}=checked
  if(brand==='different')return {status:'hold',brand,canContact:false,canOrder:false,
    next:'案件と許諾記録のブランドを照合する'} as const
  return {
    ...summary(checked),contact:'matched',brand,site:site?'evidenceOnly':'unspecified',
    ownerChanged:canonicalId(source.intakeOwner)?source.owner!==source.intakeOwner:null,
    next:brand==='evidenceOnly'?'許諾に記録したブランドが今回の案件に当てはまるか確認する':
      declaredAnnualJpy===null?'年間購買見込みの申告があるか確認する':'法人番号を確認する',
  } as const
}

// Same two authenticated CRM checks as accountTask; only the deal is input.
// The enquiry amount alone cannot identify a declaration by the customer.
export function createCompanyAccountTask(reader:CompanyEvidenceReader|null,identify=staffForLeads){
  const hold={status:'hold',canContact:false,canOrder:false,next:'担当と利用許可を確認する'} as const
  return async(dealId:string)=>{
    if(typeof window!=='undefined'||!reader||!canonicalId(dealId))return hold
    try{
      const ownerId=(await identify())?.actor
      if(!ownerId||!canonicalId(ownerId))return hold
      const db=await reader.ownerDb(ownerId)
      if(!db)return hold
      let finish:Awaited<ReturnType<typeof companySources>>|undefined
      const checked=await inspect(db,{actorId:ownerId,role:'sales'},dealId,async()=>{
        if((await identify())?.actor!==ownerId)throw new CrmReadError('mismatch')
        const current=await reader.ownerDb(ownerId)
        if(!current)throw new CrmReadError('unavailable')
        return current
      },async(target,amount)=>{finish=await companySources(db,reader,ownerId,target,amount)})
      if(!finish)return hold
      const facts=finish()
      const next=checked.brand==='evidenceOnly'?'許諾に記録したブランドが今回の案件に当てはまるか確認する':
        !facts.declaration?'本人の申告記録を確認する':!facts.company?'企業資料の利用根拠を確認する':
        facts.company.potentialJpy===null?'年間必要数と参考総額を確認する':null
      return {...facts,status:'checked',next} as const
    }catch{return hold}
  }
}
