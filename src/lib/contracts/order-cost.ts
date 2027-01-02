// #15 owns this type-only contract. All copies must be the same Git blob.
// Private server comparison for an independently authenticated administrator.
// It neither grants access nor transports a supplier document or a ledger.
import type {OrderRef} from './operations'
import type {StaffScope} from './work'

export type CostOrder=Readonly<{orderId:string;quoteId:string;priceRevision:string}>
export type CostPeriod=Readonly<{from:string;through:string}>
export type OrderCostTarget=Readonly<{
  ref:OrderRef;period:CostPeriod;invoiceRevision:string;statementRevision:number
  orders:readonly CostOrder[]
}>
export type OrderCostResult=Readonly<{
  directorId:string;ref:OrderRef;period:CostPeriod;invoiceRevision:string;statementRevision:number
  currency:'JPY';tax:'excluded';invalidated:AbortSignal
  lines:readonly (CostOrder & (
    | {state:'confirmed';costJpy:number}
    | {state:'missing';costJpy:null}
  ))[]
}>
// Resolve all orders using the authoritative order mapping, never from
// caller identifiers alone. Return null on denial, conflict or an unknown
// scope. Only a verified, current order may have an explicit missing cost.
// Revoke the old signal on any correction, reassignment or withdrawal.
export type ReadOrderCosts=(director:StaffScope,target:OrderCostTarget)=>Promise<OrderCostResult|null>
