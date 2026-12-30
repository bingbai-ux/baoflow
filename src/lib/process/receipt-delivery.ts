import type { SupabaseClient } from '@supabase/supabase-js'
import type { ReceiptSnapshot } from './receipt-format'
import type { MailResult } from './mail-transport'

type RPC = Pick<SupabaseClient,'rpc'>
export type ReceiptSource = { token:string } | { receiptId:string; actor:string }
type Letter = {
  id:string; dealId:string; name:string; to:string; snapshot:ReceiptSnapshot
  logo:string|null; stamp:string|null; notify:string|null; proof:string
}
type Delivery = {
  render:(snapshot:ReceiptSnapshot,images:{logo:string|null;stamp:string|null})=>Promise<Uint8Array>
  submit:(message:Letter,attachment:Uint8Array,key:string)=>Promise<MailResult>
  notify:(address:string,dealId:string,snapshot:ReceiptSnapshot,receiptId:string)=>Promise<boolean>
}
const id = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const signature = /^[a-f0-9]{64}$/
const mailbox = /^[^<>,;@\s\p{Cc}]+@[^<>,;@\s\p{Cc}]+$/u
const review = '受領は記録しました。納品書メールの受付を確認できません。再送せず送付結果とメール履歴を照合してください。'
export const notPrepared = '受領は記録しました。納品書の送付先・権限・送付予約を確認できません。送付結果を確認してください。'

// The reservation exists in the same transaction as receipt. Prepare the
// PDF before consuming it and recheck the original audience immediately
// before the single outbound call. Never relay a bearer token to the sender.
export async function deliverReceiptNote(db:RPC|null,source:ReceiptSource,delivery:Delivery):Promise<string|null> {
  if (!db) return notPrepared
  const input = 'token' in source
    ? {p_token:source.token,p_receipt:null,p_actor:null}
    : {p_token:null,p_receipt:source.receiptId,p_actor:source.actor}
  if ('token' in source ? !signature.test(source.token) : !id.test(source.receiptId) || !id.test(source.actor)) return notPrepared
  let letter:Letter, pdf:Uint8Array, attempt:string
  try {
    const draft = await db.rpc('phase1_receipt_note',{...input,p_proof:null})
    letter = draft.data
    if (draft.error || !letter || !id.test(letter.id) || !id.test(letter.dealId)
      || (input.p_receipt && input.p_receipt !== letter.id) || !signature.test(letter.proof)
      || !letter.snapshot?.delivery_note_number || !letter.snapshot.issuer?.name || !letter.name
      || typeof letter.to !== 'string' || !mailbox.test(letter.to)) return notPrepared
    try {
      pdf = await delivery.render(letter.snapshot,{logo:letter.logo,stamp:letter.stamp})
      if (!pdf.byteLength) throw Error('Empty PDF')
    } catch {
      return '受領は記録しました。納品書のPDFが作成できませんでした。送付前の予約を確認してください。'
    }
    const claim = await db.rpc('phase1_receipt_note',{...input,p_proof:letter.proof})
    if (claim.error || claim.data?.claimed!==true || claim.data.id!==letter.id || !id.test(claim.data.attempt)) return review
    attempt=claim.data.attempt
  } catch {
    return review
  }

  // Older links also notify the assigned salesperson. The in-app notification
  // was already recorded with receipt. Never return that address to a browser.
  const notify = async () => {
    if (input.p_token && letter.notify && mailbox.test(letter.notify)) {
      await delivery.notify(letter.notify,letter.dealId,letter.snapshot,letter.id)
    }
  }
  const [sent] = await Promise.allSettled([
    Promise.resolve().then(()=>delivery.submit(letter,pdf,'delivery-note/'+letter.id)),
    notify(),
  ])
  const result:MailResult = sent.status==='fulfilled' ? sent.value : {status:'unknown'}
  const state = result.status === 'accepted' && !result.providerId ? 'unknown' : result.status
  const finish = {p_receipt:letter.id,p_attempt:attempt,p_status:state,p_provider:state==='accepted'?result.providerId:null}
  // At most one repeat of the same local acknowledgement, never another POST.
  for (let retry=0;retry<2;retry++) {
    try {
      const {data,error,status}=await db.rpc('phase1_finish_receipt_note',finish)
      if (!error && data===true) {
        if (state==='accepted') return null
        return state==='rejected' ? '受領は記録しました。納品書メールの受付が拒否されました。宛先を確認してください。' : review
      }
      if (!error || ![0,408,502,503,504].includes(status)) return review
    } catch (error) {
      if (!(error instanceof TypeError) && !(error instanceof DOMException && ['AbortError','TimeoutError'].includes(error.name))) return review
    }
  }
  return review
}
