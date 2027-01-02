import { createHash } from 'node:crypto'
import { isDeepStrictEqual as same } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { InboundLine, InboundShipmentRow } from '../actions/inbound'
import { validFreight, type FreightLine } from '../freight/model'
import { inspectionTotals, isStaffOrder, planAction, segments, type DeliveryPlan, type Queue, type StaffOrder } from '../fulfillment/model'
import { arrivalMessage } from '../handoffs/domain'
import { receiptVariance, trialDelivery, type ForecastPlan } from '../handoffs/forecast'
import { loadHandoffSummaries, readHandoffDetails } from '../handoffs/load'
import { readHandoffPage } from '../handoffs/read-limit'
import { staffFocus } from '../handoffs/signals'
import type { DateEvent, HandoffDetails, HandoffSummary } from '../handoffs/types'
import { artworkId, artworkDigest } from '../process/artwork'
import { addDays, diffDays } from '../process/delivery'
import { validQuantity } from '../process/offer-format'
import { isQuantityUnit } from '../process/package-spec'
import { readSupply, supplyToday } from '../process/supply-terms'

const exact={count:'exact'} as const
const id=(v:unknown):v is string=>typeof v==='string' && artworkId.test(v)
const count=(v:unknown):v is number=>typeof v==='number' && Number.isSafeInteger(v) && v>=0
const instant=(v:unknown):v is string=>typeof v==='string' && Number.isFinite(Date.parse(v))
const day=(v:unknown):v is string=>instant(v) && /^\d{4}-\d\d-\d\d$/.test(v) && new Date(v).toISOString().startsWith(v)
const restricted={dispatch:false,changeAgreement:false} as const
const held=Object.freeze({state:'held',...restricted,next:'担当案件の発注・配送・入庫と納期の最新記録を再確認'} as const)

function check(value:unknown):asserts value {
  if(!value)throw Error('Shipment evidence unavailable or inconsistent')
}

async function rows<T>(query:PromiseLike<{data:T[]|null;count:number|null;error:unknown}>){
  const result=await query
  check(!result.error && Array.isArray(result.data) && result.data.length===result.count)
  return result.data
}

async function assigned(db:SupabaseClient,dealId:string){
  const {data,error}=await db.auth.getUser()
  const actor=data?.user?.id
  check(!error && id(actor))
  const users=await rows(db.from('profiles').select('id,role',exact).eq('id',actor))
  check(users.length===1 && users[0].id===actor && users[0].role==='sales')
  const deals=await rows(db.from('deals').select('id,client_id,sales_user_id,archived_at,simple_status',exact).eq('id',dealId))
  const d=deals[0]
  check(deals.length===1 && d.id===dealId && id(d.client_id) && d.sales_user_id===actor && d.archived_at===null)
  return {actor,dealId,company:d.client_id,status:d.simple_status}
}
type Owner=Awaited<ReturnType<typeof assigned>>
type Inbound=Pick<InboundShipmentRow,'id'|'client_id'|'deal_id'|'status'|'shipped_on'|'eta_date'|'received_at'> & {
  purchase_order_id:string|null
  lines:Pick<InboundLine,'id'|'shipment_id'|'quantity_unit'|'expected_quantity'|'received_quantity'|'expected_cartons'|'received_cartons'>[]
}

function warehouse(s:Inbound, unit:string){
  check(id(s.id) && (s.status==='received'||s.status==='in_transit') &&
    (s.eta_date===null || day(s.eta_date)) && (s.shipped_on===null || day(s.shipped_on)) && s.lines.length===1)
  const l=s.lines[0]
  check(id(l.id) && l.shipment_id===s.id && l.quantity_unit===unit && validQuantity(l.expected_quantity))
  check(s.status==='received' ?
    instant(s.received_at) && count(l.received_quantity) && l.received_quantity<=l.expected_quantity :
    s.received_at===null && l.received_quantity===null)
  // A warehouse receipt is not customer acceptance. Stock can subsequently be
  // pooled: an item ID does not identify this PO's outbound consignment.
  return {id:s.id,status:s.status,expected:l.expected_quantity,received:l.received_quantity,
    shippedOn:s.shipped_on,etaOn:s.eta_date,receivedAt:s.received_at,onward:'unlinked' as const}
}

// Use the original route and inspection records. Never infer a handover from
// scheduled dates, compute a second ETA, or turn a carrier report into receipt.
function direct(plan:DeliveryPlan){
  check(id(plan.id) && validQuantity(plan.quantity) && (plan.method==='air'||plan.method==='sea') &&
    day(plan.pickup_on) && Array.isArray(plan.legs) && Array.isArray(plan.actions) && Array.isArray(plan.reports) &&
    Array.isArray(plan.inspections) && Array.isArray(plan.open) && count(plan.accepted))
  const events=new Map(plan.reports.map(report=>[report.kind,report.occurred_at]))
  check(events.size===plan.reports.length && plan.reports.every(r=>instant(r.occurred_at)))
  const legs=segments.map(segment=>{
    const matches=plan.legs.filter(leg=>leg.segment===segment)
    check(matches.length===1)
    const l=matches[0]
    check(id(l.id) && day(l.due_on) && typeof l.live==='boolean' && typeof l.revoked==='boolean' && !(l.live && l.revoked))
    return {segment,dueOn:l.due_on,assignment:l.revoked?'revoked':l.live?'current':'inactive',
      awaiting:plan.actions.filter(task=>task.segment===segment).map(task=>task.kind)}
  })
  check(plan.legs.length===legs.length && new Set(plan.legs.map(l=>l.id)).size===legs.length)
  const deliveredAt=events.get('carrier_delivered')??null
  const totals=inspectionTotals(plan)
  check(totals && count(totals.remaining) && count(totals.held) && plan.open.every(i=>validQuantity(i.defective)))
  let accepted=0, unresolved=0, latest:string|null=null
  for(const i of plan.inspections){
    check(deliveredAt && day(i.received_on) && i.received_on>=supplyToday(new Date(deliveredAt)) &&
      count(i.accepted) && count(i.defective) && typeof i.recheck==='boolean' && (!i.recheck || i.defective===0))
    accepted+=i.accepted
    unresolved+=i.recheck?-i.accepted:i.defective
    if(i.accepted && (!latest || latest<i.received_on))latest=i.received_on
  }
  check(accepted===plan.accepted && unresolved===totals.held)
  const reported=plan.reports.map(({kind,occurred_at})=>({kind,at:occurred_at}))
  return {id:plan.id,method:plan.method,quantity:plan.quantity,pickupOn:plan.pickup_on,legs,reported,
    dispatchedAt:events.get('factory_dispatched')??null,deliveredAt,
    accepted,held:totals.held,uninspected:totals.remaining,acceptedOn:totals.complete?latest:null,
    next:planAction('staff',plan)}
}

