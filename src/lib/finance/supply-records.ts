// Server-side adapter for readCurrentOrderSupply. Each owner returns the
// scope read from its own source, not a copy of the caller's lookup key.
import type { SupabaseClient } from '@supabase/supabase-js'
import { stockId } from '../warehouse/stock-ledger'
import { amount, check, id, instantNs, isoDay, stableSnapshot } from './check'
import { readCaseStockItem, readCurrentCaseSupply, readCurrentOrderSupply, readItemInflows, type AssignedStock } from './delivery-balance'
import { matchesPurchaseMaster, type PurchaseReplenishmentReader } from './replenishment'
import type { UsageStatement } from './usage'
import { matchesStockMaster, sameHolding } from './warehouse'

type Report=NonNullable<Awaited<ReturnType<PurchaseReplenishmentReader['current']>>>
type Purchase=Report['purchase']
type Plan=Report['plan']
type Read<T>=(purchase:Purchase)=>Promise<Readonly<{
  purchase:Purchase;invalidated:AbortSignal;record:T
}>|null>

// Commerce supplies only the current declaration, never the purchase,
// inventory scope or permission to use it. Resolve it again on every read.
type ReadDeclaration=(buyer:Report['buyer'],master:Report['master'])=>
  Promise<Readonly<{statement:UsageStatement;invalidated:AbortSignal}>|null>

// The stock item is not a SKU or a grant. Invalidate a projection on a
// revision, withdrawal or a change to membership, even if later restored.
export interface SupplyRecords {
  permission:Read<Pick<Report,'buyer'|'authority'|'stopped'>>
  catalog:Read<Pick<Report,'adopted'|'master'|'offer'>>
  warehouse:Read<Pick<Report,'count'|'links'>>
  inbound:Read<Pick<Report,'ordersVerified'|'itemLines'>&Pick<Plan,'arrivals'>>
  usage:Read<Pick<Report,'signal'>&Pick<Plan,'history'>>
  // A direct declaration reader selects that source only. A case reader
  // is available to multiple products, each with its own signed scope.
  declaration?:ReadDeclaration|null|Readonly<{byPermission:ReadDeclaration}>
  planning:Read<Omit<Plan,'history'|'arrivals'>>
}

type CatalogRead=Awaited<ReturnType<SupplyRecords['catalog']>>

function stockAdoption(purchase:Purchase,adopted:Report['adopted'],master:Report['master']){
  return adopted.clientId===purchase.clientId && adopted.itemId===purchase.itemId && adopted.unit===purchase.unit &&
    adopted.specRevision===purchase.specRevision && [adopted.locationId,adopted.productReference,
      adopted.packingReference,master.product.catalogId].every(id) && matchesPurchaseMaster(purchase,adopted,master)
}

// The server retains the buyer, purchase and adoption shown for this shelf.
// Commerce reauthenticates the buyer and checks their stock unit. No staff
// grant or usage declaration is needed to identify the buyer's own item.
export function bindStockUsageCatalog(scope:Report['buyer'],purchase:Purchase,selected:CatalogRead,
  records:Pick<SupplyRecords,'catalog'>|null){
  const actorId=scope?.actorId,clientId=scope?.clientId,catalog=records?.catalog
  const prior=selected?.invalidated,stamp=stableSnapshot(purchase)
  const edition=stableSnapshot([selected?.record?.adopted,selected?.record?.master])
  function matches(row:NonNullable<CatalogRead>){
    const {master,adopted,offer}=row.record
    return stableSnapshot(row.purchase)===stamp && stableSnapshot([adopted,master])===edition &&
      stockAdoption(purchase,adopted,master) && matchesStockMaster(master,offer)
  }
  return async (owner:Report['buyer'],itemId:string)=>{
    if(typeof window!=='undefined'||!records||typeof catalog!=='function'||!selected||
      !(prior instanceof AbortSignal)||!purchase||purchase.clientId!==clientId||purchase.itemId!==itemId||
      ![actorId,clientId,itemId,purchase.salesId,purchase.dealId,purchase.agreementId,purchase.agreementRevision,
        purchase.orderId,purchase.variantId,purchase.updatedAt].every(id)||!amount(purchase.seq,1)||
      !isoDay(purchase.from)||!isoDay(purchase.asOf))return null
    const current=()=>scope?.role==='client' && scope.actorId===actorId && scope.clientId===clientId &&
      owner?.role==='client' && owner.actorId===actorId && owner.clientId===clientId &&
      records.catalog===catalog && selected.invalidated===prior && !prior.aborted &&
      stableSnapshot(purchase)===stamp && matches(selected)
    try{
      if(!current())return null
      const row=await catalog.call(records,structuredClone(purchase))
      if(!row||!(row.invalidated instanceof AbortSignal)||row.invalidated.aborted||!current()||!matches(row))return null
      const {product,packing}=row.record.master
      const offer=structuredClone({product,packing,price:null})
      const invalidated=AbortSignal.any([prior,row.invalidated])
      return invalidated.aborted?null:{scope:{role:'client' as const,actorId,clientId},itemId,offer,invalidated}
    }catch{return null}
  }
}

