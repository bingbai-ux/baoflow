// An initial confirmation belongs to a reviewed proof on this quoting case.
// It has no delivered origin or reorder authority. Nothing here places an order.
import type { DesignRef } from '../contracts/catalog'
import type { ClientScope } from '../contracts/work'
import type { CheckoutPublications } from './checkout-originals'
import { sameBuyer, stableStamp } from './checkout'
import { approvedCheckout, type CheckoutCase, type CheckoutTransaction } from './customer-checkout'
import { checkDraft, requestNumber, reviewFingerprint, type CheckedDraft } from './draft'
import type { IssuedReceipt } from './history'
import { validDeadline } from './period'

// Frozen by the independent purchase decision. The corresponding current
// record comes from the authenticated proof owner, not the initial upload.
export type InitialInspection=Readonly<{
  issuerId:string;inspectionEdition:string;decisionId:string;proofId:string;proofVersion:string
  materialRevision:string;packingRevision:string
}>
type Proof=InitialInspection & Readonly<{
  buyer:ClientScope;dealId:string;design:Omit<DesignRef,'rights'>
  invalidated:AbortSignal;validFrom:string;validUntil:string
}>
export type InitialConfirmation=Readonly<{
  issuerId:string;inspectionEdition:string;approval:string;draft:CheckedDraft;issued:IssuedReceipt
}>

// The server pins this exact proof and the unique (issuer, inspection)
// slot, including a missing row and any cancellation, through ownerDb COMMIT.
// Read all results including withdrawals. Unknown outcomes must never be
// reported as zero. Save both halves at once. Cancel by exact comparison.
export interface InitialCustody {
  // Independent slot key, even when the slot is empty. A proof alone is
  // not permission to write to a particular issuer's confirmation store.
  readonly issuerId:string
  readonly inspectionEdition:string
  // The authenticated owner can bind both versions without exposing either.
  readonly ownerEdition?:string
  readonly inspection:Proof
  read():Promise<{count:number;rows:readonly InitialConfirmation[]}|null>
  save(next:InitialConfirmation):Promise<void>
  cancel(expected:InitialConfirmation):Promise<void>
}

function check(ok:unknown):asserts ok{if(!ok)throw Error('購入確認の発行元と検収版を照合できません')}
const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])

type Pin=NonNullable<CheckoutPublications['custody']>
type Sql=Parameters<Pin>[0]
export type InitialIssuerRecord=Readonly<{
  issuerId:string;inspectionEdition:string;actorId:string;clientId:string;dealId:string
  confirmation:InitialConfirmation|null
}>

// Server dependencies only. Lock the issuer's original inspection row by
// the current assigned case (not a request number). A missing row is not
// a free slot. Compare the exact previous contents, including a null slot,
// inside that same transaction. No secondary receipt store or retry.
export interface InitialIssuer {
  proof(sql:Sql,owner:ClientScope,dealId:string):Promise<Proof|null>
  lock(sql:Sql,owner:ClientScope,dealId:string):Promise<{rows:readonly InitialIssuerRecord[]}>
  replace(sql:Sql,before:InitialIssuerRecord,next:InitialConfirmation):Promise<{rows:readonly InitialIssuerRecord[]}>
}

export function createCheckoutCustody(source:InitialIssuer):Pin{
  return async(sql,owner,dealId)=>{
    check(typeof window==='undefined'&&owner.role==='client')
    const proof=await source.proof(sql,owner,dealId)
    if(!proof)return null
    const {issuerId,inspectionEdition,invalidated}=proof
    const key={issuerId,inspectionEdition,actorId:owner.actorId,clientId:owner.clientId,dealId}
    const validate=(rows:readonly InitialIssuerRecord[])=>{
      check(proof.invalidated===invalidated&&!invalidated.aborted&&sameBuyer(proof.buyer,owner)&&proof.dealId===dealId&&
        Array.isArray(rows)&&rows.length===1)
      const row:InitialIssuerRecord=structuredClone(rows[0])
      const {confirmation,...origin}=row
      check(same(origin,key)&&(confirmation===null||confirmation&&confirmation.issuerId===issuerId&&
        confirmation.inspectionEdition===inspectionEdition))
      return row
    }
    let row=validate((await source.lock(sql,owner,dealId)).rows)
    let changed=false
    async function replace(next:InitialConfirmation){
      check(!changed&&!invalidated.aborted)
      const expected={...key,confirmation:next}
      const saved=await source.replace(sql,structuredClone(row),structuredClone(next))
      check(same(validate(saved.rows),expected))
      row=expected
      changed=true
    }
    return {issuerId,inspectionEdition,inspection:proof,
      async read(){
        // The first lock already read the original. After a transition use
        // a fresh read, never the driver's update acknowledgement alone.
        if(changed)check(same(validate((await source.lock(sql,owner,dealId)).rows),row))
        const rows=row.confirmation?[structuredClone(row.confirmation)]:[]
        return {count:rows.length,rows}
      },
      async save(next){
        check(row.confirmation===null&&next.issued.status==='accepted'&&next.issuerId===issuerId&&
          next.inspectionEdition===inspectionEdition&&next.issued.actorId===owner.actorId&&
          next.issued.clientId===owner.clientId&&next.issued.dealId===dealId&&next.issued.sourceId===dealId)
        await replace(next)
      },
      async cancel(expected){
        check(expected.issued.status==='accepted'&&same(row.confirmation,expected))
        await replace({...expected,issued:{...expected.issued,status:'cancelled'}})
      },
    }
  }
}

