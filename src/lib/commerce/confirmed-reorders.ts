import { sameProduct } from '../contracts/catalog'
import type { OrderRef } from '../contracts/operations'
import type { ClientScope, LeadRef, StaffScope } from '../contracts/work'
import { validQuantity } from '../process/offer-format'
import { sameBuyer, stableStamp } from './checkout'
import { confirmedReorderLine, type ReorderRecords } from './confirmed-line'
import { isRecord, requestNumber } from './draft'
import { acceptedHistoryProof, type HistoryTransaction, type IssuedReceipt } from './history'
import { portalBuyerSql, portalOrderSql, type PortalPublicationRecords, type PortalPublications } from './portal-originals'
import { checkAdoptedTiers } from './portal-pricing'

type Sql=Parameters<Parameters<PortalPublications['ownerDb']>[1]>[0]
type Snapshot<T>=Readonly<{record:T;invalidated:AbortSignal}>
type Adoption=PortalPublicationRecords['adoption']
// Historical adoption only. Do not reconstruct a cart line, require a new
// destination or turn the adopted price into a grant to buy again.
type Signed=Pick<Adoption,'ref'|'product'|'price'|'status'|'revision'> & {
  subject:Omit<Adoption['subject'],'assignment'>
}
type SelfOrder=Readonly<{buyer:ClientScope;channel:'self';from:OrderRef;ref:OrderRef}> &
  Pick<IssuedReceipt,'requestId'|'proof'>
type ReadIssued=NonNullable<HistoryTransaction['readIssued']>
type Approval={actorId:string;clientId:string;sourceId:string;agreementId:string;agreementRevision:string}

// Private, authenticated current records only. Each owner must return null
// on ambiguity and retire its signal on replacement or withdrawal, including
// changes to the corresponding approved quotation or order. A saved draft,
// intended destination or buyer's approval does not establish self-service.
export interface ConfirmedReorderSources extends Pick<PortalPublications,'ownerDb'> {
  selfOrder(sql:Sql,buyer:ClientScope,ref:OrderRef):Promise<Snapshot<SelfOrder>|null>
  // Independent current history projection, including cancellations. Do not
  // give the staff reader a purchase-confirmation connection or a command.
  readIssued(...args:Parameters<ReadIssued>):Promise<Snapshot<NonNullable<Awaited<ReturnType<ReadIssued>>>>|null>
  agreedLine(sql:Sql,buyer:ClientScope,ref:OrderRef):Promise<Snapshot<Signed>|null>
}

export type ConfirmedReorderQuery=Readonly<{
  viewer:StaffScope;owner:StaffScope;lead:LeadRef;requestId:string;dealId:string;evidenceVersion:number
}>
// Server-only appointment reader. An administrator requires a separate
// explicit assignment for this owner and intake edition. Revoke on any
// transfer, withdrawal or change of scope, including change then restore.
export type ConfirmedReorderResolver=(query:ConfirmedReorderQuery)=>Promise<Readonly<{
  subject:ConfirmedReorderQuery;buyer:ClientScope;repeat:OrderRef
  source:ConfirmedReorderSources;invalidated:AbortSignal
}>|null>

function check(ok:unknown):asserts ok{if(!ok)throw Error('元の注文と再注文の確定明細を照合できません')}
function key({clientId,dealId,agreementId,seq}:OrderRef){
  check([clientId,dealId,agreementId].every(requestNumber)&&validQuantity(seq))
  return Object.freeze({clientId,dealId,agreementId,seq})
}

