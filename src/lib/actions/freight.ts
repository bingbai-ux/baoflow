'use server'

import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from './deal-access'
import { type Command, type Freight, validFreight } from '@/lib/freight/model'

const uuid=/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const unavailable='運賃を取得できません。少し待って読み直してください。'
const uncertain='保存結果を確認できません。同じ内容で再確認するか、履歴を読み直してください。'

export async function readFreight(dealId:string): Promise<{data:Freight;error?:never}|{data?:never;error:string}> {
  if (!uuid.test(dealId)) return {error:'対象の案件を確認してください。'}
  try {
    const db=await createClient()
    const denied=await requireSalesAccess(db)
    if (denied) return {error:denied}
    const {data,error}=await db.rpc('phase1_freight',{p_deal_id:dealId})
    if (error || !validFreight(data)) return {error:unavailable}
    return {data}
  } catch {
    return {error:unavailable}
  }
}

type Outcome={state:'saved'}|{state:'rejected'|'unknown';error:string}
export async function saveFreight(command:Command):Promise<Outcome> {
  if (!command || ![command.id,command.dealId,command.quoteId].every(id=>uuid.test(id))
    || command.expected?.basis?.quote_id!==command.quoteId || command.input?.confirmed!==true
    || !['rate','actual'].includes(command.kind)) return {state:'rejected',error:'対象の見積行と確認内容を見直してください。'}
  try {
    const db=await createClient()
    const denied=await requireSalesAccess(db)
    if (denied) return {state:'rejected',error:denied}
    const {data,error}=await db.rpc('phase1_freight_save',{
      p_request_id:command.id,p_deal_id:command.dealId,p_quote_id:command.quoteId,p_kind:command.kind,
      p_expected:command.expected,p_input:command.input,
    })
    if (error?.code==='P0001' && /^[ぁ-んァ-ヶ一-龠]|^USD/.test(error.message)) return {state:'rejected',error:error.message}
    if (error && /^(22|23|42501)/.test(error.code)) return {state:'rejected',error:'登録内容、期間と権限を見直してください。'}
    if (error || data?.id!==command.id) return {state:'unknown',error:uncertain}
    return {state:'saved'}
  } catch {
    return {state:'unknown',error:uncertain}
  }
}
