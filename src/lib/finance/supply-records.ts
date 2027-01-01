// Server-side adapter for readCurrentOrderSupply. Each owner returns the
// scope read from its own source, not a copy of the caller's lookup key.
import { amount, check, id, isoDay, stableSnapshot } from './check'
import type { PurchaseReplenishmentReader } from './replenishment'
import { matchesStockMaster, sameHolding } from './warehouse'

type Report=NonNullable<Awaited<ReturnType<PurchaseReplenishmentReader['current']>>>
type Purchase=Report['purchase']
type Plan=Report['plan']
type Read<T>=(purchase:Purchase)=>Promise<Readonly<{
  purchase:Purchase;invalidated:AbortSignal;record:T
}>|null>

// The stock item is not a SKU or a grant. Invalidate a projection on a
// revision, withdrawal or a change to membership, even if later restored.
export interface SupplyRecords {
  permission:Read<Pick<Report,'buyer'|'authority'|'stopped'>>
  catalog:Read<Pick<Report,'adopted'|'master'|'offer'>>
  warehouse:Read<Pick<Report,'count'|'links'>>
  inbound:Read<Pick<Report,'ordersVerified'>&Pick<Plan,'arrivals'>>
  usage:Read<Pick<Report,'signal'>&Pick<Plan,'history'>>
  planning:Read<Omit<Plan,'history'|'arrivals'>>
}

const reason='発注・在庫の版・利用許可と補充の記録元を確認してください'
export function createSupplyReader(from:string,records:SupplyRecords):PurchaseReplenishmentReader{
  return {source:'record',from,async current(purchase){
    if(typeof window!=='undefined'||!isoDay(from)||purchase.from!==from)return null
    const key=structuredClone(purchase),stamp=stableSnapshot(key)
    const guards:AbortSignal[]=[]
    async function read<T>(owner:Read<T>){
      const part=await owner.call(records,{...key})
      check(part && part.invalidated instanceof AbortSignal && !part.invalidated.aborted &&
        stableSnapshot(part.purchase)===stamp && part.record!=null,reason)
      guards.push(part.invalidated)
      return structuredClone(part.record)
    }
    try{
      // Do not ask for the customer's consumption before checking the
      // current grant to this salesperson. estimateUsage rechecks it at use.
      const {buyer,authority:a,stopped}=await read(records.permission)
      const now=Date.now()
      check(stopped===false && a?.active===true && a.purpose==='replenishment' &&
        buyer.role==='client' && id(buyer.actorId) && buyer.actorId===a.actorId &&
        buyer.clientId===key.clientId && a.clientId===key.clientId && a.salesId===key.salesId &&
        a.itemId===key.itemId && a.specRevision===key.specRevision && a.unit===key.unit && a.record &&
        id(a.consentId) && amount(a.consentRevision,1) && id(a.evidenceId) && id(a.locationId) &&
        amount(a.fromMs) && amount(a.untilMs) && a.fromMs<=now && now<a.untilMs,reason)
      const [{adopted,master,offer},{count,links},{ordersVerified,arrivals},plan]=await Promise.all([
        read(records.catalog),read(records.warehouse),read(records.inbound),read(records.planning),
      ])
      check(ordersVerified===true && Array.isArray(arrivals) && Array.isArray(links) &&
        count?.verified===true && amount(count.quantity) && plan.consentActive===true &&
        plan.consentId===a.consentId && [plan,count,adopted].every(row=>sameHolding(a,row)) &&
        matchesStockMaster(master,offer) && adopted.orderId===key.orderId && adopted.variantId===key.variantId &&
        !guards.some(g=>g.aborted) && Date.now()<a.untilMs,reason)
      const {signal,history}=await read(records.usage)
      const invalidated=AbortSignal.any(guards)
      check(!invalidated.aborted && signal && Array.isArray(history) && Date.now()<a.untilMs &&
        stableSnapshot(purchase)===stamp,reason)
      return {source:'record',purchase:key,invalidated,stopped,buyer,authority:a,adopted,master,offer,
        count,links,ordersVerified,signal,plan:{...plan,history,arrivals}}
    }catch{return null}
  }}
}
