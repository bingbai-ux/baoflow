// Server-only comparison of existing publication evidence. Neither an
// internal adoption nor a measured advert is evidence of permission.
import type { StaffScope } from '../contracts/work'
import { stableRecord, validTime } from './archive'
import { checkAssignedBrand } from './brand-library'
import type { CaseCreativeStore } from './case-creative'
import { checkCreativeAssets, type CreativeAssetReader } from './creative-assets'
import { requireActive } from './job-store'
import type { CreativeChoice } from './marketing'

type Scope=NonNullable<Awaited<ReturnType<CaseCreativeStore['resolve']>>>
type Assignment=NonNullable<Awaited<ReturnType<CaseCreativeStore['current']>>>
type Subject=Pick<CreativeChoice,'sku'|'specRevision'|'purpose'|'brandVersion'>&Readonly<{
  dealId:string;clientId:string;brandId:string|null;medium:string;campaignId:string;revision:number
  directorId:string;writerId:string;reviewerId:string;requestId:string;draftRevision:number
  adoptedVersion:number;adoptedSeal:string
}>
type Evidence=Readonly<{
  subject:Subject;id:string;revision:number;use:'advertising'
  fromMs:number;untilMs:number;revoked:boolean|null;invalidated:AbortSignal
  // Independent of the internal review grant. Each advertising source
  // names the exact editions it covers. Older text records name no files.
  materials?:NonNullable<Awaited<ReturnType<CreativeAssetReader['originals']>>>['materials']
}>

// References copied by the media issuer at execution, independently of
// today's approval lookup. Never reconstruct these from an adopted draft.
export type Placement=Readonly<{
  approvalId:string;approvalRevision:number;permissionId:string;permissionRevision:number
}>
export type PlacementCheck=(execution:{placement?:Placement;executedAt:number;observedAt:number})=>void

// Resolve the unique current record independently at each source, including
// its own target period [fromMs, untilMs). No matching by a caller's edition,
// dates or report. Abort the previous signal on every edit, including undo.
export interface CreativeApprovalReader {
  approval(actor:StaffScope,dealId:string,campaignId:string):Promise<Evidence&Readonly<{
    decision:'approved'|'rejected'|'unknown';approvedAt:number;permissionId:string;permissionRevision:number
  }>|null>
  permission(actor:StaffScope,dealId:string,campaignId:string):Promise<Evidence&Readonly<{
    decision:'allowed'|'stopped'|'unknown'
  }>|null>
}

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('掲載承認と利用許可の対象、期間、現行版を確認してください')
}
const unconfirmed={state:'unconfirmed'} as const
const reference=(id:string)=>typeof id==='string'&&id.length>0&&id.trim()===id
const revision=(n:number)=>Number.isSafeInteger(n)&&n>0

export async function checkCreativeApproval(reader:CreativeApprovalReader,actor:StaffScope,scope:Scope,
  assigned:Assignment,binding:string,medium:string,start:number,
  assets?:{reader:CreativeAssetReader;validUntil:string}){
  const {link,campaign,version:adoptedVersion,writerId,reviewerId}=assigned
  const {choice,directorId,id:campaignId,revision:campaignRevision}=campaign
  const adoption=link?.history?.at(-1)
  check(typeof window==='undefined'&&actor.role==='admin'&&actor.actorId===directorId&&
    link?.stage==='adopted'&&adoption?.step.stage==='adopted'&&adoption.at<=start)
  const {dealId,lead:{clientId}}=scope.target
  const {requestId,revision:draftRevision,seal:adoptedSeal}=link.edition
  const {sku,specRevision,purpose,brandVersion}=choice
  const {record,product}=await scope.source.current()
  check(stableRecord([record,product])===binding)
  const brandId=record.evidence.brand_id
  const subject:Subject={dealId,clientId,brandId,campaignId,revision:campaignRevision,medium,
    sku,specRevision,purpose,brandVersion,directorId,writerId,reviewerId,requestId,draftRevision,adoptedVersion,adoptedSeal}
  const brand=()=>checkAssignedBrand(scope.ownerDb,writerId,scope.target,brandId)
  const {approval,permission}=reader
  const guards:Array<(at:number)=>void>=[]
  function verify(at:number){
    check(at>=start&&reader.approval===approval&&reader.permission===permission)
    for(const guard of guards)guard(at)
  }
  function pin(row:Evidence){
    const {invalidated}=row,stamp=stableRecord(row)
    check(stableRecord(row.subject)===stableRecord(subject)&&row.use==='advertising'&&
      reference(row.id)&&revision(row.revision)&&validTime(row.fromMs)&&validTime(row.untilMs)&&
      row.fromMs<=start&&(row.revoked===false||row.revoked===null))
    guards.push(at=>{
      requireActive(invalidated)
      check(row.invalidated===invalidated&&stableRecord(row)===stamp&&at<row.untilMs)
    })
    verify(start)
  }
  const missing=(at:number)=>{verify(at);return unconfirmed}
  await brand()
  const approvalRow=await approval.call(reader,actor,dealId,campaignId)
  if(!approvalRow)return missing
  pin(approvalRow)
  if(approvalRow.decision==='unknown')return missing
  check(approvalRow.decision==='approved'&&validTime(approvalRow.approvedAt)&&
    approvalRow.approvedAt>=adoption.at&&approvalRow.approvedAt<=start&&
    reference(approvalRow.permissionId)&&revision(approvalRow.permissionRevision)&&
    approvalRow.permissionId!==approvalRow.id)
  const permit=await permission.call(reader,actor,dealId,campaignId)
  if(!permit)return missing
  pin(permit)
  const {fromMs,untilMs}=approvalRow
  check(permit.id===approvalRow.permissionId&&permit.revision===approvalRow.permissionRevision&&
    permit.fromMs===fromMs&&permit.untilMs===untilMs)
  if(permit.decision==='unknown')return missing
  check(permit.decision==='allowed')
  if(permit.revoked===null||approvalRow.revoked===null)return missing
  let originals:Awaited<ReturnType<typeof checkCreativeAssets>>|undefined
  if(assets||approvalRow.materials!==undefined||permit.materials!==undefined){
    if(!assets||!approvalRow.materials||!permit.materials)return missing
    verify(start)
    originals=await checkCreativeAssets(assets.reader,actor,scope,assigned,binding,
      {medium,validUntil:assets.validUntil},{approved:approvalRow.materials,permitted:permit.materials,verify})
  }
  await brand()
  return (at:number,execution?:Parameters<PlacementCheck>[0])=>{
    verify(at)
    if(execution){
      const {placement,executedAt,observedAt}=execution
      check(placement&&stableRecord(placement)===stableRecord({approvalId:approvalRow.id,
        approvalRevision:approvalRow.revision,permissionId:permit.id,permissionRevision:permit.revision})&&
        validTime(executedAt)&&validTime(observedAt)&&executedAt>=approvalRow.approvedAt&&
        executedAt>=fromMs&&observedAt>=executedAt&&observedAt<=at&&observedAt<untilMs)
    }
    const files=originals?.(at)
    return {state:'matched',adoptedRevision:draftRevision,medium,purpose,fromMs,untilMs,
      ...(files?{materials:files.materials}:{})} as const
  }
}
