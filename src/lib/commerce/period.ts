import { validQuantity } from '../process/offer-format'
import { reviewCart, type CartEntry, type Shop } from './checkout'
import { isRecord, validSelection } from './draft'
import { amount, quantityFor, sum, type Usage } from './forecast'

// A single synthetic shop supplies the buyer, artwork, destination, rates and
// current quote for BOTH alternatives. No supplier order, invoice or reservation.
type Order = Readonly<{ entry: CartEntry; orderAtMs: number }>
type Repeat = Order & Readonly<{ receiveMonth: string; cardDueOn: string }>
type Stored = Order & Readonly<{ payment: { kind: 'card'; dueOn: string } | { kind: 'split' } }>
export type PurchasePeriod = Readonly<{
  firstMonth: string; months: number; openingUnits: number; totalUnits: number
  demand: readonly number[] // one known, positive quantity per complete calendar month
  repeats: readonly Repeat[] // one direct receipt per chosen month, in order
  stored: Stored
}>

// Use the same optional input as comparePeriod, independently of permission
// to retain or reuse a statement for replenishment. Never combine both inputs.
type ProjectedPeriod = Omit<PurchasePeriod,'demand'> & Readonly<{usage:Usage}>

const hold = (reason: string) => ({ state: 'quote', reason } as const)
const instant = (n: number) => Number.isSafeInteger(n) && Number.isFinite(new Date(n).getTime())
function day(date: string) {
  if (typeof date !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(date)) return false
  const ms = Date.parse(date + 'T00:00:00Z')
  return instant(ms) && new Date(ms).toISOString().slice(0,10) === date
}

// Date.parse accepts 24:00, impossible calendar dates and offsets above 14h.
// Compare only explicit instants. reviewCart still checks expiry at each order.
export function validDeadline(value: unknown) {
  if (typeof value !== 'string' || !day(value.slice(0,10))) return false
  const time = /^T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/
  return time.test(value.slice(10)) && instant(Date.parse(value))
}

function endOfMonth(month: string) {
  const [year,m] = month.split('-').map(Number)
  return Date.UTC(year,m,1,-9) - 1
}

function simulate(shop: Shop, period: PurchasePeriod, calendar: string[], stored: boolean) {
  const rows = calendar.map((month,i) => ({
    month, demand:period.demand[i], received:0, consumed:0, shortage:0, closingUnits:0,
    warehouseUnits:0, openingCartons:0, storageNetJpy:0, payments:[] as {on:string; jpy:number}[], paymentJpy:0,
  }))
  const orders = stored ? [period.stored] : period.repeats
  let units = 0, goods = 0, services = 0, tax = 0, fees = 0, total = 0
  let lastOrder = -Infinity, lastDelivery = -1
  for (const order of orders) {
    const at = order?.orderAtMs
    const keys = stored ? ['entry','orderAtMs','payment'] : ['entry','orderAtMs','receiveMonth','cardDueOn']
    const complete = isRecord(order, keys)
    if (!complete || !instant(at) || at < shop.nowMs || at <= lastOrder ||
        !validSelection(order?.entry?.selection, shop.scope.clientId))
      return hold('発注日時、取引先、見積明細と重複を確認してください')
    lastOrder = at
    const payment = 'payment' in order ? order.payment : {kind:'card' as const,dueOn:order.cardDueOn}
    if (!payment || !(payment.kind === 'card' && isRecord(payment,['kind','dueOn']) ||
        payment.kind === 'split' && isRecord(payment,['kind']))) return hold('支払方法と期日を確認してください')
    if (payment.kind === 'split' && !validDeadline(shop.financing?.expiresAt))
      return hold('分割見積の有効期限と時差を確認してください')

    // Re-price each independent purchase, including its own tax rounding, at
    // the proposed order instant. reviewCart reselects and checks the saved stamp.
    const bill = reviewCart({...shop,nowMs:at},[order.entry],payment.kind)
    if (bill.state === 'quote') return hold(bill.reason)
    if (bill.reason || bill.total == null || bill.comparison?.difference !== 0 ||
        bill.goods == null || bill.services == null || bill.serviceTax == null || bill.fee == null)
      return hold(bill.reason ?? '商品税額と見積額を再確認してください')
    const line = bill.lines[0], count = line.selection.quantity
    units += count
    goods += bill.goods
    services += bill.services
    tax += bill.comparison.tax + bill.serviceTax
    fees += bill.fee
    total += bill.total

    if ('receiveMonth' in order) {
      const i = calendar.indexOf(order.receiveMonth)
      if (line.plan || i <= lastDelivery || at >= endOfMonth(calendar[i]))
        return hold('小口の発注順と各月末の受取時期を確認してください')
      rows[i].received = count
      lastDelivery = i
    } else {
      const {plan,fees:delivery} = line
      const packing = shop.offer.packing
      if (!packing || plan?.dispatch !== 'monthly' || plan.months < 2 || plan.months > rows.length ||
          count % packing.unitsPerCarton || at > Date.parse(period.firstMonth+'-01T00:00:00+09:00') ||
          delivery.estimate && delivery.estimate.firstMonth !== period.firstMonth)
        return hold('保管開始月、月末の分納条件と端数箱の扱いを確認してください')
      for (const [i,item] of delivery.schedule.entries()) {
        if (item.storage == null) return hold('各月の保管料金を確認してください')
        rows[i].received = item.released * packing.unitsPerCarton
        rows[i].openingCartons = item.opening
        rows[i].warehouseUnits = (item.opening - item.released) * packing.unitsPerCarton
        rows[i].storageNetJpy = item.storage
      }
    }

    // Storage accrues on opening cartons. Cash leaves on the quoted due dates
    // only. No allocation by equal shares and no additional merchant fee.
    const dues = payment.kind === 'card' ? [{on:payment.dueOn,jpy:bill.total}] :
      shop.financing!.instalments.map((jpy,i) => ({on:shop.financing!.dueDates![i],jpy}))
    for (const due of dues) {
      const i = day(due.on) ? calendar.indexOf(due.on.slice(0,7)) : -1
      if (i < 0 || Date.parse(due.on+'T23:59:59.999+09:00') <= at)
        return hold('比較期間内の支払期日と発注日時を確認してください')
      rows[i].payments.push(due)
      rows[i].paymentJpy += due.jpy
    }
  }
  if (units !== period.totalUnits || sum(...rows.map(r=>r.received)) !== units ||
      sum(...rows.map(r=>r.paymentJpy)) !== total || sum(goods,services,fees) !== total || !amount(tax))
    return hold('発注数、受取数、支払額の合計を再確認してください')

  // Both alternatives assume receipt at month end (after demand). A missed
  // sale is not a backorder. Later receipts do not erase an earlier shortage.
  let available = period.openingUnits
  for (const row of rows) {
    row.consumed = Math.min(row.demand,available)
    row.shortage = row.demand - row.consumed
    available = available - row.consumed + row.received
    row.closingUnits = available
  }
  return {state:'estimate',rows,goodsJpy:goods,servicesJpy:services,includedTaxJpy:tax,
    financingJpy:fees,totalJpy:total,effectiveUnitJpy:total/units,
    firstShortageMonth:rows.find(r=>r.shortage)?.month ?? null} as const
}

