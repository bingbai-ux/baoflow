'use server'

// 案件のトーク欄: 顧客・工場とのやり取り（メール・WeChat・電話）を1本の流れで見る。
// 中身は既存の「連絡記録」（deal_communications）をそのまま使う。顧客へのメール送信と、AIによる返信の下書きを足した。

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { readPages } from '@/lib/supabase/read-pages'
import { requireSalesAccess } from './deal-access'
import { createCommunication } from './communications'
import { defaultIssuerName } from './issuer-companies'
import { askAi, aiReady, AI_NOT_CONFIGURED, loadAiModels } from '@/lib/ai/ai'
import { createAdminClient } from '@/lib/supabase/admin'
import { headers } from 'next/headers'
import { createHash } from 'node:crypto'
import { dispatchTalk, talkStatus, type TalkReceipt } from '@/lib/process/talk-dispatch'
import { outgoingText } from '@/lib/process/talk-content'
import { stageLabel } from '@/lib/process/stages'
import { replyDomain, replyToField } from '@/lib/process/reply-address'
import type { CommChannel, DealCommunication } from '@/lib/types'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHANNELS: CommChannel[] = ['email', 'wechat', 'phone', 'memo', 'meeting']
export type TalkParty = 'client' | 'factory'
export interface TalkFactory { id: string; name: string; email: string | null; wechat: string | null }
export interface TalkContext { deliveries?:TalkReceipt[]|null; contactId?:string|null; clientEmail: string | null; clientContact: string | null; mailReady: boolean; aiReady: boolean; factories: TalkFactory[]; replyReady: boolean; linkReady: boolean }

/** トーク欄を開くときに要る情報（顧客の宛先と、メール・AIが使える状態か）。 */
export async function getTalkContext(dealId: string): Promise<TalkContext> {
  const supabase = await createClient()
  if(!UUID.test(dealId)||await requireSalesAccess(supabase))throw Error('営業・管理者のみ確認できます')
  const [contact, factories, deliveries] = await Promise.all([clientContact(supabase, dealId), dealFactories(supabase, dealId), talkStatus(supabase,dealId)])
  return { deliveries, contactId:contact?.id||null, clientEmail: contact?.email || null, clientContact: contact?.name || null, mailReady: !!process.env.RESEND_API_KEY && !!process.env.RFQ_MAIL_FROM && !!process.env.SUPABASE_SERVICE_ROLE_KEY, aiReady: aiReady(), factories, replyReady: !!replyDomain(), linkReady: !!process.env.SUPABASE_SERVICE_ROLE_KEY && !!process.env.NEXT_PUBLIC_APP_URL }
}

/** この案件で見積をもらっている工場（トーク欄からメールを送れる相手）。 */
async function dealFactories(supabase: Awaited<ReturnType<typeof createClient>>, dealId: string): Promise<TalkFactory[]> {
  // A factory present only on an older page must still count when deciding
  // whether an unlabelled conversation could contain another factory's costs.
  const quotes = await readPages((from,to)=>supabase.from('deal_quotes').select('id,factory_id',{count:'exact'})
    .eq('deal_id',dealId).not('factory_id','is',null).order('id').range(from,to))
  if (quotes.error) throw new Error('Factories could not be loaded')
  const ids = [...new Set(quotes.rows.map(q=>q.factory_id as string))]
  const result:TalkFactory[]=[]
  for(let i=0;i<ids.length;i+=80){
    const requested=ids.slice(i,i+80)
    const {rows,error}=await readPages((from,to)=>supabase.from('factories')
      .select('id,factory_name,contact_email,wechat',{count:'exact'}).in('id',requested).order('id').range(from,to))
    if(error||rows.length!==requested.length||rows.some(row=>!requested.includes(row.id)))
      throw new Error('Factory contacts could not be verified')
    for(const f of rows)result.push({id:f.id,name:f.factory_name,email:f.contact_email?.trim()||null,wechat:f.wechat?.trim()||null})
  }
  return result.sort((a,b)=>a.name.localeCompare(b.name)||a.id.localeCompare(b.id))
}

