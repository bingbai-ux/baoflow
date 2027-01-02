// Read-only recovery of one original confirmation. Its inspection and
// authorization are independent of the buyer's current catalog or proof.
import type { ClientScope } from '../contracts/work'
import type { InitialIssuerRecord } from './checkout-custody'
import type { CheckoutPublications } from './checkout-originals'
import { selectionKey, stableStamp } from './checkout'
import { requestNumber, validSelection } from './draft'
import { validDeadline } from './period'

type Sql=Parameters<CheckoutPublications['current']>[0]
export type InitialReceiptTicket=Readonly<Omit<InitialIssuerRecord,'confirmation'> & {
  requestId:string;approval:string;proof:string
}>
// Independent of the original inspection. An unversioned reader must
// return the same live withdrawal signal for both reads of its grant.
type Origin=Readonly<{ticket:InitialReceiptTicket;invalidated:AbortSignal;revision?:string}>

// The owner retains the original attempt across lost replies and logins.
// Never derive it from a new assignment, the latest receipt or user input.
// Pin the unique record, including cancellation, and the independent
// permission until commit. A change, even if undone, retires its signal.
export interface InitialReceiptRecovery {
  original(sql:Sql,owner:ClientScope,dealId:string):Promise<Origin|null>
  permit(sql:Sql,owner:ClientScope,dealId:string):Promise<Origin & Readonly<{
    purpose:'lookup';allowed:boolean;validUntil:string
  }>|null>
  record(sql:Sql,ticket:InitialReceiptTicket):Promise<{count:number;rows:readonly InitialIssuerRecord[]}|null>
}

function check(ok:unknown):asserts ok{if(!ok)throw Error('元の控えと照会権限を確認してください')}
const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])

export async function readInitialReceipt(source:InitialReceiptRecovery,sql:Sql,owner:ClientScope,dealId:string,
  now:()=>number,expected?:string|InitialReceiptTicket){
  check(typeof window==='undefined'&&owner.role==='client')
  const origin=await source.original(sql,owner,dealId)
  check(origin&&origin.invalidated instanceof AbortSignal&&!origin.invalidated.aborted)
  const ticket=structuredClone(origin.ticket)
  const {actorId,clientId}=owner
  const {issuerId,inspectionEdition,requestId,approval,proof}=ticket
  check(requestNumber(requestId)&&(expected===undefined||
    (typeof expected==='string'?expected===requestId:same(ticket,expected)))&&
    [issuerId,inspectionEdition].every(s=>typeof s==='string'&&s&&s.trim()===s)&&
    [approval,proof].every(s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s))&&
    same(ticket,{actorId,clientId,dealId,issuerId,inspectionEdition,requestId,approval,proof}))
  const checks:(()=>boolean)[]=[]
  function pin(first:Origin){
    const {invalidated,revision}=first
    check(revision===undefined||typeof revision==='string'&&revision.length&&revision.trim()===revision)
    const stamp=stableStamp([first])
    function retain(row:Origin|null){
      check(row)
      const signal=row.invalidated
      check(signal instanceof AbortSignal&&(revision!==undefined||signal===invalidated))
      checks.push(()=>row.invalidated===signal&&!signal.aborted&&stableStamp([row])===stamp)
    }
    retain(first)
    return retain
  }
  const retainOriginal=pin(origin)
  const grant=await source.permit(sql,owner,dealId)
  check(grant&&grant.purpose==='lookup'&&grant.allowed===true&&same(grant.ticket,ticket)&&
    same(origin.ticket,ticket)&&validDeadline(grant.validUntil))
  const {validUntil}=grant
  const retainPermit=pin(grant)
  function active(){
    check(now()<Date.parse(validUntil)&&checks.every(current=>current()))
  }
  // After the receipt and buyer have been read, ask both issuers again
  // without passing the expected ticket or revision. Never retry a write.
  async function recheck(){
    active()
    retainOriginal(await source.original(sql,owner,dealId))
    active()
    retainPermit(await source.permit(sql,owner,dealId))
    active()
  }
  active()
  const page=await source.record(sql,structuredClone(ticket))
  active()
  check(page?.count===1&&Array.isArray(page.rows)&&page.rows.length===1)
  const row:InitialIssuerRecord=page.rows[0]
  const {confirmation,...key}=row
  check(same(key,{actorId,clientId,dealId,issuerId,inspectionEdition})&&confirmation)
  const {draft,issued}=confirmation
  check(confirmation.issuerId===issuerId&&confirmation.inspectionEdition===inspectionEdition&&
    confirmation.approval===approval&&draft.state==='checked'&&draft.target===dealId&&
    draft.actorId===actorId&&draft.clientId===clientId&&draft.dealId===dealId&&
    draft.requestId===requestId&&draft.fingerprint===proof&&!('historyReview' in draft)&&
    (draft.payment==='card'||draft.payment==='transfer')&&Array.isArray(draft.lines)&&draft.lines.length===1&&
    validSelection(draft.lines[0],clientId)&&selectionKey(draft.lines)===draft.selectionKey&&
    (issued.status==='accepted'||issued.status==='cancelled')&&
    same(issued,{actorId,clientId,sourceId:dealId,dealId,requestId,proof,status:issued.status}))
  const status=issued.status
  return {active,recheck,ticket,result:status==='cancelled'?{state:'cancelled',requestId} as const:{state:'review',requestId} as const}
}
