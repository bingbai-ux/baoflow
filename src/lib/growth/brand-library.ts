import { createHash } from 'node:crypto'
import { stableRecord } from './archive'
import { databaseTime } from './clock'
import { assignedProjectFrom, CrmReadError, readCrmFields } from './crm'
import { draftInput, renderPlan, withinRights } from './editorial'
import type { DraftAssignment } from './job-store'
import { canonicalId, requireConsent, type LeadEvent } from './lead'
import { SalesFlow, type SalesSource } from './sales'

type Scope=NonNullable<Parameters<SalesFlow['brandReview']>[2]>
type Licensed=Scope&Readonly<{reference:string;revision:number;approved:boolean;validUntil:string}>
type Library=Scope&Readonly<{
  revision:number;approved:boolean;forbidden:readonly string[]
  materials:readonly Licensed[]
  // Permission to look up a verdict, never to copy the example. Each
  // receipt is read with its own current assignment and archive.
  examples:readonly (Licensed&{event:LeadEvent;flow:SalesFlow})[]
  invalidated:AbortSignal
}>
// Server-only. Revision must advance and the signal must be retired on
// every edit, withdrawal or replacement, including changes to examples.
export type BrandReader=(actorId:string,assignment:DraftAssignment)=>Promise<Library|null>

const equal=(a:unknown,b:unknown)=>stableRecord(a)===stableRecord(b)
const digest=(value:unknown)=>createHash('sha256').update(stableRecord(value)).digest('hex')
const normalize=(text:string)=>text.normalize('NFKC').toLowerCase().replace(/[\s\p{Cf}]/gu,'')
function check(ok:unknown):asserts ok{
  if(!ok)throw new CrmReadError('permission')
}
const scope=({clientId,brandId,guide,use}:Scope)=>({clientId,brandId,guide,use})

// A company-wide reference requires an unbranded project AND unbranded
// contact evidence. A missing brand is not a wildcard for another brand.
export async function checkAssignedBrand(db:Parameters<typeof readCrmFields>[0],ownerId:string,
  target:DraftAssignment['target'],brandId:string|null){
  check(typeof window==='undefined'&&(brandId===null||canonicalId(brandId)))
  const {lead,dealId}=target
  const {rows}=await db.query(`select 1 ${assignedProjectFrom}
    cross join lateral public.phase1_lead_evidence(l.id,l.client_id,null,null) ev(data)
    where l.id=$3 and l.version=$4 and d.client_id=$5 and d.contact_id=$6
      and d.brand_id is not distinct from nullif($7::text,'unbranded')::uuid
      and (ev.data#>>'{history,0,data,brand_id}')::uuid is not distinct from nullif($7::text,'unbranded')::uuid
      and (ev.data->>'revision')::integer=$8 and ev.data#>>'{history,0,data,contact_id}'=$6::text`,
    [dealId,ownerId,lead.leadId,lead.version,lead.clientId,lead.contactId,brandId??'unbranded',target.evidenceVersion])
  check(rows.length===1)
}

