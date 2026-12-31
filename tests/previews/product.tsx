import { CupDesigner, type Next } from '../../src/components/product/cup-designer'
import { sampleD1 } from '../../src/lib/product/catalog'
import { cupReviewForBuyer } from '../../src/lib/product/revision'
import { buyer, cupOffer, factoryPacking } from '../fixtures/standard-cup'

const review=()=>cupReviewForBuyer({product:cupOffer.product,detail:sampleD1,minimumUnits:100,
  carton:{...factoryPacking,materialRevision:sampleD1.material.revision}},buyer.clientId,null,[],null)

export default function View({onContinue,onStandard}:{onContinue?:Next;onStandard?:()=>void}) {
  return <CupDesigner scope={buyer} offer={cupOffer} detail={sampleD1} review={review} onContinue={onContinue} onStandard={onStandard}/>
}
