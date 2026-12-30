'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from './deal-access'
import { readPages } from '@/lib/supabase/read-pages'
import type { Ledger, Message, Operation, OpsReport } from '@/lib/operations/records'

type Result<T> = { value:T; error?:never } | { value?:never; error:string }
const unavailable = '業務記録を取得できません。通信と閲覧権限を確認して再試行してください。'
const replyError = '応答の記録を取得できません。もう一度お試しください。'
const unknownSave = '保存結果を確認できませんでした。内容を変えずに再試行すると同じ記録を照合します。'

export async function operationCase(deal:string, before:number|null = null):Promise<Result<Ledger>> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if (denied) return { error:denied }
  const { data,error }=await db.rpc('phase1_operation_case',{p_deal:deal,p_before:before})
  if(error||!data||!Number.isInteger(data.revision)||!Array.isArray(data.history)||typeof data.readOnly!=='boolean'||
     typeof data.complete!=='boolean'||!data.day||!data.firstDay)return { error:unavailable }
  return {value:data}
}

export async function operationMessages(deal:string):Promise<Result<Message[]>> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if (denied) return {error:denied}
  const result=await readPages<Message>((from,to)=>db.rpc('phase1_operation_messages',{p_deal:deal},{count:'exact'})
    .order('happened',{ascending:false}).order('id').range(from,to))
  if(result.error || result.rows.some(m=>!m.stamp || !m.happened || !['staff','client','factory'].includes(m.party)))
    return {error:replyError}
  // The screen only needs a recognisable excerpt. Strip embedded control
  // characters, links and long identifiers from this secondary display.
  return { value:result.rows.map(m=>({...m,excerpt:m.excerpt.replace(/[\p{Cc}\p{Cf}]/gu,' ')
    .replace(/(?:https?:\/\/|www\.)\S+/giu,'［リンク省略］').replace(/[A-Za-z0-9_-]{32,}/gu,'［識別子省略］')})) }
}

export async function recordOperation(deal:string,id:string,revision:number,entry:Operation):Promise<Result<number>> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if (denied) return {error:denied}
  const {data,error}=await db.rpc('phase1_record_operation',{p_deal:deal,p_request:id,p_revision:revision,p_entry:entry})
  if(error||data!==revision+1)return {error:error?.code==='P0001'&&error.message.length<120?error.message:unknownSave}
  revalidatePath('/analytics/operations')
  return {value:data}
}

export async function operationsReport(from:string,through:string):Promise<Result<OpsReport>> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if(denied)return {error:denied}
  const {data,error}=await db.rpc('phase1_operations_report',{p_from:from,p_through:through})
  if(error||data?.from!==from||data?.through!==through||!data?.periodEnd||!data?.asOf||
     !Array.isArray(data?.incoming)||!Array.isArray(data.work)||!Array.isArray(data.capacity)||!Array.isArray(data.transfers)
     ||!data.delivery?.original||!data.delivery?.latest||!data.costs||!data.sales||!data.freight)
    return {error:error?.code==='P0001'&&error.message.length<120?error.message:'運用実績を取得できません。期間と通信を確認して再試行してください。'}
  return {value:data}
}
