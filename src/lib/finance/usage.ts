import type { PackingKey, CatalogOffer } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import type { QuantityUnit } from '../process/package-spec'
import { amount, id, isoDay, stableSnapshot } from './check'
import { estimateFromRate, forecastReplenishment, matchesStockMaster, sameHolding, type Balance, type Forecast, type ForecastBasis } from './warehouse'

type Subject=PackingKey & Readonly<{clientId:string;unit:QuantityUnit}>
type Evidence=Subject & Readonly<{
  evidenceId:string; revision:number; consentId:string; consentRevision:number; recordedAt:string
}>
// Structurally compatible with Commerce UsageStatement. No personal identity,
// raw input, item allocation, price or purchasing authority crosses this seam.
export type UsageStatement=Evidence & Readonly<{
  source:'declared-estimate';scope:'all-sites';period:'day'|'month';quantity:number;scale:number
}>
type ItemEvidence=Evidence & Readonly<{
  scope:'stock-item';itemId:string;locationId:string;from:string;through:string;ids:readonly string[];quantity:number
}>
export type UsageSignal=UsageStatement | (ItemEvidence & (
  {source:'pos'} | {source:'dispatch-estimate';complete:boolean;transfersExcluded:boolean;
    returnsExcluded:boolean;assumption:'same-pace'}))
// The reader supplies the current grant and source independently. In particular,
// neither the permission nor the all-sites inventory boundary comes from a form.
export type UsageAuthority=Subject & Readonly<{
  actorId:string;itemId:string;locationId:string;scope:'all-sites'|'stock-item';purpose:'replenishment'
  consentId:string;consentRevision:number;evidenceId:string;active:boolean;fromMs:number;untilMs:number
  allSitesPool:boolean;record:UsageSignal|null
}>
const dayMs=86400000
export const unknownUsage=(reason:string)=>({state:'unknown',source:null,confidence:'unknown',reason,
  action:'review',stockoutOn:null,reorderBy:null,quantity:null} as const)

const stages={approval:'承認',artwork:'入稿',production:'製造',inspection:'検品',
  freight:'輸送',customs:'通関',local:'国内配送',buffer:'余裕'} satisfies Record<keyof Forecast['leadDays'],string>

type InputReview={plan:Forecast;balance:Balance;source:UsageSignal['source']}|
  {plan:null;from:string;through:string;inTransit?:readonly {quantity:number;eta:string|null}[]}