type Purchase={id:string;deal_id:string;factory_id:string;source_quote_id:string;status:string;quantity:number;
  unit:string;units:number;revision:string;variant:string;supply:unknown
  agreement:string;perCarton:number;width:number;height:number;depth:number;gross:number;productionDays:number|null}

// Only #9's reviewed actual record covers a quote's *complete* set of plans.
// A rate class or a saved estimate is not an invoice, customs proof or surcharge.
function freightFor(po:Purchase,plans:ReturnType<typeof direct>[],lines:FreightLine[]){
  const matched=lines.filter(row=>row.id===po.source_quote_id)
  const row=matched[0]
  if(matched.length!==1 || row.expected.state!=='actual' || !id(row.expected.actual) || !row.actual)return null
  const b=row.expected.basis as FreightLine['expected']['basis'] & {factory_id:string;variant_id:string}
  const records=row.expected.plans
  if(b.factory_id!==po.factory_id || b.variant_id!==po.variant || b.spec_revision!==po.revision ||
    b.unit!==po.unit || b.quantity!==po.quantity || !records || records.length!==plans.length ||
    !plans.length || plans.some(p=>!p.acceptedOn || records.filter(r=>r.id===p.id && r.quantity===p.quantity).length!==1) ||
    plans.reduce((n,p)=>n+p.quantity,0)!==po.quantity || !validQuantity(row.actual.version))return null
  return {revision:row.actual.version,recorded:true as const}
}

type Consignment = Readonly<{id:string;quantity:number} & (
  {kind:'direct';clearanceId:string;revision:number} | {kind:'warehouse';lineId:string}
)>
type OrderLink = Readonly<{dealId:string;companyId:string;orderId:string;factoryId:string;quoteId:string;
  specRevision:string;variantId:string;agreementRevision:string;quantity:number;unit:string}>
type Bill=Readonly<{provider_id:string;invoice:string;line:string;currency:string;total:string;extra:string}>
type Original=Readonly<{
  purchase:OrderLink;route:Consignment;id:string;revision:number;sha256:string;status:'approved'|'pending'|'revoked'
  etaOn:string|null
  // Optional current carrier update, delivered only to the assigned reader.
  // etaOn above remains the customer delivery estimate, never a port ETA.
  transit?:Readonly<{actorId:string;planId:string;verifiedOn:string;japanExpectedOn:string|null
    customsExpectedFrom:string|null;customsExpectedBy:string|null}>|null
  rate:{offerId:string;priceRevision:string;version:number;providerId:string;method:'sea'|'air';chargeableKg:string}|null
  measured:{cartons:number;grossGrams:number;volumeMm3:number}|null
  handover:{incoterm:string;place:string;dispatchedAt:string;receivedAt:string;domesticAt:string|null}|null
  importerId:string|null
  customs:{importerId:string;permit:string;permittedAt:string}|null
  billing:{actualId:string;version:number;entries:readonly Bill[]}|null
}>

// Resolve the current independently approved manifest, import and invoice
// records on the server. Never construct them by copying the lookup keys.
export type ReadShipmentOriginals=(request:Readonly<{
  actorId:string;purchase:OrderLink;routes:readonly Consignment[]
}>)=>Promise<readonly Original[]|null>

const status=(match:unknown)=>match?'matched' as const:'unverified' as const
const present=(v:unknown):v is string=>typeof v==='string' && !!v.trim()
// #9 uses decimal strings with up to ten fractional digits. Preserve exact
// quantities when adding split chargeable weights. Blank extra is not zero.
function decimal(s:unknown){
  if(typeof s!=='string'||!/^(0|[1-9]\d{0,11})(\.\d{1,10})?$/.test(s))return null
  const [whole,part='']=s.split('.')
  return BigInt(whole+part.padEnd(10,'0'))
}
function invoiceKey(b:Bill){
  check(id(b.provider_id) && present(b.invoice) && present(b.line) && ['USD','JPY','CNY'].includes(b.currency))
  return JSON.stringify([b.provider_id,b.invoice.replace(/\s/g,'').toLowerCase(),b.line.replace(/\s/g,'').toLowerCase()])
}

// Only a complete, disjoint allocation can be reconciled. Extra is already
// part of total. No split by quantity, currency conversion or second charge.
function invoices(line:FreightLine|undefined,records:(Original|undefined)[]){
  const bill=line?.actual, actual=line?.expected.actual
  if(!bill || !id(actual) || !Array.isArray(bill.data?.entries) || !bill.data.entries.length)return false
  const parts=records.map(row=>row?.billing)
  if(parts.some(p=>!p || p.actualId!==actual || p.version!==bill.version ||
      !Array.isArray(p.entries) || !p.entries.length))return false
  const entries=parts.flatMap(p=>p!.entries)
  const index=new Map(entries.map(b=>[invoiceKey(b),b]))
  if(index.size!==entries.length || index.size!==bill.data.entries.length)return false
  return bill.data.entries.every(raw=>{
    const key=invoiceKey(raw as Bill),source=index.get(key)
    const total=decimal(raw.total),extra=decimal(raw.extra)
    return source && index.delete(key) && total!==null && extra!==null && extra<=total &&
      source.currency===raw.currency && decimal(source.total)===total && decimal(source.extra)===extra
  })
}

function loadSize(po:Purchase,quantity:number,cartons:number|null|undefined){
  // Do not treat the last part-filled box as a full one. Keep all axes
  // and mass in the source units; compare only lossless integer conversions.
  if(po.unit!=='個' || !validQuantity(cartons) || !validQuantity(po.perCarton) || po.perCarton*cartons!==quantity ||
    ![po.width,po.height,po.depth,po.gross].every(Number.isFinite))return null
  const edges=[po.width,po.height,po.depth].map(cm=>cm*10)
  const grams=po.gross*1000
  const volumeMm3=edges.reduce((v,e)=>v*e,cartons)
  const grossGrams=grams*cartons
  if(![...edges,grams,grossGrams,volumeMm3].every(validQuantity))return null
  return {cartons,grossGrams,volumeMm3}
}