// The buyer connection reads one case at a time. Carry both issuers'
// invalidation signals across the two authenticated reads and into the join.
export async function readConfirmedReorderPair(owner:ClientScope,repeatRef:OrderRef,source:ConfirmedReorderSources|null,
  appointment?:Readonly<{dealId:string;current:()=>void}>){
  try{
    if(typeof window!=='undefined'||!source||owner.role!=='client'||!requestNumber(owner.actorId))return null
    const buyer=Object.freeze({role:owner.role,actorId:owner.actorId,clientId:owner.clientId})
    const signals:AbortSignal[]=[],checks:(()=>boolean)[]=[]
    const active=()=>{
      appointment?.current()
      check(sameBuyer(owner,buyer)&&checks.every(test=>test()))
    }
    function pin<T>(page:Snapshot<T>|null){
      check(page&&page.invalidated instanceof AbortSignal&&!page.invalidated.aborted)
      const {invalidated}=page,record=structuredClone(page.record),stamp=stableStamp([record])
      signals.push(invalidated)
      checks.push(()=>page.invalidated===invalidated&&!invalidated.aborted&&stableStamp([page.record])===stamp)
      return record
    }
    const read=async(ref:OrderRef,repeated:boolean)=>{
      active()
      check(ref.clientId===buyer.clientId)
      let verified=false
      const result=await source.ownerDb(buyer,async sql=>{
        active()
        const params=[ref.dealId,buyer.clientId,buyer.actorId]
        const {rows}=await sql.query<Approval>(portalBuyerSql,params)
        active()
        const approval=rows[0]
        check(rows.length===1&&approval.actorId===buyer.actorId&&approval.clientId===buyer.clientId&&
          approval.sourceId===ref.dealId&&approval.agreementId===ref.agreementId)
        let from:OrderRef|null=null,link:SelfOrder|null=null
        if(repeated){
          link=pin(await source.selfOrder(sql,buyer,ref))
          active()
          check(link.channel==='self'&&sameBuyer(link.buyer,buyer)&&stableStamp([key(link.ref)])===stableStamp([ref]))
          from=key(link.from)
          check(from.clientId===buyer.clientId&&from.dealId!==ref.dealId&&from.agreementId!==ref.agreementId)
          if(appointment)check(appointment.dealId===ref.dealId||appointment.dealId===from.dealId)
        }
        const lines=await sql.query<{records:ReorderRecords}>(portalOrderSql,params)
        active()
        check(lines.rows.length===1)
        const {records}=lines.rows[0]
        const adoption=pin(await source.agreedLine(sql,buyer,ref))
        const {product,price,ref:signed,subject}=adoption
        check(adoption.status==='approved'&&adoption.revision.trim()&&stableStamp([key(signed)])===stableStamp([ref]))
        const fact=confirmedReorderLine(buyer,signed,'record',records)
        const {tier,revision}=fact
        check(approval.agreementRevision===revision&&subject.agreementRevision===revision&&
          subject.agreementId===ref.agreementId&&subject.orderId===fact.purchaseId&&
          subject.variantId===fact.variantId&&subject.specRevision===tier.specRevision&&subject.quoteId===tier.quoteId&&
          product.catalogId===fact.productId&&
          product.basis.kind==='approved'&&product.basis.reference.trim()&&sameProduct(product,price)&&
          product.specRevision===tier.specRevision&&product.unit===tier.unit)
        checkAdoptedTiers(price,fact)
        // #9's agreement line may omit spec_revision. The matched approved
        // option, variant and purchase all carry the same exact revision.
        return {link,order:{ref,buyer,from,invoiceRevision:revision,product:{sku:product.sku,specRevision:tier.specRevision},
          line:{quote_id:tier.quoteId,price_revision:tier.priceRevision,spec_revision:tier.specRevision,
            quantity:tier.quantity,quantity_unit:tier.unit,unit_jpy:tier.unitJpy,net_jpy:tier.netJpy}}}
      },()=>{active();verified=true})
      check(verified)
      active()
      // Release the buyer transaction before using its dedicated connection
      // again. The order provider never receives access to the receipt SQL.
      const {link,order}=result
      if(repeated){
        check(link&&order.from)
        const issued=pin(await source.readIssued(buyer,order.from.dealId,ref.dealId))
        active()
        const receipt=acceptedHistoryProof(issued,buyer,order.from.dealId,ref.dealId)
        check(receipt&&receipt.requestId===link.requestId&&receipt.proof===link.proof)
      }
      return order
    }
    const repeat=await read(key(repeatRef),true)
    check(repeat.from)
    const initial=await read(repeat.from,false)
    check(sameProduct(initial.product,repeat.product)&&initial.line.quote_id!==repeat.line.quote_id)
    active()
    const invalidated=AbortSignal.any(signals)
    return {initial:{...initial,from:null,invalidated},repeat:{...repeat,from:repeat.from,invalidated}}
  }catch{return null}
}

// No buyer, order or source is selected by the case caller. Reuse the
// buyer-side agreement reads and carry their lifetime into both staff desks.
export function createConfirmedReorderReader(resolve:ConfirmedReorderResolver|null){
  return async(query:ConfirmedReorderQuery)=>{
    try{
      if(typeof window!=='undefined'||!resolve)return null
      const {viewer,owner,lead,requestId,dealId,evidenceVersion}=query
      check(isRecord(query,['viewer','owner','lead','requestId','dealId','evidenceVersion'])&&
        isRecord(viewer,['role','actorId'])&&isRecord(owner,['role','actorId'])&&
        isRecord(lead,['clientId','contactId','leadId','version'])&&
        [viewer.actorId,owner.actorId,lead.clientId,lead.leadId,lead.contactId,requestId,dealId].every(requestNumber)&&
        validQuantity(lead.version)&&validQuantity(evidenceVersion)&&owner.role==='sales'&&
        (viewer.role==='sales'?viewer.actorId===owner.actorId:viewer.role==='admin'&&viewer.actorId!==owner.actorId))
      const selected=Object.freeze({viewer:Object.freeze({...viewer}),owner:Object.freeze({...owner}),
        lead:Object.freeze({...lead}),requestId,dealId,evidenceVersion})
      const stamp=stableStamp([selected])
      const assignment=await resolve(selected)
      check(assignment)
      const {buyer,repeat,source,invalidated}=assignment
      check(invalidated instanceof AbortSignal&&!invalidated.aborted&&
        buyer.clientId===selected.lead.clientId&&repeat.clientId===buyer.clientId)
      const {ownerDb,selfOrder,readIssued,agreedLine}=source
      const original=stableStamp([buyer,repeat])
      const current=()=>check(assignment.invalidated===invalidated&&!invalidated.aborted&&
        assignment.source===source&&source.ownerDb===ownerDb&&source.selfOrder===selfOrder&&source.readIssued===readIssued&&
        source.agreedLine===agreedLine&&stamp===stableStamp([query])&&stamp===stableStamp([assignment.subject])&&
        original===stableStamp([assignment.buyer,assignment.repeat]))
      current()
      const pair=await readConfirmedReorderPair(buyer,repeat,source,{dealId,current})
      current()
      if(!pair)return null
      const live=AbortSignal.any([invalidated,pair.initial.invalidated,pair.repeat.invalidated])
      if(live.aborted)return null
      return {initial:{...pair.initial,invalidated:live},repeat:{...pair.repeat,invalidated:live}}
    }catch{return null}
  }
}
