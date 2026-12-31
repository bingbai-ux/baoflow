import type { PackingKey, CatalogOffer } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import type { QuantityUnit } from '../process/package-spec'
import { amount, id, isoDay } from './check'
import { estimateFromRate, forecastReplenishment, type Balance, type Forecast } from './warehouse'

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
const unknown=(reason:string)=>({state:'unknown',source:null,confidence:'unknown',reason,
  action:'review',stockoutOn:null,reorderBy:null,quantity:null} as const)
const sameIds=(a:readonly string[],b:readonly string[])=>Array.isArray(a) && a.length>0 &&
  a.length===b.length && new Set(a).size===a.length && a.every(v=>id(v) && b.includes(v))
const subject=['clientId','sku','specRevision','packingRevision','unit','consentId'] as const
function sameRecord(a:UsageSignal,b:UsageSignal){
  // All fields are scalars, apart from the explicit list of source IDs.
  const entries=(row:UsageSignal)=>Object.entries(row).sort(([x],[y])=>x<y?-1:x>y?1:0)
  return JSON.stringify(entries(a))===JSON.stringify(entries(b))
}

export function estimateUsage(buyer:ClientScope,offer:CatalogOffer,balance:Balance,plan:Forecast,
  signal:UsageSignal|null,authority:UsageAuthority|null,nowMs:number){
  const a=authority,cutoff=Date.parse(plan.asOf)
  if(!signal)return unknown('使用量が未入力か、利用の同意が撤回されています。')
  const recorded=Date.parse(signal.recordedAt)
  if(a?.active!==true || a.purpose!=='replenishment' || !plan.consentActive ||
    buyer.role!=='client' || !id(buyer.actorId) || a.actorId!==buyer.actorId || a.clientId!==buyer.clientId ||
    a.itemId!==plan.itemId || a.locationId!==plan.locationId || a.scope!==signal.scope ||
    !id(signal.consentId) || !amount(signal.consentRevision,1) || a.consentRevision!==signal.consentRevision ||
    !subject.every(k=>a[k]===signal[k] && signal[k]===plan[k]) ||
    ![a.fromMs,a.untilMs,nowMs,cutoff,recorded].every(n=>amount(n)) || !isoDay(plan.asOf) ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(signal.recordedAt) ||
    !isoDay(signal.recordedAt.slice(0,10)) || recorded<a.fromMs || recorded>cutoff ||
    nowMs<cutoff || nowMs>=cutoff+dayMs || nowMs>=a.untilMs)
    return unknown('利用の同意、対象と有効期間を確認してください。')
  if(!id(signal.evidenceId) || a.evidenceId!==signal.evidenceId || !amount(signal.revision,1) ||
    !a.record || !sameRecord(a.record,signal))
    return unknown('使用量の根拠と最新版が一致しません。')
  const ready=(projection:ReturnType<typeof forecastReplenishment>,confidence:'observed'|'reported'|'proxy')=>{
    const {stockoutOn,reorderBy,quantity,action}=projection
    return {state:'forecast',source:signal.source,confidence,evidenceId:signal.evidenceId,revision:signal.revision,
      projection,stockoutOn,reorderBy,quantity,action} as const
  }
  if(signal.source==='declared-estimate'){
    const {quantity,scale,period}=signal
    if(signal.scope!=='all-sites' || a.allSitesPool!==true || plan.history.length ||
      (period!=='day' && period!=='month') || !amount(quantity,1) || ![1,10,100,1000,10000,100000,1000000].includes(scale) ||
      !amount(quantity*(period==='day'?30:1)*12,1))
      return unknown('全拠点の共通在庫、申告期間と使用量を確認してください。')
    return ready(estimateFromRate(buyer,offer,balance,plan,{quantity,scale,days:period==='month'?30:1}),'reported')
  }
  if(signal.scope!=='stock-item' || signal.itemId!==plan.itemId || signal.locationId!==plan.locationId ||
    !isoDay(signal.from) || !isoDay(signal.through) || signal.from>signal.through ||
    Date.parse(signal.through)!==cutoff-dayMs || Date.parse(signal.from)<a.fromMs)
    return unknown('対象の保管場所と前日までの期間を確認してください。')
  if(signal.source==='pos'){
    if(plan.history[0]?.from!==signal.from || plan.history.at(-1)?.through!==signal.through ||
      plan.history.reduce((sum,use)=>sum+use.quantity,0)!==signal.quantity ||
      !sameIds(signal.ids,plan.history.map(use=>use.evidenceId)) || plan.history.some(use=>use.source!=='pos'))
      return unknown('販売記録と実消費の対象期間を確認してください。')
    return ready(forecastReplenishment(buyer,offer,balance,plan),'observed')
  }
  if(signal.source!=='dispatch-estimate' || signal.complete!==true || signal.transfersExcluded!==true ||
    signal.returnsExcluded!==true || signal.assumption!=='same-pace' || plan.history.length)
    return unknown('移動や返品の除外、出庫記録の範囲と推定条件を確認してください。')
  const records=balance.dispatches.filter(d=>d.occurred_on>=signal.from && d.occurred_on<=signal.through)
  if(!sameIds(signal.ids,records.map(d=>d.id)))return unknown('期間内の出庫を照合できません。')
  const quantity=records.reduce((total,d)=>total-d.quantity_delta,0)
  if(!amount(quantity,1) || signal.quantity!==quantity)return unknown('出庫数量と予測の根拠を照合できません。')
  const days=(cutoff-Date.parse(signal.from))/dayMs
  return ready(estimateFromRate(buyer,offer,balance,plan,{quantity,days,scale:1}),'proxy')
}
