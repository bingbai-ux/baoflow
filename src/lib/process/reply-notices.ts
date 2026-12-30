import { createAdminClient } from '../supabase/admin'
import type { SupabaseClient } from '@supabase/supabase-js'
import { submitReservedMail } from './mail-transport'
import { yen } from './offer-format'

type ReplyKind = 'confirmation' | 'offer' | 'agreement'
type Audience = 'team' | 'buyer'
type Provider = { key:string; from:string; origin:string; send:typeof fetch }
type Letter = {
  attempt:string; to:string; dealId:string; name?:string; client?:string; deal?:string
  status:string; round?:number; reason?:string; invoiceNumber?:string; totalJpy?:number
}
const id = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const mailbox = /^[^<>,;@\s\p{Cc}]+@[^<>,;@\s\p{Cc}]+$/u
const clean = (s?:string) => s?.replace(/[\r\n]+/g,' ').trim() || ''

function message(kind:ReplyKind, audience:Audience, row:Letter, origin:string) {
  const company = clean(row.client) || '顧客'
  const deal = clean(row.deal)
  const step = {confirmation:3,offer:6,agreement:9}[kind]
  const link = /^https?:\/\/[^\s]+$/.test(origin) ? `\n案件を開く\n${origin.replace(/\/+$/,'')}/deals/${row.dealId}?step=${step}` : ''
  if (kind==='confirmation' && row.status==='confirmed') return {
    subject:`[bao] ${company} が商品内容を確認しました（${deal}）`,
    text:`${company} が「${deal}」の商品内容を確認しました。\n工場へ見積を依頼できます。${link}`,
  }
  if (kind==='offer' && (row.status==='approved' || row.status==='returned') && Number.isInteger(row.round)) {
    const action = row.status==='approved' ? '承認しました' : '差し戻しました'
    return {
      subject:`[bao] ${company} がお見積を${action}（${deal}）`,
      text:`${company} が「${deal}」の第${row.round}回お見積を${action}。${row.status==='returned' && row.reason ? '\n'+row.reason : ''}${link}`,
    }
  }
  if (kind!=='agreement' || row.status!=='agreed' || !row.invoiceNumber || !Number.isFinite(row.totalJpy)) return null
  const summary = `請求書番号　${clean(row.invoiceNumber)}\nご請求金額（税込）　${yen(row.totalJpy)}`
  if (audience==='buyer') return {
    subject:`【ご契約成立のお知らせ】${deal}`,
    text:`${company} ${clean(row.name) || 'ご担当者'} 様\n\n「${deal}」のご発注を承りました。ご契約成立となります。ありがとうございます。\n${summary}`,
  }
  return {
    subject:`[bao] 契約成立　${company}（${deal}）`,
    text:`${company} が「${deal}」の請求書を承認し、契約が成立しました。入稿に進めます。\n${summary}${link}`,
  }
}

// Server only. No supplied mailbox, subject, comment, amounts or case ID.
// Success here describes provider acceptance, never arrival at a mailbox.
export async function deliverReplyNotice(db:Pick<SupabaseClient,'rpc'>|null, kind:ReplyKind, token:string,
    audience:Audience, provider:Provider):Promise<boolean> {
  if (!db || !provider.from || !provider.key || !/^[0-9a-f]{64}$/.test(token)
      || (audience==='buyer' && kind!=='agreement')) return false
  try {
    const {data,error} = await db.rpc('phase1_claim_reply_notice',{p_kind:kind,p_token:token,p_audience:audience})
    if (error || data?.claimed!==true || !id.test(data.attempt) || !id.test(data.dealId)
        || typeof data.to!=='string' || !mailbox.test(data.to)) return false
    const content = message(kind,audience,data,provider.origin)
    if (!content) return false
    const result = await submitReservedMail(provider.send,{
      method:'POST',
      headers:{ Authorization:`Bearer ${provider.key}`, 'Content-Type':'application/json', 'Idempotency-Key':'reply/'+data.attempt },
      body:JSON.stringify({from:provider.from,to:[data.to],...content}),
    })
    const finish = {p_attempt:data.attempt,p_status:result.status,p_provider:result.providerId ?? null}
    // Only repeat an interrupted local write, with identical acknowledgement.
    for (let i=0;i<2;i++) {
      try {
        const recorded = await db.rpc('phase1_finish_reply_notice',finish)
        if (!recorded.error) return recorded.data===true && result.status==='accepted'
        if (![0,408,502,503,504].includes(recorded.status)) return false
      } catch (failure) {
        if (!(failure instanceof TypeError || failure instanceof DOMException && ['AbortError','TimeoutError'].includes(failure.name))) return false
      }
    }
  } catch {
    // Reserved or interrupted attempts stay on the staff review list.
    return false
  }
  return false
}

export async function notifyReply(kind:ReplyKind,token:string):Promise<{buyerAccepted:boolean}> {
  const provider = {
    key:process.env.RESEND_API_KEY || '', from:process.env.RFQ_MAIL_FROM || '',
    origin:process.env.NEXT_PUBLIC_APP_URL || '', send:fetch,
  }
  if (!provider.key || !provider.from) return {buyerAccepted:false}
  try {
    const db = createAdminClient()
    const [,buyerAccepted] = await Promise.all([
      deliverReplyNotice(db,kind,token,'team',provider),
      kind==='agreement' && deliverReplyNotice(db,kind,token,'buyer',provider),
    ])
    return {buyerAccepted}
  } catch {
    // A configuration or network error cannot reverse the buyer's decision.
    // Missing notices remain visible through the staff delivery review.
    return {buyerAccepted:false}
  }
}
