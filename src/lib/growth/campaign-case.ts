// Server only. A sales assignment is not a campaign appointment. Revoke
// the latter on any change, including a transfer that is later undone.
import { staffForLeads } from '../leads/repository'
import { stableRecord } from './archive'
import type { DraftAssignment } from './job-store'
import { bindIssuedSalesHistory,type OutcomeRecords } from './outcome-records'
import { bindAssignedPartnerHistory,type AssignedPartnerEvidence,type SalesPartnerSource } from './partner-orders'
import { readCampaignDisplay,type CampaignOutcomeSource } from './campaign-outcome'
import { canonicalId } from './lead'
import { assigned, sameAssignment } from './case-assignment'

type Login=NonNullable<Awaited<ReturnType<typeof staffForLeads>>>
type OwnerDb=NonNullable<Awaited<ReturnType<SalesPartnerSource['ownerDb']>>>
type Posting=Pick<OutcomeRecords,'accounting'|'issuedCosts'|'attribution'|'exclusion'>
type Edition=Pick<CampaignOutcomeSource,'scope'> & (
  | {posting:Posting;outcome?:never}
  | {outcome:OutcomeRecords;posting?:never}
)
export type CampaignSales=AssignedPartnerEvidence

// An issued statement cannot choose its own CRM session, salesperson,
// expenses or buyer. A registered sales source cannot fall back to the old
// preassembled history when a current publication is missing.
export function bindCampaignEdition(issued:Edition,records:CampaignOutcomeSource['records'],
  service:{partnerEvidence?:CampaignSales|null;writer:typeof staffForLeads;db:OwnerDb},
  assignment:Pick<DraftAssignment,'ownerId'|'target'>){
  const {partnerEvidence:sales,writer,db}=service
  const {posting,outcome}=issued
  if(!sales||!posting){
    if(sales!==undefined||'posting' in issued||!outcome)return null
    return {outcome,current:()=>issued.outcome===outcome&&service.partnerEvidence===undefined&&!('posting' in issued)}
  }
  if('outcome' in issued)return null
  const {ownerId,target}=assignment
  const selection=stableRecord(target)
  const selected=bindAssignedPartnerHistory(db,ownerId,sales)
  if(!selected)return null
  const {confirmedReorder}=sales
  const {accounting,issuedCosts,attribution,exclusion}=posting
  const current=()=>issued.posting===posting&&!('outcome' in issued)&&service.writer===writer&&service.db===db&&
    service.partnerEvidence===sales&&selected.current()&&assignment.ownerId===ownerId&&stableRecord(assignment.target)===selection&&
    posting.accounting===accounting&&posting.issuedCosts===issuedCosts&&posting.attribution===attribution&&
    posting.exclusion===exclusion
  const bound=bindIssuedSalesHistory({
    async ownerDb(id){return current()&&id===ownerId?db:null},
    async history(actor,key){
      if(!current()||actor.actorId!==ownerId||stableRecord(key)!==selection)return null
      const rows=await selected.history(actor,key)
      return current()?rows:null
    },
    confirmedReorder:confirmedReorder&&(async key=>current()?confirmedReorder.call(sales,key):null),
  },records)
  return {current,outcome:{...bound,writer,accounting,issuedCosts,attribution,exclusion,partner:sales}}
}

// A statement selects the accounting edition. It cannot supply the
// creative ledger, media measurements, adoption or approved assets.
export type CampaignPublication=(actorId:string,dealId:string)=>Promise<Readonly<{
  actorId:string;dealId:string;campaignId:string;campaignRevision:number;companyId:string
  invalidated:AbortSignal;source:Edition|null
}>|null>
export type CampaignCaseResolver=(login:Login,dealId:string,assignment:Readonly<{client:string;owner:string}>)=>Promise<Readonly<{
  actorId:string;dealId:string;companyId:string;invalidated:AbortSignal;source:CampaignOutcomeSource|null
  confirm():Promise<void>
}>|null>
type Matched=Extract<Awaited<ReturnType<typeof readCampaignDisplay>>,{state:'matched'}>
export type CampaignCaseDisplay={state:'hidden'}|{state:'hold'}|(Omit<Matched,'companyId'>&{displayForMs:number})

const hidden={state:'hidden'} as const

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
    const received=performance.now()
    if(!sameAssignment(before,await assigned(await identify(),dealId))||current&&!current())return hidden
    if(view.state!=='matched')return view
    if(!Number.isSafeInteger(view.displayForMs))return hidden
    const remaining=view.displayForMs-Math.ceil(performance.now()-received)
    // Never exceed the browser's signed timer limit, even for a long grant.
    return remaining>0?{...view,displayForMs:Math.min(remaining,2_147_483_647)}:hidden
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
      let evidence:(()=>boolean)|undefined
      let until:number|undefined
      const result=source&&await readCampaignDisplay(dealId,source,sameLogin,(check,deadline)=>{
        evidence=check
        until=deadline
      })
      if(!active())return hidden
      await grant.confirm()
      const final=await assigned(await sameLogin(),dealId)
      const current=()=>active()&&(!source||selected())&&(result?.state!=='matched'||evidence?.()===true)
      if(!sameAssignment(initial,final)||!current())return hidden
      keep?.(current)
      if(result?.state!=='matched')return hold
      if(result.companyId!==companyId)return hidden
      // Only the reviewed web label may cross into the case view. Media
      // codes in the signed evidence are not arbitrary display strings.
      const {period,measurement,attribution,actual,costs}=result
      if(attribution.medium!=='web')return hold
      const {media,production,referral,appointment,closing}=costs
      // Only a duration for hiding the result crosses the server boundary.
      if(until===undefined)return hidden
      const displayForMs=until-Date.now()
      if(!Number.isSafeInteger(displayForMs)||displayForMs<=0)return hidden
      return {state:'matched',displayForMs,period,measurement,attribution,actual,estimate:null,
        costs:{media,production,referral,...(appointment?{appointment}:{}),...(closing?{closing}:{})}}
    }catch{return hidden}
  }
}
