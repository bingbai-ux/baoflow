import { todayInJapan } from '../process/stages'
import { check, instantNs, isoDay, stableSnapshot } from './check'

// Only the server handling the selected record may supply this observation.
// The record owner must read CURRENT_DATE and clock_timestamp() together.
// A QC date, browser value or a timezone preference cannot attest to a receipt.
export type BusinessClock<Key> = Readonly<{
  sample(key: Readonly<Key>): Promise<Readonly<{
    key: Readonly<Key>
    databaseDay: string
    observedAt: string
    invalidated: AbortSignal
  }> | null>
}>

const mismatch='取引の基準日と現在の日本日付が一致しません。原本を再確認してください'
const japan=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Tokyo'})

// The owner must keep its record/version lock through the final comparison.
// This read-only check grants no write permission. Never gate a revocation,
// a lookup of an existing cancellation, or a retry of an unknown result on it.
export async function openBusinessDay<Key extends object>(clock:BusinessClock<Key>,key:Key,day:string){
  check(typeof window==='undefined'&&isoDay(day)&&day===todayInJapan(),mismatch)
  const snapshot=stableSnapshot(key),{sample}=clock
  const active=()=>clock.sample===sample&&day===todayInJapan()&&stableSnapshot(key)===snapshot
  async function read(){
    check(active(),mismatch)
    const row=await sample.call(clock,structuredClone(key))
    check(row&&active()&&stableSnapshot(row.key)===snapshot&&row.databaseDay===day&&
      row.invalidated instanceof AbortSignal&&!row.invalidated.aborted,mismatch)
    const instant=instantNs(row.observedAt,mismatch)
    check(japan.format(Date.parse(row.observedAt))===day,mismatch)
    return {instant,signal:row.invalidated}
  }
  const start=await read()
  let finish:AbortSignal|undefined
  let invalidated:AbortSignal|null=null
  const current=()=>active()&&!start.signal.aborted&&!finish?.aborted
  // A caller making further checks may retain both observations only
  // after a successful recheck. The owner still controls their lifetime.
  return {current,get invalidated(){return invalidated},async recheck(){
    if(!current()||finish)return false
    const end=await read()
    if(finish)return false
    finish=end.signal
    if(!current()||end.instant<start.instant)return false
    invalidated=AbortSignal.any([start.signal,finish])
    return true
  }}
}
