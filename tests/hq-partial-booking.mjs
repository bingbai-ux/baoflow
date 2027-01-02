// The five-person fixture has already checked its isolated stack and logins.
// Only #9 owns submission and the decision to look up an existing receipt.
import {isDeepStrictEqual as same} from 'node:util'
import {bindPartialInbound} from '../src/lib/actions/partial-inbound.ts'
import {prepareReviewedCarton,readSubmittedInboundReceipt} from '../src/lib/finance/delivery-balance.ts'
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
  const selection={actorId,dealId,company,orderId,agreementId,quoteId,requestKey,quantity,view,first}
  const original=structuredClone(selection)
  async function rebuild(){
    if(!same(selection,original))return null
    const draft=await prepareReviewedCarton(staff,selection,readPackingCheck,readInboundQuality)
    return same(selection,original) && draft.state==='prepared'?draft.input:null
  }
  const input=await rebuild()
  check(input && input.deal_id===dealId && input.client_id===company && input.purchase_order_id===orderId &&
    input.request_key===requestKey && input.lines.length===1 && input.lines[0].quantity_unit==='個' &&
    input.lines[0].expected_quantity===quantity && input.lines[0].expected_cartons===1 &&
    input.lines[0].item_id===view.preparation.line.item_id && input.partial.agreement_id===agreementId &&
    input.partial.direct===view.directPlanned && input.partial.approved===view.quality.approved &&
    input.partial.booked===view.inboundBooked && input.partial.origin_line===first?.lineId)
  const service=bindPartialInbound(staff,{actorId,dealId,orderId,clientId:company,requestKey,input,
    stopped:new AbortController().signal,rebuild,readSubmittedInboundReceipt})
  return {input,submit:()=>service.submit(),lookup:()=>service.lookup()}
}
