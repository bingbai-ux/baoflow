'use server'
import { claimLinkDelivery, linkClaimFailed, linkDeliveryOutcome, submitReservedMail, type MailResult } from '@/lib/process/mail-transport'
import { deliverReceiptNote, notPrepared, type ReceiptSource } from '@/lib/process/receipt-delivery'

// 再設計 工程9: 検収（到着 → 顧客へ受領の確認を依頼 → 受領で納品書を送って完了）と、同じ内容での次回オーダー（リピート）。

import { headers } from 'next/headers'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from './deal-access'
import { logSentMail } from '@/lib/process/talk-log'
import { createAdminClient } from '@/lib/supabase/admin'
import { deliveryNotePDF } from '@/lib/pdf/receipt-delivery-note'
import { replyToField } from '@/lib/process/reply-address'
import type { ReceiptSnapshot } from '@/lib/process/receipt-format'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TOKEN = /^[0-9a-f]{64}$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const image = (v: unknown) => typeof v === 'string' && /^data:image\/(png|jpeg);base64,/.test(v) ? v : null
type Mail = 'accepted' | 'rejected' | 'unknown'

export interface ReceiptRow {
  id: string; seq: number; deliveryNoteNumber: string; status: 'sent' | 'received' | 'cancelled'; arrivedOn: string; snapshot: ReceiptSnapshot
  contactName: string | null; contactEmail: string | null; sendStatus: Mail | null; sentAt: string | null; expired?: boolean; receivedAt: string | null; receivedVia: 'link' | 'staff' | null; createdAt: string
}

export async function listDealReceipts(dealId: string): Promise<ReceiptRow[]> {
  const supabase = await createClient()
  const { data, error } = await supabase.from('deal_receipts')
    .select('id, seq, delivery_note_number, status, arrived_on, snapshot, contact_name, contact_email, send_status, sent_at, expires_at, received_at, received_via, created_at')
    .eq('deal_id', dealId).order('seq', { ascending: false }).limit(50)
  if (error) throw new Error('Receipts could not be loaded')
  return (data || []).map(r => ({ id: r.id, seq: r.seq, deliveryNoteNumber: r.delivery_note_number, status: r.status, arrivedOn: r.arrived_on, snapshot: r.snapshot as ReceiptSnapshot,
    contactName: r.contact_name, contactEmail: r.contact_email, sendStatus: r.send_status, sentAt: r.sent_at, expired: r.status === 'sent' && Date.parse(r.expires_at) <= Date.now(), receivedAt: r.received_at, receivedVia: r.received_via, createdAt: r.created_at }))
}

async function resend(to: string, subject: string, text: string, key: string, attachment?: { filename: string; bytes: Uint8Array }, replyTo: { reply_to?: string } = {}): Promise<MailResult> {
  try {
    const res = await submitReservedMail(fetch, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json', 'Idempotency-Key': key },
      body: JSON.stringify({ from: process.env.RFQ_MAIL_FROM, to: [to], subject, text, ...replyTo, ...(attachment ? { attachments: [{ filename: attachment.filename, content: Buffer.from(attachment.bytes).toString('base64') }] } : {}) }),
    })
    return res
  } catch { return {status:'unknown'} }
}
const mailReady = () => !!process.env.RESEND_API_KEY && !!process.env.RFQ_MAIL_FROM

