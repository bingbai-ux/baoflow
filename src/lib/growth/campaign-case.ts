// Server only. A sales assignment is not a campaign appointment. Revoke
// the latter on any change, including a transfer that is later undone.
import { staffForLeads } from '../leads/repository'
import { readCampaignDisplay,type CampaignOutcomeSource } from './campaign-outcome'
import { canonicalId } from './lead'

type Login=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
// A statement selects the accounting edition. It cannot supply the
// creative ledger, media measurements, adoption or approved assets.
export type CampaignPublication=(actorId:string,dealId:string)=>Promise<Readonly<{
  actorId:string;dealId:string;campaignId:string;campaignRevision:number;companyId:string
  invalidated:AbortSignal;source:Pick<CampaignOutcomeSource,'scope'|'outcome'>|null
}>|null>
export type CampaignCaseResolver=(login:Login,dealId:string,assignment:Readonly<{client:string;owner:string}>)=>Promise<Readonly<{
  actorId:string;dealId:string;companyId:string;invalidated:AbortSignal;source:CampaignOutcomeSource|null
  confirm():Promise<void>
}>|null>
type Matched=Extract<Awaited<ReturnType<typeof readCampaignDisplay>>,{state:'matched'}>
export type CampaignCaseDisplay={state:'hidden'}|{state:'hold'}|Omit<Matched,'companyId'>

async function assigned(login:Login|null,dealId:string){
  if(!login||!canonicalId(login.actor))return null
  const {actor,db}=login
  const profile=await db.from('profiles').select('id,role').eq('id',actor).single()
  if(profile.error||profile.data?.id!==actor||profile.data.role!=='admin')return null
  const deal=await db.from('deals').select('id,client_id,sales_user_id,archived_at').eq('id',dealId).single()
  const row=deal.data
  if(deal.error||row?.id!==dealId||row.archived_at!==null||!canonicalId(row.client_id)||
    !canonicalId(row.sales_user_id)||row.sales_user_id===actor)return null
  return {actor,client:row.client_id,owner:row.sales_user_id}
}

const hidden={state:'hidden'} as const
const sameAssignment=(first:NonNullable<Awaited<ReturnType<typeof assigned>>>,last:Awaited<ReturnType<typeof assigned>>)=>
  last?.actor===first.actor&&last.client===first.client&&last.owner===first.owner

// The case page captures both IDs on the server. The only capability it
// receives from the authenticated creative desk is a read for this case.
// This check also covers a writer running on a separate connection.
// The owner's synchronous guard covers the final, asynchronous CRM check.
// It can only veto a response and never select a different case or amount.
export type KeepCampaignCheck=(current:()=>boolean)=>void
export type CampaignSummarySource=(login:Login,dealId:string)=>Promise<{
  summary(keep?:KeepCampaignCheck):Promise<CampaignCaseDisplay>
}|null>

export async function caseCampaign(dealId:string,actor:string,source:CampaignSummarySource,
  identify=staffForLeads):Promise<CampaignCaseDisplay>{
  try{
    if(typeof window!=='undefined'||!canonicalId(dealId)||!canonicalId(actor))return hidden
    const login=await identify()
    if(!login||login.actor!==actor)return hidden
    const before=await assigned(login,dealId)
    if(!before||before.actor!==actor)return hidden
    const desk=await source(login,dealId)
    if(!desk)return hidden
    let current:(()=>boolean)|undefined
    const view=await desk.summary(check=>{current=check})
    if(!sameAssignment(before,await assigned(await identify(),dealId)))return hidden
    return current&&!current()?hidden:view
  }catch{return hidden}
}

export function createCampaignCase(resolve:CampaignCaseResolver|null,identify=staffForLeads){
  return async (dealId:string,keep?:KeepCampaignCheck):Promise<CampaignCaseDisplay>=>{
    const hold={state:'hold'} as const
    try{
      if(typeof window!=='undefined'||!resolve||!canonicalId(dealId))return hidden
      const login=await identify()
      const initial=await assigned(login,dealId)
      if(!login||!initial||login.actor!==initial.actor)return hidden
      const grant=await resolve(login,dealId,initial)
      if(!grant||!canonicalId(grant.companyId)||!(grant.invalidated instanceof AbortSignal))return hidden
      const {companyId,invalidated,source}=grant
      const active=()=>grant.actorId===initial.actor&&grant.dealId===dealId&&grant.companyId===companyId&&
        grant.invalidated===invalidated&&!invalidated.aborted&&grant.source===source
      if(!active())return hidden
      // Keep the issuer separate from the customer. The ordinary campaign
      // reader checks the agreed invoice issuer, sales login and signed costs.
      const selected=()=>source?.scope.companyId===companyId&&source.scope.ref.dealId===dealId&&
        source.scope.ref.clientId===initial.client
      if(source&&!selected())return hidden
      let changed=false
      const sameLogin=async()=>{
        const current=active()&&!changed?await identify():null
        if(!current||current.actor!==initial.actor||!active()){changed=true;return null}
        return current
      }
      const result=source&&await readCampaignDisplay(dealId,source,sameLogin)
      if(!active())return hidden
      await grant.confirm()
      const final=await assigned(await sameLogin(),dealId)
      const current=()=>active()&&(!source||selected())
      if(!sameAssignment(initial,final)||!current())return hidden
      keep?.(current)
      if(result?.state!=='matched')return hold
      if(result.companyId!==companyId)return hidden
      // Only the reviewed web label may cross into the case view. Media
      // codes in the signed evidence are not arbitrary display strings.
      const {period,measurement,attribution,actual,costs}=result
      if(attribution.medium!=='web')return hold
      const {media,production,referral,appointment,closing}=costs
      return {state:'matched',period,measurement,attribution,actual,estimate:null,
        costs:{media,production,referral,...(appointment?{appointment}:{}),...(closing?{closing}:{})}}
    }catch{return hidden}
  }
}
