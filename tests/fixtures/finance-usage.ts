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
export function sampleAuthority(record:UsageSignal|null,reference:UsageSignal=declaration):UsageAuthority{
  return {...identity,actorId:buyer.actorId,itemId,locationId,scope:reference.scope,purpose:'replenishment',
    evidenceId:reference.evidenceId,consentId:reference.consentId,consentRevision:1,active:true,
    fromMs:Date.parse(reference.scope==='all-sites'?'2027-01-01':'2026-12-01'),untilMs:Date.parse('2027-02-01'),
    allSitesPool:reference.scope==='all-sites',record}
}

// This isolated, read-only screen consumes the latest snapshot from the exercise.
// It grants no order authority. On withdrawal, it does not reuse any prior value.
export type Inbound='none'|'scheduled'|'late'|'tentative'
export function sampleForecast(usage:UsageStatement|null|'pos'|'dispatch',
  readUsage?:(()=>UsageStatement|null),inbound:Inbound='none'){
  const arrivals=inbound==='none'?[]:inbound==='scheduled'?[arrival]:inbound==='late'?[{...arrival,eta:'2027-01-15'}]:
    inbound==='tentative'?[{...arrival,confidence:'tentative' as const}]:null
  if(!arrivals)return unknownUsage('入荷予定の見本を確認してください。')
  if(usage==='pos')return estimateUsage(buyer,cupOffer,balance,{...plan,arrivals},observed,sampleAuthority(observed,observed),now)
  if(usage==='dispatch')return estimateUsage(buyer,cupOffer,shipped,{...assumedPlan,arrivals},dispatch,sampleAuthority(dispatch,dispatch),now)
  if(!usage)return estimateUsage(buyer,cupOffer,balance,declaredPlan,usage,null,now)
  if(!readUsage)return unknownUsage('使用量の原本を読み直せません。')
  let current:UsageStatement|null
  try{current=readUsage()}catch{return unknownUsage('使用量の原本の再取得に失敗しました。')}
  return estimateUsage(buyer,cupOffer,balance,{...declaredPlan,arrivals},usage,sampleAuthority(current),now)
}
