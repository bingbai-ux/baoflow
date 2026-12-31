import type { Money } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import { admin, amount, check, id, isoDay, money } from './check'

// Read-only decision over existing BAO evidence and the accounting system.
// No invoice, transfer or definitive journal entry is issued from this module.
export type Source = Readonly<{
  companyId: string; kind: 'payable' | 'supplier-settlement' | 'customer-receipt' | 'storage'
  sourceId: string; revision: number; partyId: string; dealId: string
  originalId: string; bankReference: string | null; postedOn: string; amount: Money
  carryingJpy: number; settledJpy: number; feeJpy: number
  state: 'estimated' | 'matched' | 'reconciled'
  action: 'propose' | 'correct' | 'cancel'; replaces: string | null
}>
export type Mapping = Readonly<{
  companyId: string; officeId: string; partyId: string; dealId: string
  partner: string; project: string; department: string; account: string; taxCategory: string
  bankCompanyId: string; closedThrough: string
}>
export type Candidate = Readonly<{
  officeId: string; origin: string; revision: number; key: string; content: string; bankReference: string | null
  // Signed difference in yen. Accounting chooses the final debit / credit treatment.
  differenceJpy: number
}>
export type JournalReceipt = Candidate & Readonly<{ externalId: string }>
export interface MoneyForward {
  officeId: string
  // Matches the source, corrected versions AND automated bank entries.
  find(candidate: Candidate): readonly JournalReceipt[]
}
export function mockAccounting(officeId: string, entries: readonly JournalReceipt[]): MoneyForward {
  return {officeId,find:c=>entries.filter(e=>e.officeId===officeId && (e.origin===c.origin ||
    (c.bankReference!==null && e.bankReference===c.bankReference)))}
}

function project(row: Source, map: Mapping): Candidate {
  check([row.companyId,row.sourceId,row.partyId,row.dealId,row.originalId,map.officeId,map.partner,map.project,
    map.department,map.account,map.taxCategory].every(id) && row.companyId===map.companyId &&
    map.bankCompanyId===map.companyId && row.partyId===map.partyId && row.dealId===map.dealId,
  '法人・銀行・事業者と取引先の対応を確認してください')
  check(isoDay(row.postedOn) && isoDay(map.closedThrough) && row.postedOn>map.closedThrough,
    '締め済み期間または計上日を確認してください')
  const cash=row.kind==='supplier-settlement' || row.kind==='customer-receipt'
  check((cash ? row.state==='reconciled' && id(row.bankReference) :
      (row.kind==='payable' || row.kind==='storage') && row.state==='matched' && row.bankReference===null) &&
    amount(row.revision,1) && money(row.amount) && amount(row.carryingJpy,1) && amount(row.settledJpy,1) &&
    amount(row.feeJpy) && (cash || (row.feeJpy===0 && row.carryingJpy===row.settledJpy)) &&
    (row.amount.currency!=='JPY' || (row.carryingJpy===row.amount.minor && row.settledJpy===row.amount.minor)),
  '照合済みの証憑と金額を確認してください')
  check(row.action==='propose' ? row.replaces===null :
    (row.action==='correct' || row.action==='cancel') && id(row.replaces),'訂正・取消元を確認してください')
  const origin=JSON.stringify([map.officeId,row.companyId,row.kind,row.sourceId])
  const key=JSON.stringify([origin,row.revision])
  const content=JSON.stringify([row.partyId,row.dealId,row.originalId,row.postedOn,row.amount.currency,
    row.amount.minor,row.carryingJpy,row.settledJpy,row.feeJpy,row.action,row.replaces,
    map.partner,map.project,map.department,map.account,map.taxCategory])
  return {origin,key,revision:row.revision,officeId:map.officeId,bankReference:row.bankReference,
    differenceJpy:row.settledJpy-row.carryingJpy,content}
}

export type Synchronization = Readonly<{
  attempt: Candidate
  result: 'unknown' | 'accepted' | 'failed'
}>
type Decision =
  | { state:'draft'; candidate:Candidate }
  | { state:'review'; reason:string }
  | { state:'matched'; externalId:string }

export function accountingReview(actor: StaffScope, row: Source, map: Mapping, mf: MoneyForward,
  prior: readonly Synchronization[] = []): Decision {
  admin(actor)
  const candidate=project(row,map)
  check(mf.officeId===candidate.officeId,'接続先の事業者が異なります')
  const existing=mf.find(candidate)
  const hold=(reason:string):Decision=>({state:'review',reason})
  // Existing bank automation may have populated a different source. Never create a
  // second posting just because this source's external ID isn't yet recorded.
  if(existing.some(e=>e.officeId!==candidate.officeId || e.origin!==candidate.origin || !id(e.externalId)))
    return hold('事業者と銀行の自動仕訳を照合してください')
  if(new Set(existing.map(e=>e.externalId)).size!==existing.length ||
    new Set(existing.map(e=>e.revision)).size!==existing.length ||
    existing.some(e=>!amount(e.revision,1) || e.revision>row.revision ||
      e.key!==JSON.stringify([candidate.origin,e.revision]))) return hold('会計側の最新版と処理番号を確認してください')
  const same=existing.filter(e=>e.key===candidate.key)
  const receipt=same[0]
  if(same.length>1 || (receipt && (receipt.content!==candidate.content ||
    receipt.bankReference!==candidate.bankReference || receipt.differenceJpy!==candidate.differenceJpy)))
    return hold('同じ処理番号の金額・証憑または仕訳が一致しません')
  if(prior.some(({attempt:a})=>a.officeId===map.officeId && (a.origin===candidate.origin ||
    (candidate.bankReference!==null && a.bankReference===candidate.bankReference)) &&
    !existing.some(e=>e.key===a.key && e.content===a.content && e.bankReference===a.bankReference &&
      e.differenceJpy===a.differenceJpy)))
    return hold('前の受付結果を確認してください。自動再登録は行いません')
  if(receipt) return {state:'matched',externalId:receipt.externalId}
  const latest=[...existing].sort((a,b)=>b.revision-a.revision)[0]
  if(row.action==='propose' ? !!latest : !latest || latest.externalId!==row.replaces)
    return hold('既存仕訳と訂正元の版を確認してください')
  return {state:'draft',candidate}
}
