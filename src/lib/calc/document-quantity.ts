import { isQuantityUnit } from '../process/package-spec'

type Line = { quantity:number|null; quantity_unit?:string|null; spec_revision?:string|null }

// Reprints use the issued line only. Never recover a historical unit from the
// current variant or infer a conversion from a film drawing.
export function documentQuantity(line:Line,copy=false) {
  if(line.quantity==null)return '—'
  const amount=Number(line.quantity).toLocaleString('ja-JP')
  if(isQuantityUnit(line.quantity_unit))return amount+line.quantity_unit
  if(line.spec_revision==null&&line.quantity_unit==null){
    return amount+(copy||Object.hasOwn(line,'quantity_unit')?'個':'')
  }
  return amount+'（単位未確認）'
}
