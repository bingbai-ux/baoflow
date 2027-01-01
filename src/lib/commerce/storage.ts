import type { Packing } from '../contracts/catalog'
import { validQuantity } from '../process/offer-format'
import type { StoragePlan } from './forecast'

// A buyer-facing projection for one dedicated allocation. Internal warehouse
// cost, partner identity and other customers' occupancy are not inputs.
export type StorageRef = Readonly<{
  locationId:string; allocationId:string; revision:string; basis:'m3'|'pallet'
}>
export type StorageTariff = StorageRef & Readonly<{
  kind:'synthetic-customer'|'issued-customer'; clientId:string; priceRevision:string; packing:Packing
  planId:string; planRevision:string; dispatch:StoragePlan['dispatch']; firstMonth:string; validFromMs:number; validUntilMs:number
  charging:'month-opening'; rounding:'ceil-yen-monthly'; minimumScope:'line'
  unitJpy:number; minimumJpy:number; freeMonths:number
  layout:'fixed-upright-single-pallet'; maxLayers:number
  lengthMm:number; widthMm:number; usableHeightMm:number; payloadGrams:number
  allocatedPositions:readonly number[]
}>
export type StorageInput = Readonly<{
  tariff:StorageTariff|null|undefined; packing:Packing; clientId:string; priceRevision:string; nowMs:number
}>

const named=(value:string)=>typeof value==='string' && value.trim().length>0
const nonnegative=(value:number)=>Number.isSafeInteger(value) && value>=0
const instant=(ms:number)=>Number.isSafeInteger(ms) && Number.isFinite(new Date(ms).getTime())
const supported=new Set(('kind clientId priceRevision packing planId planRevision dispatch firstMonth validFromMs validUntilMs '+
  'basis allocationId locationId revision charging rounding minimumScope unitJpy minimumJpy freeMonths layout maxLayers '+
  'lengthMm widthMm usableHeightMm payloadGrams allocatedPositions').split(' '))

function sameCarton(a:Packing,b:Packing){
  return a && a.sku===b.sku && a.specRevision===b.specRevision && a.packingRevision===b.packingRevision &&
    a.basis?.kind===b.basis?.kind && named(a.basis?.reference) && a.basis.reference===b.basis.reference && a.unit===b.unit &&
    a.unitsPerCarton===b.unitsPerCarton && a.grossGrams===b.grossGrams &&
    a.outerMm?.length===b.outerMm.length && a.outerMm.width===b.outerMm.width && a.outerMm.height===b.outerMm.height
}

export function storageEstimate(plan:StoragePlan, input:StorageInput,
  schedule:readonly {opening:number;released:number}[]) {
  const {tariff:t,packing,nowMs}=input
  const ref=plan.storage
  // An exercise tariff can never be used by an approved catalog edition.
  // Checkout also matches the reviewed terms to the delivery publication.
  const kind=packing.basis?.kind==='approved'?'issued-customer':
    packing.basis?.kind==='synthetic'?'synthetic-customer':null
  if(!ref || !t || !kind || t.kind!==kind || Object.keys(t).some(k=>!supported.has(k)) ||
      t.clientId!==input.clientId || t.dispatch!==plan.dispatch ||
      t.priceRevision!==input.priceRevision || t.planId!==plan.planId || t.planRevision!==plan.planRevision ||
      ![t.locationId,t.allocationId,t.revision].every(named) || t.locationId!==ref.locationId ||
      t.allocationId!==ref.allocationId || t.revision!==ref.revision || t.basis!==ref.basis ||
      !['m3','pallet'].includes(t.basis) || !sameCarton(t.packing,packing))return null
  if(t.charging!=='month-opening' || t.rounding!=='ceil-yen-monthly' || t.minimumScope!=='line' ||
      ![t.unitJpy,t.minimumJpy,t.freeMonths].every(nonnegative) || t.freeMonths>plan.months ||
      !Array.isArray(t.allocatedPositions) || t.allocatedPositions.length!==plan.months ||
      ![t.validFromMs,t.validUntilMs,nowMs].every(instant) || nowMs<t.validFromMs || nowMs>=t.validUntilMs ||
      typeof t.firstMonth!=='string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(t.firstMonth))return null
  // Only complete calendar months in Japan. The contract must cover the
  // whole period, including waived months. No invented partial-month price.
  const [year,month]=t.firstMonth.split('-').map(Number)
  const midnight=(index:number)=>Date.UTC(year,month-1+index,1,-9)
  if(nowMs>midnight(0) || midnight(plan.months)>t.validUntilMs)return null
  const {length,width,height}=packing.outerMm
  if(t.layout!=='fixed-upright-single-pallet' || ![length,width,height,packing.grossGrams,t.maxLayers,
      t.lengthMm,t.widthMm,t.usableHeightMm,t.payloadGrams].every(validQuantity))return null
  const layer=Math.floor(t.lengthMm/length)*Math.floor(t.widthMm/width)
  const layers=Math.min(t.maxLayers,Math.floor(t.usableHeightMm/height))
  const physical=layer*layers
  const cartonsPerPosition=Math.min(physical,Math.floor(t.payloadGrams/packing.grossGrams))
  if(!validQuantity(physical) || !validQuantity(cartonsPerPosition))return null

  const months=[]
  for(const [index,{opening,released}] of schedule.entries()){
    const positions=Math.ceil(opening/cartonsPerPosition)
    const limit=t.allocatedPositions[index]
    const squareMm=positions*t.lengthMm*t.widthMm
    const cubicMm=opening*length*width*height
    if(!validQuantity(limit) || positions>limit || !validQuantity(squareMm) || !validQuantity(cubicMm))return null
    const divisor=BigInt(t.basis==='m3'?1e9:1)
    const units=BigInt(t.basis==='m3'?cubicMm:positions)
    const charge=Number((units*BigInt(t.unitJpy)+divisor-BigInt(1))/divisor)
    const storage=index<t.freeMonths?0:Math.max(charge,t.minimumJpy)
    if(!nonnegative(storage))return null
    months.push({opening,released,remaining:opening-released,cubicMetres:cubicMm/1e9,positions,
      freePositions:limit-positions,floorM2:squareMm/1e6,storage})
  }
  return {kind:'estimate' as const,basis:t.basis,cartonsPerPosition,months,
    firstMonth:t.firstMonth,unitJpy:t.unitJpy,minimumJpy:t.minimumJpy,freeMonths:t.freeMonths}
}
