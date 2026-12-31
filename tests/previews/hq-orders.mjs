// Join the #18 cart and the #20 executable design, only in the isolated review.
// The customer price already covers splitting the shipment and storage. A generic
// monthly cost preview cannot set the actual schedule for two corporate sites.
import {selectLine,reviewCart,confirmCheckout} from '../../src/lib/commerce/checkout.ts'
import {enterpriseSample,reviewEnterprise,approveEnterprise,enterpriseHistory,enterpriseProgress} from '../fixtures/enterprise.ts'

export function prepareSites(c=enterpriseSample()) {
  const {offer,contract,applicant,design,nowMs}=c
  const {addressId,planId,planRevision}=contract.delivery
  if (contract.coverage!=='split-included'||contract.delivery.kind!=='store')
    throw Error('保管と分納を含む条件を確認してください')
  const shop={scope:applicant,nowMs,offer,design,addressId,financing:null,
    invoiceTaxPercent:contract.taxRate,deliveryPriceRevision:contract.priceRevision,
    plans:[{planId,planRevision,months:1,dispatch:'last'}],
    rates:{direct:null,inbound:0,cartonMonth:0,perDispatch:0,perCarton:0,perDelivery:0,taxPercent:contract.taxRate}}
  const quantity=c.allocations.reduce((sum,site)=>sum+site.quantity,0)
  const line=selectLine(shop,quantity,planId)
  if(line.state!=='line')throw Error(line.reason)
  const receipt=reviewCart(shop,[line],'transfer')
  if(receipt.state!=='summary'||receipt.reason||receipt.total!==contract.amountJpy||
     receipt.services!==0||receipt.fee!==0||receipt.comparison?.difference!==0)
    throw Error('契約価格と明細の照合が必要です')
  const submitted=confirmCheckout(shop,[line],'transfer',receipt.stamp,c.intent.requestId)
  if(submitted.state!=='review')throw Error(submitted.reason)
  const review=reviewEnterprise(c,submitted.intent)
  if(review.amountJpy!==receipt.total||review.cartons!==line.totals.cartons)
    throw Error('申請額か箱数が一致しません')
  const {sites,cartons,amountJpy,contractVersion}=review
  return {product:offer.product.name,quantity,cartons,amountJpy,contractVersion,sites,
    approve() {
      // The sample explicitly switches from applicant to the specified reviewer.
      // Subsequent records are historical readings, never dispatch instructions.
      // Never relabel an old delivery as belonging to a new request. Resolve
      // its complete basis before recording even a simulated decision.
      const events=enterpriseHistory(c,review)
      const approved=approveEnterprise(c,review,c.approver)
      return [0,4,5,6].map(index=>enterpriseProgress(c,approved,events.slice(0,index)))
    },
  }
}
