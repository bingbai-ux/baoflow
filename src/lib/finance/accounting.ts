import type { Money } from '../contracts/operations'
import type { StaffScope } from '../contracts/work'
import { admin, amount, check, id, isoDay, money, stableSnapshot } from './check'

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
  find(candidate: Candidate): readonly JournalReceipt[] | null
}
export function mockAccounting(officeId: string, entries: readonly JournalReceipt[]): MoneyForward {
  return {officeId,find:c=>entries.filter(e=>e.officeId===officeId && (e.origin===c.origin ||
    (c.bankReference!==null && e.bankReference===c.bankReference)))}
}

function validAmounts(cash:boolean, value:Money, carrying:number, settled:number, fee:number){
  return money(value) && amount(carrying,1) && amount(settled,1) && amount(fee) &&
    (cash || (fee===0 && carrying===settled)) &&
    (value.currency!=='JPY' || (carrying===value.minor && settled===value.minor))
}
function validCorrection(action:Source['action'],replaces:string|null){
  return action==='propose' ? replaces===null : (action==='correct'||action==='cancel') && id(replaces)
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
    amount(row.revision,1) && validAmounts(cash,row.amount,row.carryingJpy,row.settledJpy,row.feeJpy),
  '照合済みの証憑と金額を確認してください')
  check(validCorrection(row.action,row.replaces),'訂正・取消元を確認してください')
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

// Read the trusted BAO attempt, independent of the current office mapping.
// Preserve the original key format so pending entries remain reconcilable.
function relatedAttempt(a: Candidate, row: Source): boolean | null {
  try {
    if(!a || !id(a.origin) || !id(a.content))return null
    const origin:unknown=JSON.parse(a.origin)
    const content:unknown=JSON.parse(a.content)
    if(!Array.isArray(origin) || origin.length!==4 || !origin.every(id) || origin[0]!==a.officeId ||
      !Array.isArray(content) || content.length!==16 || !amount(a.revision,1) ||
      a.key!==JSON.stringify([a.origin,a.revision])) return null
    const [,companyId,kind,sourceId]=origin
    const [party,deal,originalId,day,currency,minor,carrying,settled,fee,action,replaces,...accounts]=content
    const cash=kind==='customer-receipt' || kind==='supplier-settlement'
    if(cash ? !id(a.bankReference) : (kind!=='storage' && kind!=='payable') || a.bankReference!==null) return null
    if(![party,deal,originalId,...accounts].every(id) || !isoDay(day) ||
      !validAmounts(cash,{currency,minor},carrying,settled,fee) || !validCorrection(action,replaces) ||
      a.differenceJpy!==settled-carrying) return null
    if(companyId!==row.companyId) return false
    // Company-scoped bank statement IDs identify individual instalments.
    // An invoice alone must not collapse two separate receipts into one.
    if(cash && a.bankReference===row.bankReference) return true
    return kind===row.kind && (sourceId===row.sourceId || (!cash && originalId===row.originalId))
  }catch{
    return null
  }
}

export function accountingReview(actor: StaffScope, row: Source, map: Mapping, mf: MoneyForward,
  prior: readonly Synchronization[] | null): Decision {
  admin(actor)
  const candidate=project(row,map)
  check(mf.officeId===candidate.officeId,'接続先の事業者が異なります')
  const hold=(reason:string):Decision=>({state:'review',reason})
  // Only a successful read can establish an empty history. Copy the two
  // inputs so a partial read cannot change the values after validation.
  const related:Candidate[]=[]
  let existing:readonly JournalReceipt[] | null
  try{
    if(!Array.isArray(prior)) return hold('過去の受付履歴を取得してください')
    for(const record of structuredClone(prior)){
      if(!record || !['unknown','accepted','failed'].includes(record.result))
        return hold('過去の受付結果を確認してください')
      const {attempt}=record
      const matches=relatedAttempt(attempt,row)
      if(matches===null) return hold('過去の受付と元記録の対応を確認してください')
      if(!matches) continue
      if(attempt.officeId!==candidate.officeId) return hold('変更前の事業者で受付結果を確認してください')
      related.push(attempt)
    }
  }catch{
    return hold('過去の受付履歴を読み直してください')
  }
  try{
    existing=structuredClone(mf.find(candidate))
    if(!Array.isArray(existing))return hold('会計側の仕訳履歴を取得してください')
    for(const entry of existing){
      if(relatedAttempt(entry,row)!==true)return hold('会計側の明細と元記録の対応を確認してください')
    }
  }catch{
    return hold('会計側の仕訳履歴を読み直してください')
  }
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
  if(related.some(a=>!existing.some(e=>e.key===a.key && e.content===a.content &&
    e.bankReference===a.bankReference && e.differenceJpy===a.differenceJpy)))
    return hold('前の受付結果を確認してください。自動再登録は行いません')
  if(receipt) return {state:'matched',externalId:receipt.externalId}
  const latest=[...existing].sort((a,b)=>b.revision-a.revision)[0]
  if(row.action==='propose' ? !!latest : !latest || latest.externalId!==row.replaces)
    return hold('既存仕訳と訂正元の版を確認してください')
  return {state:'draft',candidate}
}