// A carrier estimate, a logistics report and a matched import permit have
// different owners. Missing earlier milestones cannot be reconstructed from
// a later delivery. Expose dates and the basis only, never permit references.
function arrivalProgress(owner:Owner,plan:DeliveryPlan,row:Original|undefined,matched:boolean,asOf:string){
  const reported=(kind:DeliveryPlan['reports'][number]['kind'])=>{
    const report=plan.reports.find(r=>r.kind===kind)
    return report?supplyToday(new Date(report.occurred_at)):null
  }
  const japanArrivedOn=reported('japan_arrived'),customsReportedOn=reported('import_permit')
  const delivered=reported('carrier_delivered'),domestic=reported('out_for_delivery')
  const factoryDispatchedOn=reported('factory_dispatched'),internationalDepartedOn=reported('international_departed')
  const original=row?.status==='approved'?row:null
  const notice=original?.transit
  const scoped=notice&&notice.actorId===owner.actor&&notice.planId===plan.id
  const verifiedOn=scoped&&day(notice.verifiedOn)&&notice.verifiedOn<=asOf?notice.verifiedOn:null
  const japan=notice?.japanExpectedOn??null,from=notice?.customsExpectedFrom??null,by=notice?.customsExpectedBy??null
  const gate=japanArrivedOn??japan
  const passed=!!(customsReportedOn||domestic||delivered)
  // A downstream report retires this plan's pre-dispatch timetable. Do
  // not use its date to fill a missing factory or international departure.
  const hasTransportReport=!!(factoryDispatchedOn||reported('china_received')||internationalDepartedOn||japanArrivedOn||passed)
  // An obsolete or conflicting notice cannot move another shipment's dates.
  // A legacy manifest without a notice still owns its original delivery ETA.
  function problem(){
    if(!row)return 'missing'
    if(!original)return 'unapproved'
    if(!notice)return null
    if(!scoped)return 'scope'
    if(!verifiedOn)return 'invalid'
    if(verifiedOn!==asOf)return 'stale'
    if(![japan,from,by].every(v=>v===null||day(v))||from&&(!by||from>by))return 'inconsistent'
    if(!passed&&gate&&by&&gate>(from??by))return 'inconsistent'
    if(!passed&&original.etaOn&&(by&&by>original.etaOn||!japanArrivedOn&&japan&&japan>original.etaOn))return 'inconsistent'
    return null
  }
  const issue=problem()
  const etaOn=!issue&&!delivered&&day(original?.etaOn)&&original.etaOn>=asOf?original.etaOn:null
  const pending=hasTransportReport&&!issue&&!passed
  const japanExpectedOn=pending&&!japanArrivedOn&&japan&&japan>=asOf?japan:null
  const customsExpectedBy=pending&&by&&by>=asOf?by:null
  const customsClearedOn=matched?customsReportedOn:null
  return {hasTransportReport,factoryDispatchedOn,internationalDepartedOn,etaOn,japanArrivedOn,japanExpectedOn,
    customsReportedOn,customsClearedOn,
    customsExpectedFrom:customsExpectedBy?from:null,customsExpectedBy,
    basis:{source:original&&!issue?'manifest' as const:null,version:original&&!issue?original.revision:null,verifiedOn},
    unconfirmed:{
      japan:japanArrivedOn||japanExpectedOn?null:issue??(passed?'not-reported':japan&&japan<asOf?'stale':'missing'),
      customs:customsClearedOn||customsExpectedBy?null:customsReportedOn?'permit-unverified':
        issue??(passed?'not-reported':by&&by<asOf?'stale':'missing'),
      delivery:delivered||etaOn?null:issue??(day(original?.etaOn)&&original.etaOn<asOf?'stale':'missing'),
    }}
}

