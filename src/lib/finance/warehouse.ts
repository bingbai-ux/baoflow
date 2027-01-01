import type { InventoryTxRow } from '../actions/inventory'
import { fitsProduct, type CatalogOffer, type Packing, type PackingKey, type Product } from '../contracts/catalog'
import type { ApprovedOrder, Dispatch, Reservation, Stock } from '../contracts/operations'
import type { ClientScope, StaffScope } from '../contracts/work'
import type { StorageInvoiceSnapshot } from '../utils/storage-invoice'
import { amount, check, id, instantNs, isoDay, stableSnapshot } from './check'
import { stockReview, storageReview, type Consumption, type StorageTerms } from './stock'

// Independently loaded frozen product and packing for this inventory item.
type StockMaster=Readonly<{product:Product;packing:Packing}>
export function matchesStockMaster(master:StockMaster,offer:CatalogOffer){
  return !!master?.product && !!master.packing && !!offer.packing &&
    stableSnapshot(master.product)===stableSnapshot(offer.product) &&
    stableSnapshot(master.packing)===stableSnapshot(offer.packing)
}

type Holding = PackingKey & Readonly<{
  clientId: string; itemId: string; locationId: string; unit: string
}>
type Movement = Pick<InventoryTxRow,'id'|'item_id'|'quantity_unit'|'tx_type'|'quantity_delta'|'occurred_on'|'created_at'>
export type WarehouseMonth = Holding & Readonly<{
  month: string; contractRevision: string; evidenceId: string; verified: boolean
  openingUnits: number; closingUnits: number; countedCartons: number; movements: readonly Movement[]
}>

const holdingKeys=['clientId','itemId','locationId','unit','packingRevision','specRevision','sku'] as const
export function sameHolding(expected:Holding,actual:Holding){
  return !!actual && holdingKeys.every(k=>expected[k]===actual[k])
}

export function packageFor(holding:Holding,offer:CatalogOffer,master:StockMaster) {
  return checkedPackage(holding,offer,master,'synthetic')
}
function checkedPackage(holding:Holding,offer:CatalogOffer,master:StockMaster,basis:'synthetic'|'approved') {
  const {product,packing}=offer
  check((basis==='synthetic'||basis==='approved') && matchesStockMaster(master,offer) &&
    [holding.itemId,holding.locationId,holding.clientId].every(id) &&
    packing && fitsProduct(product,packing) && product.standard===true &&
    product.basis.kind===basis && packing.basis.kind===basis &&
    id(product.basis.reference) && id(packing.basis.reference) &&
    holding.packingRevision===packing.packingRevision && holding.specRevision===product.specRevision &&
    holding.sku===product.sku && holding.unit===product.unit,'商品、梱包の版と保管場所を確認してください')
  return packing
}

// The monthly statement and the lot reconciliation read the same ledger.
export function orderedMovements(holding:Holding,rows:readonly Movement[],through:string,month?:string){
  const end=instantNs(through,'月報または在庫の基準日時と時差を確認してください')
  const seen=new Set<string>()
  const ordered=rows.map(movement=>{
    const at=instantNs(movement.created_at,'月報の入出庫の記録日時と時差を確認してください')
    check(id(movement.id) && !seen.has(movement.id) && movement.item_id===holding.itemId &&
      movement.quantity_unit===holding.unit && typeof movement.occurred_on==='string' && isoDay(movement.occurred_on) &&
      (month===undefined || movement.occurred_on.slice(0,7)===month) && at<=end &&
      ((movement.tx_type==='inbound' && amount(movement.quantity_delta,1)) ||
       (movement.tx_type==='outbound' && Number.isSafeInteger(movement.quantity_delta) && movement.quantity_delta<0)),
    '月報の入出庫に重複、未照合の調整または対象外の明細があります')
    seen.add(movement.id)
    return {movement,at}
  })
  // Inventory history can arrive newest-first. Replay by operating day and
  // creation time, never by array order or an arbitrary UUID tie-break.
  ordered.sort((a,b)=>Date.parse(a.movement.occurred_on)-Date.parse(b.movement.occurred_on) ||
    (a.at===b.at?0:a.at<b.at?-1:1))
  return ordered.map(({movement,at},index)=>{
    const last=ordered[index-1]
    check(!last || last.movement.occurred_on!==movement.occurred_on || last.at<at,'同日の入出庫順を確認してください')
    return movement
  })
}

