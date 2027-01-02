import { estimateUsage, unknownUsage, type UsageAuthority, type UsageSignal, type UsageStatement } from '../../src/lib/finance/usage'
import type { Balance } from '../../src/lib/finance/warehouse'
import { buyer, cupOffer, exerciseNow, paperCup } from './standard-cup'
import { balance, plan, arrival } from './finance-warehouse'

const {sku,specRevision,packingRevision,itemId,locationId,clientId}=plan
const {unit}=paperCup
const identity={clientId,sku,specRevision,packingRevision,unit}
const item={...identity,itemId,locationId,scope:'stock-item' as const,recordedAt:exerciseNow,
  revision:1,consentId:plan.consentId,consentRevision:1,from:'2026-12-29',through:'2027-01-04'}
export const observed={...item,source:'pos',evidenceId:'weekly-pos',ids:['usage-week'],quantity:70} as const
export const dispatch={...item,source:'dispatch-estimate',evidenceId:'dispatch-week',ids:['movement'],quantity:84,
  complete:true,transfersExcluded:true,returnsExcluded:true,assumption:'same-pace'} as const
export const shipped:Balance={...balance,
  reservations:[...balance.reservations,{clientId,itemId,unit,state:'shipped',requestId:'sent',quantity:84}],
  dispatches:[{id:'movement',item_id:itemId,clientId,requestId:'sent',quantity_unit:unit,quantity_delta:-84,occurred_on:'2027-01-03'}]}
// Only the first standard 350 ml sample has a network-wide stock balance.
// These IDs and dates are the corresponding synthetic Commerce grant.
export const declaration:UsageStatement={...identity,source:'declared-estimate',scope:'all-sites',recordedAt:exerciseNow,
  evidenceId:'10000000-0000-4000-8000-000000000210',consentId:'10000000-0000-4000-8000-000000000220',
  revision:1,consentRevision:1,period:'month',quantity:300,scale:1}
export const declaredPlan={...plan,history:[],consentId:declaration.consentId}
export const assumedPlan={...plan,history:[]}
export const now=Date.parse(exerciseNow)
export type UsagePermission=Omit<UsageAuthority,'itemId'|'locationId'|'allSitesPool'|'record'>
// The stand-alone examples have one pre-registered grant per source. Never
// infer a newer permission from a statement that claims to have one.
function initialPermission(initial:UsageSignal):UsagePermission{
  return {...identity,actorId:buyer.actorId,scope:initial.scope,purpose:'replenishment',
    evidenceId:initial.evidenceId,consentId:initial.consentId,consentRevision:initial.consentRevision,active:true,
    fromMs:Date.parse(initial.scope==='all-sites'?'2027-01-01':'2026-12-01'),untilMs:Date.parse('2027-02-01')}
}
const registered={'declared-estimate':initialPermission(declaration),pos:initialPermission(observed),
  'dispatch-estimate':initialPermission(dispatch)}
const pool=registered['declared-estimate']
const statementKeys=['clientId','sku','specRevision','packingRevision','unit','scope','consentId','evidenceId'] as const
const grantKeys=[...statementKeys,'actorId','purpose'] as const
export function sampleAuthority(record:UsageSignal|null,reference:UsageSignal=declaration,
  permission:UsagePermission=registered[reference.source]):UsageAuthority{
  return {...permission,itemId,locationId,allSitesPool:reference.scope==='all-sites',record}
}

// This isolated, read-only screen consumes the latest snapshot from the exercise.
// It grants no order authority. On withdrawal, it does not reuse any prior value.
export type Inbound='none'|'scheduled'|'late'|'tentative'
type ReadUsage=()=>UsageStatement|null
// This exercise has one registered pool. Each independent purchase reader
// keeps only revision numbers for its own lifetime, never declarations.
type Revisions={consent:number;stoppedThrough:number;statement:number;invalidThrough:number}
const revisions=new WeakMap<ReadUsage,Revisions>()
export function sampleForecast(usage:UsageStatement|null|'pos'|'dispatch',
  readUsage?:ReadUsage,inbound:Inbound='none',
  readPermission:()=>UsagePermission|null=()=>pool){
  const arrivals=inbound==='none'?[]:inbound==='scheduled'?[arrival]:inbound==='late'?[{...arrival,eta:'2027-01-15'}]:
    inbound==='tentative'?[{...arrival,confidence:'tentative' as const}]:null
  if(!arrivals)return unknownUsage('入荷予定の見本を確認してください。')
  if(usage==='pos')return estimateUsage(buyer,cupOffer,balance,{...plan,arrivals},observed,sampleAuthority(observed,observed),now)
  if(usage==='dispatch')return estimateUsage(buyer,cupOffer,shipped,{...assumedPlan,arrivals},dispatch,sampleAuthority(dispatch,dispatch),now)
  if(!usage)return estimateUsage(buyer,cupOffer,balance,declaredPlan,usage,null,now)
  if(typeof readUsage!=='function')return unknownUsage('使用量の原本を読み直せません。')
  const hold=()=>unknownUsage('現行の許諾と新しい使用量の申告を確認してください。')
  if(usage.source!==declaration.source || !statementKeys.every(key=>usage[key]===pool[key]))return hold()
  const seen=revisions.get(readUsage)??{consent:0,stoppedThrough:0,statement:0,invalidThrough:0}
  let grant:UsagePermission|null
  try{grant=readPermission()}catch{return unknownUsage('許諾の原本の再取得に失敗しました。')}
  if(!grant || !grantKeys.every(key=>grant[key]===pool[key]) ||
    !Number.isSafeInteger(grant.consentRevision) || grant.consentRevision<1 ||
    grant.consentRevision<seen.consent)return hold()
  const version=grant.consentRevision
  const dates=Number.isSafeInteger(grant.fromMs) && Number.isSafeInteger(grant.untilMs) &&
    grant.fromMs>=0 && grant.fromMs<grant.untilMs
  if(grant.active===false || (dates && now>=grant.untilMs)){
    // Record a confirmed stop even if the purchase-side reader subsequently
    // fails. Its ordinary read applies the same stop to the underlying book.
    seen.consent=seen.stoppedThrough=version
    seen.invalidThrough=Math.max(seen.statement,declaration.revision)+1
    revisions.set(readUsage,seen)
    try{readUsage()}catch{return unknownUsage('許諾の停止を確認しました。使用量の原本の再取得に失敗しました。')}
    return unknownUsage('許諾が停止または期限切れです。再同意と使用量の再申告が必要です。')
  }
  if(!dates || now<grant.fromMs || grant.active!==true || version<=seen.stoppedThrough)return hold()
  // Commerce adds a separate invalidation event before the new declaration.
  if(seen.statement && version>seen.consent)seen.invalidThrough=seen.statement+1
  seen.consent=version
  revisions.set(readUsage,seen)
  if(version!==usage.consentRevision || usage.revision<=seen.invalidThrough || usage.revision<seen.statement)return hold()
  let record:UsageStatement|null
  try{
    record=readUsage()
  }catch{return unknownUsage('使用量の原本の再取得に失敗しました。')}
  const result=estimateUsage(buyer,cupOffer,balance,{...declaredPlan,arrivals},usage,
    sampleAuthority(record,declaration,grant),now)
  if(result.state==='forecast')seen.statement=result.revision
  return result
}
