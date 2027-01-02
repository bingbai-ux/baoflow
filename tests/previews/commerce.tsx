import { useState, type ReactNode } from 'react'
import type { UsageStatement } from '../../src/lib/commerce/usage'
import { sampleUsageDirectory } from '../fixtures/commerce-usage'
import type { DesignRef, Product, ProductKey } from '../../src/lib/contracts/catalog'
import type { ClientScope } from '../../src/lib/contracts/work'
import type { CheckoutIntent } from '../../src/lib/contracts/operations'
import type { DraftClient } from '../../src/lib/commerce/draft'
import { Checkout } from '../../src/components/commerce/checkout'
import { sampleChoices, sampleShop } from '../fixtures/commerce'
import { buyer } from '../fixtures/standard-cup'

export { ReceiptCheck } from '../../src/components/commerce/checkout'

// The private test binding is installed only by the offline browser test. No HTTP
// service, account or database credentials are available to this page.
type Screen = {
  mode?: 'quote' | 'approved'
  viewer?: ClientScope
  visible?: boolean
  product?: ProductKey
  design?: DesignRef | null
  shape?: (product: Product) => ReactNode
  onReview?: (intent: CheckoutIntent) => void
  onUsage?: (value: UsageStatement | null) => void
  usageFor?: ReturnType<typeof sampleUsageDirectory>
}
export default function View(props: Screen = {}) {
  // Only the no-prop standalone test harness starts on the approved sample.
  // An omitted or undefined artwork field is never a way to change routes.
  const standalone = Object.keys(props).length === 0
  const mode = standalone ? 'approved' : props.mode
  const viewer = standalone ? buyer : props.viewer
  const {design,product,shape} = props
  if (viewer && mode === 'quote' && product && design !== undefined)
    return <Checkout mode="quote" viewer={viewer} product={product} design={design} shape={shape} shop={sampleShop} />
  if (!viewer || mode !== 'approved' || 'design' in props || 'product' in props)
    return <p className="co-warning" role="alert">購入前に取引先と担当者を確認してください。</p>
  return <Approved viewer={viewer} visible={props.visible} standalone={standalone} onReview={props.onReview} onUsage={props.onUsage}
    usageFor={props.usageFor} shape={shape} />
}

function Approved({viewer,visible,standalone,onReview,onUsage,usageFor,shape}:
  Pick<Screen,'visible'|'shape'|'onReview'|'onUsage'|'usageFor'> & {viewer:ClientScope;standalone:boolean}) {
  // The integrated exercise can keep the same directory so inventory can
  // read the latest record without trusting the callback payload.
  const [localDirectory] = useState(sampleUsageDirectory)
  // Synthetic variations supplied only by the isolated, in-memory browser test.
  const fixture = standalone && location.href === 'about:blank' && document.getElementById('commerce-test-shop')
  if (fixture) return <Checkout mode="approved" viewer={viewer} shop={JSON.parse(fixture.textContent!)} />
  const loopback = location.protocol === 'http:' && ['127.0.0.1','localhost'].includes(location.hostname)
  const resume = loopback || location.protocol === 'file:' && location.hostname === ''
  const test = standalone && loopback && !onReview ? window as Window & {
    commerceFixture?: DraftClient
    onUsageExercise?: (value:UsageStatement | null) => void
  } : undefined
  return <Checkout mode="approved" viewer={viewer} visible={visible} shape={shape} shop={sampleShop} choices={sampleChoices}
    onReview={onReview} onUsage={onUsage ?? test?.onUsageExercise}
    usageFor={usageFor ?? localDirectory} resume={resume} draftClient={test?.commerceFixture} />
}
