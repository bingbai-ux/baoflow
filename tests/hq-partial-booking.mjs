// The five-person fixture has already checked its isolated stack and logins.
// Only #9 owns submission and the decision to look up an existing receipt.
import {isDeepStrictEqual as same} from 'node:util'
import {bindPartialInbound} from '../src/lib/actions/partial-inbound.ts'
import {preparePurchaseInboundInput,readSubmittedInboundReceipt} from '../src/lib/finance/delivery-balance.ts'
import {assignedAgreement} from '../src/lib/finance/factory-receipts.ts'
import {readPackingCheck} from '../src/lib/product/packing-check.ts'
import {readInboundQuality} from '../src/lib/product/shipment.ts'
import {stockId} from '../src/lib/warehouse/stock-ledger.ts'

function check(value){
  if(!value)throw Error('HQ partial booking: assigned order or receipt could not be confirmed')
}
const uuid=value=>typeof value==='string' && stockId.test(value)

export async function partialBooking({staff,actorId,dealId,company,orderId,agreementId,quoteId,requestKey,quantity,view,first}){
  check(new URL(staff.supabaseUrl).href==='http://127.0.0.1:56081/' &&
    [actorId,dealId,company,orderId,agreementId,quoteId,requestKey].every(uuid) && quantity===20)
  const reviewed=structuredClone(view),prior=structuredClone(first)
  const item=reviewed?.preparation?.line?.item_id
  check(reviewed?.state==='read' && reviewed.orderId===orderId && reviewed.unit==='個' &&
    reviewed.quality?.current===true && reviewed.quality.available>=quantity && reviewed.unallocated>=quantity &&
    reviewed.directPlanned>0 && (prior===null?item===null && reviewed.inboundBooked===0:
      uuid(item) && reviewed.inboundBooked===quantity && uuid(prior?.lineId) && uuid(prior?.shipmentId) &&
      prior.input?.partial?.version===1 && prior.input.partial.booked===0 &&
      prior.input.request_key!==requestKey && prior.input.lines[0].item_id===null))

  async function confirmReceipt(){
    if(prior===null)return
    const receipt=await readSubmittedInboundReceipt(staff,dealId,orderId,prior.input)
    check(receipt.state==='read' && receipt.original==='matched' && receipt.canResend===false &&
      receipt.orderId===orderId && receipt.shipmentId===prior.shipmentId && receipt.lineId===prior.lineId &&
      receipt.status==='received' && receipt.unit==='個' && receipt.expectedQuantity===quantity &&
      receipt.receivedQuantity===quantity)
    // The first submitted item was null. Its posted line, never the old
    // input or its expected carton count, establishes the destination.
    const {data,error}=await staff.from('inbound_shipment_items').select('item_id,received_cartons')
      .eq('shipment_id',receipt.shipmentId).eq('id',receipt.lineId).single()
    check(!error && data?.item_id===item && data.received_cartons===1)
  }

  async function build(){
    check(same(view,reviewed) && same(first,prior))
    await confirmReceipt()
    let quality,priceRevision
    const draft=await preparePurchaseInboundInput(staff,dealId,orderId,reviewed,quantity,async(db,key)=>{
      check(db===staff && key.dealId===dealId && key.companyId===company && key.orderId===orderId &&
        key.agreementId===agreementId && key.quoteId===quoteId)
      const {ref,scope}=await assignedAgreement(db,dealId,null)
      const line=scope.lines.find(row=>row.quote_id===quoteId)
      check(ref.clientId===company && ref.agreementId===agreementId && scope.role==='sales' && scope.actorId===actorId &&
        line?.quantity===reviewed.ordered && line.quantity_unit==='個' && uuid(line.price_revision))
      priceRevision=line.price_revision
      const packing=await readPackingCheck(db,key)
      check(packing?.state==='match' && packing.unit==='個' && packing.requested===quantity &&
        packing.reply===quantity && packing.ordered===quantity)
      return packing
    },async(db,key)=>{
      check(db===staff && key.salesId===actorId && key.dealId===dealId && key.companyId===company &&
        key.orderId===orderId && key.quoteId===quoteId)
      const qc=await readInboundQuality(db,key)
      check(qc.state==='read' && qc.current && qc.available>=quantity && qc.dispatch===false)
      quality=qc.evidence
      return qc
    })
    check(draft.state==='prepared' && quality && priceRevision && draft.input.lines.length===1)
    const [line]=draft.input.lines
    check(line.item_id===item && line.quantity_unit==='個' && line.expected_quantity===quantity)
    await confirmReceipt()
    check(same(view,reviewed) && same(first,prior))
    return {...draft.input,request_key:requestKey,lines:[{...line,expected_cartons:1}],
      partial:{version:1,quality,agreement_id:agreementId,price_revision:priceRevision,
        direct:reviewed.directPlanned,booked:reviewed.inboundBooked,approved:reviewed.quality.approved,
        ...(prior===null?{}:{origin_line:prior.lineId})}}
  }
  const input=await build()
  const rebuild=async()=>{
    try{return await build()}catch{return null}
  }
  const service=bindPartialInbound(staff,{actorId,dealId,orderId,clientId:company,requestKey,input,
    stopped:new AbortController().signal,rebuild,readSubmittedInboundReceipt})
  return {input,submit:()=>service.submit(),lookup:()=>service.lookup()}
}
