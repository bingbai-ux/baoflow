import type {SupabaseClient} from '@supabase/supabase-js'
import type {TalkParty} from '../actions/deal-talk'

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
type RPC=Pick<SupabaseClient,'rpc'>
export type TalkReceipt={
  party:TalkParty; factoryId:string|null; revision:number
  state:'attempting'|'accepted'|'rejected'|'unknown'
  at:string
}
export function readTalkReceipts(data:unknown):TalkReceipt[]|null{
  if(!Array.isArray(data))return null
  const rows:TalkReceipt[]=[],seen=new Set<string>()
  for(const x of data){
    if(!x || !(x.party==='client'&&x.factoryId===null || x.party==='factory'&&typeof x.factoryId==='string'&&uuid.test(x.factoryId))
      || !Number.isSafeInteger(x.revision)||x.revision<1||!['attempting','accepted','rejected','unknown'].includes(x.state)
      || typeof x.at!=='string'||!Number.isFinite(Date.parse(x.at)))return null
    const {party,factoryId,revision,state,at}=x
    const key=factoryId??party
    if(seen.has(key))return null
    seen.add(key)
    rows.push({party,factoryId,revision,state,at})
  }
  return rows
}
const review='送信結果を確認できません。再送せず、送付履歴と受付記録を照合してください。'
const changed='担当者・宛先・送付履歴が変わりました。再読み込みして確認してください。'
const rejected='メールは受け付けられませんでした。宛先とエラーの原因を確認してください。'

export async function talkStatus(db:RPC,deal:string){
  try {
    const {data,error}=await db.rpc('phase1_talk_status',{p_deal:deal})
    return error?null:readTalkReceipts(data)
  }catch{return null}
}

// The caller constructs the original provider request with its existing
// idempotency key, timeout and delivery checks. This adapter permits one call
// after the authenticated DB claim and records provider metadata on the server.
export async function dispatchTalk(db:RPC,callback:RPC|null,deal:string,request:string,letter:Record<string,unknown>,
  deliver:(fetch:typeof globalThis.fetch)=>Promise<{error:string|null}>,transport:typeof globalThis.fetch=globalThis.fetch
):Promise<{error:string|null;messageId?:string}>{
  if(!callback)return {error:'受付記録を保存する設定がありません。送信していません。'}
  let receipt:string
  try{
    const {data,error}=await db.rpc('phase1_claim_talk_mail',{p_deal:deal,p_request:request,p_letter:letter})
    if(error?.message==='TALK_NOTICE_CHANGED')return {error:'引き継ぎや連絡記録が変わりました。送信せずに最新の依頼を確認してください。'}
    if(error)return {error:error.message==='TALK_CHANGED'?changed:error.message==='TALK_INVALID'?'入力と送付先を確認してください。':review}
    if(data?.claimed===false){
      return data.state==='accepted'&&uuid.test(data.messageId)?{error:null,messageId:data.messageId}:
        {error:data.state==='rejected'?rejected:review}
    }
    if(data?.claimed!==true||data.state!=='attempting'||!uuid.test(data.receipt))return {error:review}
    receipt=data.receipt
  }catch{return {error:review}}
  let used=false,permanent=false,provider:string|null=null
  const once:typeof globalThis.fetch=async(url,init)=>{
    if(used || url!=='https://api.resend.com/emails'||init?.method!=='POST'||
      new Headers(init.headers).get('Idempotency-Key')!==`talk-${deal}-${request}`)throw Error('Invalid dispatch')
    used=true
    // Keep the transport deadline when supplied by the shared sender.
    const response=await transport(url,{...init,signal:init.signal??AbortSignal.timeout(15000),redirect:'error'})
    permanent=[400,401,403,404,413,422].includes(response.status)
    if(response.ok){
      const reply=await response.clone().json()
      if(typeof reply?.id==='string'&&reply.id.trim()===reply.id&&reply.id.length>0&&reply.id.length<=200)provider=reply.id
    }
    return response
  }
  let state:'unknown'|'accepted'|'rejected'='unknown'
  try{
    const result=await deliver(once)
    if(!result.error&&provider)state='accepted'
    else if(permanent)state='rejected'
  }catch{
    // A lost response is not proof of rejection. Keep the destination locked.
    state='unknown'
  }
  // Never repeat a provider call. On a lost DB acknowledgement replay
  // only the very same finalization once, using the original provider ID.
  // SQL compares request, receipt, state and provider even after commit.
  const input={p_request:request,p_receipt:receipt,p_state:state,p_provider:state==='accepted'?provider:null}
  for(let n=0;n<2;n++){
    const recover=n===0&&state==='accepted'&&!!provider
    try{
      const {data,error,status}=await callback.rpc('phase1_finish_talk_mail',input)
      if(!error && data?.state===state){
        if(state==='accepted'&&uuid.test(data.messageId))return {error:null,messageId:data.messageId}
        if(state==='rejected')return {error:rejected}
      }
      if(recover && error && [0,408,502,503,504].includes(status))continue
    }catch(e){
      if(recover&&(e instanceof TypeError||e instanceof DOMException && ['TimeoutError','AbortError'].includes(e.name)))continue
    }
    break
  }
  return {error:review}
}
