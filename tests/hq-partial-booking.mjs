// The five-person fixture has already checked its isolated stack and logins.
// Only #9 owns submission and the decision to look up an existing receipt.
import {isDeepStrictEqual as same} from 'node:util'
import {reviewPartialInbound} from '../src/lib/actions/partial-inbound.ts'
import {readCartonSelection,prepareReviewedCarton,readSubmittedInboundReceipt} from '../src/lib/finance/delivery-balance.ts'
import {readPackingCheck} from '../src/lib/product/packing-check.ts'
import {readInboundQuality} from '../src/lib/product/shipment.ts'
import {stockId} from '../src/lib/warehouse/stock-ledger.ts'

function check(value){
  if(!value)throw Error('HQ partial booking: assigned order or receipt could not be confirmed')
}
const uuid=value=>typeof value==='string' && stockId.test(value)

export async function checkWaitingCarton(staff,dealId,orderId){
  check(new URL(staff.supabaseUrl).href==='http://127.0.0.1:56081/' && uuid(dealId) && uuid(orderId))
  const result=await readCartonSelection(staff,dealId,orderId,readPackingCheck,readInboundQuality)
  check(same(result,{state:'held'}))
  console.log('PASS HQ selection / no next carton until the first one is received')
}

export async function partialBooking({staff,actorId,dealId,company,orderId,agreementId,quoteId,requestKey,quantity,view,first}){
  check(new URL(staff.supabaseUrl).href==='http://127.0.0.1:56081/' &&
    [actorId,dealId,company,orderId,agreementId,quoteId,requestKey].every(uuid) && quantity===20)
  // Production composition needs the signed scope, the original operation,
  // and the server readers. The following input capture is a test oracle only.
  let input
  const service=await reviewPartialInbound(staff,{actorId,dealId,orderId,requestKey,first},new AbortController().signal,
    async(db,deal,order)=>{
      const reviewed=await readCartonSelection(db,deal,order,readPackingCheck,readInboundQuality)
      check(reviewed.state==='reviewed' &&
        same(reviewed.selection,{actorId,dealId,company,orderId,agreementId,quoteId,quantity,view}))
      return reviewed
    },async(db,choice)=>{
      const draft=await prepareReviewedCarton(db,choice,readPackingCheck,readInboundQuality)
      if(draft.state==='prepared' && !input)input=structuredClone(draft.input)
      return draft
    },readSubmittedInboundReceipt)
  check(service.state==='reviewed' && same(service.preview,{orderId,itemName:view.preparation.line.item_name,
    unit:'個',quantity,cartons:1,approved:view.quality.approved,direct:view.directPlanned,booked:view.inboundBooked}) &&
    same(JSON.parse(JSON.stringify(service)),{state:'reviewed',preview:service.preview}))
  check(input && input.deal_id===dealId && input.client_id===company && input.purchase_order_id===orderId &&
    input.request_key===requestKey && input.lines.length===1 && input.lines[0].quantity_unit==='個' &&
    input.lines[0].expected_quantity===quantity && input.lines[0].expected_cartons===1 &&
    input.lines[0].item_id===view.preparation.line.item_id && input.partial.agreement_id===agreementId &&
    input.partial.direct===view.directPlanned && input.partial.approved===view.quality.approved &&
    input.partial.booked===view.inboundBooked && input.partial.origin_line===first?.lineId)
  return {...service,input}
}
