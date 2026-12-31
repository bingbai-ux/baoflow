import type { DesignRef } from '../../src/lib/contracts/catalog'
import type { CheckoutIntent } from '../../src/lib/contracts/operations'
import { selectLine, type Shop } from '../../src/lib/commerce/checkout'
import { Checkout } from '../../src/components/commerce/checkout'
import { buyer, cupOffer, exerciseNow, paperCup } from '../fixtures/standard-cup'

// All rates, the receiving address, artwork and lender example are fictitious.
const artwork: DesignRef = {
  clientId: buyer.clientId, sku: paperCup.sku, specRevision: paperCup.specRevision,
  id: '10000000-0000-4000-8000-000000000101', revision: 'D1', rights: 'cleared',
}
const sample: Shop = {
  scope: buyer, nowMs: Date.parse(exerciseNow), offer: cupOffer, design: artwork,
  addressId: '10000000-0000-4000-8000-000000000102',
  rates: { direct: 0, inbound: 300, cartonMonth: 60, perDispatch: 300, perCarton: 20, perDelivery: 800, taxPercent: 10 },
  plans: [1,3,6,12].flatMap(months => (['last','monthly'] as const)
    .filter(dispatch => months > 1 || dispatch === 'last')
    .map(dispatch => ({ months, dispatch, planId: `DEMO-${months}-${dispatch}`, planRevision: 'R1' }))),
  financing: null,
}
const entry = selectLine(sample, 100, null)
if (entry.state !== 'line') throw Error(entry.reason)
const financing = {
  clientId: buyer.clientId, reference: 'DEMO-3', expiresAt: '2027-01-15T00:00:00Z',
  selections: [entry.selection], principal: 2787, fee: 60, instalments: [949,949,949],
}

export default function View({ design = artwork, onReview }: {
  design?: DesignRef | null
  onReview?: (intent: CheckoutIntent) => void
} = {}) {
  return <Checkout shop={{ ...sample, design, financing }} onReview={onReview} />
}
