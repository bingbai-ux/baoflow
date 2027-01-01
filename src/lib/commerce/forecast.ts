import { fitsProduct, type Packing, type Product } from '../contracts/catalog'
import { validQuantity } from '../process/offer-format'
import { storageEstimate, type StorageInput, type StorageRef } from './storage'

export type Period = 'day' | 'month'
export type Usage = Readonly<{ text: string; period: Period }>

// Keep the entered decimal as the source. A rounded /30 display must never become a new input.
export function usageRate(input: Usage) {
  if (typeof input?.text !== 'string' || !['day','month'].includes(input.period))
    return { state: 'invalid' } as const
  const text = input.text.trim()
  if (!text) return { state: 'empty' } as const
  if (!/^\d{1,10}(?:\.\d{1,6})?$/.test(text))
    return { state: 'invalid' } as const
  const scale = 10 ** (text.split('.')[1]?.length ?? 0)
  const count = Number(text.replace('.', '')) * (input.period === 'day' ? 30 : 1)
  if (!count) return { state: 'unknown' } as const
  if (!Number.isSafeInteger(count * 12)) return { state: 'invalid' } as const
  return { state: 'ready', count, scale } as const
}

export function displayRate(input: Usage, period: Period) {
  const rate = usageRate(input)
  if (input.period === period || rate.state !== 'ready') return input.text
  // Up to 8 places for display. Very small positive inputs should never appear to be zero.
  return (rate.count / rate.scale / (period === 'day' ? 30 : 1)).toFixed(8).replace(/\.?0+$/, '')
}

export function coverage(input: Usage, quantity: number) {
  const rate = usageRate(input)
  if (rate.state !== 'ready' || !validQuantity(quantity)) return null
  // Compute both from the original ratio. A repeating month fraction
  // must not add a day when the number of calendar days is exact.
  const units = BigInt(quantity) * BigInt(rate.scale)
  return { days: Number(units * BigInt(30)) / rate.count, months: Number(units) / rate.count }
}

export function quantityFor(input: Usage, length: number, period: Period = 'month') {
  const rate = usageRate(input)
  if (rate.state !== 'ready' || !validQuantity(length) || !['day','month'].includes(period) ||
      length > (period === 'day' ? 360 : 12)) return null
  // The 30-day numerator may exceed safe integer precision before division.
  const denominator = BigInt(rate.scale * (period === 'day' ? 30 : 1))
  return Number((BigInt(rate.count) * BigInt(length) + denominator - BigInt(1)) / denominator)
}

export function cartonTotals(product: Product, packing: Packing | null, quantity: number) {
  if (!packing || !validQuantity(quantity) || !fitsProduct(product, packing) ||
      !['synthetic','approved'].includes(product.basis?.kind) || packing.basis?.kind!==product.basis.kind ||
      !product.basis.reference?.trim() || !packing.basis.reference?.trim()) return null
  const cartons = Math.ceil(quantity / packing.unitsPerCarton)
  const { length, width, height } = packing.outerMm
  const grams = packing.grossGrams * cartons
  const cubicMm = length * width * height * cartons
  if (![grams, cubicMm].every(n => n > 0 && n <= Number.MAX_SAFE_INTEGER)) return null
  return { cartons, kg: grams / 1000, cubicMetres: cubicMm / 1e9 }
}

export type Jpy = number | null
export type StoragePlan = Readonly<{
  planId: string; planRevision: string; months: number; dispatch: 'monthly' | 'last'
  storage?: StorageRef
}>
export type Rates = Readonly<{
  direct: Jpy; inbound: Jpy; cartonMonth: Jpy; perDispatch: Jpy; perCarton: Jpy; perDelivery: Jpy; taxPercent: Jpy
}>