// Compose on the assigned server. Only the independent catalog reader
// survives into the buyer's lookup, never the sales session or stock rows.
export async function readCaseUsageCatalog(db:SupabaseClient,dealId:string,from:string,
  scope:Report['buyer'],itemId:string,issue:SupplyIssuer|null){
  if(typeof window!=='undefined'||scope?.role!=='client'||!id(scope.actorId)||!id(scope.clientId)||
    typeof issue!=='function')return null
  const {actorId,clientId}=scope
  const result=await readCaseStockItem(db,dealId,from,clientId,itemId,async purchase=>{
    const {records:{catalog}}=issuedPurchaseSupply({salesId:purchase.salesId,dealId,orderId:purchase.orderId,from},issue)
    const selected=await catalog(purchase)
    return selected && {purchase,selected,catalog}
  })
  if(result.state!=='read'||scope.actorId!==actorId||scope.clientId!==clientId)return null
  const {purchase,selected,catalog}=result.selection
  return selected.invalidated.aborted?null:bindStockUsageCatalog(scope,purchase,selected,{catalog})
}

// The buyer session supplies only its own identity and a shelf item. The
// assignee registry must return a unique current binding or null and revoke
// it on transfer or replacement, even if the old assignment is restored.
export type UsageCatalogAssignment=(scope:Report['buyer'],itemId:string)=>Promise<Readonly<{
  scope:Report['buyer'];itemId:string;db:SupabaseClient;issue:SupplyIssuer;invalidated:AbortSignal
} & Omit<Assignment,'orderId'>>|null>

export function bindAssignedUsageCatalog(resolve:UsageCatalogAssignment|null){
  return async(scope:Report['buyer'],itemId:string)=>{
    if(typeof window!=='undefined'||typeof resolve!=='function'||scope?.role!=='client'||
      !id(scope.actorId)||!id(scope.clientId)||!id(itemId)||!stockId.test(itemId))return null
    const {actorId,clientId}=scope
    const buyer={role:'client' as const,actorId,clientId}
    const sameBuyer=(value:Report['buyer'])=>value?.role==='client'&&value.actorId===actorId&&value.clientId===clientId
    try{
      const assigned=await resolve({...buyer},itemId)
      if(!assigned)return null
      const {salesId,dealId,from,db,issue,invalidated}=assigned
      if(!id(salesId)||!id(dealId)||!isoDay(from)||!db||typeof issue!=='function'||
        !(invalidated instanceof AbortSignal))return null
      const current=()=>sameBuyer(scope)&&sameBuyer(assigned.scope)&&assigned.itemId===itemId&&
        assigned.salesId===salesId&&assigned.dealId===dealId&&assigned.from===from&&
        assigned.db===db&&assigned.issue===issue&&assigned.invalidated===invalidated&&!invalidated.aborted
      if(!current())return null
      // Compare the salesperson authenticated by the case read before
      // opening the catalog. Only the signed receipts determine the PO.
      const lookup=await readCaseUsageCatalog(db,dealId,from,buyer,itemId,async(name,key)=>{
        if(name!=='catalog'||key.salesId!==salesId||key.dealId!==dealId||key.from!==from||!current())return null
        return issue(name,key)
      })
      if(!lookup||!current())return null
      const selected=await lookup(buyer,itemId)
      if(!selected||!current()||selected.invalidated.aborted)return null
      return {...selected,invalidated:AbortSignal.any([invalidated,selected.invalidated])}
    }catch{return null}
  }
}