// For case reporting a matched head alone is insufficient. Follow the full
// correction chain, including the original party and deal, without posting it.
export function matchedVersions(actor:StaffScope,row:Source,map:Mapping,
  entries:readonly JournalReceipt[]|null,prior:readonly Synchronization[]|null,asOf:string){
  admin(actor)
  if(row.action==='cancel'||(isoDay(row.postedOn)&&isoDay(map.closedThrough)&&row.postedOn<=map.closedThrough))return null
  return journalChain(actor,row,map,entries,prior,asOf)
}

function journalChain(actor:StaffScope,row:Source,map:Mapping,
  entries:readonly JournalReceipt[]|null,prior:readonly Synchronization[]|null,asOf:string){
  if(!entries || !isoDay(asOf))return null
  const result=accountingReview(actor,row,map,{officeId:map.officeId,find:()=>entries},prior)
  if(result.state!=='matched' || entries.length!==row.revision)return null
  const sorted=[...entries].sort((a,b)=>a.revision-b.revision)
  const versions=[]
  for(const [index,entry] of sorted.entries()){
    // accountingReview validated the format and all values with relatedAttempt.
    const [party,deal,,day,,,,,,action,replaces]=JSON.parse(entry.content) as unknown[]
    const expected=index===0?'propose':index===sorted.length-1&&row.action==='cancel'?'cancel':'correct'
    if(party!==row.partyId || deal!==row.dealId || typeof day!=='string' || day>asOf ||
      entry.revision!==index+1 || action!==expected || (index>0 && replaces!==sorted[index-1].externalId))return null
    versions.push({revision:entry.revision,externalId:entry.externalId})
  }
  return versions
}

// A historical approval includes its then-current closing boundary. Reading
// a closed original is not permission to propose an entry in that period.
export type JournalApproval=Readonly<{
  approvalId:string;status:'approved'|'pending'|'withdrawn';externalId:string
  source:Source;mapping:Mapping
}>
export function traceApprovedJournal(actor:StaffScope,book:Readonly<{source:Source;mapping:Mapping;
  entries:readonly JournalReceipt[]|null;prior:readonly Synchronization[]|null}>,
  approvals:readonly JournalApproval[],asOf:string){
  admin(actor)
  const {source:head,mapping,entries,prior}=book
  const invalid='承認済みの証憑と会計の訂正履歴を再確認してください'
  check(entries?.length && entries.length===approvals.length && isoDay(mapping.closedThrough) &&
    mapping.closedThrough<=asOf && new Set(approvals.map(a=>a.approvalId)).size===approvals.length,invalid)
  const records=[...approvals].sort((a,b)=>a.source.revision-b.source.revision)
  const latest=records.at(-1)!
  check(stableSnapshot(head)===stableSnapshot(latest.source) &&
    stableSnapshot(mapping)===stableSnapshot({...latest.mapping,closedThrough:mapping.closedThrough}),invalid)
  // Match the full MF history and BAO attempts, including unknown replies
  // and automated bank entries, without projecting a new journal or retry.
  const chain=journalChain(actor,head,latest.mapping,entries,prior,asOf)
  check(chain,invalid)
  const versions=chain.map(({revision,externalId},index)=>{
    const {approvalId,status,source,mapping:atApproval,externalId:approvedId}=records[index]
    const previous=records[index-1]
    const entry=entries.find(e=>e.revision===revision)
    check(status==='approved' && id(approvalId) && externalId===approvedId && source.revision===revision &&
      source.bankReference===head.bankReference && source.originalId===head.originalId &&
      atApproval.closedThrough<=mapping.closedThrough &&
      (!previous || previous.mapping.closedThrough<=atApproval.closedThrough &&
        previous.source.postedOn<=source.postedOn) &&
      stableSnapshot(entry)===stableSnapshot({...project(source,atApproval),externalId}),invalid)
    return {revision,externalId,postedOn:source.postedOn,action:source.action,replaces:source.replaces,
      afterClose:!!previous && previous.source.postedOn<=atApproval.closedThrough}
  })
  return {state:head.action==='cancel'?'cancelled' as const:'active' as const,
    originalExternalId:versions[0].externalId,currentExternalId:head.action==='cancel'?null:latest.externalId,versions}
}
