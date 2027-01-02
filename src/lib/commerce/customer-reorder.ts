import type { ClientScope } from '../contracts/work'
import { conditions } from '../process/contract-terms'
import type { PackageSpec } from '../process/package-spec'
import { sameBuyer, stableStamp } from './checkout'
import { confirmedReorderLine, type ReorderRecords } from './confirmed-line'
import { beginDelivery, customerHistorySource } from './delivered-source'
import { requestNumber, type DraftReceipt } from './draft'
import { HistoryChanged, cancelCaseHistory, recoverCaseHistory, type HistoryTransaction, type HistoryTransact, type IssuedReceipt } from './history'
import { bindReorder, type ReorderPort } from './reorder'

type Database=Parameters<typeof beginDelivery>[0]
type Delivery=Awaited<ReturnType<typeof beginDelivery>>
type Originals=ReorderRecords & {
  agreement:{snapshot:{issuer:{id:string};settlement:string}}
  variant:{specification:PackageSpec}
  quote:{factory_response:{line:{
    product_id:string;variant_id:string;spec_revision:string;quantity:number;quantity_unit:string
    pcs_per_carton:number;carton_w_cm:number;carton_d_cm:number;carton_h_cm:number;gross_weight_kg:number
  }}}
  purchase:{snapshot:{
    specification:PackageSpec;pcs_per_carton:number
    carton_width_cm:number;carton_depth_cm:number;carton_height_cm:number;gross_weight_kg:number
  }}
}
type CustomerTransaction=Omit<HistoryTransaction,
  'workspace'|'agreement'|'deliveryEdition'|'confirmDelivery'|'issueWithDraft'|'readIssued'|'save'|'recordDelivery'> & {
  readonly isolatedDraftRecovery?:never
  readonly issueWithDraft:true
  readIssued:NonNullable<HistoryTransaction['readIssued']>
  save(draft:Parameters<HistoryTransaction['save']>[0],issued:IssuedReceipt):Promise<void>
  source:'synthetic'
  records:Originals
}

// A server dependency, not a customer action. Load only the assigned originals
// for this owner and case. Hold them through commit and roll back on rejection.
export type CustomerReorderTransact=<T>(owner:ClientScope,sourceId:string,
  run:(tx:CustomerTransaction)=>Promise<T>)=>Promise<T>

// #9 owns the authenticated inspection, withdrawal and issuance records.
// Acquire their locks before returning the projection, in the same transaction
// as save/cancel, retain them through commit, and roll back on any rejection.
// Derive the stamp independently using the locked delivery, never from input.
export type CustomerReorderTransaction=Omit<CustomerTransaction,'source'|'readIssued'> & {
  readonly source:'record'
  // Only the private #9 issuer sees the individual inspection identities.
  // Preserve the earlier standalone exercise format when none was supplied.
  readonly inspectionEdition?:string
  // New approvals must invalidate a previous review even at the same price.
  readonly approvalEdition?:string
  lockDelivery():Promise<(Pick<Delivery,'owner'|'stamp'|'orderId'> & {sourceId:string;inspectionEdition?:string})|null>
  // Count by original case, including cancellations. Changing the draft's
  // target must never make a second issuance look like the first one.
  readIssued(scope:ClientScope,sourceId:string):ReturnType<CustomerTransaction['readIssued']>
  cancelIssued(expected:IssuedReceipt):Promise<boolean>
}
export interface CustomerReorderAdapter {
  transact<T>(owner:ClientScope,sourceId:string,run:(tx:CustomerReorderTransaction)=>Promise<T>):Promise<T>
}
type Connection=CustomerReorderTransact|CustomerReorderAdapter
type Transaction=CustomerTransaction|CustomerReorderTransaction
const held={state:'held'} as const
const blocked={state:'blocked',reason:'納品済みの注文と承認済みの明細を再確認してください'} as const
const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
function requireMatch(ok:unknown):asserts ok {
  if(!ok)throw new HistoryChanged(blocked)
}

