// Private adapter for readCaseAccounting. The approved posting and the
// close that applied to it are independent records. Never derive either
// from today's close, the posting date, or the bank transaction date.
import { traceApprovedJournal } from './accounting'
import { check, id, isoDay, matches, stableSnapshot } from './check'
import type { CaseAccountingReader, JournalCorrection } from './case-accounting'
import type { CashPosting } from './cash-position'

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

// Both the assigned case review and the current cash position must follow
// the very same approvals and whole corrections, even for a closed original.
export function reconcilePostings(key:SetOfApprovals['key'],asOf:string,office:string,
  postings:readonly CashPosting[],approval:SetOfApprovals){
  const reason='案件・承認済みの証憑・会計の元伝票と締め日を照合してください'
  const same=(a:unknown,b:unknown)=>stableSnapshot(a)===stableSnapshot(b)
  check(approval.complete===true && approval.asOf===asOf && same(approval.key,key) &&
    approval.officeId===office && isoDay(approval.closedThrough) && approval.closedThrough<=asOf &&
    approval.invalidated instanceof AbortSignal && !approval.invalidated.aborted &&
    postings.length && postings.length===approval.statements.length,reason)
  const used=new Set<string>(),ids=new Set<string>(),statements=new Set<string>(),requests=new Set<string>()
  const evidence=new Set<string>(),changes=new Map<string,JournalCorrection>()
  for(const change of approval.corrections??[]){
    check(id(change.evidenceId)&&!evidence.has(change.evidenceId)&&change.status==='approved'&&
      change.coverage==='whole'&&!changes.has(change.after.externalId),reason)
    evidence.add(change.evidenceId)
    changes.set(change.after.externalId,change)
  }
  const journals=postings.map(p=>{
    const {book}=p
    const proof=approval.statements.find(x=>x.statementId===p.statementId)
    check(proof && proof.bankVersion===p.version && id(p.statementId) && !statements.has(p.statementId) &&
      !requests.has(p.requestId) && p.state==='confirmed' && p.currency==='JPY' && p.day && isoDay(p.day) &&
      p.day<=asOf && p.companyId===key.companyId && p.dealId===key.dealId && p.agreementId===key.agreementId &&
      p.seq===key.seq && p.clientId===key.clientId && book && book.mapping.officeId===office &&
      book.mapping.closedThrough===approval.closedThrough && book.source.bankReference===p.statementId &&
      book.source.kind===key.kind && book.source.companyId===key.companyId &&
      book.source.dealId===key.dealId && book.source.sourceId===p.requestId,reason)
    statements.add(p.statementId)
    requests.add(p.requestId)
    const trace=traceApprovedJournal({role:'admin',actorId:key.actorId},book,proof.versions,asOf)
    for(const {approvalId,externalId} of proof.versions){
      check(!used.has(approvalId)&&!ids.has(externalId),reason)
      used.add(approvalId)
      ids.add(externalId)
    }
    // Match transitions, not merely the resulting balance. The same MF
    // receipt can be re-read, but no correction can cover two transitions.
    const versions=trace.versions.map(v=>{
      if(v.action==='propose')return {...v,correctionId:null}
      const change=changes.get(v.externalId)
      check(change&&change.statementId===p.statementId&&change.bankVersion===p.version&&
        same(change.before,proof.versions.find(a=>a.externalId===v.replaces))&&
        same(change.after,proof.versions.find(a=>a.externalId===v.externalId)),reason)
      const a=change.before.source,b=change.after.source
      // This reader cannot treat a partial reversal as a full cancellation.
      if(v.action==='cancel')check(matches(a.amount,b.amount)&&a.carryingJpy===b.carryingJpy&&
        a.settledJpy===b.settledJpy&&a.feeJpy===b.feeJpy,reason)
      changes.delete(v.externalId)
      return {...v,correctionId:change.evidenceId}
    })
    return {...trace,versions}
  })
  check(changes.size===0,reason)
  return journals
}
