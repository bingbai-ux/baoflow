import type { TalkParty } from '../actions/deal-talk'

// The factory reply editor keeps the staff translation in the record.
// A pasted factory draft is never a customer-facing message. Use the
// same boundary in the preview, WeChat copy and server-side send.
const translation=/\n?-{3,}\s*日本語訳\s*-{3,}[\s\S]*$/u
export function outgoingText(party:TalkParty,body:string){
  if(party==='client'&&translation.test(body))return {
    text:'',error:'工場向けの日本語訳が含まれています。宛先を確認し、お客様に送る本文だけを入力してください。',
  }
  const text=(party==='factory'?body.replace(translation,''):body).trim()
  if(!text&&body.trim())return {text:'',error:'工場へ送る本文を日本語訳の前に入力してください。'}
  return {text,error:null}
}
