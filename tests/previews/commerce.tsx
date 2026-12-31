import type { DesignRef } from '../../src/lib/contracts/catalog'
import type { CheckoutIntent } from '../../src/lib/contracts/operations'
import type { DraftClient } from '../../src/lib/commerce/draft'
import { Checkout } from '../../src/components/commerce/checkout'
import { sampleChoices, sampleShop } from '../fixtures/commerce'

// The private test binding is installed only by the offline browser test. No HTTP
// service, account or database credentials are available to this page.
export default function View({ design, onReview }: {
  design?: DesignRef | null
  onReview?: (intent: CheckoutIntent) => void
} = {}) {
  if (design !== undefined) {
    // An image from the studio cannot promote itself to an approved design.
    return <Checkout shop={{ ...sampleShop, design: design && { ...design, rights:'pending' } }} />
  }
  const loopback = location.protocol === 'http:' && ['127.0.0.1','localhost'].includes(location.hostname)
  const resume = loopback || location.protocol === 'file:' && location.hostname === ''
  const draftClient = loopback && !onReview ? (window as Window & { commerceFixture?: DraftClient }).commerceFixture : undefined
  return <Checkout shop={sampleShop} choices={sampleChoices} onReview={onReview} resume={resume} draftClient={draftClient} />
}