async function reconcileOrder(owner:Owner,po:Purchase,directs:DeliveryPlan[],incoming:Inbound[],costs:FreightLine[],
  view:{unallocated:number;plans:ReturnType<typeof direct>[];warehouse:ReturnType<typeof warehouse>[];
    freightRecord:ReturnType<typeof freightFor>},read?:ReadShipmentOriginals|null){
  const purchase:OrderLink={dealId:po.deal_id,companyId:owner.company,orderId:po.id,factoryId:po.factory_id,
    quoteId:po.source_quote_id,specRevision:po.revision,variantId:po.variant,agreementRevision:po.agreement,
    quantity:po.quantity,unit:po.unit}
  const routes:Consignment[]=[
    ...directs.map(p=>({kind:'direct' as const,id:p.id,quantity:p.quantity,clearanceId:p.clearance_id!,revision:p.revision!})),
    ...incoming.map(w=>({kind:'warehouse' as const,id:w.id,quantity:w.lines[0].expected_quantity,lineId:w.lines[0].id})),
  ]
  const covered=routes.length>0 && view.unallocated===0
  const linked=id(po.agreement) && routes.every(r=>r.kind==='warehouse' || id(r.clearanceId)&&validQuantity(r.revision))
  const raw=read && routes.length && linked?
    structuredClone(await read(structuredClone({actorId:owner.actor,purchase,routes}))):null
  check(raw===null || Array.isArray(raw))
  const originals=new Map<string,Original>()
  const routeKey=(r:Consignment)=>r.kind+'/'+r.id
  const documents=new Set<string>()
  for(const row of raw??[]){
    check(same(row.purchase,purchase) && routes.some(r=>same(r,row.route)) &&
      id(row.id) && validQuantity(row.revision) && typeof row.sha256==='string' && artworkDigest.test(row.sha256) &&
      !documents.has(row.id) && !originals.has(routeKey(row.route)))
    documents.add(row.id)
    originals.set(routeKey(row.route),row)
  }
  const approved=routes.map(r=>originals.get(routeKey(r))).map(row=>row?.status==='approved'?row:undefined)
  const candidates=costs.filter(c=>c.id===po.source_quote_id)
  const line=candidates.length===1?candidates[0]:undefined
  const expected=line?.expected,basis=expected?.basis as (FreightLine['expected']['basis'] & {factory_id:string;variant_id:string})|undefined
  const rate=line?.rate,data=rate?.data
  // The approved offer freezes rate.version. expected.head may already
  // refer to a newer quote. Never select by that pointer or by amount.
  const frozen=expected && ['receiving','actual'].includes(expected.state) && id(expected.offer) &&
    basis && basis.factory_id===po.factory_id && basis.variant_id===po.variant && basis.spec_revision===po.revision &&
    basis.quantity===po.quantity && basis.unit===po.unit && id(basis.price_revision) &&
    line?.classification==='contract' && rate && validQuantity(rate.version) &&
    data?.classification==='contract' && id(data.provider_id) && (data.method==='sea'||data.method==='air') &&
    data.method===basis.method && day(data.applies_on) && day(data.valid_from) && day(data.valid_to) &&
    data.valid_from<=data.applies_on && data.applies_on<=data.valid_to && present(data.source)
  const weights=approved.map(row=>decimal(row?.rate?.chargeableKg))
  const sum=weights.reduce<bigint>((n,w)=>n+(w??BigInt(0)),BigInt(0))
  const aligned=approved.map((o,i)=>!!(frozen && o?.rate && o.rate.version===rate.version &&
    o.rate.offerId===expected.offer && o.rate.priceRevision===basis.price_revision &&
    o.rate.providerId===data.provider_id && o.rate.method===data.method && (!directs[i] || directs[i].method===data.method)))
  const rated=covered && aligned.every(Boolean) && weights.every(w=>w!==null && w>BigInt(0)) && sum===decimal(data?.chargeable_kg)
  const billed=rated && !!view.freightRecord && invoices(line,approved)
  const terms=readSupply(po.supply)
  const rows=routes.map((route,i)=>{
    const original=approved[i],plan=directs[i],p=view.plans[i],w=view.warehouse[i-directs.length]
    const inbound=incoming[i-directs.length]?.lines[0]
    const cartons=plan?.cartons??inbound?.expected_cartons
    const size=loadSize(po,route.quantity,cartons)
    const measured=!!size && same(original?.measured,size) && (!w || w.status!=='received' ||
      w.expected===w.received && inbound.received_cartons===cartons)
    const transfer=original?.handover
    const received=plan?.reports.find(r=>r.kind==='china_received')
    const domestic=plan?.reports.find(r=>r.kind==='out_for_delivery')
    const permit=plan?.reports.find(r=>r.kind==='import_permit')
    const arrived=plan?.reports.find(r=>r.kind==='japan_arrived')
    const clearance=original?.customs
    const handed=terms && transfer && transfer.incoterm===terms.incoterm && transfer.place===terms.named_place &&
      instant(transfer.dispatchedAt) && instant(transfer.receivedAt) &&
      Date.parse(transfer.receivedAt)>=Date.parse(transfer.dispatchedAt) &&
      (p ? transfer.dispatchedAt===p.dispatchedAt && transfer.receivedAt===received?.occurred_at &&
        domestic && transfer.domesticAt===domestic.occurred_at && (!p.deliveredAt || Date.parse(domestic.occurred_at)<=Date.parse(p.deliveredAt)) :
        transfer.domesticAt===null && w.shippedOn===supplyToday(new Date(transfer.dispatchedAt)) && transfer.receivedAt===w.receivedAt)
    const importer=id(original?.importerId) && original.importerId===clearance?.importerId
    const customs=importer && clearance && present(clearance.permit) && instant(clearance.permittedAt) &&
      (p ? permit?.reference===clearance.permit && permit.occurred_at===clearance.permittedAt &&
        (!arrived || Date.parse(arrived.occurred_at)<=Date.parse(permit.occurred_at)) &&
        (!domestic || Date.parse(permit.occurred_at)<=Date.parse(domestic.occurred_at)) :
        w.receivedAt && Date.parse(clearance.permittedAt)<=Date.parse(w.receivedAt))
    const deliveredOn=p?.deliveredAt?supplyToday(new Date(p.deliveredAt)):null
    // Warehouse arrival is never a forecast for the final customer.
    const arrival=plan?arrivalProgress(owner,plan,originals.get(routeKey(route)),!!customs,supplyToday()):null
    const etaOn=arrival?.etaOn??null
    return {id:route.id,kind:route.kind,quantity:route.quantity,approved:!!original,arrival,
      rate:status(aligned[i]),packing:size,measurements:status(measured),handover:status(handed),
      importer:status(importer),customs:status(customs),additionalCharges:status(billed),
      etaOn,deliveredOn,acceptedOn:p?.acceptedOn??null}
  })
  const last=(days:(string|null)[])=>covered && days.every(day=>day!==null)?days.sort().at(-1)??null:null
  const deliveredOn=last(rows.map(row=>row.deliveredOn)),acceptedOn=last(rows.map(row=>row.acceptedOn))
  const etaOn=deliveredOn?null:last(rows.map(row=>row.deliveredOn??row.etaOn))
  const originalsStatus={freight:status(billed && rows.every(r=>r.measurements==='matched')),
    customs:status(covered && rows.every(r=>r.customs==='matched')),additionalCharges:status(billed)}
  const matched=acceptedOn && originalsStatus.freight==='matched' && originalsStatus.customs==='matched' &&
    rows.every(r=>r.handover==='matched')
  const result={orderId:po.id,state:matched?'matched' as const:'held' as const,
    rateRevision:frozen?rate.version:null,actualRevision:view.freightRecord?.revision??null,
    routes:rows,chargeableWeight:status(rated),originals:originalsStatus,etaOn,deliveredOn,acceptedOn}
  // Keep the private records only for the second consistency read.
  return {result,raw,line,purchase}
}

type TimetableKey=Readonly<{
  purchase:OrderLink;agreementId:string;seq:number;priceRevision:string;termsId:string;termsVersion:number
  revision?:Readonly<{invitationId:string;dateId:string|null}>
  updatedAt:string|null;shippingUpdatedAt:string|null;asOf:string
  plans:readonly {id:string;lotId:string;quantity:number;method:string;pickupOn:string;clearanceId:string;revision:number}[]
}>
// Only the current reviewed carrier calendar. Each chosen trip belongs to
// exactly one plan. Production, QC and agreed dates are read separately.
export type ReadShipmentDates=(request:Readonly<{actorId:string;key:TimetableKey}>)=>Promise<Readonly<{
  key:TimetableKey;version:number;status:'approved'|'pending'|'withdrawn'
  trips:readonly {planId:string;calendar:Omit<ForecastPlan,'production'|'quality'|'target'>}[]
}>|null>