// #9 can fall back to the variant count when creating a PO. Require the
// supplier's own answer as well as an unambiguous count in the cup spec.
export function checkedCarton({variant,quote,purchase}:Originals){
  const spec=variant.specification,reply=quote.factory_response?.line,po=purchase.snapshot
  requireMatch(spec?.schema_version===1 && spec.template==='cup' && same(spec.extra,[]) &&
    same(po.specification,spec) && reply && reply.product_id===variant.product_id &&
    reply.variant_id===variant.id && reply.spec_revision===variant.spec_revision &&
    reply.quantity===quote.quantity && reply.quantity_unit==='個' && quote.quantity_unit==='個')
  const {pcs_per_carton:units,carton_w_cm:width,carton_d_cm:depth,carton_h_cm:height,gross_weight_kg:kg}=reply
  requireMatch(Number.isSafeInteger(units) && units>0 && spec.fields.packing===String(units)+'個箱入り' &&
    [width,depth,height,kg].every(value=>Number.isFinite(value) && value>0) &&
    units===po.pcs_per_carton && width===po.carton_width_cm && depth===po.carton_depth_cm &&
    height===po.carton_height_cm && kg===po.gross_weight_kg)
  return {units,width,depth,height,kg}
}

// #9 does not publish manufacturing or reuse permissions in the customer
// documents. Compare the selected private variant and actual purchase with
// the public records; the existing history reader still checks rights and price.
function match(tx:Transaction,visible:Delivery,sourceId:string,official:boolean){
  const {records,source}=tx
  const {owner,line,orderId}=visible
  // Every operation, including receipt-only lookup, requires the same paired
  // writer and issuer. The draft-only exercise is never a customer adapter.
  const {readIssued,save}=tx
  const record=tx.source==='record'?tx:null
  const cancel=record?.cancelIssued,lock=record?.lockDelivery
  const inspection=record?.inspectionEdition
  requireMatch(!record || !('inspectionEdition' in record) ||
    typeof inspection==='string' && /^[a-f0-9]{64}$/.test(inspection))
  const paired=()=>tx.source===source && tx.issueWithDraft===true && tx.isolatedDraftRecovery===undefined &&
    typeof readIssued==='function' && tx.readIssued===readIssued && typeof save==='function' && tx.save===save &&
    (!record || (typeof cancel==='function' && record.cancelIssued===cancel &&
      typeof lock==='function' && record.lockDelivery===lock && record.inspectionEdition===inspection))
  requireMatch(source===(official?'record':'synthetic') && records && paired())
  const read:CustomerTransaction['readIssued']=tx.source==='record'
    ?(scope,origin)=>tx.readIssued(scope,origin):tx.readIssued.bind(tx)
  const {agreement,offer,variant}=records
  const ref={clientId:owner.clientId,dealId:sourceId,agreementId:line.agreement,
    seq:agreement.seq,offerId:offer.id,round:offer.round}
  const signed=confirmedReorderLine(owner,ref,source,records)
  const carton=checkedCarton(records)
  const {order,tier}=signed
  const {invoice}=order
  const terms=conditions[line.choice]
  requireMatch(signed.purchaseId===orderId && signed.revision===line.revision && signed.variantId===line.variant &&
    agreement.snapshot.issuer?.id===line.issuer && agreement.snapshot.settlement==='portal' &&
    tier.quoteId===line.quote && tier.quantity===line.quantity && tier.unit===line.unit &&
    tier.unitJpy===line.unitJpy && tier.netJpy===line.net && tier.grossJpy===line.total &&
    invoice.tax_jpy===line.tax && invoice.payment_conditions.mode===terms.mode &&
    invoice.payment_conditions.balance_due===terms.balance)
  const {offeredUntil,agreementUntil}=signed
  const approval=record?.approvalEdition
  requireMatch(approval===undefined || !!inspection && /^[a-f0-9]{64}$/.test(approval))
  const deliveryEdition=stableStamp([visible.edition,offeredUntil,agreementUntil,
    ...(inspection?[inspection]:[]),...(approval?[approval]:[])])
  const txHistory:HistoryTransaction={
    ...tx,isolatedDraftRecovery:undefined,issueWithDraft:tx.issueWithDraft,deliveryEdition,workspace:async()=>visible.workspace,
    recordDelivery:record && cancel?{owner,sourceId,cancelIssued:async expected=>{
      requireMatch(paired())
      return cancel.call(record,expected)
    }}:undefined,
    current:()=>tx.current(),offer:(...args)=>tx.offer(...args),factoryNow:tx.factoryNow?.bind(tx),
    byRequest:id=>tx.byRequest(id),bySelection:(id,key)=>tx.bySelection(id,key),
    readIssued:async(...args)=>{
      requireMatch(paired() && sameBuyer(args[0],owner) && args[1]===sourceId)
      return read(...args)
    },
    save:async(draft,issued)=>{
      requireMatch(paired() && issued)
      return save.call(tx,draft,issued)
    },
    agreement:async(scope,key)=>scope.role==='client' && sameBuyer(scope,owner) && key.clientId===ref.clientId &&
      key.dealId===sourceId && key.agreementId===line.agreement && key.seq===ref.seq?order:null,
    basis:async(scope,id)=>{
      if(!sameBuyer(scope,owner) || id!==sourceId)return null
      const basis=await tx.basis(scope,id)
      const packing=basis?.factory?.packing
      // Compare each supplier axis in cm and kg, without rounding the catalog.
      if(!basis || !packing?.outerMm || !same(basis.ref,ref) || basis.factory.factoryId!==signed.factoryId ||
        basis.product.catalogId!==signed.productId || !same(basis.product.specification,variant.specification) ||
        packing.unitsPerCarton!==carton.units || packing.outerMm.width/10!==carton.width ||
        packing.outerMm.length/10!==carton.depth || packing.outerMm.height/10!==carton.height ||
        packing.grossGrams/1000!==carton.kg ||
        basis.line.quantity!==tier.quantity || basis.line.unit!==tier.unit ||
        basis.line.priceRevision!==tier.priceRevision || basis.line.specRevision!==tier.specRevision)return null
      return basis
    },
    agreedLine:async(scope,key)=>{
      if(!sameBuyer(scope,owner) || !same(key,ref))return null
      const prior=await tx.agreedLine(scope,key)
      if(!prior || prior.price.expiresAt!==offeredUntil ||
        !same(prior.price.tiers.filter(t=>t.quantity===tier.quantity),[tier]))return null
      return prior
    },
  }
  const confirmLocked=async()=>{
    requireMatch(paired())
    if(!record)return
    const current=await record.lockDelivery()
    requireMatch(current && sameBuyer(current.owner,owner) && current.sourceId===sourceId &&
      current.orderId===orderId && current.stamp===visible.stamp && current.inspectionEdition===inspection && paired())
  }
  return {txHistory,paired,confirmLocked,offeredUntil:Date.parse(offeredUntil),agreementUntil:Date.parse(agreementUntil),
    originals:stableStamp([signed,variant.specification,carton])}
}