const reason='発注・在庫の版・利用許可と補充の記録元を確認してください'
export function createSupplyReader(from:string,records:SupplyRecords):PurchaseReplenishmentReader{
  return bindSupply(from,records,records)
}

// Keep the actual owners, not forwarding functions which can silently
// switch to another stocktake or consent provider between the two reads.
function bindSupply(from:string,records:SupplyRecords|PurchaseSupplyRecords,
  arrivals:Pick<SupplyRecords,'inbound'>):PurchaseReplenishmentReader{
  const {permission,catalog,warehouse,planning}=records
  const {inbound}=arrivals
  const receiving='receiving' in records?records.receiving:undefined
  let consumption:SupplyRecords['usage']|undefined
  const configured=records.declaration
  const byPermission=typeof configured==='object'&&configured!==null
  const declaration=byPermission?configured.byPermission:configured
  const bound=()=>records.permission===permission&&records.catalog===catalog&&records.warehouse===warehouse&&
    records.planning===planning&&(!consumption||records.usage===consumption)&&
    arrivals.inbound===inbound&&(records===arrivals||'receiving' in records&&records.receiving===receiving)&&
    records.declaration===configured&&(!byPermission||configured.byPermission===declaration)
  return {source:'record',from,bound,async current(purchase){
    if(typeof window!=='undefined'||!isoDay(from)||purchase.from!==from)return null
    const key=structuredClone(purchase),stamp=stableSnapshot(key)
    const guards:AbortSignal[]=[]
    async function read<T>(owner:Read<T>){
      check(bound(),reason)
      const part=await owner.call(records,{...key})
      check(part && part.invalidated instanceof AbortSignal && !part.invalidated.aborted &&
        stableSnapshot(part.purchase)===stamp && part.record!=null,reason)
      guards.push(part.invalidated)
      return structuredClone(part.record)
    }
    try{
      // Do not ask for the customer's consumption before checking the
      // current grant to this salesperson. estimateUsage rechecks it at use.
      const {buyer,authority:a,stopped}=await read(permission)
      const now=Date.now()
      check(stopped===false && a?.active===true && a.purpose==='replenishment' &&
        buyer.role==='client' && id(buyer.actorId) && buyer.actorId===a.actorId &&
        buyer.clientId===key.clientId && a.clientId===key.clientId && a.salesId===key.salesId &&
        a.itemId===key.itemId && a.specRevision===key.specRevision && a.unit===key.unit && a.record &&
        id(a.consentId) && amount(a.consentRevision,1) && id(a.evidenceId) && id(a.locationId) &&
        amount(a.fromMs) && amount(a.untilMs) && a.fromMs<=now && now<a.untilMs,reason)
      const [{adopted,master,offer},{count,links},{ordersVerified,arrivals,itemLines},plan]=await Promise.all([
        read(catalog),read(warehouse),read(inbound),read(planning),
      ])
      check(ordersVerified===true && Array.isArray(arrivals) && arrivals.every(row=>sameHolding(a,row)) && Array.isArray(links) &&
        count?.verified===true && amount(count.quantity) && id(count.evidenceId) && count.asOf===key.asOf &&
        instantNs(count.updatedAt)===instantNs(key.updatedAt) && plan.consentActive===true &&
        plan.consentId===a.consentId && [plan,count,adopted].every(row=>sameHolding(a,row)) &&
        matchesStockMaster(master,offer) && matchesPurchaseMaster(key,adopted,master) &&
        !guards.some(g=>g.aborted) && Date.now()<a.untilMs,reason)
      check(bound(),reason)
      let signal:Report['signal'],history:Plan['history']
      const expected=a.record
      if(expected.source!=='declared-estimate'){
        check((configured===undefined||byPermission)&&a.scope==='stock-item'&&expected.scope===a.scope&&
          (expected.source==='pos'||expected.source==='dispatch-estimate'),reason)
        consumption??=records.usage
        const usage=await read(consumption)
        check(usage.signal?.source===expected.source,reason)
        signal=usage.signal
        history=usage.history
      }else{
        // Only a single shared holding may use the all-sites rate. Never
        // read POS/dispatch instead of a missing or withdrawn declaration.
        check(declaration && a.scope==='all-sites' && a.allSitesPool===true && plan.asOf===key.asOf &&
          expected.scope===a.scope &&
          expected.clientId===a.clientId && expected.sku===a.sku && expected.specRevision===a.specRevision &&
          expected.packingRevision===a.packingRevision && expected.unit===a.unit &&
          expected.consentId===a.consentId && expected.consentRevision===a.consentRevision &&
          expected.evidenceId===a.evidenceId,reason)
        // Derive the lookup from the current permission and approved catalog.
        // Never forward the shelf, sales assignment, price or expected rate.
        const issued=await declaration({role:'client',clientId:buyer.clientId,actorId:buyer.actorId},
          structuredClone({product:master.product,packing:master.packing}))
        check(issued && issued.invalidated instanceof AbortSignal && !issued.invalidated.aborted &&
          issued.statement?.source==='declared-estimate' && stableSnapshot(issued.statement)===stableSnapshot(a.record),reason)
        guards.push(issued.invalidated)
        signal=structuredClone(issued.statement)
        history=[]
      }
      const invalidated=AbortSignal.any(guards)
      check(bound() && !invalidated.aborted && signal && Array.isArray(history) && Date.now()<a.untilMs &&
        stableSnapshot(purchase)===stamp,reason)
      return {source:'record',purchase:key,invalidated,stopped,buyer,authority:a,adopted,master,offer,
        ...(signal.source==='declared-estimate'?{declaration:true as const}:{}),count,links,ordersVerified,itemLines,signal,plan:{...plan,history,arrivals}}
    }catch{return null}
  }}
}