async function clientContact(supabase: Awaited<ReturnType<typeof createClient>>, dealId: string): Promise<{ id:string; name: string | null; email: string | null } | null> {
  const deal = await supabase.from('deals').select('client_id, contact_id').eq('id', dealId).limit(1)
  if (deal.error) throw new Error('Deal could not be loaded')
  const d = deal.data?.[0]
  if (!d?.client_id) return null
  const contacts=await readPages((from,to)=>{
    const query=supabase.from('client_contacts').select('id,name,email,is_primary,created_at',{count:'exact'})
      .eq('client_id',d.client_id)
    return (d.contact_id?query.eq('id',d.contact_id):query).order('id').range(from,to)
  })
  if(contacts.error)throw new Error('Contacts could not be loaded')
  const rows=contacts.rows.filter(c=>!d.contact_id||c.id===d.contact_id).sort((a,b)=>
    Number(!!b.is_primary)-Number(!!a.is_primary)||String(a.created_at).localeCompare(String(b.created_at))||a.id.localeCompare(b.id))
  const c = rows[0]
  return c ? { id:c.id, name: c.name, email: (c.email || '').trim() || null } : null
}

/**
 * トークを1件足す。
 * - from 'staff' + send=true: 顧客・工場への送付を先に予約する。受付後だけトークと履歴に記録し、不明なら再送を止める
 * - from 'staff' + send=false: 自分が送った・話した内容の記録だけ
 * - from 'client' / 'factory': 相手から受け取った連絡の記録
 */
export async function postTalk(dealId: string, input: { from: 'staff' | TalkParty; party: TalkParty; channel: CommChannel; body: string; subject?: string; send?: boolean; factoryId?: string; recipient?: string; requestId?: string; noticeSource?:string; contactId?:string|null; recipientName?:string|null; revision?:number }): Promise<{ error: string | null; row?: DealCommunication }> {
  if (!UUID.test(dealId || '')) return { error: '案件が見つかりません' }
  const body = (input.body || '').trim()
  if (!body) return { error: '本文を入力してください' }
  if (body.length > 4000) return { error: '本文は4,000文字までです' }
  if (!CHANNELS.includes(input.channel) || !['staff', 'client', 'factory'].includes(input.from) || !['client', 'factory'].includes(input.party)) return { error: '入力を確認してください' }
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { error: accessError }
  const deal = await supabase.from('deals').select('deal_name, deal_code, client_name_text, client_id').eq('id', dealId).limit(1)
  if (deal.error || !deal.data?.[0]) return { error: '案件が見つかりません' }
  let subject = (input.subject || '').trim().slice(0, 200) || null
  let recipientName: string | null = null

  if (input.send && (input.from !== 'staff' || !UUID.test(input.requestId || ''))) return { error: '送信内容をもう一度確認してください' }
  if (input.from === 'staff' && input.send) {
    if (input.channel !== 'email') return { error: 'メールで送るときは、手段をメールにしてください' }
    if (!process.env.RESEND_API_KEY || !process.env.RFQ_MAIL_FROM) return { error: 'メール送信の設定がありません。管理者に連絡してください。' }
    const outgoing=outgoingText(input.party,body)
    if(outgoing.error)return {error:outgoing.error}
    const issuerName = await defaultIssuerName()
    let to: string, text: string
    if (input.party === 'client') {
      const contact = await clientContact(supabase, dealId)
      if (!contact?.email) return { error: '顧客の担当者のメールアドレスが未登録です。取引先の画面で登録してください。' }
      if(contact.id!==input.contactId)return {error:'担当者が変わりました。再読み込みして確認してください。'}
      recipientName=contact.name
      to = contact.email
      subject = subject || `${deal.data[0].deal_name || deal.data[0].deal_code || ''} の件`
      text = `${deal.data[0].client_name_text || ''} ${contact.name || 'ご担当者'} 様\n\n${body}\n\n(bao) ${issuerName}`
    } else {
      // 工場あて: この案件で見積をもらっている工場にだけ送れる。顧客名は件名・本文に入れない（案件番号だけ）
      const factory = (await dealFactories(supabase, dealId)).find(f => f.id === input.factoryId)
      if (!factory) return { error: '送り先の工場を選んでください' }
      if (!factory.email) return { error: `${factory.name} のメールアドレスが未登録です。工場の画面で登録してください。` }
      const cn = outgoing.text
      if (!cn) return { error: '本文を入力してください' }
      to = factory.email
      subject = subject || `[BAO] ${deal.data[0].deal_code || ''}`
      text = `${cn}\n\n(bao) ${issuerName}`
      recipientName = factory.name
    }
    if (to !== input.recipient) return { error: '宛先が変わりました。画面を更新し、宛先を確認してください。送信していません。' }
    if(!input.requestId||input.recipientName!==recipientName||!Number.isSafeInteger(input.revision))return {error:'送信内容を再確認してください。'}
    if(input.noticeSource!==undefined&&!UUID.test(input.noticeSource))return {error:'引き継ぎを再確認してください。'}
    const d=deal.data[0]
    const letter={
      party:input.party,factoryId:input.party==='factory'?input.factoryId:null,contactId:input.party==='client'?input.contactId:null,
      name:recipientName,recipient:to,noticeSource:input.noticeSource??null,revision:input.revision,dealCode:d.deal_code,dealName:d.deal_name,
      company:d.client_name_text,clientId:d.client_id,body,
      subject:input.party==='factory'?`${recipientName} あて「${subject}」`:subject,
      fingerprint:createHash('sha256').update(JSON.stringify([dealId,input.party,to,subject,text,body,input.noticeSource??null])).digest('hex'),
    }
    // Preserve the transport's idempotency key and failure classification.
    const delivery=await dispatchTalk(supabase,createAdminClient(),dealId,input.requestId,letter,async fetch=>{
    let sent = false
    try {
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { 'Idempotency-Key': `talk-${dealId}-${input.requestId}`, Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: process.env.RFQ_MAIL_FROM, to: [to], subject, text, ...replyToField(dealId, input.party) }),
      })
      if (res.ok) { const out = await res.json(); sent = typeof out.id === 'string' && !!out.id }
    } catch { return { error: '送信結果を確認できません。再送前に送信記録を確認してください。' } }
    if (!sent) return { error: 'メールを送れませんでした。宛先を確認して、もう一度お試しください。' }
    return {error:null}
    })
    revalidatePath(`/deals/${dealId}`)
    if(delivery.error||!delivery.messageId)return {error:delivery.error||'再送せず、記録を確認してください。'}
    const {data:row,error}=await supabase.from('deal_communications').select('*')
      .eq('id',delivery.messageId).eq('deal_id',dealId).single()
    if(error||!row)return {error:'メールは受付済みです。再送せず、画面を更新して記録を確認してください。'}
    return {error:null,row:row as DealCommunication}
  }
  const r = await createCommunication(dealId, { channel: input.channel, author_role: input.from === 'staff' ? 'staff' : input.from,
    subject: subject ?? (input.from === 'staff' ? `${input.party === 'client' ? '顧客' : '工場'}あて` : null), body })
  if (r.error || !r.data) return { error: r.error || '記録できませんでした' }
  revalidatePath(`/deals/${dealId}`)
  return { error: null, row: r.data }
}