export function comparePurchases(shop: Shop, period: PurchasePeriod | ProjectedPeriod) {
  if (!validDeadline(shop.offer.price?.expiresAt)) return hold('価格の有効期限と時差を確認してください')
  if (!instant(shop.nowMs) ||
      typeof period?.firstMonth !== 'string' || (shop.storage && shop.storage.validFromMs > shop.nowMs) ||
      !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(period?.firstMonth) ||
      !validQuantity(period.months) || period.months > 12 || !amount(period.openingUnits) ||
      !validQuantity(period.totalUnits) || sum(period.openingUnits,period.totalUnits) == null ||
      !Array.isArray(period.repeats) || period.repeats.length < 2 || period.repeats.length > period.months)
    return hold('同じ見積、総数量、開始在庫と全月の需要を確認してください')
  const keys = ['firstMonth','months','openingUnits','totalUnits','repeats','stored']
  let schedule: PurchasePeriod
  let forecast: Readonly<{ source:'declared-estimate'; scope:'all-sites'; daysPerMonth:30; required:number }> | undefined
  if ('usage' in period) {
    if (!isRecord(period,[...keys,'usage']) || !isRecord(period.usage,['text','period']))
      return hold('比較条件を確認してください')
    const {firstMonth,months,openingUnits,totalUnits,repeats,stored,usage} = period
    const rate = {text:usage.text,period:usage.period}
    const demand: number[] = []
    let required = 0
    // Differences of cumulative ceilings preserve the final quantity even
    // when a positive fractional rate needs no additional unit in a month.
    for (let i=1;i<=months;i++) {
      const cumulative = quantityFor(rate,i,'month')
      if (cumulative == null) return hold('全拠点の使用量と期間を確認してください')
      demand.push(cumulative-required)
      required = cumulative
    }
    schedule = {firstMonth,months,openingUnits,totalUnits,repeats,stored,demand}
    forecast = {source:'declared-estimate',scope:'all-sites',daysPerMonth:30,required}
  } else {
    if (!isRecord(period,[...keys,'demand']) || !Array.isArray(period.demand) ||
        period.demand.length !== period.months || !Array.from(period.demand).every(validQuantity) ||
        sum(...period.demand) == null) return hold('比較条件と全月の需要を確認してください')
    schedule = period
  }
  const [year,month] = period.firstMonth.split('-').map(Number)
  if (year === 9999 && month + period.months > 13) return hold('比較期間を確認してください')
  const calendar = Array.from({length:period.months},(_,i) =>
    new Date(Date.UTC(year,month-1+i,1)).toISOString().slice(0,7))
  const repeated = simulate(shop,schedule,calendar,false)
  if (repeated.state === 'quote') return repeated
  const stored = simulate(shop,schedule,calendar,true)
  if (stored.state === 'quote') return stored
  return {state:'estimate',receipt:'JST-month-end-after-demand',unmet:'not-backordered',
    totalUnits:period.totalUnits,openingUnits:period.openingUnits,repeated,stored,...(forecast ? {forecast} : {})} as const
}