type Arrival=Plan['arrivals'][number]
type Confirmation=Omit<Arrival,'status'|'quantity'|'eta'> & {lineId:string}
export type PurchaseSupplyRecords=Omit<SupplyRecords,'inbound'> & {
  // #9 has the scheduled date and quantity, but neither a confidence
  // assessment nor evidence that no other order is still outstanding.
  receiving:Read<{ordersVerified:boolean;confirmations:readonly Confirmation[]}>
}

type SourceName=Exclude<keyof PurchaseSupplyRecords,'declaration'>
type Assignment=Pick<Purchase,'salesId'|'dealId'|'orderId'|'from'>
// Server owners publish their own order header and just the requested
// field. A private exercise may retain the six fields in the same row.
// Never infer an empty list of deliveries from a missing receiving owner.
export type IssuedSupplyRow=Readonly<{
  purchase:Purchase
  records:{readonly [K in SourceName]?:NonNullable<Awaited<ReturnType<PurchaseSupplyRecords[K]>>>['record']|null}
}>
export type SupplyIssuer=(name:SourceName,assignment:Assignment)=>Promise<Readonly<{
  rows:readonly IssuedSupplyRow[];invalidated:AbortSignal
}>|null>

type CupLineKey=Readonly<{
  dealId:string;companyId:string;factoryId:string;productId:string;variantId:string
  specRevision:string;quoteId:string;priceRevision:string;quantity:number
}>
type AdoptionPin=Readonly<{key:CupLineKey;originalId:string;decisionId:string}>
type ReadForStock=(selection:Readonly<{id:string;order:string}>)=>Promise<(AdoptionPin & Report['master'] &
  Pick<Purchase,'salesId'|'orderId'|'agreementRevision'> & Readonly<{invalidated?:AbortSignal}>)|null>
type WarehouseCatalog=(assignment:Assignment)=>Promise<(AdoptionPin & Readonly<{
  purchase:Purchase;adopted:Report['adopted'];invalidated:AbortSignal
}>)|null>

