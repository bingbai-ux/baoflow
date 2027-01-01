// The issuer owns the approval and the original lookup ticket. Only #9
// owns the durable confirmation. No uploaded design is a purchase grant.
import type { ClientScope } from '../contracts/work'
import { sameBuyer, stableStamp } from './checkout'
import { createCheckoutCustody, type InitialConfirmation, type InitialIssuer, type InitialIssuerRecord } from './checkout-custody'
import type { InitialReceiptRecovery, InitialReceiptTicket } from './checkout-recovery'
import type { CheckoutPublications } from './checkout-originals'
import type { PortalPricingRecords } from './portal-pricing'
import { validDeadline } from './period'

type Key=Readonly<Omit<InitialIssuerRecord,'confirmation'>>
type Sql=Parameters<InitialIssuer['proof']>[0]
type Permission=Readonly<{
  key:Key;purpose:'initial-confirmation';validUntil:string;invalidated:AbortSignal
  // Retained by the issuer at approval, never recomputed from a checkout request.
  decisionDigest:string
}>

// Matched against the reviewed supplier reply, never the shopper's entries.
// Keep the supplier identity and agreement reference on the server.
export type ReviewedQuotation=Readonly<{
  factoryId:string;factoryReviewId:string;quoteId:string;priceRevision:string;quantity:number
}>

// The proof owner supplies its current selection. The approved price and
// destination are independent and never flow into the product reader.
type InitialRelease=Pick<NonNullable<PortalPricingRecords['adoption']>,'product'|'factory'> & Readonly<{
  factoryReviewId:string;minimumUnits:number
  proof:NonNullable<Awaited<ReturnType<InitialIssuer['proof']>>> & Readonly<{factoryCheckedOn:string}>
}>

// These independent readers are private server dependencies. They must keep
// the exact editions pinned through commit. Any replacement retires the
// corresponding signal. The lookup grant never authorizes a write.
export interface InitialPublicationAuthority extends Pick<InitialReceiptRecovery,'original'|'permit'>{
  release(sql:Sql,owner:ClientScope,dealId:string,selected:ReviewedQuotation):Promise<InitialRelease|null>
  issuance(sql:Sql,owner:ClientScope,dealId:string):Promise<Permission|null>
}

export const initialConfirmationSql='select bao_spec.initial_purchase_confirmation($1::jsonb,$2::text,$3::jsonb,$4::jsonb) as record'

function check(ok:unknown):asserts ok{if(!ok)throw Error('初回の審査版と確認の控えを再照会してください')}
const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
async function resolve(sql:Sql,key:Key,action:'read'|'save'|'cancel'|'receipt',
    expected:InitialConfirmation|InitialReceiptTicket|null,next:InitialConfirmation|null){
  check(typeof window==='undefined')
  const {rows}=await sql.query<{record:InitialIssuerRecord}>(initialConfirmationSql,[key,action,expected,next])
  check(rows.length===1&&rows[0].record)
  const row=structuredClone(rows[0].record)
  const {confirmation,...identity}=row
  check(same(identity,key)&&(action==='read'||(action==='receipt'?!!confirmation:same(confirmation,next))))
  return row
}

export function initialReceiptStore(source:Omit<InitialPublicationAuthority,'release'>&Pick<InitialIssuer,'proof'>,now:()=>number)
  :Required<Pick<CheckoutPublications,'custody'|'recovery'>>{
  const custody:NonNullable<CheckoutPublications['custody']>=async(sql,owner,dealId)=>{
    const grant=await source.issuance(sql,owner,dealId)
    check(grant?.purpose==='initial-confirmation'&&grant.invalidated instanceof AbortSignal&&
      !grant.invalidated.aborted&&validDeadline(grant.validUntil)&&now()<Date.parse(grant.validUntil))
    const {actorId,clientId}=owner
    const {issuerId,inspectionEdition}=grant.key
    const key=Object.freeze({actorId,clientId,dealId,issuerId,inspectionEdition})
    check(same(key,grant.key)&&[issuerId,inspectionEdition].every(s=>typeof s==='string'&&s&&s.trim()===s))
    const proof=await source.proof(sql,owner,dealId)
    check(proof&&sameBuyer(proof.buyer,owner)&&proof.dealId===dealId&&
      proof.issuerId===issuerId&&proof.inspectionEdition===inspectionEdition&&validDeadline(proof.validUntil))
    const invalidated=AbortSignal.any([proof.invalidated,grant.invalidated])
    const validUntil=Date.parse(grant.validUntil)<Date.parse(proof.validUntil)?grant.validUntil:proof.validUntil
    const active=()=>check(!invalidated.aborted&&now()<Date.parse(validUntil))
    const lock=createCheckoutCustody({
      async proof(){return {...proof,validUntil,invalidated}},
      async lock(tx){
        check(sql===tx)
        active()
        return {rows:[await resolve(tx,key,'read',null,null)]}
      },
      async replace(tx,before,next){
        check(sql===tx&&same(before,{...key,confirmation:before.confirmation}))
        active()
        const action=before.confirmation?'cancel':'save'
        return {rows:[await resolve(tx,key,action,before.confirmation,next)]}
      },
    })
    return lock(sql,owner,dealId)
  }
  const recovery:InitialReceiptRecovery={
    original:(sql,owner,id)=>source.original(sql,owner,id),
    permit:(sql,owner,id)=>source.permit(sql,owner,id),
    async record(sql,ticket){
      const {actorId,clientId,dealId,issuerId,inspectionEdition}=ticket
      const row=await resolve(sql,{actorId,clientId,dealId,issuerId,inspectionEdition},'receipt',ticket,null)
      return {count:1,rows:[row]}
    },
  }
  return {custody,recovery}
}