// The #9 promise belongs to the whole case. No PO, shipment or carrier estimate
// can create one. Read the original proposals too, even across a page boundary.
async function caseDates(db:SupabaseClient,owner:Owner,s:HandoffSummary){
  const events:DateEvent[]=[]
  const seen=new Set<string>()
  let cursor:string|null=null,head:HandoffDetails|undefined
  const fields=['firstForecastOn','originalOn','agreedOn','proposedOn','etaFrom','etaOn','actualOn',
    'updatedAt','nextUpdateAt','dateIssue','planCount','receivedCount','partial'] as const
  do{
    const page=await readHandoffPage(()=>db.rpc('phase1_handoff_details',
      {p_deal_id:owner.dealId,p_audience:'staff',p_before:cursor}))
    const d=readHandoffDetails(page.data,'staff')
    check(!page.error && d && !d.readonly && fields.every(k=>d.summary[k]===s[k]))
    if(!head){
      check(d.summary.criteriaClient===owner.company && d.dateId===(d.dates[0]?.id??null))
      head=d
    }else check(d.dateId===head.dateId && d.dates.length>0)
    for(const e of d.dates){
      check(!seen.has(e.id) && (e.kind==='request' || day(e.day)))
      seen.add(e.id)
      events.push(e)
    }
    check(!d.moreDates || d.dates.length===20)
    cursor=d.moreDates?d.dates.at(-1)!.id:null
  }while(cursor)

  const forecasts=events.filter(e=>e.kind==='forecast')
  const published=forecasts[0]
  check((forecasts.at(-1)?.day??null)===s.firstForecastOn && (published?.day??null)===s.etaOn &&
    (published?.from??null)===s.etaFrom && published?.id===head.publication?.id &&
    (published?.nextAt??null)===s.nextUpdateAt)
  const promises=events.flatMap((event,index)=>{
    if(event.kind!=='accept' && event.kind!=='decline')return []
    const proposal=events[index+1]
    // #9 accepts or declines only the immediately preceding proposal.
    check(proposal?.kind==='propose' && proposal.day===event.day && event.basis==='client' &&
      instant(proposal.nextAt) && Date.parse(event.at)<=Date.parse(proposal.nextAt))
    return event.kind==='accept'?[{id:event.id,proposalId:proposal.id,on:event.day,at:event.at}]:[]
  })
  check((promises.at(-1)?.on??null)===s.originalOn && (promises[0]?.on??null)===s.agreedOn)
  const latest=events[0]
  if(s.proposedOn)check(latest?.kind==='propose' && latest.day===s.proposedOn &&
    instant(latest.nextAt) && Date.parse(latest.nextAt)>Date.now() && !s.actualOn)
  const index=events.findIndex(e=>e.kind==='propose')
  const proposal=events[index],answer=events[index-1]
  const decision=answer?.kind==='accept'||answer?.kind==='decline'?answer:null
  // Only identifiers and dates leave the private projection. Never return
  // reasons, staff evidence, contact details or other teams' work.
  return {dateId:head.dateId,original:promises.at(-1)??null,current:promises[0]??null,
    previous:promises[1]??null,latestProposal:proposal?{id:proposal.id,on:proposal.day,
      deadline:proposal.nextAt,decisionId:decision?.id??null,
      state:decision?.kind??(index!==0?'superseded':s.proposedOn?'pending':s.dateIssue==='expired'?'expired':'closed')}:null,
    published:published?{id:published.id,from:published.from,on:published.day,previousOn:forecasts[1]?.day??null,
      nextUpdateAt:published.nextAt,stale:arrivalMessage(s,Date.now()).stale}:null}
}