// One certified month-end statement for the entire bill. Never infer a historical
// carton count from live stock, proposed shipping dates or the order quantity.
type MonthlyTerms=StorageTerms & {taxRate:number; holding:Holding; master:StockMaster}
export function reviewWarehouseBill(actor:StaffScope,offer:CatalogOffer,
  terms:MonthlyTerms,statement:WarehouseMonth,bill:StorageInvoiceSnapshot,basis:'synthetic'|'approved'='synthetic') {
  return checkedMonth(actor,offer,terms,statement,bill,basis)
}
function checkedMonth(actor:StaffScope,offer:CatalogOffer,terms:MonthlyTerms,
  statement:WarehouseMonth,bill:StorageInvoiceSnapshot,basis:'synthetic'|'approved') {
  const packing=checkedPackage(terms.holding,offer,terms.master,basis)
  check(sameHolding(terms.holding,statement) && terms.clientId===statement.clientId &&
    terms.month===statement.month && terms.method==='end_of_month' &&
    statement.contractRevision===terms.revision && statement.verified===true &&
    id(statement.evidenceId) && bill.input.basis===statement.evidenceId && bill.input.tax_rate===terms.taxRate,
  '倉庫の確定月報と契約版・請求根拠が一致しません')
  let units=statement.openingUnits,inbound=0,outbound=0
  check(amount(units) && amount(statement.closingUnits) && amount(statement.countedCartons),
    '月初と月末の実数を確認してください')
  for(const movement of orderedMovements(statement,statement.movements,bill.created_at,statement.month)){
    units+=movement.quantity_delta
    check(amount(units),'入出庫の順序と残数を確認してください')
    if(movement.tx_type==='inbound')inbound++
    else outbound++
  }
  const capacity=statement.countedCartons*packing.unitsPerCarton
  check(units===statement.closingUnits && amount(capacity) && units<=capacity &&
    statement.countedCartons<=units,'保管実績と梱包版、実棚の数が一致しません')
  const review=storageReview(actor,terms,bill,{clientId:statement.clientId,revision:statement.contractRevision,
    month:statement.month,verified:true,cartons:statement.countedCartons,in_count:inbound,out_count:outbound})
  const {length,width,height}=packing.outerMm
  const volumeM3=length*width*height*statement.countedCartons/1e9
  check(Number.isFinite(volumeM3),'梱包の外寸を確認してください')
  return {...review,units,cartons:statement.countedCartons,volumeM3}
}

export type Arrival = Holding & Readonly<{
  orderId: string; shipmentId?: string
  eta: string; quantity: number; confidence: 'confirmed' | 'tentative'
}>
export type Forecast = Holding & Readonly<{
  asOf: string; revision: number; consentId: string; consentActive: boolean
  history: readonly (Consumption & Holding)[]; arrivals: readonly Arrival[]
  leadDays: Readonly<Record<'approval'|'artwork'|'production'|'inspection'|'freight'|'customs'|'local'|'buffer',number>>
  safetyUnits: number; warningDays: number; coverDays: number; minimumUnits: number; multiple: number
}>
export type Balance = Readonly<{
  master:StockMaster; holding: Holding; stock: Stock; reservations: readonly Reservation[]; dispatches: readonly Dispatch[]; counted: number
}>
// Only the assigned PO reader supplies live postings. A monthly report
// or a draft never overrides its own cut-off.
export type ForecastBasis='synthetic'|'approved'|Readonly<{
  kind:'approved';receivedAt?:string;observedAt:string;posted?:readonly Pick<Movement,'id'|'created_at'>[]
}>
const dayMs=86400000
const day=(date:string)=>Date.parse(date)/dayMs
const date=(days:number)=>new Date(days*dayMs).toISOString().slice(0,10)

type Rate = Readonly<{
  quantity:number; scale:number; days:number
  origin:Readonly<{source:'declared-estimate'|'dispatch-estimate';evidenceId:string;revision:number
    consentId:string;consentRevision:number}>
}>

// Only verified actual usage can enter the reviewed reorder flow.
export function forecastReplenishment(buyer:ClientScope,offer:CatalogOffer,balance:Balance,plan:Forecast,
  basis:ForecastBasis='synthetic') {
  return outlook(buyer,offer,balance,plan,null,basis)
}

export type WarehouseContext=Readonly<{
  terms:MonthlyTerms;statement:WarehouseMonth;bill:StorageInvoiceSnapshot;offer:CatalogOffer
  balance:Balance;buyer:ClientScope;plan:Forecast|null
}>

