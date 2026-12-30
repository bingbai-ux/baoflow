'use server'

import { revalidatePath } from 'next/cache'
import { operationCase, operationMessages } from './operations'
import type { Message } from '../operations/records'
import { createClient } from '@/lib/supabase/server'
import { handoffId, readHandoffDetails } from '@/lib/handoffs/load'
import type { HandoffDetails, HandoffInput, HandoffResult } from '@/lib/handoffs/types'

const denied = 'この案件の納期・引き継ぎを操作できません。アカウントを確認してください。'
const failure = '納期・引き継ぎを取得できませんでした。再読み込みしてください。'
const uncertain = '保存結果が不明です。再送前に再読み込みして履歴を確認してください。'
const problems: Record<string, string> = {
  HANDOFF_DENIED: denied,
  HANDOFF_SOURCE: '連絡の内容・時刻または照合結果が変わりました。連絡を読み直し、必要に応じて業務記録で照合してください。',
  HANDOFF_CHANGED: 'この内容は更新済みか、回答期限を過ぎています。再読み込みして最新の内容を確認してください。',
  HANDOFF_INPUT: '入力内容または日付の形式を確認してください。',
  HANDOFF_DAY: '本日以降の納品日を選び、期間の開始日と終了日を確認してください。',
  HANDOFF_DUE: 'これからの日時を選んでください。提案の回答期限は納品日までです。',
  HANDOFF_CLIENT: '先に案件の取引先を登録してください。',
  HANDOFF_RECEIVED: '既に受領済みです。納品の記録を確認してください。',
  HANDOFF_CONSENT: '内容を確認してチェックを入れてください。',
  HANDOFF_PROOF: '理由と確認根拠を入力してください。',
  HANDOFF_BLOCKED: '先に前提となる作業を終えてください。',
  HANDOFF_SCOPE: '対象の商品、発注、ロット、便または担当区間を確認してください。',
  HANDOFF_OWNER: '担当者の権限を確認してください。',
}

async function authorized(audience: HandoffDetails['audience']) {
  const db = await createClient()
  const { data: { user }, error } = await db.auth.getUser()
  if (error || !user) return null
  const { data: profile, error: profileError } = await db.from('profiles')
    .select('role,client_id').eq('id', user.id).single()
  if (profileError || !profile) return null
  const allowed = audience === 'staff' ? ['admin','sales'].includes(profile.role)
    : audience === 'customer' && profile.role === 'client' && !!profile.client_id
  return allowed ? db : null
}

// Loaded only when the staff member asks to use an existing response.
// Do not expose the case's cost or work ledger to this dialog.
export async function handoffResponseRecords(dealId:string):Promise<HandoffResult<{revision:number; messages:Message[]}>> {
  const unavailable='連絡を取得できません。担当権限と通信を確認して読み直してください。'
  if (!handoffId.test(dealId)) return {data:null,error:denied}
  try {
    const [ledger,contacts]=await Promise.all([operationCase(dealId),operationMessages(dealId)])
    if(!ledger.value || !contacts.value || ledger.value.readOnly) return {data:null,error:unavailable}
    return { data:{ revision:ledger.value.revision, messages:contacts.value }, error:null }
  } catch {
    return {data:null,error:unavailable}
  }
}

export async function getHandoffDetails(
  dealId: string, audience: HandoffDetails['audience'], before: string | null = null,
): Promise<HandoffResult<HandoffDetails>> {
  if (!handoffId.test(dealId) || (before !== null && !handoffId.test(before))) return { data: null, error: failure }
  try {
    const db = await authorized(audience)
    if (!db) return { data: null, error: denied }
    const { data, error } = await db.rpc('phase1_handoff_details', {
      p_deal_id: dealId, p_audience: audience, p_before: before,
    })
    if (error) return { data: null, error: Object.hasOwn(problems, error.message) ? problems[error.message] : failure }
    const details = readHandoffDetails(data, audience)
    return details ? { data: details, error: null } : { data: null, error: failure }
  } catch {
    return { data: null, error: failure }
  }
}

export async function saveHandoff(
  dealId: string, requestId: string, input: HandoffInput,
): Promise<HandoffResult<{ replayed: boolean }>> {
  if (!handoffId.test(dealId) || !handoffId.test(requestId) || !input || typeof input.kind !== 'string') {
    return { data: null, error: problems.HANDOFF_INPUT }
  }
  try {
    const customer = input.kind === 'accept' || input.kind === 'decline'
    const db = await authorized(customer ? 'customer' : 'staff')
    if (!db) return { data: null, error: denied }
    const { data, error } = await db.rpc('phase1_handoff_apply', {
      p_deal_id: dealId, p_request_id: requestId, p_input: input,
    })
    if (error || data?.ok !== true || typeof data.replayed !== 'boolean') {
      return { data: null, error: error && Object.hasOwn(problems, error.message) ? problems[error.message] : uncertain }
    }
    if ('source' in input && input.source?.outgoing) revalidatePath('/analytics/operations')
    revalidatePath(`/deals/${dealId}`)
    revalidatePath('/deals')
    revalidatePath('/')
    revalidatePath('/portal')
    return { data: { replayed: data.replayed }, error: null }
  } catch {
    return { data: null, error: uncertain }
  }
}