async function purchaseDates(db:SupabaseClient,owner:Owner,po:Purchase,order:StaffOrder,
  audit:Awaited<ReturnType<typeof reconcileOrder>>,s:HandoffSummary,read:ReadShipmentDates|null,history:boolean){
  const asOf=supplyToday()
  const [signed,answers,agreed,starts,stored]=await Promise.all([
    rows(db.from('order_agreements').select('id,deal_id,status,seq,revision:snapshot->>revision,lines:snapshot->lines',exact)
      .eq('deal_id',po.deal_id).eq('status','agreed')),
    rows(db.from('deal_quotes').select(`id,deal_id,status,variant_id,factory_id,quantity,quantity_unit,spec_revision,price_revision,
      invitation:factory_response->>invitation_id,days:factory_response->line->production_lead_days,
      variant:factory_response->line->>variant_id,spec:factory_response->line->>spec_revision,
      units:factory_response->line->quantity,unit:factory_response->line->>quantity_unit`,exact)
      .eq('id',po.source_quote_id).eq('deal_id',po.deal_id)),
    rows(db.from('factory_terms_agreements').select('order_id,terms_id',exact).eq('order_id',po.id)),
    rows(db.from('factory_production_starts').select('order_id,terms_id,started_on,expected_completion_on',exact)
      .eq('order_id',po.id)),
    rows(db.from('fulfillment_lots').select(`id,deal_id,order_id,quantity,unit,submission_id,
      completion:factory_qc_submissions(id,order_id,version,completed_on,
        review:factory_qc_reviews(order_id,submission_id,decision,created_at))`,exact)
      .eq('order_id',po.id).order('id')),
  ])
  const [a]=signed,[q]=answers,[approved]=agreed,[start]=starts
  check(signed.length===1 && a.deal_id===po.deal_id && a.status==='agreed' && id(a.id) && validQuantity(a.seq) &&
    id(po.agreement) && a.revision===po.agreement && Array.isArray(a.lines) && answers.length===1 &&
    q.deal_id===po.deal_id && q.id===po.source_quote_id && q.factory_id===po.factory_id &&
    q.status==='approved' && id(q.invitation) && id(q.price_revision) && q.variant_id===po.variant &&
    q.variant===po.variant && q.spec_revision===po.revision && q.spec===po.revision && q.quantity===po.quantity &&
    q.units===po.quantity && q.quantity_unit===po.unit && q.unit===po.unit &&
    count(q.days) && q.days===po.productionDays)
  const selected=a.lines.filter(line=>line && typeof line==='object' && !Array.isArray(line) && line.quote_id===q.id)
  const [line]=selected
  check(selected.length===1 && line && typeof line==='object' && !Array.isArray(line) &&
    line.price_revision===q.price_revision && line.quantity===po.quantity && line.quantity_unit===po.unit &&
    (line.spec_revision===undefined||line.spec_revision===po.revision))
  check(agreed.length===1 && approved.order_id===po.id && id(approved.terms_id) && starts.length===1 &&
    start.order_id===po.id && start.terms_id===approved.terms_id && day(start.started_on) && start.started_on<=asOf)
  const terms=await rows(db.from('factory_final_terms').select('id,order_id,version,lead_days',exact)
    .eq('id',approved.terms_id).eq('order_id',po.id))
  const [t]=terms
  check(terms.length===1 && t.id===approved.terms_id && t.order_id===po.id && validQuantity(t.version) &&
    validQuantity(t.lead_days) && t.lead_days<=365 && start.expected_completion_on===addDays(start.started_on,t.lead_days))
  const lots=new Map(order.lots.map(l=>[l.id,l]))
  check(lots.size===order.lots.length && stored.length===lots.size)
  const production=stored.map(l=>{
    // The unique submission FK can be represented as a to-one relationship.
    const original=lots.get(l.id)
    const done=Array.isArray(l.completion)?(l.completion.length===1?l.completion[0]:null):l.completion
    check(done)
    const qc=Array.isArray(done.review)?(done.review.length===1?done.review[0]:null):done.review
    check(original && id(l.id) && l.deal_id===po.deal_id && l.order_id===po.id && l.unit===po.unit &&
      l.quantity===original.quantity && validQuantity(l.quantity) && count(original.remaining) &&
      original.remaining+order.plans.filter(p=>p.lot_id===l.id).reduce((n,p)=>n+p.quantity,0)===l.quantity &&
      done.id===l.submission_id && id(done.id) && done.order_id===po.id && validQuantity(done.version) &&
      day(done.completed_on) && done.completed_on>=start.started_on && qc?.order_id===po.id &&
      qc.submission_id===done.id && qc.decision==='approved' && instant(qc.created_at))
    const qualityOn=supplyToday(new Date(qc.created_at))
    check(done.completed_on<=qualityOn && qualityOn<=asOf)
    lots.delete(l.id)
    return {lotId:l.id,quantity:l.quantity,version:done.version,completedOn:done.completed_on,qualityOn}
  })
  check(!lots.size && production.reduce((n,l)=>n+l.quantity,0)<=po.quantity)
  const plans=order.plans.map(p=>{
    check(id(p.lot_id) && production.some(l=>l.lotId===p.lot_id) && id(p.clearance_id) &&
      validQuantity(p.revision) && day(p.pickup_on))
    return {id:p.id,lotId:p.lot_id,quantity:p.quantity,method:p.method,pickupOn:p.pickup_on,
      clearanceId:p.clearance_id,revision:p.revision}
  })
  const revisions=history?await caseDates(db,owner,s):null
  const key:TimetableKey={purchase:audit.purchase,agreementId:a.id,seq:a.seq,priceRevision:q.price_revision,
    ...(revisions?{revision:{invitationId:q.invitation,dateId:revisions.dateId}}:{}),
    termsId:t.id,termsVersion:t.version,updatedAt:s.updatedAt,shippingUpdatedAt:s.shippingUpdatedAt??null,asOf,plans}
  const original=read?structuredClone(await read({actorId:owner.actor,key:structuredClone(key)})):null
  check(original===null || same(original.key,key) && validQuantity(original.version) && Array.isArray(original.trips) &&
    new Set(original.trips.map(r=>r.planId)).size===original.trips.length &&
    original.trips.every(r=>plans.some(p=>p.id===r.planId)))
  const forecasts=order.plans.map((plan,index)=>{
    const route=audit.result.routes[index],keyPlan=plans[index]
    const lot=production.find(l=>l.lotId===keyPlan.lotId)!
    const arrival=route.arrival
    check(arrival&&route.kind==='direct'&&route.id===plan.id)
    const trip=original?.status==='approved'?original.trips.find(r=>r.planId===plan.id):null
    let estimate=null
    const reported=arrival.hasTransportReport
    if(trip && !reported && order.qc_current && plan.dispatch_ready){
      const c=trip.calendar
      check(c.departures.length===1 && c.departures[0].cutoff>=keyPlan.pickupOn &&
        typeof plan.food?.inspection_required==='boolean' && typeof plan.food.filing_required==='boolean' &&
        c.food===(plan.food.inspection_required?'required':'not_required') &&
        c.filing===(plan.food.filing_required?'required':'not_required'))
      const trial=trialDelivery({...c,production:lot.completedOn,quality:lot.qualityOn,target:s.agreedOn},asOf,1)
      if(!('error' in trial))estimate=trial.selected
    }
    // Once dispatched, only the current carrier record or actual delivery
    // can replace the pre-dispatch trial. Never turn delivery into acceptance.
    const reason=!original?'missing':original.status!=='approved'?'unapproved':!trip?'missing':
      trip.calendar.verifiedOn!==asOf?'stale':!order.qc_current||!plan.dispatch_ready?'not-ready':'inconsistent'
    return {planId:plan.id,lotId:lot.lotId,quantity:plan.quantity,pickupOn:keyPlan.pickupOn,
      factoryDispatchedOn:arrival.factoryDispatchedOn,internationalDepartedOn:arrival.internationalDepartedOn,
      internationalDepartureExpectedOn:estimate?.leaves??null,
      japanArrivedOn:arrival.japanArrivedOn,japanExpectedOn:estimate?.arrives??arrival.japanExpectedOn,
      customsExpectedFrom:estimate?.releaseFrom??arrival.customsExpectedFrom,
      customsExpectedBy:estimate?.release??arrival.customsExpectedBy,
      customsReportedOn:arrival.customsReportedOn,customsClearedOn:arrival.customsClearedOn,
      basis:reported?arrival.basis:{source:estimate?'calendar' as const:null,version:estimate&&original?original.version:null,
        verifiedOn:day(trip?.calendar.verifiedOn)?trip.calendar.verifiedOn:null},
      unconfirmed:reported?arrival.unconfirmed:estimate?{japan:null,customs:null,delivery:null}:
        {japan:reason,customs:reason,delivery:reason},
      deliveryFrom:estimate?.from??null,deliveryBy:reported?route.etaOn:estimate?.day??null,
      deliveredOn:route.deliveredOn,acceptedOn:route.acceptedOn}
  })
  // A lot may leave in several consignments. An unallocated remainder or a
  // warehouse leg cannot inherit the customer's last known direct delivery.
  function last(rows:typeof forecasts,quantity:number,acceptance=false){
    if(rows.reduce((n,p)=>n+p.quantity,0)!==quantity)return null
    const dates=rows.map(p=>acceptance?p.acceptedOn:p.deliveredOn??p.deliveryBy)
    return dates.every(d=>d!==null)?dates.sort().at(-1)??null:null
  }
  const byLot=production.map(l=>{
    const items=forecasts.filter(p=>p.lotId===l.lotId)
    return {...l,finalBy:last(items,l.quantity),acceptedOn:last(items,l.quantity,true)}
  })
  const finalBy=last(forecasts,po.quantity)
  const result={state:finalBy?'checked' as const:'held' as const,quotedDays:q.days,agreedDays:t.lead_days,
    startedOn:start.started_on,expectedCompletionOn:start.expected_completion_on,lots:byLot,plans:forecasts,
    finalBy,agreedOn:s.agreedOn,proposedOn:s.proposedOn,
    ...(revisions?{caseDates:revisions,orderVersion:{orderId:po.id,specRevision:po.revision,
      agreementId:key.agreementId,agreementRevision:po.agreement,quoteId:q.id,invitationId:q.invitation,
      priceRevision:key.priceRevision,termsId:key.termsId,termsVersion:key.termsVersion},
      expectedDeliveryOn:audit.result.deliveredOn?null:finalBy,deliveredOn:audit.result.deliveredOn}:{}),
    differenceDays:finalBy && s.agreedOn?diffDays(s.agreedOn,finalBy):null,acceptedOn:audit.result.acceptedOn}
  return {result,key,original}
}

type ReadMode='case'|'schedule'|'allocation'

