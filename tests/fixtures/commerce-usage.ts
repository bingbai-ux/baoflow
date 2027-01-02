import { sameBuyer, type Shop } from '../../src/lib/commerce/checkout'
import { createUsageExercise, type UsageContext } from '../../src/lib/commerce/usage'
import { sampleChoices, sampleShop } from './commerce'

// No authority is read from a cart. The directory covers only synthetic
// samples. Different designs on the same specification share one estimate.
export function sampleUsageContext(shop: Shop = sampleShop): UsageContext {
  const index = sampleChoices.findIndex(s => s.offer === shop.offer)
  const source = sampleChoices[index]
  if (!source?.offer.packing || !sameBuyer(source.scope,shop.scope) || source.nowMs !== shop.nowMs)
    throw Error('この見本の使用量を照合できません。')
  const { scope, offer, nowMs } = source
  const { sku, specRevision, unit } = offer.product
  const ref = (n: number) => '10000000-0000-4000-8000-000000000' + (n + index)
  return { scope, offer, nowMs, permission:{
    actorId:scope.actorId, clientId:scope.clientId, sku, specRevision, packingRevision:source.offer.packing.packingRevision,
    unit, evidenceId:ref(210), consentId:ref(220), consentRevision:1,
    active:true, purpose:'replenishment', scope:'all-sites',
    fromMs:Date.parse('2027-01-01T00:00:00Z'), untilMs:Date.parse('2027-02-01T00:00:00Z'),
  } }
}

export function sampleUsageDirectory() {
  const books = new Map<Shop['offer'],ReturnType<typeof createUsageExercise>>()
  for (const shop of sampleChoices) {
    if (!books.has(shop.offer)) books.set(shop.offer,createUsageExercise(() => sampleUsageContext(shop)))
  }
  return (shop: Shop) => sameBuyer(sampleShop.scope,shop.scope) && shop.nowMs === sampleShop.nowMs
    ? books.get(shop.offer) : undefined
}
