'use server'

// Sprint 8-6: 見積依頼 (RFQ) 作成。複数工場へ同条件で依頼。

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from './deal-access'
import type { ChoosingFactory } from '@/lib/process/factory-review'
import { readPages } from '@/lib/supabase/read-pages'

interface CreateRfqInput {
  requestId: string
  dealId: string
  productIds: string[]
  factoryIds: string[] // factories マスターから選択
  pendingFactories?: Array<{ name: string; email?: string }> // 登録後、保存済み回答を明示的に取込
  responseDeadline?: string | null
  requestMessage?: string | null
}

export interface CreatedRfq {
  rfqId: string
  rfqNumber: string
  invitations: Array<{
    invitationId: string
    factoryId: string | null
    factoryName: string
    formToken: string
    formUrl: string
    emailed?: boolean
  }>
}

function escapeHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

// Sprint 14: RFQ メール送信 (RESEND_API_KEY 設定時のみ)。
// 未設定でも RFQ 自体は成立する (リンクコピー + 工場ポータル表示)。
async function sendRfqEmail(args: {
  invitationId: string
  to: string
  factoryName: string
  rfqNumber: string
  formUrl: string
  deadline?: string | null
  message?: string | null
}): Promise<{ status: 'accepted' | 'rejected' | 'unknown'; providerId?: string }> {
  const key = process.env.RESEND_API_KEY
  const from = process.env.RFQ_MAIL_FROM
  if (!key || !from || !args.to) return { status: 'rejected' }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'Idempotency-Key': `rfq-invitation/${args.invitationId}` },
      body: JSON.stringify({
        from,
        to: [args.to],
        subject: `[${args.rfqNumber}] Quotation Request from (bao) / 询价请求`,
        html: `
          <p>Dear ${escapeHtml(args.factoryName)},</p>
          <p>We would like to request a quotation. Please open the link below to see the specifications and submit your prices.</p>
          <p>请通过以下链接查看产品规格并提交报价。</p>
          <p><a href="${escapeHtml(args.formUrl)}">${escapeHtml(args.formUrl)}</a></p>
          ${args.deadline ? `<p>Deadline / 截止日: ${args.deadline}</p>` : ''}
          ${args.message ? `<p>${escapeHtml(args.message)}</p>` : ''}
          <p>(bao) — Packaging procurement service</p>`,
      }),
    })
    if (!res.ok) return { status: 'rejected' }
    const result = await res.json()
    return typeof result.id === 'string' && result.id ? { status: 'accepted', providerId: result.id } : { status: 'unknown' }
  } catch {
    return { status: 'unknown' }
  }
}

export async function createRfq(input: CreateRfqInput): Promise<{ data: CreatedRfq | null; error: string | null }> {
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { data: null, error: accessError }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.requestId)) return { data: null, error: '再試行用の依頼IDが無効です' }
  const { data, error } = await supabase.rpc('create_rfq_atomic', {
    p_request_id: input.requestId, p_deal_id: input.dealId,
    p_product_ids: input.productIds, p_factory_ids: input.factoryIds,
    p_pending_factories: input.pendingFactories || [], p_deadline: input.responseDeadline || null,
    p_message: input.requestMessage || null,
  })
  if (error || !data) {
    const messages: Record<string, string> = {
      'Register product variants before requesting quotes': '対象商品の仕様を登録してから依頼してください',
      'Enter a positive quote quantity for every requested variant': '対象の各仕様に、見積画面で依頼数量を入力してください',
      'Products do not belong to this deal': '選択した商品がこの案件に属していません',
      'Factories missing or basic information incomplete': '依頼先工場の基本情報を登録してください',
      'Request ID was already used with different input': '同じ依頼IDで内容を変更できません。保存済みの依頼を確認してください',
      'Select products and factories': '対象商品と依頼先工場を選択してください',
    }
    return { data: null, error: messages[error?.message || ''] || '見積依頼を保存できませんでした。同じ内容で再試行してください' }
  }
  const result = data as CreatedRfq
  const origin = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
  // The modal refreshes after its result is acknowledged. Revalidating here can
  // unmount the result/link UI before the user can share the saved invitation.
  return { data: { ...result, invitations: result.invitations.map(i => ({ ...i, formUrl: `${origin}/external/${i.formToken}`, emailed: false })) }, error: null }
}

