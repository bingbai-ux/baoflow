import type { ProductKey } from '../contracts/catalog'
import { dateInJapan, normalizedCompany, uuid, type Channel } from '../leads/lead'
import { isHold, validateInput, type Evidence } from '../leads/evidence'
import type { LeadRef, BusinessEvent, StaffScope, LeadReader } from '../contracts/work'

// Database UUIDs are canonical lowercase. Reject alternative spellings before
// comparing identities or constructing suppression keys.
export function canonicalId(id:string){
  return typeof id==='string' && uuid.test(id) && id===id.toLowerCase()
}

export type LeadEvent = Extract<BusinessEvent, {kind:'lead.review'}>
export type Purpose = 'CREATE' | 'REPLENISH' | 'MANAGE' | 'OPTIMIZE'
export type Trigger = 'opening' | 'rebrand' | 'new-product' | 'repeat'
export type Segment = Readonly<{
  annualSpendJpy: number | null; potentialJpy: number | null; industry: string
  purpose: Purpose; acquired: 'own' | 'ai' | 'partner' | 'organic' | 'unknown'; ordered: Channel
}>

type Candidate = Readonly<{ clientId?: string; name: string; corporationNumber: string | null }>
type Account = Candidate & Readonly<{ clientId:string; aliases?:readonly string[] }>
type Identity =
  | Readonly<{state:'review'; candidates:number; candidateId?:string}>
  | Readonly<{state:'matched'; clientId:string; registered:Readonly<{name:string;corporationNumber:string}>}>

function corporationNumber(value:unknown):value is string {
  return typeof value==='string' && /^\d{13}$/.test(value) && value!=='0000000000000'
}

/** Staff-only suggestions. A shop name can locate a company but cannot silently
 * select it. Require the registered name, number and explicit CRM selection. */
export function discover(candidate: Candidate, directory: readonly Account[]):Identity {
  const name = normalizedCompany(candidate.name)
  const sameName = directory.filter(row=>name && (normalizedCompany(row.name)===name ||
    row.aliases?.some(alias=>normalizedCompany(alias)===name)))
  const number = candidate.corporationNumber
  const sameNumber = corporationNumber(number)
    ? directory.filter(row=>row.corporationNumber===number) : []
  const row = sameName[0]
  if (row && number && sameName.length===1 && sameNumber.length===1 && row===sameNumber[0] &&
      canonicalId(row.clientId) && directory.filter(other=>other.clientId.toLowerCase()===row.clientId).length===1) {
    if (candidate.clientId===row.clientId && normalizedCompany(row.name)===name)
      return {state:'matched',clientId:row.clientId,registered:{name,corporationNumber:number}}
    if (candidate.clientId===undefined)
      return {state:'review',candidates:1,candidateId:row.clientId}
  }
  return {state:'review',candidates:new Set([...sameName,...sameNumber].map(x=>x.clientId)).size}
}

// Proposed weights, not calibrated boundaries. Missing evidence never means zero.
export const pilotWeights = {potential:30,fit:25,timing:20,contact:10,profit:15}
export type Factor = keyof typeof pilotWeights
export type Ratings = Record<Factor, {points:number; reason:string} | null>
export function assess(ratings: Ratings, weights: typeof pilotWeights = pilotWeights) {
  const factors = Object.keys(pilotWeights) as Factor[]
  if (factors.some(k=>!Number.isSafeInteger(weights[k])||weights[k]<0) ||
      factors.reduce((sum,k)=>sum+weights[k],0)!==100) throw Error('評価の配点を確認してください')
  const rows = factors.map(factor=>{
    const input = ratings[factor]
    if (input && (!Number.isSafeInteger(input.points) || input.points<0 || input.points>100 || !input.reason.trim()))
      throw Error('評価の根拠を確認してください')
    return {factor,weight:weights[factor],points:input?.points??null,reason:input?.reason??'未確認'}
  })
  const points = rows.some(row=>row.points===null) ? null
    : rows.reduce((total,row)=>total+row.weight*Number(row.points),0)/100
  return {points,rows}
}

export type Assignment = 'sales' | 'marketing'
export type EditorialGuide = Readonly<ProductKey & {
  version:string; knowledge:string; basis:string; rights:'internal-text'|'expired'
  tone:'plain'; approved:boolean; uses:readonly Assignment[]
  audience:Purpose; validUntil:string
}>

export type Opportunity = Readonly<{
  ref: LeadRef; ownerId: string; reviewerId: string; evidenceVersion: number
  // Monotonic revision maintained on every assignment, grant and rights change.
  authorizationRevision:number
  evidence: Evidence; identity: ReturnType<typeof discover>; segment: Segment
  signal: Trigger; ratings: Ratings; approvedUse: boolean; doNotContact: boolean
  brandVersion: string; rightsCleared: boolean; active: boolean; guide:EditorialGuide; campaignApproved:boolean
}>

export function requireAssignment(event: LeadEvent, record: Opportunity, scope: StaffScope, review: boolean) {
  const {ref,ownerId,reviewerId,identity} = record
  if (event.kind!=='lead.review' || event.sourceId!==ref.leadId || event.revision!==ref.version ||
      !Number.isSafeInteger(ref.version) || ref.version < 1 || event.lead.version!==ref.version ||
      event.lead.clientId!==ref.clientId || event.lead.leadId!==ref.leadId || event.lead.contactId!==ref.contactId ||
      ![ref.clientId,ref.leadId,ref.contactId,event.eventId,ownerId,reviewerId].every(canonicalId) ||
      scope.actorId!==(review?reviewerId:ownerId) || (review ? scope.role!=='admin' : scope.role!=='sales') ||
      reviewerId===ownerId || identity?.state!=='matched' || identity.clientId!==ref.clientId ||
      typeof identity.registered?.name!=='string' || !normalizedCompany(identity.registered.name) ||
      !corporationNumber(identity.registered.corporationNumber))
    throw Error('法人・案件の版・担当を照合できません。重複候補と割当を確認してください')
}

export async function requireConsent(event: LeadEvent, record: Opportunity, scope: StaffScope,
  reader: LeadReader, now: number, review=false) {
  requireAssignment(event,record,scope,review)
  const {ref,evidence:data,evidenceVersion} = record
  if (!Number.isFinite(now) || !Number.isFinite(Date.parse(event.occurredAt)) || Date.parse(event.occurredAt)>now ||
      !Number.isSafeInteger(evidenceVersion) || evidenceVersion<1 ||
      !Number.isSafeInteger(record.authorizationRevision) || record.authorizationRevision<1)
    throw Error('記録日時と利用条件の版を確認してください')
  validateInput({leadId:ref.leadId,clientId:ref.clientId,actorId:scope.actorId,
    revision:evidenceVersion,leadVersion:ref.version,data},dateInJapan(new Date(now)))
  if (record.active!==true || record.approvedUse!==true || record.doNotContact!==false ||
      data.contact_id!==ref.contactId || !data.contact_tag || isHold(data) || data.restriction!==null ||
      data.confidence!=='verified' || data.consent!=='granted' || data.purpose!=='growth' ||
      await reader.growth(scope,ref)!=='allowed')
    throw Error('連絡を保留しました。顧客台帳で利用範囲と連絡停止を確認してください')
  if (!record.brandVersion?.trim() || record.rightsCleared!==true)
    throw Error('ブランドの版と利用許可を確認してください')
}
