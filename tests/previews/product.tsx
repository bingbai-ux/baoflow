import { CupDesigner, type Next } from '../../src/components/product/cup-designer'
import { sampleD1 } from '../../src/lib/product/catalog'
import { buyer, cupOffer } from '../fixtures/standard-cup'

export default function View({onContinue}:{onContinue?:Next}) {
  return <CupDesigner scope={buyer} offer={cupOffer} detail={sampleD1} onContinue={onContinue}/>
}