// A customer invoice, inventory movements and a forecast have different clocks.
// Do not treat the monthly closing count as today's stock or dispatches as use.
export function warehouseContext(actor:StaffScope,order:ApprovedOrder,asOf:string,input:WarehouseContext){
  const {terms,statement,bill,offer,balance,buyer,plan}=input
  check((order.source==='synthetic'||order.source==='record') && statement.clientId===order.clientId &&
    balance.stock.deal_id===order.dealId && balance.stock.client_id===order.clientId &&
    balance.stock.id===statement.itemId && sameHolding(statement,balance.holding) &&
    buyer.clientId===order.clientId && isoDay(asOf) && bill.input.issue_date<=asOf &&
    instantNs(bill.created_at)<instantNs(asOf+'T00:00:00+09:00')+BigInt('86400000000000') &&
    (!plan || plan.asOf<=asOf),'保管先の顧客・案件・照合日を確認してください')
  const basis=order.source==='record'?'approved':'synthetic'
  const month=checkedMonth(actor,offer,terms,statement,bill,basis)
  const shipments=statement.movements.filter(m=>m.tx_type==='outbound')
    .map(m=>({id:m.id,on:m.occurred_on,units:-m.quantity_delta}))
  const forecast=plan && outlook(buyer,offer,balance,plan,null,basis)
  return {month:statement.month,contractRevision:statement.contractRevision,evidenceId:statement.evidenceId,
    invoiceRevision:bill.version,invoiceJpy:month.fees.total,closingUnits:month.units,shipments,
    forecast:forecast && {asOf:forecast.asOf,revision:forecast.revision,available:forecast.available,
      stockoutOn:forecast.stockoutOn,reorderBy:forecast.reorderBy,quantity:forecast.quantity}}
}

// Estimates are always marked for human review, never a draft proposal.
export function estimateFromRate(buyer:ClientScope,offer:CatalogOffer,balance:Balance,plan:Forecast,rate:Rate,
  basis:ForecastBasis='synthetic') {
  check(rate?.origin && !plan.history.length && amount(rate.quantity,1) && amount(rate.scale,1) && amount(rate.days,1),
    '申告や出庫の推定値と実消費を混ぜずに確認してください')
  return outlook(buyer,offer,balance,plan,rate,basis)
}

