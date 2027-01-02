// Private metadata only. An adopted text, print proof, sample or QC image
// does not confer permission to use the material in a campaign.
import { createHash } from 'node:crypto'
import type { StaffScope } from '../contracts/work'
import { artworkDigest } from '../process/artwork'
import { stableRecord } from './archive'
import { checkAssignedBrand, type BrandReader } from './brand-library'
import type { CaseCreativeStore } from './case-creative'
import { databaseTime } from './clock'
import { withinRights } from './editorial'
import { requireActive } from './job-store'
import type { CreativeChoice } from './marketing'

type Scope=NonNullable<Awaited<ReturnType<CaseCreativeStore['resolve']>>>
type Assignment=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
type Reference=NonNullable<Awaited<ReturnType<BrandReader>>>['materials'][number]
type Subject=Pick<CreativeChoice,'sku'|'specRevision'|'purpose'|'brandVersion'>&Readonly<{
  clientId:string;brandId:string|null;dealId:string;medium:string;campaignId:string;revision:number
  writerId:string;reviewerId:string;directorId:string;requestId:string;draftRevision:number
  adoptedVersion:number;adoptedSeal:string
}>
type Material=Pick<Reference,'reference'|'revision'>&Readonly<{
  kind:'photo'|'video'|'3d';sha256:string;permissionRevision:number
}>
type Placement=Readonly<{
  approved:readonly Material[];permitted:readonly Material[]
  verify(at:number):void
}>
type Grant=Material & Pick<Reference,'validUntil'|'approved'>&Readonly<{use:'internal-review'}>
type RecordSet<T>=Readonly<{subject:Subject;materials:readonly T[];invalidated:AbortSignal}>
type Rights=RecordSet<Grant>&{readonly actorId:string}
type VerifyRead=()=>Promise<void>

// Resolve the actual current editions in the private library separately
// from the operator's rights. A withdrawal (including subsequent restoration)
// must revoke the old signal and advance the permission revision.
export interface CreativeAssetReader {
  permissions(actor:StaffScope,dealId:string,campaignId:string):Promise<Rights|null>
  // When this material requires a product-side check, the server supplies
  // that reader or explicit null. It can only narrow an existing grant.
  reviewUse?:((actor:StaffScope,dealId:string,campaignId:string,grant:Rights)=>Promise<Rights|null>)|null
  originals(actor:StaffScope,dealId:string,campaignId:string):Promise<RecordSet<Material>|null>
  // The private library opens the exact immutable generation for this login.
  // Never accept a path or transfer a URL, file or key to the browser.
  content(actor:StaffScope,files:RecordSet<Material>,item:Material,verify?:VerifyRead):Promise<AsyncIterable<Uint8Array>|null>
}

// A raw reference or a copy of a grant cannot open storage. This callback
// lives only during the authorised read of one item in the matched set.
const reads=new WeakMap<VerifyRead,{reader:CreativeAssetReader;actor:StaffScope;files:RecordSet<Material>;item:Material;refresh?:VerifyRead}>()
export function verifyLibraryRead(reader:CreativeAssetReader,actor:StaffScope,files:RecordSet<Material>,
  item:Material,verify?:VerifyRead){
  const active=verify&&reads.get(verify)
  check(verify&&active&&active.reader===reader&&active.actor===actor&&active.files===files&&active.item===item)
  return async()=>{
    check(reads.get(verify)===active)
    if(active.refresh)await active.refresh()
    await verify()
  }
}

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('制作素材の利用範囲と採用版を確認してください')
}
function editions(items:readonly Material[]){
  check(Array.isArray(items))
  return stableRecord(items.map(item=>stableRecord(item)).sort())
}
function pin(row:RecordSet<Material>,expected:Subject){
  const {invalidated}=row,stamp=stableRecord(row)
  check(Array.isArray(row.materials)&&row.materials.length&&stableRecord(row.subject)===stableRecord(expected))
  const current=()=>{
    requireActive(invalidated)
    check(row.invalidated===invalidated&&stableRecord(row)===stamp)
  }
  current()
  return current
}

