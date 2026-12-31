import type { Dispatch, Reservation, Stock } from '../contracts/operations'
import type { ClientScope, StaffScope } from '../contracts/work'
import { storageInvoiceAmounts, validateStorageInvoice, type StorageInvoiceInput, type StorageInvoiceSnapshot } from '../utils/storage-invoice'
import { admin, amount, check, id, instantNs, isoDay } from './check'

export type Consumption = Readonly<{
  clientId: string; itemId: string; unit: string; quantity: number
  from: string; through: string; source: 'declared' | 'pos'; consentId: string; evidenceId: string
}>

// Projection only. Operations supplies one reservation per request/item (sum of
// its lines) and the associated dispatch rows. Never decrement the snapshot again.
export function stockReview(buyer: ClientScope, stock: Stock, reservations: readonly Reservation[],
  dispatches: readonly Dispatch[], counted: number | null = null, usage?: Consumption) {
  check(buyer?.role==='client' && id(buyer.actorId) && id(stock.client_id) &&
    buyer.clientId===stock.client_id && id(stock.id),'在庫の所有者を確認してください')
  check(id(stock.unit) && amount(stock.quantity_on_hand) && amount(stock.reserved_quantity) &&
    (counted==null || amount(counted)) && (stock.cartons_verified!==true || amount(stock.cartons_on_hand)),
  '在庫数・単位・実測の箱数を確認してください')
  const movements=new Map<string,Dispatch>()
  const shipped=new Map<string,number>()
  for(const d of dispatches) {
    check(id(d.id) && id(d.requestId) && d.item_id===stock.id && d.clientId===stock.client_id &&
      d.quantity_unit===stock.unit && isoDay(d.occurred_on) && Number.isSafeInteger(d.quantity_delta) && d.quantity_delta<0,'出庫記録と在庫を照合してください')
    const prior=movements.get(d.id)
    if(prior) {
      check(prior.requestId===d.requestId && prior.quantity_delta===d.quantity_delta && prior.occurred_on===d.occurred_on,
        '同じ出庫番号の内容が一致しません')
      continue
    }
    movements.set(d.id,d)
    shipped.set(d.requestId,(shipped.get(d.requestId)??0)-d.quantity_delta)
  }
  const seen=new Map<string,Reservation>()
  let reserved=0, dispatched=0
  for(const row of reservations) {
    check(row.clientId===stock.client_id && row.itemId===stock.id && id(row.requestId) &&
      row.unit===stock.unit && amount(row.quantity,1) && ['held','shipped','released'].includes(row.state),
    '別の顧客、商品、単位の確保記録があります')
    const prior=seen.get(row.requestId)
    if(prior){
      check(prior.quantity===row.quantity && prior.state===row.state,'確保記録の版を確認してください')
      continue
    }
    seen.set(row.requestId,row)
    const actual=shipped.get(row.requestId)??0
    check(actual===(row.state==='shipped' ? row.quantity : 0),'確保数量と出庫記録が一致しません')
    if(row.state==='held') reserved+=row.quantity
    dispatched+=actual
    shipped.delete(row.requestId)
  }
  check(!shipped.size && amount(dispatched) && reserved===stock.reserved_quantity &&
    reserved<=stock.quantity_on_hand,'未対応の出庫または確保数の不一致があります')
  if (usage) check(usage.clientId===stock.client_id && usage.itemId===stock.id && usage.unit===stock.unit &&
    id(usage.consentId) && id(usage.evidenceId) && (usage.source==='declared'||usage.source==='pos') &&
    amount(usage.quantity) && isoDay(usage.from) && isoDay(usage.through) && usage.from<=usage.through,
    '利用許諾と実消費の対象・単位・期間を照合してください')
  const discrepancy=counted==null ? null : counted-stock.quantity_on_hand
  return {unit:stock.unit,onHand:stock.quantity_on_hand,reserved,dispatched,discrepancy,
    consumed:usage?.source==='pos'?usage.quantity:null,
    ...(usage?.source==='declared'?{reported:usage.quantity}:{}),
    cartons:stock.cartons_verified===true ? stock.cartons_on_hand : null,
    available:discrepancy ? null : stock.quantity_on_hand-reserved}
}

export type StorageTerms = Readonly<Pick<StorageInvoiceInput,'method'|'month'> & {
  clientId: string; revision: string
  monthly_rate: number | null; in_rate: number | null; out_rate: number | null
}>
// A warehouse estimate cannot be used as a receivable. Compare the issued
// snapshot and the reviewed basis, including January / December rollover.
export function storageReview(actor: StaffScope, contract: StorageTerms, bill: StorageInvoiceSnapshot,
  basis: Pick<StorageInvoiceInput,'cartons'|'in_count'|'out_count'> & {revision:string;verified:boolean;month:string;clientId:string}) {
  admin(actor)
  instantNs(bill.created_at,'保管請求の作成日時と時差を確認してください')
  const row=bill.input
  check(id(contract.clientId) && contract.clientId===bill.client.id && bill.currency==='JPY' &&
    id(contract.revision) && basis.revision===contract.revision && amount(bill.version,1) &&
    row.month===contract.month && row.method===contract.method,'保管の対象月・顧客・契約版を照合してください')
  check(basis.verified===true && basis.month===row.month && basis.clientId===contract.clientId && row.cartons===basis.cartons && row.in_count===basis.in_count &&
    row.out_count===basis.out_count,'倉庫の実績を確認してください')
  for(const field of ['monthly_rate','in_rate','out_rate'] as const) {
    check(contract[field]!=null && row[field]===contract[field],'未確認または契約と異なる単価です')
  }
  const problem=validateStorageInvoice(row)
  check(!problem,problem??'保管請求を確認してください')
  const fees=storageInvoiceAmounts(row)
  check(fees.subtotal===bill.subtotal && fees.tax===bill.tax && fees.total===bill.total,'発行済み明細と保管料が一致しません')
  return {clientId:contract.clientId,month:row.month,revision:contract.revision,fees}
}
