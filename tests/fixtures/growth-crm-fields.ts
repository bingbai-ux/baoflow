import type { Ledger, Reconcile } from '../../src/lib/operations/records'
import { canonicalId } from '../../src/lib/growth/lead'

type OperationTotals = Pick<Ledger,'revision'|'minutes'|'complete'|'legacy'|'readOnly'> & {
  costs:Pick<Reconcile,'complete'|'actual'|'additional'|'storage'>|null
}

function recordedYen(value:string|null) {
  return typeof value==='string' && /^(0|[1-9]\d{0,11})$/.test(value) ? Number(value) : null
}

// A separate, already-authorized operation_case read. The caller binds the actual
// deal ID to that response. Never infer permission or fetch an operating record here.
export function summarizeCaseOperations(
  expected:{dealId:string;revision:number},
  source:{dealId:string;ledger:OperationTotals}|null,
) {
  const hold={status:'hold',minutes:null,actualJpy:null,includedAdditionalJpy:null,includedStorageJpy:null,
    humanSeconds:null,expenses:null,costJpy:null} as const
  if(!source?.ledger || !canonicalId(expected.dealId) || expected.dealId!==source.dealId ||
      !Number.isSafeInteger(expected.revision) || expected.revision<1 || expected.revision!==source.ledger.revision)
    return hold

  // The RPC has already excluded replaced work. Its history can be paged.
  const {minutes,complete,costs,legacy,readOnly}=source.ledger
  if(readOnly!==false || minutes===null || !Number.isSafeInteger(minutes) || minutes<=0)return hold
  const work={...hold,minutes}
  if(legacy!==false || complete!==true || costs?.complete!=='yes')return work
  const actualJpy=recordedYen(costs.actual)
  const includedAdditionalJpy=recordedYen(costs.additional)
  const includedStorageJpy=recordedYen(costs.storage)
  if(actualJpy===null || includedAdditionalJpy===null || includedStorageJpy===null ||
     includedStorageJpy>includedAdditionalJpy || includedAdditionalJpy>actualJpy)return work
  return {...work,actualJpy,includedAdditionalJpy,includedStorageJpy}
}
