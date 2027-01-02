export type MailResult =
  | {status:'accepted';providerId:string}
  | {status:'unknown'|'rejected';providerId?:never}

// A failed connection, redirect, conflicting key, rate limit or failed upstream
// service cannot prove that the first request was not received. Never retry
// here. The caller reserves the business operation before this single request
// and persists the result even when acceptance is uncertain.
export async function submitReservedMail(send:typeof fetch,request:RequestInit):Promise<MailResult>{
  try {
    if(request.method!=='POST'||typeof request.body!=='string'||
        !new Headers(request.headers).get('Idempotency-Key')?.trim())return {status:'unknown'}
    const response=await send('https://api.resend.com/emails',{
      ...request,cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15_000),
    })
    if(!response.ok){
      const rejected=[400,401,403,404,405,413,415,422].includes(response.status)
      return {status:rejected?'rejected':'unknown'}
    }
    const receipt:unknown=await response.json()
    if(!receipt||typeof receipt!=='object'||!('id' in receipt)||typeof receipt.id!=='string'||
        !/^[A-Za-z0-9_.:-]{1,255}$/.test(receipt.id))return {status:'unknown'}
    return {status:'accepted',providerId:receipt.id}
  } catch {
    return {status:'unknown'}
  }
}

export type LinkKind='confirmation'|'offer'|'agreement'|'receipt'

/** A document can be created purely for manual sharing. Only claim after
 * every fallible attachment step has finished, immediately before sending. */
export async function claimLinkDelivery(db:import('@supabase/supabase-js').SupabaseClient,
    dealId:string,kind:LinkKind,recordId:string,to:string) {
  try {
    const {data,error}=await db.rpc('phase1_claim_link_delivery',{
      p_kind:kind,p_record_id:recordId,p_deal_id:dealId,p_email:to,
    })
    return !error && data===true
  } catch {
    return false
  }
}

export const linkClaimFailed={
  link:null,sent:false,to:null,
  error:'宛先・発行状況・送付履歴を照合できません。再送せず、案件と送付結果を確認してください。',
}

export function linkDeliveryOutcome(status:MailResult['status'],recorded:boolean,link:string,to:string) {
  if(!recorded || status==='unknown')return {
    link:null,sent:status==='accepted',to,
    error:recorded?'メールの受付結果が不明です。再送せず、送付結果とメール履歴を照合してください。'
      :'受付結果の記録を確認できません。再送せず、送付結果とメール履歴を照合してください。',
  }
  if(status==='rejected')return {link,sent:false,to,error:'メールの受付が拒否されました。宛先を確認し、共有方法を決めてください。'}
  return {link,sent:true,to,error:null}
}
