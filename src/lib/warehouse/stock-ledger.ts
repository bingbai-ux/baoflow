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

export function stockVersion(row:InventoryItemRow){
  return {id:row.id,client:row.client_id,deal:row.deal_id,unit:row.unit,
    quantity:row.quantity_on_hand,cartons:row.cartons_on_hand,updatedAt:row.updated_at}
}

export type StockEntry =
  | {kind:'new';input:import('../actions/inventory').CreateInventoryItemInput}
  | {kind:'movement';input:Parameters<typeof import('../actions/inventory').recordInventoryTransaction>[0];seen:ReturnType<typeof stockVersion>}

export type StockResult =
  | {state:'recorded';itemId:string;movementId:string;createdAt:string}
  | {state:'unconfirmed'|'unknown';message:string}
  | {state:'rejected';message:string;review?:'stock'|'deal'}

export const stockId=/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
export const lostStockResult:StockResult={state:'unknown',message:'記録結果を確認できません。この受付番号で結果を照合してください。'}

export function stockResult(data:unknown,error:{code?:string;message:string}|null,check:boolean):StockResult {
  if(error){
    const rejected=(message:string):StockResult=>({state:'rejected',message})
    if(check||error.message==='STOCK_REQUEST_CHANGED')return lostStockResult
    if(error.message==='STOCK_CHANGED')return {state:'rejected',review:'stock',message:'入力中に在庫が変わったため記録しませんでした。最新の数量と履歴を確認してから入力し直してください。'}
    if(error.message==='STOCK_DEAL_CHANGED')return {state:'rejected',review:'deal',message:'案件と取引先の組み合わせが変わったため記録しませんでした。登録先を選び直してください。'}
    if(['42501','PGRST202','42883'].includes(error.code??'')||/^(STOCK_DENIED|WAREHOUSE_)/.test(error.message)){
      return rejected('現在の担当範囲で記録できませんでした。担当者と登録先を確認してください。')
    }
    if(error.code==='P0001'&&/^(数量は|商品名と|在庫が足りません|在庫アイテム|カートン数)/.test(error.message))return rejected(error.message)
    if(error.code==='P0001'||/^(22|23|40)\w{3}$/.test(error.code??''))return rejected('記録できませんでした。最新の数量、取引先、単位を確認してください。')
    return lostStockResult
  }
  if(!data||typeof data!=='object')return lostStockResult
  const {state,itemId,movementId,createdAt}=data as Record<string,unknown>
  if(state==='unconfirmed'&&check)return {state:'unconfirmed',message:'現在の担当範囲では記録を確認できません。入出庫履歴を確認し、再試行する場合は同じ内容を入力してください。受付番号は変わりません。'}
  if(state!=='recorded'||typeof itemId!=='string'||!stockId.test(itemId)||typeof movementId!=='string'||
    !stockId.test(movementId)||typeof createdAt!=='string'||!Number.isFinite(Date.parse(createdAt)))return lostStockResult
  return {state,itemId,movementId,createdAt}
}
