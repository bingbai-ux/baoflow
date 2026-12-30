import type { InventoryItemRow } from '../actions/inventory'

// A carton count and an item quantity are different measures. Never add
// rolls, sheets or pieces into a single unlabelled figure.
export function quantityGroups(items:readonly Pick<InventoryItemRow,'unit'|'quantity_on_hand'>[]) {
  const totals=new Map<string,number>()
  for(const item of items){
    const unit=item.unit?.trim()||'（単位未確認）'
    totals.set(unit,(totals.get(unit)??0)+item.quantity_on_hand)
  }
  return Array.from(totals,([unit,quantity])=>({unit,quantity}))
}