// The enclosing case read verifies the recorded adoption, live permissions,
// independent reviewer and owner login again before calling the final check.
export async function checkCreativeAssets(reader:CreativeAssetReader,actor:StaffScope,scope:Scope,
  assigned:Assignment,binding:string,media:{medium:string;validUntil:string},placement?:Placement){
  const {link,version:adoptedVersion,writerId,reviewerId,campaign}=assigned
  const {actorId,role}=actor
  check(typeof window==='undefined'&&link?.stage==='adopted')
  const {choice,id:campaignId,directorId,revision}=campaign
  check(actor.role==='sales'?actor.actorId===writerId:actor.role==='admin'&&
    (actor.actorId===reviewerId||actor.actorId===directorId))
  const {target,source,ownerDb}=scope
  const {dealId,lead:{clientId}}=target
  const {sku,specRevision,purpose,brandVersion}=choice
  const {requestId,revision:draftRevision,seal:adoptedSeal}=link.edition
  const {record,product}=await source.current()
  check(stableRecord([record,product])===binding)
  const brandId=record.evidence.brand_id
  const subject={sku,specRevision,purpose,brandVersion,clientId,brandId,dealId,medium:media.medium,
    campaignId,revision,writerId,reviewerId,directorId,requestId,draftRevision,adoptedVersion,adoptedSeal}
  const confirmBrand=()=>checkAssignedBrand(ownerDb,writerId,target,brandId)
  const {permissions,reviewUse,originals}=reader
  await confirmBrand()
  const rights=await permissions.call(reader,actor,dealId,campaignId)
  check(rights&&rights.actorId===actor.actorId)
  const grant=pin(rights,subject)
  const usage:Array<()=>void>=[]
  let refresh:VerifyRead|undefined
  const currentRights=()=>{
    check(actor.actorId===actorId&&actor.role===role&&reader.permissions===permissions&&
      reader.reviewUse===reviewUse&&reader.originals===originals)
    grant()
    for(const confirm of usage)confirm()
  }
  const at=await databaseTime(ownerDb)
  placement?.verify(at)
  const permitted=new Map<string,Grant>()
  let validUntil=choice.validUntil
  function expires(limit:string){
    check(withinRights(limit,at))
    if(Date.parse(limit)<Date.parse(validUntil))validUntil=limit
  }
  expires(choice.validUntil)
  expires(media.validUntil)
  for(const item of rights.materials){
    check(item.approved===true&&item.use==='internal-review'&&['photo','video','3d'].includes(item.kind)&&
      typeof item.reference==='string'&&item.reference.trim()&&!permitted.has(item.reference)&&
      Number.isSafeInteger(item.revision)&&item.revision>0&&typeof item.sha256==='string'&&artworkDigest.test(item.sha256)&&
      Number.isSafeInteger(item.permissionRevision)&&item.permissionRevision>0)
    expires(item.validUntil)
    permitted.set(item.reference,item)
  }
  currentRights()
  if(reviewUse!==undefined){
    check(reviewUse)
    const checked=await reviewUse.call(reader,actor,dealId,campaignId,rights)
    check(checked&&checked.actorId===rights.actorId)
    usage.push(pin(checked,subject))
    // Check every edition before looking up originals. A product decision
    // cannot replace a file, a viewer's licence or the adopted manuscript.
    const remaining=new Map(permitted)
    for(const item of checked.materials){
      const prior=remaining.get(item.reference)
      check(prior&&stableRecord({...item,validUntil:prior.validUntil})===stableRecord(prior)&&
        Date.parse(item.validUntil)<=Date.parse(prior.validUntil))
      expires(item.validUntil)
      remaining.delete(item.reference)
    }
    check(!remaining.size)
    currentRights()
    // A product decision may disappear before a withdrawal signal arrives.
    // Only the private library rereads it, retaining each signal through use.
    const expected=editions(checked.materials)
    refresh=async()=>{
      currentRights()
      const latest=await reviewUse.call(reader,actor,dealId,campaignId,rights)
      check(latest&&latest.actorId===actorId&&editions(latest.materials)===expected)
      usage.push(pin(latest,subject))
    }
  }
  const files=await originals.call(reader,actor,dealId,campaignId)
  check(files)
  const currentFiles=pin(files,subject)
  // Ordering in the library is unrelated to placement. Match the entire
  // set, including each file's bytes and licence edition, before opening it.
  if(placement){
    const current=editions(files.materials)
    check(editions(placement.approved)===current&&editions(placement.permitted)===current)
  }
  const materials=Array.from(files.materials,item=>{
    const grant=permitted.get(item.reference)
    check(grant&&grant.kind===item.kind&&grant.sha256===item.sha256&&grant.revision===item.revision&&
      grant.permissionRevision===item.permissionRevision)
    permitted.delete(item.reference)
    return {kind:item.kind,revision:item.revision}
  })
  check(!permitted.size)
  // First match the entire set and permissions. A matching catalogue digest
  // alone cannot establish that the private asset still contains those bytes.
  const read=reader.content
  for(const item of files.materials){
    const verify=async()=>{
      const now=await databaseTime(ownerDb)
      placement?.verify(now)
      currentRights()
      currentFiles()
      check(now>=at&&withinRights(validUntil,now)&&reader.content===read)
    }
    await verify()
    reads.set(verify,{reader,actor,files,item,refresh})
    let chunks
    try{chunks=await read.call(reader,actor,files,item,verify)}
    finally{reads.delete(verify)}
    check(chunks&&typeof chunks[Symbol.asyncIterator]==='function')
    const digest=createHash('sha256')
    let nonempty=false
    for await(const chunk of chunks){
      requireActive(files.invalidated,rights.invalidated)
      placement?.verify(at)
      check(chunk instanceof Uint8Array)
      if(chunk.byteLength)nonempty=true
      digest.update(chunk)
    }
    currentRights()
    currentFiles()
    check(nonempty&&digest.digest('hex')===item.sha256)
  }
  await confirmBrand()
  return (now:number)=>{
    placement?.verify(now)
    currentRights()
    currentFiles()
    check(now>=at&&withinRights(validUntil,now))
    return {state:'available',use:'internal-review',adoptedRevision:draftRevision,validUntil,materials} as const
  }
}