// The warehouse retains the exact adoption pinned to the stock item. It
// must invalidate that binding on withdrawal or replacement, even if later
// restored. The order reader independently rechecks the assigned salesperson.
export function bindOrderedStockCatalog(readForStock:ReadForStock,warehouse:WarehouseCatalog):SupplyIssuer{
  return async(name,assignment)=>{
    if(typeof window!=='undefined'||name!=='catalog'||!assignment)return null
    try{
      const {salesId,dealId,orderId,from}=assignment
      if(![salesId,dealId,orderId].every(id)||!isoDay(from))return null
      const row=await warehouse({salesId,dealId,orderId,from})
      if(!row)return null
      const {purchase,adopted,key,originalId,decisionId,invalidated}=row
      if(!(invalidated instanceof AbortSignal)||invalidated.aborted)return null
      // companyId is the deal's client_id, never a billing company.
      if(purchase.salesId!==salesId||purchase.dealId!==dealId||purchase.orderId!==orderId||purchase.from!==from||
        ![purchase.clientId,purchase.agreementId,purchase.agreementRevision,purchase.itemId,purchase.updatedAt,
          key.factoryId,key.productId,key.variantId,key.specRevision,key.quoteId,key.priceRevision,originalId,decisionId].every(id)||
        !amount(purchase.seq,1)||!isoDay(purchase.asOf)||!amount(key.quantity,1)||key.dealId!==dealId||
        key.companyId!==purchase.clientId||key.variantId!==purchase.variantId||key.specRevision!==purchase.specRevision)return null
      const pinned=stableSnapshot(row)
      const selected=await readForStock({id:dealId,order:orderId})
      if(!selected)return null
      const adoption=selected.invalidated
      if(('invalidated' in selected&&!(adoption instanceof AbortSignal))||adoption?.aborted||
        row.invalidated!==invalidated||invalidated.aborted||stableSnapshot(row)!==pinned||
        assignment.salesId!==salesId||assignment.dealId!==dealId||assignment.orderId!==orderId||assignment.from!==from||
        selected.salesId!==salesId||selected.orderId!==orderId||selected.agreementRevision!==purchase.agreementRevision||
        selected.originalId!==originalId||selected.decisionId!==decisionId||stableSnapshot(selected.key)!==stableSnapshot(key))return null
      const master={product:selected.product,packing:selected.packing}
      if(!stockAdoption(purchase,adopted,master))return null
      const catalog={adopted,master,offer:{...master,price:null}}
      const rows=[structuredClone({purchase,records:{catalog}})]
      // The supplier edition can be withdrawn while the warehouse link
      // stays valid. Retain both lifetimes outside the comparable facts.
      const withdrawal=adoption?AbortSignal.any([invalidated,adoption]):invalidated
      if(selected.invalidated!==adoption||row.invalidated!==invalidated||withdrawal.aborted)return null
      return {rows,invalidated:withdrawal}
    }catch{return null}
  }
}

// The logged-in reader resolves the actual agreement, item and stock
// version via #9 before requesting any facts. Send the owners only an
// assigned PO selector, never a stock version to echo as their evidence.
export function issuedPurchaseSupply({salesId,dealId,orderId,from}:Assignment,issue:SupplyIssuer,
  declaration?:ReadDeclaration|null){
  function source<K extends SourceName>(name:K){
    return async (purchase:Purchase)=>{
      if(typeof window!=='undefined'||!isoDay(from)||![salesId,dealId,orderId].every(id)||
        purchase.salesId!==salesId || purchase.dealId!==dealId || purchase.orderId!==orderId || purchase.from!==from)
        return null
      const page=await issue(name,{salesId,dealId,orderId,from})
      if(!page || !(page.invalidated instanceof AbortSignal) || page.invalidated.aborted ||
        !Array.isArray(page.rows) || page.rows.length!==1)return null
      const row:IssuedSupplyRow=page.rows[0]
      if(!row || stableSnapshot(row.purchase)!==stableSnapshot(purchase))return null
      const record=row.records?.[name]
      if(record==null)return null
      return {purchase:structuredClone(row.purchase),invalidated:page.invalidated,record:structuredClone(record)}
    }
  }
  // The consent holder, catalog and warehouse are read before POS.
  // Receiving certifies only completeness and shipment confidence. #9
  // still owns cancellations, replacement lines, dates and posted units.
  const records:PurchaseSupplyRecords={
    permission:source('permission'),catalog:source('catalog'),warehouse:source('warehouse'),
    receiving:source('receiving'),planning:source('planning'),usage:source('usage'),
    ...(declaration!==undefined?{declaration}:{}),
  }
  return {from,records}
}