/** これまでのやり取りと案件の状況から、返信の下書きをAIがつくる。送信はしない（下書きを欄に入れるだけ）。 */
export async function draftTalkReply(dealId: string, party: TalkParty, hint: string): Promise<{ error: string | null; draft?: string }> {
  if (!UUID.test(dealId || '') || !['client', 'factory'].includes(party)) return { error: '案件が見つかりません' }
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { error: accessError }
  if (!aiReady()) return { error: AI_NOT_CONFIGURED }
  const [deal, products, talk] = await Promise.all([
    supabase.from('deals').select('deal_name, deal_code, client_name_text, process_stage, desired_delivery_date').eq('id', dealId).limit(1),
    supabase.from('deal_products').select('description, sort_order').eq('deal_id', dealId).order('sort_order').limit(20),
    supabase.from('deal_communications').select('author_role, channel, subject, body, occurred_at').eq('deal_id', dealId).order('occurred_at', { ascending: false }).limit(20),
  ])
  if (deal.error || products.error || talk.error || !deal.data?.[0]) return { error: '案件の内容を読み込めませんでした' }
  const d = deal.data[0]
  const who = (r: string | null) => r === 'client' ? '顧客' : r === 'factory' ? '工場' : 'BAO'
  // 既存の送信記録は宛先を特定できない。件名から推測せず、相手からの受信に限定。
  // 複数工場の受信記録にも工場IDがないため、混ぜて渡さない。
  const ambiguous = party === 'factory' && (await dealFactories(supabase, dealId)).length > 1
  const history = (talk.data || []).filter(t => !ambiguous && t.channel !== 'memo' && t.author_role === party).reverse()
    .map(t => `[${String(t.occurred_at).slice(0, 10)} ${who(t.author_role)}${t.subject ? `「${t.subject}」` : ''}] ${String(t.body).slice(0, 1200)}`).join('\n')
  const system = party === 'client'
    ? 'あなたは包装資材の輸入を扱う (bao) の営業担当です。顧客あての返信の本文だけを、日本語の丁寧なビジネス文で書いてください。宛名・署名・件名は書かないでください（仕組みが付けます）。分からない事実（価格・納期・数量など）を作らず、確認が要る点は「確認のうえご連絡します」と書いてください。原価・工場名・工場とのやり取りには触れないでください。200〜400字。'
    : 'あなたは包装資材の輸入を扱う (bao) の営業担当です。中国の工場あての返信を書いてください。まず簡体字の中国語の本文、その下に「--- 日本語訳 ---」と書いて日本語訳を付けてください。宛名・署名は不要です。分からない事実（価格・納期・数量など）を作らないでください。顧客の社名や販売価格には触れないでください。簡潔に。'
  const content = `案件: ${party === 'client' ? d.deal_name || '' : ''}（${d.deal_code || ''}）\n今の工程: ${stageLabel(d.process_stage)}\n希望納期: ${d.desired_delivery_date || '未設定'}\n商品: ${(products.data || []).map(p => p.description).filter(Boolean).join(' ／ ') || '未登録'}\n\nこれまでのやり取り（古い順）:\n${history || '（まだありません）'}\n\n営業からの指示: ${hint.trim().slice(0, 500) || '直近の連絡に対する返信を書いてください。'}`
  try { return { error: null, draft: await askAi({ system, content, maxTokens: 4000, model: (await loadAiModels(supabase)).draft }) } } catch (e) { return { error: e instanceof Error && /AI/.test(e.message) ? e.message : 'AIで下書きをつくれませんでした。時間をおいてもう一度お試しください。' } }
}