/** A receipt is already final. A dispatch problem must never roll it back. */
async function mailDeliveryNote(source:ReceiptSource):Promise<string|null> {
  if (!mailReady()) return '受領は記録しました。メール設定がないため納品書の送付は保留中です。'
  try {
    return await deliverReceiptNote(createAdminClient(),source,{
      render:(snapshot,images)=>deliveryNotePDF(snapshot,{logo:image(images.logo),stamp:image(images.stamp)}),
      submit:({to,name,snapshot:s},pdf,key)=>resend(to, `【納品書】${s.deal_name || ''}（${s.delivery_note_number}）`,
        `${s.client_name || ''} ${name} 様\n\nお世話になっております。${s.issuer.name} です。\n受領のご確認ありがとうございました。納品書をお送りします。\n\n${s.issuer.name}`,
        key,{ filename: `納品書_${s.delivery_note_number}.pdf`, bytes:pdf }),
      notify:async(to,dealId,s,receiptId)=>{
        const origin = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
        const link = origin ? `\n${origin}/deals/${dealId}?step=12` : ''
        return (await resend(to,`[bao] 受領の確認 ${s.client_name || '顧客'}（${s.deal_name || ''}）`,
          `${s.client_name || '顧客'} が「${s.deal_name || ''}」の受領を確認しました。案件完了です。${link}`,
          `receipt-notice/${receiptId}`)).status==='accepted'
      },
    })
  } catch { return notPrepared }
}