function allocation(order:StaffOrder){
  const {approved,reserved,quantity,qc_current:current}=order
  const submission:unknown=order.submission_id,version:unknown=order.qc_version
  check(count(approved) && approved<=quantity && reserved<=approved && typeof current==='boolean')
  // The staff RPC explicitly returns two nulls when it has no approval.
  // Missing fields or a prior approval with a reset count need review.
  if(approved===0)check(!current && submission===null && version===null)
  else check(id(submission) && count(version) && version>0)
  return {submission,version,result:{state:'read',orderId:order.id,specRevision:order.spec_revision,
    unit:order.unit,quantity,unallocated:quantity-reserved,approved,reserved,current,
    available:current?approved-reserved:null,dispatch:false} as const}
}

async function snapshot(db:SupabaseClient,owner:Owner,mode:ReadMode,selected?:string,read?:ReadShipmentOriginals|null,
  dates?:ReadShipmentDates|null){
  const {dealId,company}=owner
  const [ordered,manifest,inbound,calendar,charges]=await Promise.all([
    rows(db.from('factory_purchase_orders').select(`
      id,deal_id,factory_id,status,quantity,source_quote_id,unit:snapshot->>quantity_unit,
      units:snapshot->quantity,revision:snapshot->>spec_revision,variant:snapshot->>variant_id,supply:snapshot->supply_terms,
      agreement:snapshot->>agreement_revision,productionDays:snapshot->production_lead_days,perCarton:snapshot->pcs_per_carton,width:snapshot->carton_width_cm,
      height:snapshot->carton_height_cm,depth:snapshot->carton_depth_cm,gross:snapshot->gross_weight_kg`,exact)
      .eq('deal_id',dealId).eq('status','ordered').order('id')),
    rows(db.from('shipment_plans').select(`
      id,deal_id,client_id,order_id,factory_id,quantity,unit:snapshot->>quantity_unit,method:snapshot->>method`,exact)
      .eq('deal_id',dealId)),
    rows(db.from('inbound_shipments').select(`
      id,deal_id,client_id,purchase_order_id,status,shipped_on,eta_date,received_at,
      lines:inbound_shipment_items(id,shipment_id,quantity_unit,expected_quantity,received_quantity,expected_cartons,received_cartons)`,exact)
      .eq('deal_id',dealId).order('id')),
    loadHandoffSummaries(db,[dealId]),
    db.rpc('phase1_freight',{p_deal_id:dealId}),
  ])
  const orders=ordered as Purchase[]
  const purchaseIds=new Set(orders.map(po=>po.id))
  const warehouseRows=(inbound as Inbound[]).filter(row=>row.status!=='cancelled')
  const planById=new Map(manifest.map(row=>[row.id,row]))
  check(orders.length && (!selected || purchaseIds.has(selected)) && purchaseIds.size===orders.length && !calendar.error && calendar.rows[dealId] &&
    planById.size===manifest.length && new Set(warehouseRows.map(row=>row.id)).size===warehouseRows.length &&
    warehouseRows.every(row=>row.deal_id===dealId && row.client_id===company && id(row.purchase_order_id) &&
      purchaseIds.has(row.purchase_order_id)))
  const costs=!charges.error && validFreight(charges.data) && !charges.data.archived?charges.data.rows:[]
  async function readOrder(po:Purchase){
    check(id(po.id) && id(po.source_quote_id) && id(po.factory_id) && po.status==='ordered' &&
      po.deal_id===dealId && id(po.revision) && id(po.variant) && isQuantityUnit(po.unit) &&
      validQuantity(po.quantity) && po.quantity===po.units)
    const {data,error}=await db.rpc('fulfillment_context_v1',{p_deal_id:dealId,p_order_id:po.id,p_cursor:null})
    const {actor,order}=data as Queue
    check(!error && actor==='staff' && order && isStaffOrder(order) && order.id===po.id && order.deal_id===dealId &&
      order.deal_status===owner.status && order.spec_revision===po.revision && order.unit===po.unit &&
      order.quantity===po.quantity && count(order.reserved) && order.reserved<=po.quantity && Array.isArray(order.plans))
    const plans=order.plans.map(plan=>{
      const row=planById.get(plan.id)
      check(row && row.deal_id===dealId && row.order_id===po.id && row.client_id===company &&
        row.factory_id===po.factory_id && row.quantity===plan.quantity && row.unit===po.unit && row.method===plan.method)
      planById.delete(plan.id)
      return direct(plan)
    })
    const incoming=warehouseRows.filter(w=>w.purchase_order_id===po.id)
    const storage=incoming.map(s=>warehouse(s,po.unit))
    const planned=plans.reduce((sum,p)=>sum+p.quantity,0)
    const booked=storage.reduce((sum,s)=>sum+s.expected,0)
    check(planned+booked===order.reserved)
    // The PO freezes the original handover. Quote expiry governs new orders,
    // not an old consignment. A term alone never proves physical transfer.
    const terms=readSupply(po.supply)
    const handover=terms?{state:'recorded' as const,incoterm:terms.incoterm,place:terms.named_place}
      :{state:'unverified' as const}
    const view={orderId:po.id,specRevision:po.revision,unit:po.unit,quantity:po.quantity,
      unallocated:po.quantity-order.reserved,split:plans.length+storage.length>1,
      handover,plans,warehouse:storage,freightRecord:freightFor(po,plans,costs)}
    const balance=selected===po.id && mode==='allocation'?allocation(order):null
    const audit=selected===po.id && mode!=='allocation'?await reconcileOrder(owner,po,order.plans,incoming,costs,view,read):null
    const timeline=audit && dates!==undefined?await purchaseDates(db,owner,po,order,audit,calendar.rows[dealId],dates,mode==='schedule'):null
    return {view,audit,timeline,balance}
  }
  const result:Awaited<ReturnType<typeof readOrder>>[]=[]
  for(const po of orders)result.push(await readOrder(po))
  check(!planById.size)
  const target=result.find(row=>row.view.orderId===selected)
  return {orders:result.map(row=>row.view),summary:calendar.rows[dealId],source:orders,
    audit:target?.audit??null,timeline:target?.timeline??null,balance:target?.balance??null}
}