// The sales reader and the authorised forecast use the same input names and
// checks. A complete list alone never authorises a forecast or an order.
export function reviewReplenishmentInputs(input:InputReview){
  const {plan}=input
  const missing:string[]=[]
  const counted=input.plan===null || !amount(input.balance.counted) ||
    input.balance.counted!==input.balance.stock.quantity_on_hand
  const history=input.plan===null || !Array.isArray(plan?.history) || (input.source==='pos' &&
    (!plan.history.length || plan.history.some(use=>!sameHolding(plan,use) || !amount(use.quantity) ||
      !isoDay(use.from) || !isoDay(use.through) || use.consentId!==plan.consentId)))
  if(plan===null){
    missing.push('顧客の利用同意と期限、実棚、商品・梱包版、他の発注',
      '使用量と対象期間（'+input.from+'～'+input.through+'）')
  }else{
    if(counted)missing.push('実棚と帳簿の照合結果')
    if(history)missing.push(input.source==='pos'?'前日までの使用量と対象期間':'実消費との重複の有無')
  }
  const leadDays=(Object.keys(stages) as (keyof typeof stages)[]).filter(key=>!amount(plan?.leadDays?.[key]))
  if(leadDays.length)missing.push('所要日数（'+leadDays.map(key=>stages[key]).join('・')+'）')
  let arrivals:'missing'|'overdue'|null=null
  if(!plan || !Array.isArray(plan.arrivals) || plan.arrivals.some(entry=>!sameHolding(plan,entry) ||
    !id(entry.orderId) || !amount(entry.quantity,1) || !isoDay(entry.eta) ||
    (entry.confidence!=='confirmed' && entry.confidence!=='tentative'))){
    arrivals='missing'
    missing.push('入荷予定（対象の発注・数量・到着日・確度、予定なしの場合はその確認）')
  }
  // A PO's unreceived consignments are only leads for a recheck, not an
  // independently confirmed arrival list for this holding and all orders.
  if(input.plan===null && input.inTransit?.length)missing.push('未入庫の便の受取状況（利用可能数には含めません）')
  if(input.plan===null?input.inTransit?.some(p=>p.eta!==null && p.eta<=input.through):
    arrivals===null && input.plan.arrivals.some(entry=>entry.eta<input.plan.asOf)){
    arrivals='overdue'
    missing.push('入荷予定日を過ぎた発注の受取記録または新しい到着日')
  }
  return {missingInputs:{counted,history,leadDays,arrivals},reason:missing.length?'補充前に'+missing.join('、')+'を確認してください。':null}
}
export function replenishmentGap(input:InputReview){
  return reviewReplenishmentInputs(input).reason
}
// Count posted dispatches for exactly the same inclusive dates in both the
// sales check and the separately authorised customer estimate.
export function dispatchPeriod<T extends {occurred_on:string;quantity_delta:number}>(
  dispatches:readonly T[],from:string,through:string){
  const records=dispatches.filter(d=>d.occurred_on>=from && d.occurred_on<=through)
  return {records,quantity:records.reduce((total,d)=>total-d.quantity_delta,0)}
}
const sameIds=(a:readonly string[],b:readonly string[])=>Array.isArray(a) && a.length>0 &&
  a.length===b.length && new Set(a).size===a.length && a.every(v=>id(v) && b.includes(v))
const subject=['clientId','sku','specRevision','packingRevision','unit','consentId'] as const
function exactFields(signal:UsageSignal){
  const common=[...subject,'quantity','source','scope','evidenceId','revision','consentRevision','recordedAt']
  const forItem=['itemId','locationId','from','through','ids']
  const expected=signal.source==='declared-estimate'?[...common,'period','scale']:
    signal.source==='pos'?[...common,...forItem]:
    [...common,...forItem,'complete','transfersExcluded','returnsExcluded','assumption']
  return Object.keys(signal).length===expected.length && expected.every(k=>Object.hasOwn(signal,k))
}