// The case service resolves the PO list and authenticates its assignee.
// Do not infer an order's source from another order or a missing statement.
export function issuedCaseSupply({salesId,dealId,from}:Omit<Assignment,'orderId'>,issue:SupplyIssuer,
  declaration?:ReadDeclaration|null){
  const choice=declaration&&Object.freeze({byPermission:declaration})
  return {from,forOrder(orderId:string):PurchaseSupplyRecords|null{
    if(typeof window!=='undefined'||!isoDay(from)||![salesId,dealId,orderId].every(id)||typeof issue!=='function')return null
    const {records}=issuedPurchaseSupply({salesId,dealId,orderId,from},issue)
    return choice?{...records,declaration:choice}:records
  }}
}

// Start at the assigned PO, not a caller-selected item. The forward read
// already reconciles customer inspections, goods received and postings.
// Check the reverse item links here: a different PO could otherwise add
// an open shipment without changing this PO or the posted stock version.
function purchaseReader(db:SupabaseClient,dealId:string,orderId:string,from:string,
  records:PurchaseSupplyRecords){
  return bindSupply(from,records,{
    async inbound(purchase){
      const proof=await records.receiving({...purchase})
      check(proof && !proof.invalidated.aborted && stableSnapshot(proof.purchase)===stableSnapshot(purchase) &&
        proof.record.ordersVerified===true && Array.isArray(proof.record.confirmations),reason)
      const confirmations=structuredClone(proof.record.confirmations)
      const remaining=new Map(confirmations.map(c=>[c.lineId,c]))
      check(remaining.size===confirmations.length,reason)
      const lines=await readItemInflows(db,purchase.itemId)
      check(!proof.invalidated.aborted,reason)
      const arrivals:Arrival[]=[]
      for(const row of lines){
        const plan=row.inbound_shipments
        check(id(row.id) && row.item_id===purchase.itemId && row.quantity_unit===purchase.unit &&
          plan && plan.id===row.shipment_id && plan.client_id===purchase.clientId &&
          plan.deal_id===dealId && plan.purchase_order_id===orderId,reason)
        if(plan.status==='received'||plan.status==='cancelled')continue
        const c=remaining.get(row.id)
        check(plan.status==='in_transit' && c && c.shipmentId===plan.id && c.orderId===orderId &&
          plan.updated_at && instantNs(c.updatedAt)===instantNs(plan.updated_at) && amount(row.expected_quantity,1) &&
          (plan.eta_date===null || id(plan.eta_date) && isoDay(plan.eta_date)) &&
          (c.confidence==='confirmed'||c.confidence==='tentative'),reason)
        remaining.delete(row.id)
        arrivals.push({...c,quantity:row.expected_quantity,eta:plan.eta_date,status:'in_transit'})
      }
      check(!remaining.size,reason)
      return {purchase:proof.purchase,invalidated:proof.invalidated,record:{ordersVerified:true,arrivals,itemLines:lines}}
    },
  })
}

export function readPurchaseSupply(db:SupabaseClient,dealId:string,orderId:string,from:string,
  records:PurchaseSupplyRecords){
  return readCurrentOrderSupply(db,dealId,orderId,purchaseReader(db,dealId,orderId,from,records))
}

type Sources=ReturnType<typeof issuedCaseSupply>
export type StockResolver=(actorId:string,dealId:string,orderId:string,key:AssignedStock)=>
  Sources|null|Promise<Sources|null>

// The server resolves owners only for approved POs on the assigned deal.
// Never accept an item list or a production/usage snapshot from the browser.
export function readCaseSupply(db:SupabaseClient,dealId:string,
  ...selection:[from:string,forOrder:Sources['forOrder']]|[selected:{orderId:string;resolve:StockResolver}]){
  const reader=(from:string,forOrder:Sources['forOrder'])=>(orderId:string)=>{
    const records=forOrder(orderId)
    return records && purchaseReader(db,dealId,orderId,from,records)
  }
  if(selection.length===2){
    const [from,forOrder]=selection
    return readCurrentCaseSupply(db,dealId,from,reader(from,forOrder))
  }
  const {orderId,resolve}=selection[0]
  return readCurrentCaseSupply(db,dealId,{orderId,async resolve(key){
    const sources=await resolve(key.salesId,key.dealId,key.orderId,key)
    if(!sources||'records' in sources||typeof sources.forOrder!=='function')return null
    const {from,forOrder}=sources
    return {from,forOrder:reader(from,forOrder)}
  }})
}