/** 到着を記録し、顧客へ受領の確認を依頼する。メールの設定や宛先が無いときは送らず、確認ページのリンクだけ返す。 */
export async function requestReceipt(dealId: string, arrivedOn: string, reviewKey: string): Promise<{ link: string | null; sent: boolean; to: string | null; error: string | null }> {
  const fail = (error: string) => ({ link: null, sent: false, to: null, error })
  if (!UUID.test(dealId || '')) return fail('案件が見つかりません')
  if (!DAY.test(arrivedOn || '')) return fail('到着日を選んでください')
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return fail(accessError)
  const origin = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
  if (!/^https?:\/\//.test(origin)) return fail('公開URL（NEXT_PUBLIC_APP_URL）が未設定のため、確認ページのリンクをつくれません。管理者に連絡してください。')
  if(!/^[a-f0-9]{64}$/.test(reviewKey||''))return fail('発行前に宛先と内容を確認してください')
  const { data, error } = await supabase.rpc('phase1_issue_reviewed_document', {
    p_deal_id:dealId,p_kind:'receipt',p_review_key:reviewKey,
    p_input:{p_arrived_on:arrivedOn,p_mail_ready:!!(process.env.RESEND_API_KEY&&process.env.RFQ_MAIL_FROM)},
  })
  if (error || !data?.success) return fail(error?.message || '記録できませんでした')
  revalidatePath(`/deals/${dealId}`); revalidatePath('/deals')
  const link = `${origin}/external/receipt/${data.token}`
  const to = data.contactEmail as string | null
  if (!to) return { link, sent: false, to: null, error: '担当者のメールアドレスが未登録です。下のリンクを担当者へ直接お送りください。' }
  if (!mailReady()) return { link, sent: false, to, error: 'メール送信の設定がありません。下のリンクを担当者へ直接お送りください。' }
  const s = data.snapshot as ReceiptSnapshot
  if(!await claimLinkDelivery(supabase,dealId,'receipt',data.id,to))return linkClaimFailed
  const {status} = await resend(to, `【お届けのご確認】${s.deal_name || ''}`,
    `${s.client_name || ''} ${data.contactName || 'ご担当者'} 様\n\nお世話になっております。${s.issuer.name} です。\n「${s.deal_name || ''}」をお届けしました。内容をご確認のうえ、下のページで「受領しました」を押してください（ログインは不要です）。納品書をお送りします。\n\n${link}\n\n${s.issuer.name}`, `deal-receipt/${data.id}`, undefined, replyToField(dealId, 'client'))
  const mark = await supabase.rpc('mark_deal_receipt_sent', { p_id: data.id, p_status: status })
  if (status === 'accepted') await logSentMail(supabase, dealId, `【お届けのご確認】${s.deal_name || ''}`, `お届けの確認を依頼しました（到着日 ${arrivedOn.replace(/-/g, '/')}）。\n確認ページ: ${link}`)
  revalidatePath(`/deals/${dealId}`)
  return linkDeliveryOutcome(status,!mark.error && mark.data?.success===true,link,to)
}

/** 電話などで受領の連絡をもらったときの記録（納品書を送って完了）と、依頼の取り消し。 */
export async function recordReceiptDecision(dealId: string, documentId: string, decision: 'received' | 'cancel'): Promise<{ error: string | null; notice: string | null }> {
  if (!UUID.test(dealId || '')) return { error: '案件が見つかりません', notice: null }
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { error: accessError, notice: null }
  if(!UUID.test(documentId||''))return {error:'対象の書類を再読み込みして確認してください',notice:null}
  const { data, error } = await supabase.rpc('phase1_decide_reviewed_document', { p_deal_id: dealId, p_kind:'receipt', p_document_id:documentId, p_decision: decision })
  if (error || !data?.success) return { error: error?.message || '記録できませんでした', notice: null }
  revalidatePath(`/deals/${dealId}`); revalidatePath('/deals')
  if (decision === 'cancel') return { error: null, notice: null }
  try {
    const actor = await supabase.auth.getUser()
    if (actor.error || !actor.data.user || data.id!==documentId) return {error:null,notice:notPrepared}
    return { error:null,notice:await mailDeliveryNote({receiptId:documentId,actor:actor.data.user.id}) }
  } catch { return {error:null,notice:notPrepared} }
}

/** 同じ取引先・同じ商品（仕様と数量）で新しい案件をつくる。requestId は同じ操作のやり直しで同じ値を渡す。 */
export async function repeatProject(requestId: string, dealId: string): Promise<{ error: string | null; dealId?: string }> {
  if (!UUID.test(requestId || '') || !UUID.test(dealId || '')) return { error: '案件が見つかりません' }
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { error: accessError }
  const { data, error } = await supabase.rpc('repeat_project_v1', { p_request_id: requestId, p_deal_id: dealId })
  if (error || !data?.success || !data.dealId) return { error: error?.message || '新しい案件をつくれませんでした' }
  revalidatePath('/deals')
  return { error: null, dealId: data.dealId }
}

// ---- ここから下は、ログインしていない顧客がリンクから使う ----

export async function loadReceipt(token: string): Promise<{ status: 'sent' | 'received' | 'cancelled' | 'expired' | 'missing'; snapshot: ReceiptSnapshot | null; logo: string | null; stamp: string | null }> {
  const none = { status: 'missing' as const, snapshot: null, logo: null, stamp: null }
  if (!TOKEN.test(token || '')) return none
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('deal_receipt_by_token', { p_token: token })
  if (error) throw new Error('Receipt could not be loaded')
  if (data?.found!==true) return none
  if (data.status==='expired' || data.status==='cancelled') return { ...none,status:data.status }
  if (!['sent','received'].includes(data.status) || !data.snapshot || !Array.isArray(data.snapshot.lines)) return none
  return { status: data.status, snapshot: data.snapshot as ReceiptSnapshot,
    logo: data.status==='received'?image(data.logo):null, stamp:data.status==='received'?image(data.stamp):null }
}

export async function confirmReceiptByCustomer(token: string): Promise<{ success: boolean; error?: string; notice?: string }> {
  if (!TOKEN.test(token || '')) return { success: false, error: 'このページは見つかりません' }
  const supabase = await createClient()
  const h = await headers()
  const ip = h.get('x-forwarded-for')?.split(',')[0].trim() || h.get('x-real-ip') || null
  const { data, error } = await supabase.rpc('confirm_deal_receipt', { p_token: token, p_ip: ip, p_ua: h.get('user-agent') })
  if (error || data?.success!==true) return {success:false,error:'受領の記録を確認できません。再読み込みして、担当者に最新のリンクをご確認ください。'}
  if (data.already===false && await mailDeliveryNote({token})) return {
    success:true,notice:'受領は記録しました。納品書メールの受付を確認できません。下のリンクから納品書をご確認ください。',
  }
  return { success: true }
}
