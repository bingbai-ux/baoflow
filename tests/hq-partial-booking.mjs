// The five-person fixture has already checked its isolated stack and logins.
// Only #9 owns submission and the decision to look up an existing receipt.
import {preparePartialInbound} from '../src/lib/actions/partial-inbound.ts'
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
  const service=await preparePartialInbound(staff,selection,new AbortController().signal,
    (db,choice)=>prepareReviewedCarton(db,choice,readPackingCheck,readInboundQuality),readSubmittedInboundReceipt)
  check(service.state==='prepared')
  const {input}=service
  check(input && input.deal_id===dealId && input.client_id===company && input.purchase_order_id===orderId &&
    input.request_key===requestKey && input.lines.length===1 && input.lines[0].quantity_unit==='個' &&
    input.lines[0].expected_quantity===quantity && input.lines[0].expected_cartons===1 &&
    input.lines[0].item_id===view.preparation.line.item_id && input.partial.agreement_id===agreementId &&
    input.partial.direct===view.directPlanned && input.partial.approved===view.quality.approved &&
    input.partial.booked===view.inboundBooked && input.partial.origin_line===first?.lineId)
  return service
}
