// Private adapter for readCaseAccounting. The approved posting and the
// close that applied to it are independent records. Never derive either
// from today's close, the posting date, or the bank transaction date.
import { id, isoDay, stableSnapshot } from './check'
import type { CaseAccountingReader } from './case-accounting'

type Read=CaseAccountingReader['approvals']
type SetOfApprovals=NonNullable<Awaited<ReturnType<Read>>>
type ReadPart<T>=(...args:Parameters<Read>)=>Promise<T|null>

export interface ClosingRecords {
  approvals:ReadPart<Omit<SetOfApprovals,'closedThrough'>>
  periods:ReadPart<Omit<SetOfApprovals,'statements'>&Readonly<{
    atApproval:readonly Readonly<{externalId:string;closedThrough:string}>[]
  }>>
}

export function createJournalApprovals(records:ClosingRecords):Read{
  return async(key,asOf)=>{
    if(typeof window!=='undefined'||!isoDay(asOf))return null
    const stamp=stableSnapshot(key)
    try{
      const [approval,periods]=await Promise.all([
        records.approvals({...key},asOf),records.periods({...key},asOf),
      ])
      if(!approval||!periods||!id(approval.officeId)||approval.officeId!==periods.officeId||
        stableSnapshot(key)!==stamp||!isoDay(periods.closedThrough)||periods.closedThrough>asOf||
        ![approval,periods].every(row=>row.complete===true&&row.asOf===asOf&&
          stableSnapshot(row.key)===stamp&&row.invalidated instanceof AbortSignal&&!row.invalidated.aborted))return null
      const byJournal=new Map<string,string>()
      for(const {externalId,closedThrough} of periods.atApproval){
        if(!id(externalId)||!isoDay(closedThrough)||closedThrough>periods.closedThrough||
          byJournal.has(externalId))return null
        byJournal.set(externalId,closedThrough)
      }
      for(const row of approval.statements){
        for(const {externalId,mapping} of row.versions){
          if(mapping.officeId!==approval.officeId||byJournal.get(externalId)!==mapping.closedThrough||
            !byJournal.delete(externalId))return null
        }
      }
      if(byJournal.size)return null
      // traceApprovedJournal still checks the original, supersessions,
      // amounts and cancellation. No retry, posting or period reopening.
      return {key:structuredClone(key),asOf,officeId:approval.officeId,closedThrough:periods.closedThrough,
        complete:true,statements:structuredClone(approval.statements),
        invalidated:AbortSignal.any([approval.invalidated,periods.invalidated])}
    }catch{return null}
  }
}
