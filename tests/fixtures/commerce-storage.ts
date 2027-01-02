import type { Shop } from '../../src/lib/commerce/checkout'
import type { StorageTariff } from '../../src/lib/commerce/storage'
import { sampleShop } from './commerce'

// Customer-facing exercise only. No real supplier, warehouse or quoted rate.
export function storageShop(basis:'m3'|'pallet'):Shop & {storage:StorageTariff} {
  const shop=structuredClone(sampleShop)
  const ref={basis,locationId:'demo-storage',allocationId:'dedicated-1',revision:'storage-1'}
  const plan={planId:'monthly-3',planRevision:'delivery-1',dispatch:'monthly' as const,months:3,storage:ref}
  return {...shop,rates:{...shop.rates,cartonMonth:null},plans:[plan],storage:{
    ...ref,kind:'synthetic-customer',clientId:shop.scope.clientId,priceRevision:shop.deliveryPriceRevision,
    packing:structuredClone(shop.offer.packing!),planId:plan.planId,planRevision:plan.planRevision,dispatch:plan.dispatch,
    firstMonth:'2027-02',validFromMs:Date.parse('2027-01-01T00:00:00+09:00'),
    validUntilMs:Date.parse('2027-05-01T00:00:00+09:00'),charging:'month-opening',
    rounding:'ceil-yen-monthly',minimumScope:'line',unitJpy:basis==='m3'?2000:900,minimumJpy:600,freeMonths:0,
    layout:'fixed-upright-single-pallet',maxLayers:2,lengthMm:1100,widthMm:900,usableHeightMm:1000,
    payloadGrams:42000,allocatedPositions:[4,3,2],
  }}
}
