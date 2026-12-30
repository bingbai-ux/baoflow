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