function assignedSession(client:()=>Database,sourceId:string,connection:Connection,first:Delivery){
  const {owner,stamp}=first
  const adapter=typeof connection==='function'?null:connection
  const original=adapter?.transact
  const sameAdapter=()=>!adapter || (typeof original==='function' && adapter.transact===original)
  // The initial batch that identified the viewer also supplies inspect (or
  // recover). Never cache a successful read across actions.
  let opening:Delivery|undefined=first
  const guarded:HistoryTransact=async <T>(run:(tx:HistoryTransaction)=>Promise<T>)=>{
    let visible:Delivery
    try{
      visible=opening??await beginDelivery(client(),sourceId)
      opening=undefined
      requireMatch(stamp===visible.stamp && sameBuyer(owner,visible.owner))
    }catch{throw new HistoryChanged(blocked)}
    const inside=async(tx:Transaction)=>{
      let linked:ReturnType<typeof match>
      try{
        requireMatch(sameAdapter())
        linked=match(tx,visible,sourceId,!!adapter)
        await linked.confirmLocked()
      }catch{throw new HistoryChanged(blocked)}
      const {txHistory,agreementUntil,offeredUntil}=linked
      const before=tx.factoryNow?.()
      requireMatch(before!==undefined && Number.isSafeInteger(before) && before<agreementUntil)
      // A receipt must check the issuer again *after* the last customer read.
      // Keep the normal check at transaction exit for all other operations.
      let confirmed=false
      txHistory.confirmDelivery=async()=>{
        try{
          await visible.confirm(client)
          await linked.confirmLocked()
        }catch{throw new HistoryChanged(blocked)}
        confirmed=true
      }
      // Do not map an unknown save outcome to a refusal. The issuer must
      // remain available for receipt lookup if the response is lost.
      const result=await run(txHistory)
      try{
        if(!confirmed)await txHistory.confirmDelivery()
        requireMatch(sameAdapter() && linked.paired() && match(tx,visible,sourceId,!!adapter).originals===linked.originals)
        const now=tx.factoryNow?.()
        requireMatch(now!==undefined && Number.isSafeInteger(now) && now>=before && now<agreementUntil &&
          (before>=offeredUntil || now<offeredUntil))
      }catch{throw new HistoryChanged(blocked)}
      return result
    }
    requireMatch(sameAdapter())
    return typeof connection==='function'
      ?connection({...owner},sourceId,inside)
      :connection.transact({...owner},sourceId,inside)
  }
  return guarded
}

