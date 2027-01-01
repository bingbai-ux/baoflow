import type { ClientScope } from '../contracts/work'
import { conditions } from '../process/contract-terms'
import type { PackageSpec } from '../process/package-spec'
import { sameBuyer, stableStamp } from './checkout'
import { confirmedReorderLine, type ReorderRecords } from './confirmed-line'
import { beginDelivery } from './delivered-source'
import type { DraftReceipt } from './draft'
import { HistoryChanged, recoverCaseHistory, type HistoryTransaction, type HistoryTransact, type IssuedReceipt } from './history'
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
  'workspace'|'agreement'|'deliveryEdition'|'confirmDelivery'|'issueWithDraft'|'readIssued'|'save'> & {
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

const blocked={state:'blocked',reason:'納品済みの注文と承認済みの明細を再確認してください'} as const
const same=(a:unknown,b:unknown)=>stableStamp([a])===stableStamp([b])
function requireMatch(ok:unknown):asserts ok {
  if(!ok)throw new HistoryChanged(blocked)
}

// #9 can fall back to the variant count when creating a PO. Require the
// supplier's own answer as well as an unambiguous count in the cup spec.
function checkedCarton({variant,quote,purchase}:Originals){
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
function match(tx:CustomerTransaction,visible:Delivery,sourceId:string){
  const {records,source}=tx
  const {owner,line,orderId}=visible
  // Every operation, including receipt-only lookup, requires the same paired
  // writer and issuer. The draft-only exercise is never a customer adapter.
  const {readIssued,save}=tx
  const paired=()=>tx.issueWithDraft===true && tx.isolatedDraftRecovery===undefined &&
    typeof readIssued==='function' && tx.readIssued===readIssued && typeof save==='function' && tx.save===save
  requireMatch(source==='synthetic' && records && paired())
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
  const deliveryEdition=stableStamp([visible.edition,offeredUntil,agreementUntil])
  const txHistory:HistoryTransaction={
    ...tx,isolatedDraftRecovery:undefined,issueWithDraft:tx.issueWithDraft,deliveryEdition,workspace:async()=>visible.workspace,
    readIssued:async(...args)=>{
      requireMatch(paired())
      return readIssued.call(tx,...args)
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
  return {txHistory,paired,offeredUntil:Date.parse(offeredUntil),agreementUntil:Date.parse(agreementUntil),
    originals:stableStamp([signed,variant.specification,carton])}
}

function assignedSession(client:()=>Database,sourceId:string,transact:CustomerReorderTransact,first:Delivery){
  const {owner,stamp}=first
  // The initial batch that identified the viewer also supplies inspect (or
  // recover). Never cache a successful read across actions.
  let opening:Delivery|undefined=first
  const guarded:HistoryTransact=async run=>{
    let visible:Delivery
    try{
      visible=opening??await beginDelivery(client(),sourceId)
      opening=undefined
      requireMatch(stamp===visible.stamp && sameBuyer(owner,visible.owner))
    }catch{throw new HistoryChanged(blocked)}
    return transact({...owner},sourceId,async tx=>{
      let linked:ReturnType<typeof match>
      try{linked=match(tx,visible,sourceId)}catch{throw new HistoryChanged(blocked)}
      const {txHistory,agreementUntil,offeredUntil}=linked
      const before=tx.factoryNow?.()
      requireMatch(before!==undefined && Number.isSafeInteger(before) && before<agreementUntil)
      // A receipt must check the issuer again *after* the last customer read.
      // Keep the normal check at transaction exit for all other operations.
      let confirmed=false
      txHistory.confirmDelivery=async()=>{
        try{await visible.confirm(client)}catch{throw new HistoryChanged(blocked)}
        confirmed=true
      }
      // Do not map an unknown save outcome to a refusal. The issuer must
      // remain available for receipt lookup if the response is lost.
      const result=await run(txHistory)
      try{
        if(!confirmed)await visible.confirm(client)
        requireMatch(linked.paired() && match(tx,visible,sourceId).originals===linked.originals)
        const now=tx.factoryNow?.()
        requireMatch(now!==undefined && Number.isSafeInteger(now) && now>=before && now<agreementUntil &&
          (before>=offeredUntil || now<offeredUntil))
      }catch{throw new HistoryChanged(blocked)}
      return result
    })
  }
  return guarded
}

// No request ID, issuer or local cart supplied by the buyer. A held lookup
// never means a draft was not received, and cannot authorize another save.
export async function readCustomerReorderReceipt(client:()=>Database,sourceId:string,transact:CustomerReorderTransact)
  :Promise<DraftReceipt|{state:'held'}>{
  const held={state:'held'} as const
  if(typeof window!=='undefined')return held
  try{
    const first=await beginDelivery(client(),sourceId)
    const guarded=assignedSession(client,sourceId,transact,first)
    return await recoverCaseHistory(guarded,first.owner,sourceId)??held
  }catch{return held}
}

// Server-only candidate for synthetic signed-in journeys. No ordinary route
// until #9 owns the inspection, issuance and cancellation contract.
export function bindIssuedCustomerReorder(client:()=>Database,sourceId:string,transact:CustomerReorderTransact):ReorderPort {
  let port:ReorderPort|undefined
  let loading=false,lookupOnly=false
  async function open(){
    if(typeof window!=='undefined')return null
    if(port)return port
    if(loading)return null
    loading=true
    try{
      const first=await beginDelivery(client(),sourceId)
      port=bindReorder(assignedSession(client,sourceId,transact,first),first.owner,sourceId)
      return port
    }finally{loading=false}
  }
  return {
    get sourceId(){return sourceId},
    async inspect(){
      if(lookupOnly && !port)return blocked
      try{return await (await open())?.inspect()??blocked}catch{return blocked}
    },
    async verify(quantity){return port && !lookupOnly?port.verify(quantity):blocked},
    async prepareRecovery(requestId,fingerprint){return port && !lookupOnly?port.prepareRecovery(requestId,fingerprint):null},
    async accept(intent,confirmation){
      if(!port || lookupOnly)return blocked
      try{return await port.accept(intent,confirmation)}
      catch{throw new Error('受付結果を確認できません。再送せず控えを確認してください')}
    },
    async status(requestId){
      try{return await port?.status(requestId)??null}catch{return null}
    },
    async recover(pending){
      lookupOnly=true
      try{return await (await open())?.recover(pending)??null}catch{return null}
    },
  }
}