/** Explicit user action. Permanent DB reservation precedes the provider request. */
export async function emailRfqInvitation(invitationId: string): Promise<{ error: string | null }> {
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { error: accessError }
  const { data: invitation, error } = await supabase.from('rfq_factory_invitations').select('id, rfq_id, factory_id, factory_name_pending, factory_email_pending, external_form_id, invitation_sent_at').eq('id', invitationId).single()
  if (error || !invitation) return { error: '依頼先が見つかりません' }
  if (invitation.invitation_sent_at) return { error: null }
  const [{ data: request }, { data: form }, { data: factory }] = await Promise.all([
    supabase.from('rfq_requests').select('rfq_number, response_deadline, request_message, status').eq('id', invitation.rfq_id).single(),
    supabase.from('external_forms').select('token, status, expires_at, cancelled_at, related_id, form_type').eq('id', invitation.external_form_id).single(),
    invitation.factory_id ? supabase.from('factories').select('factory_name, contact_email').eq('id', invitation.factory_id).single() : Promise.resolve({ data: null }),
  ])
  if (!request || !['open','partially_responded'].includes(request.status) || !form || form.form_type !== 'rfq_response' || form.related_id !== invitation.id || form.cancelled_at || form.status !== 'pending' || !Number.isFinite(new Date(form.expires_at).getTime()) || new Date(form.expires_at).getTime() <= Date.now()) return { error: '回答リンクが無効または期限切れです' }
  const origin = process.env.NEXT_PUBLIC_APP_URL
  if (!origin || !/^https?:\/\//.test(origin)) return { error: '送信には公開アプリURLの設定が必要です' }
  const to = factory?.contact_email || invitation.factory_email_pending || ''
  if (!process.env.RESEND_API_KEY || !process.env.RFQ_MAIL_FROM || !to) return { error: 'メールアドレス・送信設定を確認してください' }
  // Claim commits before external I/O. A lost result or failed receipt save never permits another POST,
  // including retries after the provider's 24-hour idempotency window.
  const { data: claim, error: claimError } = await supabase.rpc('claim_rfq_email', { p_invitation_id: invitationId })
  if (claimError || !claim) return { error: '送信予約を確認できません。送信履歴を確認するか回答リンクを共有してください' }
  if (!claim.claimed) return { error: claim.status === 'accepted' ? null : 'この依頼には送信試行の履歴があります。再送を停止しました。管理者が送信サービスの履歴を確認するか、回答リンクを共有してください' }
  const sent = await sendRfqEmail({ to, factoryName: factory?.factory_name || invitation.factory_name_pending || '', rfqNumber: request.rfq_number, formUrl: `${origin.replace(/\/$/, '')}/external/${form.token}`, deadline: request.response_deadline, message: request.request_message, invitationId })
  const { error: saveError } = await supabase.rpc('finish_rfq_email', { p_invitation_id: invitationId, p_attempt_id: claim.attemptId, p_status: sent.status, p_provider_id: sent.providerId || null })
  if (saveError) return { error: '送信結果の保存に失敗しました。重複防止のため再送を停止しています。管理者が送信履歴を確認してください' }
  return { error: sent.status === 'accepted' ? null : '送信を確認できませんでした。重複防止のため再送を停止しています。送信履歴を確認するか回答リンクを共有してください' }
}

export async function listFactoriesForRfq() {
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) throw new Error(accessError)
  type Choice = ChoosingFactory & {
    name_cn: string | null
    basic_info_completed: boolean
    contact_email: string | null
  }
  const { rows, error } = await readPages<Choice>((from,to) =>
    supabase.rpc('phase1_factory_choices', {}, { count: 'exact' })
      .order('factory_name').order('id').range(from,to))
  if (error || rows.some(row => !row.marks)) throw new Error('工場と評価を取得できませんでした')
  return rows
}


export interface PendingRfqAnswer {
  invitationId: string
  factoryName: string
  rfqNumber: string
  submittedAt: string | null
}

export async function listPendingRfqAnswers(dealId: string): Promise<{ answers: PendingRfqAnswer[]; factories: Array<{ id: string; factory_name: string }> }> {
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) throw new Error(accessError)
  const { data: requests, error: requestError } = await supabase.from('rfq_requests').select('id, rfq_number').eq('deal_id', dealId)
  if (requestError) throw new Error('未登録工場の回答を取得できませんでした')
  if (!requests?.length) return { answers: [], factories: [] }
  const { data: invitations, error: invitationError } = await supabase.from('rfq_factory_invitations').select('id, rfq_id, factory_name_pending, external_form_id').in('rfq_id', requests.map(r => r.id)).is('factory_id', null)
  if (invitationError) throw new Error('未登録工場の回答を取得できませんでした')
  if (!invitations?.length) return { answers: [], factories: [] }
  const { data: forms, error: formError } = await supabase.from('external_forms').select('id, submitted_at').in('id', invitations.map(i => i.external_form_id)).eq('status', 'submitted').eq('form_type', 'rfq_response').is('cancelled_at', null)
  if (formError) throw new Error('未登録工場の回答を取得できませんでした')
  const answers = invitations.flatMap(i => {
    const form = forms?.find(f => f.id === i.external_form_id)
    return form ? [{ invitationId: i.id, factoryName: i.factory_name_pending || '未登録工場', rfqNumber: requests.find(r => r.id === i.rfq_id)?.rfq_number || '', submittedAt: form.submitted_at }] : []
  })
  if (!answers.length) return { answers, factories: [] }
  const { data: factories, error: factoryError } = await supabase.from('factories').select('id, factory_name').eq('basic_info_completed', true).order('factory_name', { ascending: true })
  if (factoryError) throw new Error('登録工場を取得できませんでした')
  return { answers, factories: factories || [] }
}

export async function importPendingRfqAnswer(dealId: string, invitationId: string, factoryId: string): Promise<{ error: string | null }> {
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { error: accessError }
  const { error } = await supabase.rpc('import_pending_rfq_answer', { p_deal_id: dealId, p_invitation_id: invitationId, p_factory_id: factoryId })
  if (error) return { error: '回答を取り込めませんでした。案件・工場登録・保存された仕様を確認してください。同じ工場への再試行では重複しません' }
  revalidatePath('/deals')
  revalidatePath(`/deals/${dealId}`)
  return { error: null }
}