export function estimateUsage(buyer:ClientScope,offer:CatalogOffer,balance:Balance,plan:Forecast,
  signal:UsageSignal|null,authority:UsageAuthority|null,nowMs:number,basis:ForecastBasis='synthetic'){
  // Live PO periods are Tokyo calendar dates. Dated forecasts retain UTC.
  // Consent and recording timestamps are instants, never rounded to a day.
  const opening=(day:string)=>Date.parse(day+(typeof basis==='string'?'T00:00:00Z':'T00:00:00+09:00'))
  const a=authority,cutoff=opening(plan.asOf)
  if(!signal)return unknownUsage('使用量が未入力か、利用の同意が撤回されています。')
  if(!exactFields(signal) || !matchesStockMaster(balance.master,offer) || !sameHolding(plan,balance.holding))
    return unknownUsage('使用量の対象と商品・梱包の原本を確認してください。')
  const recorded=Date.parse(signal.recordedAt)
  if(a?.active!==true || a.purpose!=='replenishment' || !plan.consentActive ||
    buyer.role!=='client' || !id(buyer.actorId) || a.actorId!==buyer.actorId || a.clientId!==buyer.clientId ||
    a.itemId!==plan.itemId || a.locationId!==plan.locationId || a.scope!==signal.scope ||
    !id(signal.consentId) || !amount(signal.consentRevision,1) || a.consentRevision!==signal.consentRevision ||
    !subject.every(k=>a[k]===signal[k] && signal[k]===plan[k]) ||
    ![a.fromMs,a.untilMs,nowMs,cutoff,recorded].every(n=>amount(n)) || !isoDay(plan.asOf) ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{3})?Z$/.test(signal.recordedAt) ||
    !isoDay(signal.recordedAt.slice(0,10)) || recorded<a.fromMs || recorded>nowMs ||
    nowMs<cutoff || nowMs>=cutoff+dayMs || nowMs>=a.untilMs)
    return unknownUsage('利用の同意、対象と有効期間を確認してください。')
  if(!id(signal.evidenceId) || a.evidenceId!==signal.evidenceId || !amount(signal.revision,1) ||
    !a.record || !exactFields(a.record) || stableSnapshot(a.record)!==stableSnapshot(signal))
    return unknownUsage('使用量の根拠と最新版が一致しません。')
  const gap=replenishmentGap({plan,balance,source:signal.source})
  if(gap)return unknownUsage(gap)
  const {consentId,consentRevision,evidenceId,revision}=signal
  const version={consentId,consentRevision,evidenceId,revision}
  const ready=(projection:ReturnType<typeof forecastReplenishment>,confidence:'observed'|'reported'|'proxy')=>{
    const {stockoutOn,reorderBy,quantity,action}=projection
    // POS and estimated signals share the same withdrawal boundary. The
    // reference permits revalidation without copying the records or actor ID.
    const origin=projection.origin??{...version,source:signal.source}
    return {state:'forecast',source:signal.source,confidence,evidenceId:signal.evidenceId,revision:signal.revision,
      projection:{...projection,origin},stockoutOn,reorderBy,quantity,action} as const
  }
  if(signal.source==='declared-estimate'){
    const {quantity,scale,period}=signal
    if(signal.scope!=='all-sites' || a.allSitesPool!==true || plan.history.length ||
      (period!=='day' && period!=='month') || !amount(quantity,1) || ![1,10,100,1000,10000,100000,1000000].includes(scale) ||
      !amount(quantity*(period==='day'?30:1)*12,1))
      return unknownUsage('全拠点の共通在庫、申告期間と使用量を確認してください。')
    return ready(estimateFromRate(buyer,offer,balance,plan,
      {quantity,scale,days:period==='month'?30:1,origin:{...version,source:signal.source}},basis),'reported')
  }
  if(signal.scope!=='stock-item' || signal.itemId!==plan.itemId || signal.locationId!==plan.locationId ||
    !isoDay(signal.from) || !isoDay(signal.through) || signal.from>signal.through ||
    opening(signal.through)!==cutoff-dayMs || recorded<cutoff || opening(signal.from)<a.fromMs)
    return unknownUsage('対象の保管場所と前日までの期間を確認してください。')
  if(signal.source==='pos'){
    if(plan.history[0]?.from!==signal.from || plan.history.at(-1)?.through!==signal.through ||
      plan.history.reduce((sum,use)=>sum+use.quantity,0)!==signal.quantity ||
      !sameIds(signal.ids,plan.history.map(use=>use.evidenceId)) || plan.history.some(use=>use.source!=='pos'))
      return unknownUsage('販売記録と実消費の対象期間を確認してください。')
    return ready(forecastReplenishment(buyer,offer,balance,plan,basis),'observed')
  }
  if(signal.source!=='dispatch-estimate' || signal.complete!==true || signal.transfersExcluded!==true ||
    signal.returnsExcluded!==true || signal.assumption!=='same-pace' || plan.history.length)
    return unknownUsage('移動や返品の除外、出庫記録の範囲と推定条件を確認してください。')
  const {records,quantity}=dispatchPeriod(balance.dispatches,signal.from,signal.through)
  if(!sameIds(signal.ids,records.map(d=>d.id)))return unknownUsage('期間内の出庫を照合できません。')
  if(!amount(quantity,1) || signal.quantity!==quantity)return unknownUsage('出庫数量と予測の根拠を照合できません。')
  const days=(cutoff-opening(signal.from))/dayMs
  return ready(estimateFromRate(buyer,offer,balance,plan,{quantity,days,scale:1,
    origin:{...version,source:signal.source}},basis),'proxy')
}
