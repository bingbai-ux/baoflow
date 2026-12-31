import { useState, type ReactNode } from 'react'
import type { UsageStatement } from '../../src/lib/commerce/usage'
import { sampleUsageDirectory } from '../fixtures/commerce-usage'
import type { DesignRef, Product } from '../../src/lib/contracts/catalog'
import type { CheckoutIntent } from '../../src/lib/contracts/operations'
import type { DraftClient } from '../../src/lib/commerce/draft'
import { Checkout } from '../../src/components/commerce/checkout'
import { sampleChoices, sampleShop } from '../fixtures/commerce'

export { ReceiptCheck } from '../../src/components/commerce/checkout'

// The private test binding is installed only by the offline browser test. No HTTP
// service, account or database credentials are available to this page.
export default function View({ design, onReview, onUsage, usageFor, shape }: {
  design?: DesignRef | null
  shape?: (product: Product) => ReactNode
  onReview?: (intent: CheckoutIntent) => void
  onUsage?: (value: UsageStatement | null) => void
  usageFor?: ReturnType<typeof sampleUsageDirectory>
} = {}) {
  // The integrated exercise can keep the same directory so inventory can
  // read the latest record without trusting the callback payload.
  const [localDirectory] = useState(sampleUsageDirectory)
  if (design !== undefined) {
    // An image from the studio cannot promote itself to an approved design.
    return <Checkout shape={shape} shop={{ ...sampleShop, design: design && { ...design, rights:'pending' } }} />
  }
  // Synthetic variations supplied only by the isolated, in-memory browser test.
  const fixture = location.href === 'about:blank' && document.getElementById('commerce-test-shop')
  if (fixture) return <Checkout shop={JSON.parse(fixture.textContent!)} />
  const loopback = location.protocol === 'http:' && ['127.0.0.1','localhost'].includes(location.hostname)
  const resume = loopback || location.protocol === 'file:' && location.hostname === ''
  const test = loopback && !onReview ? window as Window & {
    commerceFixture?: DraftClient
    onUsageExercise?: (value:UsageStatement | null) => void
  } : undefined
  return <Checkout shape={shape} shop={sampleShop} choices={sampleChoices} onReview={onReview} onUsage={onUsage ?? test?.onUsageExercise}
    usageFor={usageFor ?? localDirectory} resume={resume} draftClient={test?.commerceFixture} />
}
