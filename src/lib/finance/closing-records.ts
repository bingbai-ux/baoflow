// Private adapter for readCaseAccounting. The approved posting and the
// close that applied to it are independent records. Never derive either
// from today's close, the posting date, or the bank transaction date.
import { id, isoDay, stableSnapshot } from './check'
import type { CaseAccountingReader } from './case-accounting'

type Read=CaseAccountingReader['approvals']
type SetOfApprovals=NonNullable<Awaited<ReturnType<Read>>>
type ReadPart<T>=(...args:Parameters<Read>)=>Promise<T|null>
type Header=Omit<SetOfApprovals,'closedThrough'|'statements'|'corrections'>

export interface ClosingRecords {
  approvals:ReadPart<Header & Pick<SetOfApprovals,'statements'>>
  periods:ReadPart<Header & Pick<SetOfApprovals,'closedThrough'>&Readonly<{
    atApproval:readonly Readonly<{externalId:string;closedThrough:string}>[]
  }>>
  // Mandatory for every revision after the first, including cancellations.
  // A connected index must also report any records absent from this import.
  corrections?:ReadPart<Header & Required<Pick<SetOfApprovals,'corrections'>>>
}

export function createJournalApprovals(records:ClosingRecords):Read{
  return async(key,asOf)=>{
    if(typeof window!=='undefined'||!isoDay(asOf))return null
    const stamp=stableSnapshot(key)
    try{
      const [approval,periods,changes]=await Promise.all([
        records.approvals({...key},asOf),records.periods({...key},asOf),
        records.corrections?.({...key},asOf),
      ])
      if(!approval||!periods||!id(approval.officeId)||stableSnapshot(key)!==stamp||
        !isoDay(periods.closedThrough)||periods.closedThrough>asOf)return null
      if(changes){
        if(!Array.isArray(changes.corrections))return null
      }else if(records.corrections||approval.statements.some(s=>s.versions.length!==1))return null
      const parts=changes?[approval,periods,changes]:[approval,periods]
      if(!parts.every(row=>row.officeId===approval.officeId&&row.complete===true&&row.asOf===asOf&&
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
      // readCaseAccounting matches each correction to the verified MF
      // sequence. No retry, posting or period reopening.
      return {key:structuredClone(key),asOf,officeId:approval.officeId,closedThrough:periods.closedThrough,
        complete:true,statements:structuredClone(approval.statements),corrections:structuredClone(changes?.corrections??[]),
        invalidated:AbortSignal.any(parts.map(row=>row.invalidated))}
    }catch{return null}
  }
}