// The live PO count already includes receipts and dispatches. Never
// count a posted receipt as an ETA or a dispatch as actual consumption.
function outlook(buyer:ClientScope,offer:CatalogOffer,balance:Balance,plan:Forecast,rate:Rate|null,
  source:ForecastBasis='synthetic') {
  const basis=typeof source==='string'?source:source.kind
  checkedPackage(plan,offer,balance.master,basis)
  const {stock,reservations,dispatches,counted}=balance
  const {available}=stockReview(buyer,stock,reservations,dispatches,counted)
  check(sameHolding(plan,balance.holding) && available!==null && amount(counted) && stock.id===plan.itemId && stock.client_id===plan.clientId &&
    stock.unit===plan.unit && plan.consentActive===true && id(plan.consentId),
  '棚卸の保管場所、商品・梱包版、顧客と利用許諾を確認してください')
  const stages=['approval','artwork','production','inspection','freight','customs','local','buffer'] as const
  const lead=stages.reduce((n,k)=>n+plan.leadDays[k],0)
  check(isoDay(plan.asOf) && amount(plan.revision,1) && stages.every(k=>amount(plan.leadDays[k])) &&
    amount(lead) && amount(plan.warningDays) && amount(plan.coverDays,1) &&
    lead+plan.coverDays+plan.warningDays<=730 && amount(plan.safetyUnits) &&
    amount(plan.minimumUnits,1) && amount(plan.multiple,1),'補充条件と確認期間を確認してください')
  const cutoff=instantNs(plan.asOf+(typeof source==='string'?'T00:00:00Z':'T00:00:00+09:00'))
  const updated=instantNs(stock.updated_at)
  const reason='基準日より新しい在庫や出庫実績は使用できません'
  if(typeof source==='string')check(updated<=cutoff,reason)
  else{
    const observed=instantNs(source.observedAt)
    check(basis==='approved' && observed>=cutoff && updated<=observed && observed<cutoff+BigInt('86400000000000'),reason)
    if(source.posted!==undefined){
      const posted=new Map(source.posted.map(m=>[m.id,m.created_at]))
      check(source.receivedAt===undefined && rate?.origin.source==='declared-estimate' &&
        posted.size===source.posted.length && source.posted.some(m=>instantNs(m.created_at)===updated),reason)
      for(const row of dispatches){
        const stamp=posted.get(row.id)
        if(stamp===undefined)check(row.occurred_on<plan.asOf,reason)
        else{
          check(instantNs(stamp)>=cutoff && instantNs(stamp)<=updated &&
            (row.occurred_on===plan.asOf || row.occurred_on===new Date(stamp).toISOString().slice(0,10)),reason)
          posted.delete(row.id)
        }
      }
      check(!posted.size,reason)
    }else check(source.receivedAt===undefined?updated<cutoff:instantNs(source.receivedAt)===updated && updated>=cutoff,reason)
  }
  if(typeof source==='string' || source.posted===undefined)check(dispatches.every(row=>row.occurred_on<plan.asOf),reason)
  const start=day(plan.asOf)
  const evidence=new Set<string>()
  let last:number|undefined,total=0,days=0
  for (const use of plan.history) {
    check(sameHolding(plan,use) &&
      use.consentId===plan.consentId && id(use.evidenceId) && !evidence.has(use.evidenceId) &&
      use.source==='pos' && amount(use.quantity) && isoDay(use.from) &&
      isoDay(use.through) && use.from<=use.through && use.through<plan.asOf &&
      (last===undefined || last+1===day(use.from)),'消費実績の対象、期間、許諾と重複を確認してください')
    last=day(use.through)
    days+=last-day(use.from)+1
    total+=use.quantity
    evidence.add(use.evidenceId)
  }
  if(rate){
    days=rate.days
    total=rate.quantity/rate.scale
  }else check(last===start-1 && amount(total) && amount(total*730),'前日までの実消費の確認が必要です')
  // Ceil only cumulative consumption. A rounded daily figure would compound
  // errors for a fractional monthly declaration shared by all sites.
  const units=BigInt(rate?.quantity??total),divisor=BigInt(days)*BigInt(rate?.scale??1)
  // A private approved supply read can identify each split consignment.
  // Without that identity retain the existing one-arrival-per-order rule.
  const split=basis==='approved' && plan.arrivals.every(a=>id(a.shipmentId))
  const seen=new Set<string>(), arriving=new Map<number,number>()
  let tentative=0
  for(const entry of plan.arrivals){
    const key=split?entry.shipmentId:entry.orderId
    check(sameHolding(plan,entry) && id(entry.orderId) && id(key) && !seen.has(key) && amount(entry.quantity,1) &&
      isoDay(entry.eta) && entry.eta>=plan.asOf &&
      (entry.confidence==='confirmed'||entry.confidence==='tentative'),'入荷予定の対象、重複、確度と到着日を確認してください')
    seen.add(key)
    if(entry.confidence==='tentative'){tentative+=entry.quantity;continue}
    const offset=day(entry.eta)-start
    arriving.set(offset,(arriving.get(offset)??0)+entry.quantity)
  }
  const horizon=lead+plan.warningDays+plan.coverDays
  let supply=available,risk:number|null=null,stockout:number|null=null,shortfall=0
  for(let n=0;n<horizon;n++){
    supply+=arriving.get(n)??0
    const demand=Number((BigInt(n+1)*units+divisor-BigInt(1))/divisor)
    check(amount(demand),'使用量の計算範囲を確認してください')
    const remaining=supply-demand
    check(amount(supply) && Number.isSafeInteger(remaining-plan.safetyUnits),'補充数量の範囲を確認してください')
    if(remaining<0 && stockout===null)stockout=n
    if(remaining<plan.safetyUnits && risk===null)risk=n
    if(risk!==null && n>=lead && n<Math.max(lead,risk)+plan.coverDays)
      shortfall=Math.max(shortfall,plan.safetyUnits-remaining)
  }
  const due=risk===null?null:risk-lead
  const quantity=shortfall===0 || due===null || due>plan.warningDays?0:
    Math.ceil(Math.max(plan.minimumUnits,shortfall)/plan.multiple)*plan.multiple
  check(amount(quantity) && amount(tentative),'入荷予定と発注単位を確認してください')
  // A missed safety deadline or unresolved inbound shipment requires review,
  // even if the first outright shortage is just within today's delivery window.
  const urgent=(stockout!==null && stockout<lead) || (due!==null && due<0) || (quantity>0 && (tentative>0 || rate!==null))
  return {clientId:plan.clientId,itemId:plan.itemId,locationId:plan.locationId,revision:plan.revision,
    sku:plan.sku,specRevision:plan.specRevision,packingRevision:plan.packingRevision,unit:plan.unit,
    asOf:plan.asOf,available,days,total,lead,horizon,tentative,origin:rate?.origin??null,
    stockoutOn:stockout===null?null:date(start+stockout),reorderBy:due===null?null:date(start+due),quantity,
    action:urgent?'review':quantity>0?'propose':'watch'} as const
}