// ---- 工場の返信ページ（ログインなしで、工場が返事・写真を書き込めるリンク） ----

const TOKEN = /^[0-9a-f]{64}$/
const FILE_MAX = 26214400, FILE_TYPES = /^(image\/(jpeg|png|webp|gif|heic)|video\/(mp4|quicktime)|application\/pdf)$/

/** 営業が、工場へ渡す返信ページのリンクをつくる（同じ工場の有効なリンクがあれば同じものを返す）。 */
export async function createTalkLink(dealId: string, factoryId: string): Promise<{ error: string | null; link?: string }> {
  if (!UUID.test(dealId || '') || !UUID.test(factoryId || '')) return { error: '送り先の工場を選んでください' }
  const origin = (process.env.NEXT_PUBLIC_APP_URL || '').replace(/\/$/, '')
  if (!origin || !process.env.SUPABASE_SERVICE_ROLE_KEY) return { error: '返信ページの設定がありません。管理者に連絡してください。' }
  const supabase = await createClient()
  const accessError = await requireSalesAccess(supabase)
  if (accessError) return { error: accessError }
  const { data, error } = await supabase.rpc('create_talk_link', { p_deal_id: dealId, p_factory_id: factoryId })
  if (error || !data?.token) return { error: error?.message || 'リンクをつくれませんでした' }
  return { error: null, link: `${origin}/external/talk/${data.token}` }
}

export interface TalkLinkView { status: 'active' | 'cancelled' | 'expired' | 'missing'; dealCode: string | null; factoryName: string | null }
async function linkByToken(token: string): Promise<(TalkLinkView & { dealId: string | null })> {
  const none = { status: 'missing' as const, dealCode: null, factoryName: null, dealId: null }
  if (!TOKEN.test(token || '')) return none
  const supabase = await createClient()
  const { data, error } = await supabase.rpc('talk_link_by_token', { p_token: token })
  if (error) throw new Error('Talk link could not be loaded')
  return data?.found ? { status: data.status, dealCode: data.dealCode, factoryName: data.factoryName, dealId: data.dealId } : none
}
/** 返信ページを開いたときに見せる内容。開いただけでは何も記録しない。 */
export async function loadTalkLink(token: string): Promise<TalkLinkView> {
  const { status, dealCode, factoryName } = await linkByToken(token)
  return { status, dealCode, factoryName }
}

