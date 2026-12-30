import type { TalkParty } from '../actions/deal-talk'
import type { DealCommunication } from '../types'

// A subject or a current selection is not evidence of the destination. Accept
// the singular and array forms of the embedded, one-to-one receipt. Pass
// only the verified audience to the conversation, never the receipt payload.
export function conversationRow(row:DealCommunication & {delivery?:unknown}):DealCommunication {
  const {delivery,...message}=row
  const matches=Array.isArray(delivery)?delivery:[delivery]
  const proof=matches.length===1?matches[0]:null
  const verified=message.author_role==='staff' && message.channel==='email' && message.author_user_id &&
    proof?.status==='accepted' && proof.communication_id===message.id && proof.deal_id===message.deal_id &&
    proof.created_by===message.author_user_id &&
    ((proof.party==='client' && proof.factory_id===null) ||
     (proof.party==='factory' && typeof proof.factory_id==='string' && proof.factory_id.length>0))
  return {...message,sentParty:verified?proof.party:undefined,
    sentSource:verified&&typeof proof.handoff_source==='string'?proof.handoff_source:undefined}
}

// The factory reply editor keeps the staff translation in the record.
// A pasted factory draft is never a customer-facing message. Use the
// same boundary in the preview, WeChat copy and server-side send.
const translation=/\n?-{3,}\s*日本語訳\s*-{3,}([\s\S]*)$/u
export function historyText(message:Pick<DealCommunication,'sentParty'|'body'>){
  const match=message.sentParty==='factory'?message.body.match(translation):null
  return match?{text:message.body.slice(0,match.index).trim(),internal:match[1].trim()}:
    {text:message.body,internal:''}
}
export function outgoingText(party:TalkParty,body:string){
  if(party==='client'&&translation.test(body))return {
    text:'',error:'工場向けの日本語訳が含まれています。宛先を確認し、お客様に送る本文だけを入力してください。',
  }
  const text=(party==='factory'?body.replace(translation,''):body).trim()
  if(!text&&body.trim())return {text:'',error:'工場へ送る本文を日本語訳の前に入力してください。'}
  return {text,error:null}
}
