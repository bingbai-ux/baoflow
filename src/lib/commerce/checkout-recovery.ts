// Read-only recovery of one original confirmation. Its inspection and
// authorization are independent of the buyer's current catalog or proof.
import type { ClientScope } from '../contracts/work'
import type { InitialIssuerRecord } from './checkout-custody'
import type { CheckoutPublications } from './checkout-originals'
import { stableStamp } from './checkout'
import { requestNumber } from './draft'
import { validDeadline } from './period'

type Sql=Parameters<CheckoutPublications['current']>[0]
export type InitialReceiptTicket=Readonly<Omit<InitialIssuerRecord,'confirmation'> & {
  requestId:string;approval:string;proof:string
}>
type Origin=Readonly<{ticket:InitialReceiptTicket;invalidated:AbortSignal}>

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
  now:()=>number,expected?:string){
  check(typeof window==='undefined'&&owner.role==='client')
  const origin=await source.original(sql,owner,dealId)
  check(origin&&origin.invalidated instanceof AbortSignal&&!origin.invalidated.aborted)
  const original=origin.invalidated
  const ticket=structuredClone(origin.ticket)
  const {actorId,clientId}=owner
  const {issuerId,inspectionEdition,requestId,approval,proof}=ticket
  check(requestNumber(requestId)&&(!expected||expected===requestId)&&
    [issuerId,inspectionEdition].every(s=>typeof s==='string'&&s&&s.trim()===s)&&
    [approval,proof].every(s=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s))&&
    same(ticket,{actorId,clientId,dealId,issuerId,inspectionEdition,requestId,approval,proof}))
  const grant=await source.permit(sql,owner,dealId)
  check(grant&&grant.invalidated instanceof AbortSignal&&validDeadline(grant.validUntil))
  const {invalidated,validUntil}=grant
  function active(){
    check(origin?.invalidated===original&&!original.aborted&&same(origin.ticket,ticket)&&
      grant?.invalidated===invalidated&&!invalidated.aborted&&grant.purpose==='lookup'&&grant.allowed===true&&
      grant.validUntil===validUntil&&now()<Date.parse(validUntil)&&same(grant.ticket,ticket))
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
    (issued.status==='accepted'||issued.status==='cancelled')&&
    same(issued,{actorId,clientId,sourceId:dealId,dealId,requestId,proof,status:issued.status}))
  const status=issued.status
  return {active,result:status==='cancelled'?{state:'cancelled',requestId} as const:{state:'review',requestId} as const}
}