// Keep the approved net and gross as issued. No money is calculated from
// the displayed unit price. Use integer ratios to compare decimals exactly.
function priceParts(quantity:number, unit:number, net:number) {
  if (!validQuantity(quantity) || !validQuantity(net) || !Number.isFinite(unit) || unit <= 0 || unit > net) return null
  const [digits,exponent='0'] = String(unit).split('e')
  const [whole,fraction=''] = digits.split('.')
  const scale = fraction.length - Number(exponent)
  return {units:BigInt(quantity), stated:BigInt(whole+fraction), scaled:BigInt(net)*BigInt(10)**BigInt(scale)}
}

// The Phase 1 raw quote and agreement have an exact selling unit.
export function matchesSubtotal(quantity:number, unit:number, net:number) {
  const values=priceParts(quantity,unit,net)
  return !!values && values.stated*values.units===values.scaled
}

// Tier.unitJpy may be rounded for display. Compare net / quantity at the
// stated precision, rounding a positive halfway value up, without a float.
export function matchesDisplayedUnit(quantity:number, unit:number, net:number) {
  const values=priceParts(quantity,unit,net)
  if(!values)return false
  const {stated,units,scaled}=values
  return stated===(scaled*BigInt(2)+units)/(units*BigInt(2))
}

export function amount(n: Jpy): n is number {
  return n != null && Number.isSafeInteger(n) && n >= 0
}
export function sum(...parts: Jpy[]): Jpy {
  if (!parts.every(amount)) return null
  const total = parts.reduce((a, b) => a + b, 0)
  return amount(total) ? total : null
}
function times(rate: Jpy, quantity: number) {
  if (!amount(rate) || !validQuantity(quantity)) return null
  return amount(rate * quantity) ? rate * quantity : null
}

// Estimate only. Charge opening cartons, release full cartons at month end;
// dispatch is not consumption. Any partly filled carton counts as one carton.
export function deliveryEstimate(cartons: number, plan: StoragePlan | null, rates: Rates, input?: StorageInput) {
  if (!validQuantity(cartons)) return null
  if (plan && (!validQuantity(plan.months) || plan.months > 12 || !['monthly','last'].includes(plan.dispatch) ||
      !plan.planId?.trim() || !plan.planRevision?.trim() || (plan.dispatch === 'monthly' && cartons < plan.months))) return null
  const months = plan?.months ?? 0
  const dispatches = plan?.dispatch === 'monthly' ? months : 1
  let remaining = cartons
  const openings = Array.from({ length: months }, (_, i) => {
    const opening = remaining
    const released = plan?.dispatch === 'monthly' ? Math.ceil(opening / (months - i)) : i + 1 === months ? opening : 0
    remaining -= released
    return { opening, released }
  })
  const capacity:{estimate?:NonNullable<ReturnType<typeof storageEstimate>>} = {}
  if (plan && ('storage' in plan || input)) {
    const estimate = input && storageEstimate(plan,input,openings)
    if (!estimate) return null
    capacity.estimate = estimate
  }
  const schedule = openings.map((row,index) => ({ ...row,storage: capacity.estimate
    ? capacity.estimate.months[index].storage : times(rates.cartonMonth,row.opening) }))
  const inbound = plan ? sum(rates.inbound) : 0
  const storage = sum(...schedule.map(m => m.storage))
  const dispatch = plan ? times(rates.perDispatch, dispatches) : 0
  const work = plan ? times(rates.perCarton, cartons) : 0
  const shipping = plan ? times(rates.perDelivery, dispatches) : sum(rates.direct)
  const net = sum(inbound, storage, dispatch, work, shipping)
  const tax = net != null && amount(rates.taxPercent) && rates.taxPercent <= 100 && Number.isSafeInteger(net * rates.taxPercent)
    ? Math.floor(net * rates.taxPercent / 100) : null
  return { ...capacity, schedule, dispatches, inbound, storage, monthly: months && storage != null ? storage / months : null,
    dispatch, work, shipping, tax, net, gross: sum(net, tax) }
}
