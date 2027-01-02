// Read only an existing director selection and its separate medium-specific
// internal use grant. No contacts, audience list, publication or spend.
import type { StaffScope } from '../contracts/work'
import { stableRecord } from './archive'
import { trackCreativeSource } from './creative-transaction'
import type { Campaign } from './campaign'
import type { CrmTarget, readCrmFields } from './crm'
import { withinRights } from './editorial'
import { requireActive } from './job-store'
import { canonicalId } from './lead'
import type { CreativeChoice } from './marketing'

type Db=Parameters<typeof readCrmFields>[0]
type Plan=Readonly<{
  campaignId:string;revision:number;dealId:string;directorId:string;medium:string
  selectedRequestId:string;permitId:string;permitRevision:number;invalidated:AbortSignal
}>
type Permit=Readonly<Pick<CreativeChoice,'sku'|'specRevision'|'purpose'|'use'|'brandVersion'> & {
  id:string;revision:number;assignment:'marketing';decision:'allowed'|'stopped'|'unknown';medium:string;validUntil:string
  dealId:string;intakeId:string;clientId:string;contactId:string;leadId:string
  evidenceVersion:number;authorizationRevision:number;invalidated:AbortSignal
}>

// Return the current record, never a caller-selected historical permission.
// Medium is a catalogue code, never a free-text destination or address.
// Pin both sources on db during writes. Revoke on any change, including undo.
export interface CreativePlanReader {
  plan(db:Db,actor:StaffScope,dealId:string,campaignId:string):Promise<Plan|null>
  permit(db:Db,actor:StaffScope,permitId:string):Promise<Permit|null>
}

function check(ok:unknown):asserts ok{
  if(!ok)throw Error('媒体別の企画と集客の利用許可を照合できません')
}

export async function checkCreativePlan(reader:CreativePlanReader,db:Db,actor:StaffScope,
  target:CrmTarget,campaign:Campaign,authorizationRevision:number){
  const plan=await reader.plan(db,actor,target.dealId,campaign.id)
  const {choice}=campaign
  check(plan&&plan.campaignId===campaign.id&&plan.revision===campaign.revision&&
    plan.directorId===campaign.directorId&&plan.dealId===target.dealId&&
    plan.selectedRequestId===choice[choice.option]&&canonicalId(plan.permitId)&&
    typeof plan.medium==='string'&&/^[a-z][a-z0-9_-]*$/.test(plan.medium)&&
    Number.isSafeInteger(plan.permitRevision)&&plan.permitRevision>0)
  const initial=stableRecord(plan),planned=plan.invalidated
  requireActive(planned)
  const grant=await reader.permit(db,actor,plan.permitId)
  check(grant&&grant.id===plan.permitId&&grant.revision===plan.permitRevision&&
    grant.assignment==='marketing'&&grant.decision==='allowed'&&grant.medium===plan.medium&&
    grant.sku===choice.sku&&grant.specRevision===choice.specRevision&&grant.purpose===choice.purpose&&
    grant.use==='internal-text'&&grant.use===choice.use&&grant.brandVersion===choice.brandVersion&&
    grant.dealId===target.dealId&&grant.intakeId===target.requestId&&grant.clientId===target.lead.clientId&&
    grant.contactId===target.lead.contactId&&grant.leadId===target.lead.leadId&&
    grant.evidenceVersion===target.evidenceVersion&&grant.authorizationRevision===authorizationRevision)
  const approved=grant.invalidated,stamp=stableRecord(grant)
  trackCreativeSource(db,{kind:'rights',campaignId:plan.campaignId,campaignRevision:plan.revision,
    permitId:grant.id,permitRevision:grant.revision,validUntil:grant.validUntil},planned,approved)
  function verify(at:number){
    requireActive(planned,approved)
    check(plan!.invalidated===planned&&grant!.invalidated===approved&&
      stableRecord(plan)===initial&&stableRecord(grant)===stamp&&withinRights(grant!.validUntil,at))
  }
  return {medium:plan.medium,validUntil:grant.validUntil,stamp:[initial,stamp],verify}
}
