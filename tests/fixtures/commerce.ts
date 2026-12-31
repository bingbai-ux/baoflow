import type { DesignRef } from '../../src/lib/contracts/catalog'
import { selectLine, type Shop } from '../../src/lib/commerce/checkout'
import { buyer, carton, cupOffer, exerciseNow, order100, paperCup, priceBook } from './standard-cup'

const ref = (n: number) => '10000000-0000-4000-8000-000000000' + n
const artwork: DesignRef = {
  clientId: buyer.clientId, sku: paperCup.sku, specRevision: paperCup.specRevision,
  id: ref(101), revision: 'D1', rights: 'cleared',
}
const sample: Shop = {
  scope: buyer, nowMs: Date.parse(exerciseNow), offer: cupOffer, design: artwork, addressId: ref(102),
  deliveryPriceRevision: priceBook.priceRevision, invoiceTaxPercent: order100.invoice.tax_rate,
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
  dueDates: ['2027-01-25', '2027-02-25', '2027-03-25'],
}
export const sampleShop: Shop = { ...sample, financing }

// Additional synthetic quote books for combining designs, material variants and SKUs.
// They are separate from the one #17 cup and never support real manufacturing.
function variant(code: number, small: boolean): Shop {
  const key = { sku: small ? 'DEMO-CUP-240' : paperCup.sku, specRevision: ref(code) }
  const packingRevision = ref(code + 1)
  const priceRevision = ref(code + 2)
  const product = { ...paperCup, ...key, catalogId: small ? ref(code + 3) : paperCup.catalogId,
    name: small ? '紙カップ 240ml' : '紙カップ 350ml 両面PE',
    basis: { kind: 'synthetic' as const, reference: 'DEMO-CUP-' + code },
    specification: { ...paperCup.specification,
      drawing: { number: 'DEMO-' + code, version: small ? 'S1' : 'W1', position: '本体正面' },
      fields: { ...paperCup.specification.fields, ...(small ?
        { capacity:240, rim:80, base:50, height:92, lid:'80 mm', packing:'200個箱入り' } : { coating:'両面PE' }) },
    } }
  const packing = { ...carton, ...key, packingRevision,
    basis: { kind: 'synthetic' as const, reference: 'DEMO-PACK-' + code },
    ...(small ? { unitsPerCarton:200, grossGrams:2100, outerMm:{ length:290,width:195,height:350 } } :
      { grossGrams:1460 }) }
  const values = small ? [[100,22,2200,2420],[5000,20,100000,110000]] :
    [[100,28,2800,3080],[5000,26,130000,143000]]
  const price = { ...priceBook, ...key, packingRevision, priceRevision,
    basis: { kind: 'synthetic' as const, reference: 'DEMO-PRICE-' + code },
    tiers: values.map(([quantity,unitJpy,netJpy,grossJpy], i) => ({
      ...priceBook.tiers[i], quoteId:ref(code + 5 + i), specRevision:key.specRevision,
      priceRevision, quantity, unitJpy, netJpy, grossJpy,
    })) }
  return { ...sample, deliveryPriceRevision: priceRevision, offer: {product, packing, price}, design:{ ...artwork, ...key, id:ref(code + 4) } }
}
export const sampleChoices: readonly Shop[] = [
  sampleShop,
  { ...sample, design: { ...artwork, id: ref(103), revision: 'D2' } },
  variant(110, false),
  variant(120, true),
]
