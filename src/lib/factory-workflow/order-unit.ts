import { isQuantityUnit } from '../process/package-spec'

// The issued PO is authoritative even when the product is edited later.
// Only a pre-specification order without a unit was denominated in pieces.
export function orderUnit(snapshot: { quantity_unit?: unknown; spec_revision?: unknown; specification?: unknown }) {
  const value = snapshot.quantity_unit
  if (value == null && snapshot.spec_revision == null && snapshot.specification == null) {
    return { ja:'個', zh:'件', count:'pcs', price:'pc' }
  }
  if (!isQuantityUnit(value)) return null
  const zh = value === '個' ? '件' : value === '巻' ? '卷' : value
  return { ja:value, zh, count:zh, price:zh }
}