export function matchInspection(proof:Proof,key:InitialInspection|undefined,ctx:CheckoutCase,now:number){
  const {issuerId,inspectionEdition,decisionId,proofId,proofVersion,materialRevision,packingRevision}=proof
  const original={issuerId,inspectionEdition,decisionId,proofId,proofVersion,materialRevision,packingRevision}
  const shop=ctx.choices[0]
  check(key&&same(original,key)&&Object.values(original).every(x=>typeof x==='string'&&x.trim()===x&&x)&&
    sameBuyer(proof.buyer,ctx.scope)&&proof.dealId===ctx.deal.id&&ctx.choices.length===1&&
    shop.offer.packing?.packingRevision===packingRevision&&shop.design?.rights==='cleared'&&
    same(proof.design,{id:shop.design.id,revision:shop.design.revision,sku:shop.design.sku,
      specRevision:shop.design.specRevision,clientId:shop.design.clientId})&&
    proof.invalidated instanceof AbortSignal&&!proof.invalidated.aborted&&validDeadline(proof.validFrom)&&
    validDeadline(proof.validUntil)&&Date.parse(proof.validFrom)<=now&&now<Date.parse(proof.validUntil))
}

export async function initialConfirmation(slot:InitialCustody,ctx:CheckoutCase,now:()=>number,active:()=>void){
  const {issuerId,inspectionEdition}=slot
  const {actorId,clientId,dealId}=ctx.assignment
  const entry=approvedCheckout(ctx,now())
  check(entry)
  const approval=await reviewFingerprint(entry)
  const read=async()=>{
    active()
    const result=await slot.read()
    active()
    check(result&&Array.isArray(result.rows)&&result.count===result.rows.length&&result.count<=1)
    if(!result.count)return null
    const row:InitialConfirmation=structuredClone(result.rows[0])
    const {draft,issued}=row
    const {requestId,lines,payment,fingerprint}=draft
    check(requestNumber(requestId)&&lines.length===1&&(payment==='transfer'||payment==='card')&&
      (issued.status==='accepted'||issued.status==='cancelled'))
    const verified=await checkDraft(ctx,{requestId,clientId,dealId,lines},{payment,fingerprint})
    check(verified.state==='checked'&&same(row,{issuerId,inspectionEdition,approval,draft:verified,
      issued:{actorId,clientId,sourceId:dealId,dealId,requestId,status:issued.status,proof:fingerprint}}))
    active()
    return row
  }
  let pair=await read()
  async function confirm(){check(same(await read(),pair))}
  const tx:CheckoutTransaction={
    current:async()=>{active();return ctx},
    factoryNow:now,
    async byRequest(id){return pair?.draft.requestId===id?pair.draft:null},
    async readIssued(id){
      const rows=pair?.issued.requestId===id?[pair.issued]:[]
      return {count:rows.length,rows}
    },
    async bySelection(){return pair?.draft??null},
    async save(draft,issued){
      check(!pair&&issued.status==='accepted'&&draft.lines.length===1)
      active()
      pair={issuerId,inspectionEdition,approval,draft,issued}
      await slot.save(structuredClone(pair))
      await confirm()
    },
  }
  const basis=Object.freeze({issuerId,inspectionEdition,actorId,clientId,dealId,approval})
  return {tx,approval,basis,existing:pair?.issued,async cancel(requestId:string){
    check(pair&&pair.issued.requestId===requestId&&pair.issued.status==='accepted')
    active()
    await slot.cancel(structuredClone(pair))
    pair={...pair,issued:{...pair.issued,status:'cancelled'}}
    await confirm()
  }}
}