export type TalkUpload={name:string;type:string;size:number;digest:string}
type UploadSlot={id:string;path:string;stored:boolean}
type Ticket={path:string;uploadToken:string|null}
const invalid='此页面已失效或内容不一致（返信期限、案件、前回の送信内容を確認してください）'
const mismatch='文件有误，请检查原件（添付の原本を確認してください）'
const uncertain='未确认结果，请保持内容不变并重试（結果が未確認です。同じ内容で再試行してください）'

async function replyPlan(token:string,id:string,body:string,files:TalkUpload[]){
  if(typeof token!=='string'||!TOKEN.test(token)||typeof id!=='string'||!/^[0-9a-f-]{36}$/.test(id)||
     typeof body!=='string'||body.length>4000||!Array.isArray(files)||files.length>5||(!files.length&&!body.trim()))
    return {error:invalid}
  if(files.some(f=>!f||typeof f.name!=='string'||!f.name.trim()||f.name.length>200||/[\p{Cc}\p{Cf}\\/]/u.test(f.name)||
     typeof f.type!=='string'||!FILE_TYPES.test(f.type)||!Number.isSafeInteger(f.size)||f.size<=0||f.size>FILE_MAX||
     typeof f.digest!=='string'||!/^[0-9a-f]{64}$/.test(f.digest)))
    return {error:'仅支持图片、视频、PDF，每个 25MB 以内（画像・動画・PDF、1件 25MB まで）'}
  const db=createAdminClient()
  if(!db)return {error:'系统尚未配置（設定がありません）'}
  const inputs={p_token:token,p_request:id,p_body:body.trim(),
    p_files:files.map(({name,type,size,digest})=>({name,type,size,digest}))}
  const {data,error}=await db.rpc('phase1_prepare_reply',inputs)
  if(error||!data||typeof data.complete!=='boolean'||!Array.isArray(data.slots))
    return {error:error?.code==='P0001'?invalid:uncertain}
  const slots=data.slots as UploadSlot[]
  if(slots.length!==(data.complete?0:files.length)||slots.some(s=>!s||typeof s.stored!=='boolean'||
    !/^[a-f0-9-]{36}\/link\/[a-f0-9-]{36}$/.test(s.path)||!s.path.endsWith('/'+s.id)))return {error:mismatch}
  return {db,inputs,slots,complete:Boolean(data.complete)}
}

/** Private, write-only tickets, bound to one link, request, file digest and ordinal. */
export async function prepareTalkUpload(token:string,id:string,body:string,files:TalkUpload[]):Promise<{
  error:string|null;tickets?:Ticket[];complete?:boolean
}>{
  const plan=await replyPlan(token,id,body,files)
  if(!plan.db)return {error:plan.error||invalid}
  const tickets:Ticket[]=[]
  for(const {path,stored} of plan.slots){
    if(stored){tickets.push({path,uploadToken:null});continue}
    const signed=await plan.db.storage.from('bao-case-files').createSignedUploadUrl(path,{upsert:false})
    if(signed.error||!signed.data?.token)return {error:uncertain}
    tickets.push({path,uploadToken:signed.data.token})
  }
  return {error:null,tickets,complete:plan.complete}
}

export async function postFactoryTalk(token:string,id:string,body:string,files:TalkUpload[]):Promise<{error:string|null}>{
  const plan=await replyPlan(token,id,body,files)
  if(!plan.db)return {error:plan.error||invalid}
  if(plan.complete)return {error:null}
  for(const [i,slot] of plan.slots.entries()){
    if(!slot.stored)return {error:uncertain}
    const file=await plan.db.storage.from('bao-case-files').download(slot.path)
    if(file.error||!file.data)return {error:uncertain}
    if(file.data.size!==files[i].size||
      createHash('sha256').update(new Uint8Array(await file.data.arrayBuffer())).digest('hex')!==files[i].digest)
      return {error:mismatch}
  }
  const h=await headers()
  const {data,error}=await plan.db.rpc('phase1_post_reply',{...plan.inputs,
    p_ip:(h.get('x-forwarded-for')||'').split(',')[0].trim().slice(0,60)||null,p_ua:h.get('user-agent')?.slice(0,200)||null})
  if(error||data!==true)return {error:uncertain}
  return {error:null}
}
