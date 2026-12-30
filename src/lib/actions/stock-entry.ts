'use server'

import {revalidatePath} from 'next/cache'
import {createClient} from '@/lib/supabase/server'
import {isInventoryInteger} from '@/lib/utils/inventory-validation'
import {lostStockResult,stockId,stockResult,type StockEntry,type StockResult} from '@/lib/warehouse/stock-ledger'

// A null command is a check only. Never resend an uncertain write while
// reading back its disposition or recovering from an interrupted response.
export async function manualStock(actor:string,request:string,command:StockEntry|null):Promise<StockResult>{
  if(!stockId.test(actor)||!stockId.test(request))return lostStockResult
  if(command!==null){
    if(command.kind!=='new'&&command.kind!=='movement')return lostStockResult
    const qty=command.kind==='new'?command.input.first_quantity:command.input.quantity
    const cartons=command.kind==='new'?command.input.first_cartons:command.input.cartons_delta
    if(!isInventoryInteger(qty,1)||(cartons!=null&&!isInventoryInteger(cartons,0))){
      return {state:'rejected',message:'数量は1以上、箱数は0以上の整数で入力してください。'}
    }
    if(command.kind==='new'&&(!command.input.item_name?.trim()||!command.input.unit?.trim())){
      return {state:'rejected',message:'商品名と数量の単位を入力してください。'}
    }
    if(command.kind==='movement'&&(!command.seen?.updatedAt||command.input.item_id!==command.seen.id||
      !['inbound','outbound'].includes(command.input.tx_type))){
      return {state:'rejected',message:'対象の商品と現在庫を確認してから記録してください。'}
    }
  }
  const db=await createClient()
  const {data:{user},error:denied}=await db.auth.getUser()
  if(denied||!user||user.id!==actor){
    return {state:'unknown',message:'前回と同じアカウントでログインし、結果を確認してください。'}
  }
  const {data,error}=await db.rpc('phase1_stock_entry',{
    p_request:request,p_kind:command?.kind??'check',p_input:command?.input??null,
    p_seen:command?.kind==='movement'?command.seen:null,
  })
  const result=stockResult(data,error,command===null)
  if(result.state==='recorded'||(result.state==='rejected'&&result.review)||error?.message==='STOCK_DENIED'||error?.code==='42501'||error?.message==='WAREHOUSE_DENIED'){
    revalidatePath('/inventory')
    revalidatePath('/logistics')
  }
  return result
}