export async function bindBrandLibrary(reader:BrandReader,actorId:string,assignment:DraftAssignment,
  db:Parameters<typeof readCrmFields>[0],source:Pick<SalesSource,'current'|'authorizationStamp'>,
  event:LeadEvent,knowledge:string){
  const {target,ownerId,reviewerId,requestId}=assignment
  const owner={actorId:ownerId,role:'sales'} as const
  check(typeof window==='undefined'&&(actorId===ownerId||actorId===reviewerId)&&ownerId!==reviewerId&&
    event.eventId===requestId&&equal(target.lead,event.lead))
  const entry=await reader(actorId,structuredClone(assignment))
  check(entry)
  const kit:Library=entry
  check(kit.invalidated instanceof AbortSignal&&!kit.invalidated.aborted&&kit.approved===true&&
    kit.clientId===target.lead.clientId&&kit.use==='sales'&&(kit.brandId===null||canonicalId(kit.brandId))&&
    Number.isSafeInteger(kit.revision)&&kit.revision>0&&Array.isArray(kit.forbidden)&&
    Array.isArray(kit.materials)&&kit.materials.length&&Array.isArray(kit.examples))
  const {invalidated}=kit
  const readers=Array.from(kit.examples,row=>row.flow)
  const seal=()=>digest([scope(kit),kit.revision,kit.approved,kit.forbidden,kit.materials,
    kit.examples.map(({event,reference,revision,approved,validUntil,...row})=>
      [event,reference,revision,approved,validUntil,scope(row)])])
  const edition=seal()
  const phrases=Array.from(kit.forbidden,word=>{
    check(typeof word==='string'&&normalize(word))
    return word
  })
  const ids=new Set<string>()
  let until=kit.guide.validUntil
  const now=await databaseTime(db)
  check(withinRights(until,now))
  for(const item of [...kit.materials,...kit.examples]){
    check(item&&equal(scope(item),scope(kit))&&item.approved===true&&typeof item.reference==='string'&&
      item.reference.trim()&&Number.isSafeInteger(item.revision)&&item.revision>0&&
      !ids.has(item.reference)&&withinRights(item.validUntil,now))
    ids.add(item.reference)
    if(Date.parse(item.validUntil)<Date.parse(until))until=item.validUntil
  }
  const prior=new Set([requestId])
  const examples:{reference:string;revision:number;decision:'recommend'|'hold'|'revise';
    unconfirmed:readonly string[];canReuse:false}[]=[]
  for(const row of kit.examples){
    const previous=row.event
    check(canonicalId(previous.eventId)&&!prior.has(previous.eventId)&&previous.lead.clientId===kit.clientId)
    prior.add(previous.eventId)
    check(row.flow instanceof SalesFlow)
    const fact=await row.flow.brandReview(previous,owner,scope(kit))
    check(fact.state==='recorded'&&fact.assignment==='sales'&&fact.revision===previous.revision&&fact.canReuse===false)
    examples.push({reference:row.reference,revision:fact.revision,decision:fact.decision,
      unconfirmed:fact.unconfirmed,canReuse:false} as const)
  }
  const stamp=digest([edition,examples])
  const authorizationStamp=()=>{
    const current=source.authorizationStamp()
    check(current?.trim()&&kit.invalidated===invalidated&&!invalidated.aborted&&edition===seal()&&
      readers.every((reader,index)=>reader===kit.examples[index].flow))
    return stableRecord([current,stamp])
  }
  async function inspect(){
    const start=authorizationStamp()
    const data=structuredClone(await source.current())
    const {record,product}=data
    check(record.evidenceVersion===target.evidenceVersion&&record.evidence.brand_id===kit.brandId&&
      record.reviewerId===reviewerId&&equal(record.guide,kit.guide)&&record.guide.audience===record.segment.purpose)
    await checkAssignedBrand(db,ownerId,target,kit.brandId)
    await requireConsent(event,record,owner,{growth:async()=> (await readCrmFields(db,owner,target)).source.permission},
      await databaseTime(db))
    const at=await databaseTime(db)
    const input=draftInput(product,record,'sales',knowledge,at)
    // The CRM path prepares only the first, deterministic sales template.
    // Keep the source's real expiry and bind the earliest limit to the
    // existing archive/commit checks without changing the source itself.
    const plan=normalize(renderPlan(input,{topic:input.signal},false))
    check(!phrases.some(word=>plan.includes(normalize(word)))&&withinRights(until,at)&&authorizationStamp()===start)
    return {product,record:{...record,guide:{...record.guide,validUntil:until},
      brandLibrary:{stamp,originalUntil:record.guide.validUntil}}}
  }
  // Keep the original edition alive after the desk returns its narrow
  // verdict. The writer must not reopen the library under the CRM lock.
  const issued=authorizationStamp()
  function current(){
    try{return authorizationStamp()===issued}catch{return false}
  }
  const guard={stamp,current,async pin(tx:Parameters<typeof checkAssignedBrand>[0]){
    check(current())
    await checkAssignedBrand(tx,ownerId,target,kit.brandId)
    check(current())
  }}
  return {stamp,invalidated,guard,authorizationStamp,current:inspect,async references(){
    check(actorId===ownerId)
    const {record}=await inspect()
    return {state:'available',use:'sales',purpose:record.segment.purpose,
      brandVersion:record.brandVersion,validUntil:until,revision:kit.revision,
      materials:kit.materials.map(({reference,revision})=>({reference,revision})),
      forbidden:phrases,examples,canContact:false,canOrder:false,canReuse:false} as const
  }}
}
