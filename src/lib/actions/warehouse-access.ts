'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { readWarehouseRoster, warehouseId, type WarehouseChange, type WarehouseRoster } from '@/lib/warehouse/access'

type Result={roster:WarehouseRoster|null;error:string|null}
const unavailable='担当範囲を取得できませんでした。もう一度読み込んでください。'
const denied='倉庫の担当範囲は管理者が設定します。'
const changed='担当者・顧客または権限が変わりました。最新の登録を確認してください。'
const uncertain='保存結果が不明です。次の操作の前に担当範囲を読み直してください。'

async function roster(db:Awaited<ReturnType<typeof createClient>>,partnerId:string):Promise<Result> {
  const {data,error}=await db.rpc('phase1_warehouse_roster',{p_partner:partnerId})
  const state=!error&&readWarehouseRoster(data)
  if(!state)return {roster:null,error:error?.message==='WAREHOUSE_DENIED'?denied:unavailable}
  return {roster:state,error:null}
}

export async function warehouseRoster(partnerId:string):Promise<Result> {
  if(!warehouseId(partnerId))return {roster:null,error:unavailable}
  try {return await roster(await createClient(),partnerId)}
  catch {return {roster:null,error:unavailable}}
}

export async function recordWarehouseAccess(requestId:string,input:WarehouseChange):Promise<Result> {
  if(!input||![requestId,input.operatorId,input.partnerId,input.clientId].every(warehouseId)||
    input.confirmed!==true||typeof input.reason!=='string'||!input.reason.trim()||input.reason.length>300||
    !['allow','revoke'].includes(input.decision)||!Array.isArray(input.operator)||input.operator.length!==2||
    JSON.stringify(input).length>4000)return {roster:null,error:'担当者・顧客・確認した根拠を見直してください。'}
  try {
    const db=await createClient()
    const {data,error}=await db.rpc('phase1_warehouse_access',{p_request:requestId,p_input:input})
    if(error || data!==requestId)return {roster:null,error:
      error?.message==='WAREHOUSE_DENIED'?denied:error?.message==='WAREHOUSE_CHANGED'?changed:
        error?.message==='WAREHOUSE_INPUT'?'有効期限と根拠を確認してください。':uncertain}
    revalidatePath('/logistics')
    const result=await roster(db,input.partnerId)
    const current=result.roster?.latest.find(e=>e.operatorId===input.operatorId&&e.clientId===input.clientId)
    if(!current||current.id!==requestId||current.decision!==input.decision||current.through!==input.through){
      return {roster:null,error:result.roster?changed:uncertain}
    }
    return result
  }catch{return {roster:null,error:uncertain}}
}
