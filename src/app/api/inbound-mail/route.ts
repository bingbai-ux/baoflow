import { NextResponse } from 'next/server'
import { attachmentList,boundedBytes,storeMailPart,type Reserved } from '@/lib/process/mail-files'
import { createAdminClient } from '@/lib/supabase/admin'
import { cleanInboundBody, parseReplyAddress, replyDomain, verifyWebhook } from '@/lib/process/reply-address'

// 届いたメールの受信口。メール配信サービス（Resend）が、返信用アドレスにメールが届くたびにここを呼ぶ。
// 流れ: 本物の知らせか確かめる → 宛先から案件と相手を読む → 本文を取りに行く → トーク欄に入れる → 添付を案件のファイルに保存。
// 設定が欠けているとき・途中で失敗したときは、成功を装わずエラーを返す（Resend が後でもう一度知らせてくれる）。

export const dynamic = 'force-dynamic'
export const maxDuration = 60
const API = () => (process.env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/$/, '')
const json = (body: object, status = 200) => NextResponse.json(body, { status })
const list = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : []

export async function POST(request: Request) {
  const secret = process.env.RESEND_WEBHOOK_SECRET, apiKey = process.env.RESEND_API_KEY, admin = createAdminClient()
  if (!secret || !apiKey || !admin || !replyDomain()) return json({ error: 'メール受信の設定がありません' }, 503)
  const deadline=Date.now()+48000
  let payload:string
  try {
    if(!request.body)return json({error:'通知がありません'},400)
    payload=(await boundedBytes(new Response(request.body),1024*1024)).toString('utf8')
  }catch{return json({error:'受信通知を読み取れません'},400)}
  const ok = verifyWebhook(secret, { id: request.headers.get('svix-id'), timestamp: request.headers.get('svix-timestamp'), signature: request.headers.get('svix-signature') }, payload)
  if (!ok) return json({ error: '署名を確認できませんでした' }, 401)
  let event: { type?: string; data?: Record<string, unknown> }
  try { event = JSON.parse(payload) } catch { return json({ error: '内容を読めませんでした' }, 400) }
  if (event.type !== 'email.received' || !event.data) return json({ ignored: 'not_email_received' })
  const data = event.data, emailId = typeof data.email_id === 'string' ? data.email_id : ''
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(emailId)) return json({ error: 'メールの番号がありません' }, 400)
  const recipients = [...list(data.to), ...list(data.received_for), ...list(data.cc)]
  const matches=recipients.flatMap(raw=>{
    const parsed=parseReplyAddress(raw)
    return parsed?[{raw,...parsed}]:[]
  })
  const hit=matches[0]
  if(!hit)return json({ignored:'not_reply_address'})
  if(matches.some(row=>row.dealId!==hit.dealId||row.party!==hit.party))
    return json({error:'受信先を一つに特定できません'},409)
  const metadata=attachmentList(data.attachments===undefined?[]:data.attachments)
  if(!metadata)return json({error:'添付の情報が不正です'},400)
  const attachments=metadata.map(({name,type,source})=>({name,type,source}))
  const api=API()
  const get=async(suffix:string)=>{
    try{
      const r=await fetch(api+'/emails/receiving/'+emailId+suffix,{headers:{Authorization:'Bearer '+apiKey},
        cache:'no-store',redirect:'error',signal:AbortSignal.timeout(10000)})
      return JSON.parse((await boundedBytes(r,5*1024*1024)).toString('utf8'))
    }catch{return null}
  }
  const mail=await get('')
  if(!mail||typeof mail!=='object'||Array.isArray(mail)||(mail.id&&mail.id!==emailId)||
     [mail.text,mail.html,mail.from,mail.subject].some(v=>v!=null&&typeof v!=='string'))
    return json({error:'メールの本文を取得できませんでした'},502)
  const from=typeof data.from==='string'?data.from:mail.from||''
  const subject=typeof data.subject==='string'?data.subject:mail.subject||''
  const rec=await admin.rpc('phase1_receive_mail',{
    p_email_id:emailId,p_deal_id:hit.dealId,p_party:hit.party,p_from:from,p_to:hit.raw,p_subject:subject,
    p_body:cleanInboundBody(mail.text,mail.html),p_attachments:attachments,
  })
  const out=rec.data as {success?:boolean;already?:boolean;legacy?:boolean;reason?:string;parts?:Reserved[]}|null
  if(!rec.error&&out?.success===false&&out.reason==='deal_not_found')return json({ignored:'deal_not_found'})
  if(rec.error||out?.success!==true||!Array.isArray(out.parts))
    return json({error:'受信元と案件を照合できませんでした'},500)
  if(out.legacy===true&&out.already)return json({ok:true,already:true})
  if(out.parts.length!==attachments.length||new Set(out.parts.map(x=>x?.id)).size!==out.parts.length||
     out.parts.some((x,i)=>!x||x.position!==i+1||!['stored','held','pending'].includes(x.state)||
       typeof x.id!=='string'||!/^([a-f0-9]{8})(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(x.id)))
    return json({error:'添付の対応を確認できません'},500)
  if(!out.parts.length)return json({ok:true,already:!!out.already})
  const waiting=out.parts.filter(x=>x.state==='pending')
  const files=out.parts.filter(x=>x.state==='stored').length
  if(!waiting.length)return json({ok:true,already:!!out.already,files,held:out.parts.length-files})
  const listing=await get('/attachments')
  const resources=attachmentList(listing?.data)
  if(!resources||listing?.has_more===true||resources.length!==attachments.length)
    return json({error:'添付の一覧を確認できません。再試行が必要です'},502)
  const totals={stored:files,held:out.parts.length-files-waiting.length,pending:0}
  for(const part of waiting){
    const state=await storeMailPart({db:admin,deal:hit.dealId,email:emailId,expected:attachments[part.position-1],
      part,resources,api,deadline})
    totals[state]++
  }
  if(totals.pending)return json({error:'未保存の添付があります。再試行が必要です',...totals},502)
  return json({ok:true,files:totals.stored,failed:totals.held})
}
