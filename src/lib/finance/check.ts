import type { Money } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'

export function check(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new Error(reason)
}
export function id(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value === value.trim()
}
export function amount(n: unknown, min = 0): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min
}
export function money(m: Money) {
  return ['JPY','USD','CNY'].includes(m?.currency) && amount(m.minor, 1)
}
export function matches(a: Money, b: Money) {
  return money(a) && money(b) && a.currency === b.currency && a.minor === b.minor
}
export function admin(actor: StaffScope) {
  check(actor?.role === 'admin' && id(actor.actorId),'照合を担当する管理者を確認してください')
}
export function isoDay(day: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0,10) === day
}

// Only compare timestamps with explicit offsets. Date.parse alone normalizes
// impossible calendar days and drops the sub-millisecond part of a DB timestamp.
export function instantNs(value:string,reason='原本の日付と時差を確認してください'){
  const parts=typeof value==='string' && /^(\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value)
  check(parts && isoDay(value.slice(0,10)),reason)
  const whole=Date.parse(parts[1]+parts[3])
  check(Number.isSafeInteger(whole),reason)
  return BigInt(whole)*BigInt(1_000_000)+BigInt((parts[2]??'').padEnd(9,'0'))
}

// Ignore JSONB key ordering, while preserving every value and array position.
export function stableSnapshot(value:unknown){
  return JSON.stringify(value,(_,part:unknown)=>{
    if(!part || typeof part!=='object' || Array.isArray(part))return part
    return Object.fromEntries(Object.entries(part).sort(([a],[b])=>a<b?-1:a>b?1:0))
  })
}
