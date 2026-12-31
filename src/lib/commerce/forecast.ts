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
  const months = quantity / rate.count * rate.scale
  return { days: months * 30, months }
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
      packing.basis?.kind !== 'synthetic' || !packing.basis.reference.trim()) return null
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

// The signed, untaxed selling unit times quantity is the complete line net.
// Compare the stored decimal exactly (0.07 x 100 is 7). Never assume a
// discount, a rounding rule for fractions of a yen, or a missing charge.
export function matchesSubtotal(quantity:number, unit:number, net:number) {
  if (!validQuantity(quantity) || !validQuantity(net) || !Number.isFinite(unit) || unit <= 0 || unit > net) return false
  const [digits,exponent='0'] = String(unit).split('e')
  const [whole,fraction=''] = digits.split('.')
  const scale = fraction.length - Number(exponent)
  return BigInt(whole + fraction) * BigInt(quantity) === BigInt(net) * BigInt(10) ** BigInt(scale)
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

// Exercise terms only. Charge opening cartons, release full cartons at month end;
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