// Compatibility for receipt-only server readers. Keep one authenticated entry.
export function readCustomerReorderReceipt(client:()=>Database,sourceId:string,connection?:Connection|null){
  return bindIssuedCustomerReorder(client,sourceId,connection).receipt()
}

type CustomerPort=ReorderPort & {
  history(displayedActor?:string,displayedCompany?:string):Promise<Awaited<ReturnType<typeof customerHistorySource>>['history']|typeof held>
  receipt():Promise<DraftReceipt|typeof held>
  cancel(requestId:string):Promise<{state:'cancelled';requestId:string}|typeof held>
}

// No adapter means history only. The existing function adapter remains
// synthetic-only. Only the server's object adapter can supply recorded facts.
export function bindIssuedCustomerReorder(client:()=>Database,sourceId:string,connection?:Connection|null):CustomerPort {
  let session:{port:ReorderPort;guarded:HistoryTransact;owner:ClientScope}|undefined
  let pin:Pick<Delivery,'owner'|'stamp'>|undefined
  let loading=false,lookupOnly=false,historyOnly=false
  function remember({owner,stamp}:Pick<Delivery,'owner'|'stamp'>){
    requireMatch(!pin || (stamp===pin.stamp && sameBuyer(owner,pin.owner)))
    pin={owner:{...owner},stamp}
  }
  async function open(){
    if(typeof window!=='undefined' || !connection || historyOnly)return null
    if(session)return session
    if(loading)return null
    loading=true
    try{
      const first=await beginDelivery(client(),sourceId)
      remember(first)
      const guarded=assignedSession(client,sourceId,connection,first)
      const owner=first.owner
      session={port:bindReorder(guarded,owner,sourceId,typeof connection==='object'?first.stamp:undefined),guarded,owner}
      return session
    }finally{loading=false}
  }
  return {
    get sourceId(){return sourceId},
    async history(displayedActor,displayedCompany){
      if(typeof window!=='undefined')return held
      try{
        const result=await customerHistorySource(client(),sourceId)
        requireMatch(displayedActor===undefined || result.owner.actorId===displayedActor)
        requireMatch(displayedCompany===undefined || result.owner.clientId===displayedCompany)
        remember(result)
        historyOnly='scope' in result.history
        return result.history
      }catch{return held}
    },
    async receipt(){
      try{
        const s=await open()
        return s?await recoverCaseHistory(s.guarded,s.owner,sourceId)??held:held
      }catch{return held}
    },
    async cancel(requestId){
      if(lookupOnly || !connection || typeof connection==='function' || !requestNumber(requestId))return held
      lookupOnly=true
      try{
        const s=await open()
        return s?await cancelCaseHistory(s.guarded,s.owner,sourceId,requestId)??held:held
      }catch{return held}
    },
    async inspect(){
      if(lookupOnly && !session)return blocked
      try{return await (await open())?.port.inspect()??blocked}catch{return blocked}
    },
    async verify(quantity){return session && !lookupOnly?session.port.verify(quantity):blocked},
    async prepareRecovery(requestId,fingerprint){return session && !lookupOnly?session.port.prepareRecovery(requestId,fingerprint):null},
    async accept(intent,confirmation){
      if(!session || lookupOnly)return blocked
      try{return await session.port.accept(intent,confirmation)}
      catch{
        lookupOnly=true
        throw new Error('受付結果を確認できません。再送せず控えを確認してください')
      }
    },
    async status(requestId){
      try{return await session?.port.status(requestId)??null}catch{return null}
    },
    async recover(pending){
      lookupOnly=true
      try{return await (await open())?.port.recover(pending)??null}catch{return null}
    },
  }
}