type Orders=Awaited<ReturnType<typeof snapshot>>['orders']
function reconcile(orders:Orders,s:HandoffSummary){
  const plans=orders.flatMap(o=>o.plans)
  const done=plans.filter(p=>p.acceptedOn!==null)
  const complete=orders.every(o=>!o.unallocated && !o.warehouse.length) && done.length===plans.length
  const actual=complete ? done.map(p=>p.acceptedOn).sort().at(-1) : null
  check(plans.length===s.planCount && done.length===s.receivedCount && actual===s.actualOn &&
    s.partial===(!complete && plans.some(p=>p.accepted>0)) &&
    [s.desiredOn,s.firstForecastOn,s.originalOn,s.agreedOn,s.etaOn,s.etaFrom,s.actualOn,s.proposedOn]
      .every(value=>value===null || day(value)) && (!s.etaFrom || (s.etaOn && s.etaFrom<=s.etaOn)))
  const focus=staffFocus(s)
  const signal=focus?.shipping
  if(signal)check(orders.some(o=>o.orderId===signal.orderId && (!signal.planId || o.plans.some(p=>p.id===signal.planId))))
  const arrival=arrivalMessage(s,Date.now())
  const shortages=orders.filter(o=>o.warehouse.some(w=>w.received!==null && w.received<w.expected))
  const short=shortages.length>0
  const waiting=plans.find(p=>p.deliveredAt && !p.acceptedOn)
  // A booking reserves units before the warehouse receives them. Check each
  // PO independently, without offsetting one order against another.
  const next=focus?.action??s.next?.action??(short?'倉庫の入庫差異を確認':waiting?waiting.next:
    orders.some(o=>o.unallocated>0)?'配送・入庫の未手配分を確認':
    orders.some(o=>o.warehouse.some(w=>w.status==='in_transit'))?'倉庫の入庫予定と実績を照合':
    orders.some(o=>o.warehouse.length)?'倉庫から先の引渡記録を照合':
    s.actualOn?'全数検収の記録を確認':arrival.stale?'到着見込みを再確認':'配送の未手配分と次の引渡しを確認')
  const handoff=signal?{orderId:signal.orderId,planId:signal.planId,segment:signal.segment,dueOn:signal.dueOn}:
    !focus && s.next?{taskId:s.next.id,dueAt:s.next.dueAt}:
    !focus && !short && waiting?{planId:waiting.id}:null
  const summary={state:'read',...restricted,orders,next,handoff,party:focus?.party??s.next?.party??(!short && waiting?'client':'us'),
    schedule:{desiredOn:s.desiredOn,firstForecastOn:s.firstForecastOn,originalOn:s.originalOn,
      agreedOn:s.agreedOn,proposedOn:s.proposedOn,etaFrom:s.etaFrom,etaOn:s.etaOn,
      nextUpdateAt:s.nextUpdateAt,issue:s.dateIssue??null,risk:s.risk,stale:arrival.stale,
      partial:s.partial,acceptedOn:s.actualOn,varianceDays:receiptVariance(s)},
    originals:{freight:'unverified',customs:'unverified',additionalCharges:'unverified'}} as const
  // The case's priority may belong to a different purchase. Never attach
  // an unscoped assignment or a shortage on several POs to the selected PO.
  const task={party:summary.party,action:summary.next}
  const priority=focus || s.next?{...task,kind:'assigned',orderId:signal?.orderId??null} as const:
    short?{...task,kind:'shortage',orderId:shortages.length===1?shortages[0].orderId:null} as const:
    waiting?{...task,kind:'inspection',orderId:orders.find(o=>o.plans.includes(waiting))?.orderId??null} as const:null
  return {summary,priority}
}

/** Server-only, one assigned deal. No charges, dispatch or customer promise are changed. */
export function readCaseShipment(db:SupabaseClient,selection:Readonly<{id:string;order?:string}>,
  read?:ReadShipmentOriginals|null,dates?:ReadShipmentDates|null){
  return shipment(db,selection,'case',read,dates)
}

/** Selected PO and the case's dated promises. No calendar is assumed when a source is missing. */
export function readPurchaseSchedule(db:SupabaseClient,selection:Readonly<{id:string;order:string}>,
  read:ReadShipmentOriginals|null=null,dates:ReadShipmentDates|null=null){
  return shipment(db,selection,'schedule',read,dates)
}

async function verifiedShipment(db:SupabaseClient,selection:Readonly<{id:string;order?:string}>,mode:ReadMode,
  read?:ReadShipmentOriginals|null,dates?:ReadShipmentDates|null){
  check(typeof window==='undefined' && id(selection?.id))
  const key=selection.order===undefined?{id:selection.id}:{id:selection.id,order:selection.order}
  check(same(key,selection) && (key.order===undefined?mode==='case' && !read && dates===undefined:id(key.order)))
  const owner=await assigned(db,key.id)
  const load=()=>snapshot(db,owner,mode,key.order,read,dates)
  const before=structuredClone(await load())
  check(same(before,await load()) && same(owner,await assigned(db,key.id)) && same(selection,key))
  return {before,owner,...reconcile(before.orders,before.summary)}
}

/** Assigned staff only. A current approved balance does not authorise dispatch. */
export async function readPurchaseAllocation(db:SupabaseClient,selection:Readonly<{id:string;order:string}>){
  try{
    const {before}=await verifiedShipment(db,selection,'allocation')
    check(before.balance)
    return before.balance.result
  }catch{return {state:'held',dispatch:false} as const}
}

/** Selected PO balance and the existing case priority from the same verified read. */
export async function readPurchaseWork(db:SupabaseClient,selection:Readonly<{id:string;order:string}>){
  try{
    const {before,priority}=await verifiedShipment(db,selection,'allocation')
    check(before.balance)
    return {...before.balance.result,priority} as const
  }catch{return {state:'held',dispatch:false} as const}
}

// The receiving draft is reviewed across the sales and warehouse readers.
// Compare the private origin again even when the approved totals stay equal.
// Do not send the reviewer, QC submission or edition to the booking endpoint.
export async function readInboundQuality(db:SupabaseClient,selection:Readonly<{
  dealId:string;companyId:string;salesId:string;quoteId:string;orderId:string;specRevision:string
}>){
  try{
    const key=Object.freeze({...selection})
    const {before,owner}=await verifiedShipment(db,{id:key.dealId,order:key.orderId},'allocation')
    const selected=before.source.find(po=>po.id===key.orderId)
    check(same(key,selection) && owner.actor===key.salesId && owner.company===key.companyId &&
      selected && selected.source_quote_id===key.quoteId && selected.revision===key.specRevision && before.balance)
    const {submission,version,result}=before.balance
    const evidence=createHash('sha256').update(JSON.stringify([key.dealId,key.companyId,key.salesId,
      key.quoteId,key.orderId,key.specRevision,selected.variant,selected.agreement,submission,version])).digest('hex')
    return {...result,evidence} as const
  }catch{return {state:'held',dispatch:false} as const}
}

async function shipment(db:SupabaseClient,selection:Readonly<{id:string;order?:string}>,mode:'case'|'schedule',
  read?:ReadShipmentOriginals|null,dates?:ReadShipmentDates|null){
  try{
    const {before,summary}=await verifiedShipment(db,selection,mode,read,dates)
    const selected=before.audit?.result
    return {...summary,...(selected?{selected}:{}),...(before.timeline?{dates:before.timeline.result}:{}),
      originals:selected && before.orders.length===1?selected.originals:summary.originals}
  }catch{return held}
}
