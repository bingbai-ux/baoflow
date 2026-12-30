'use server'

import {createClient} from '@/lib/supabase/server'
import {artworkId,artworkDigest,type Proof} from '@/lib/process/artwork'

const unavailable='校正履歴を取得できません。再読み込みしてください。'
export async function readProofs(dealId:string|null,orderId:string|null):Promise<{rows:Proof[];error:string|null}>{
  if((!dealId&&!orderId)||[dealId,orderId].some(id=>id!==null&&!artworkId.test(id))) return {rows:[],error:unavailable}
  try{
    const db=await createClient()
    const {data,error}=await db.rpc('phase1_proofs',{p_deal_id:dealId,p_order_id:orderId})
    if(error||!Array.isArray(data)||data.some(r=>!r||!Array.isArray(r.history)||!artworkId.test(r.orderId)||
      !artworkId.test(r.dealId)||!artworkId.test(r.variantId)||!artworkId.test(r.revision)||
      (dealId&&r.dealId!==dealId)||(orderId&&r.orderId!==orderId)))return {rows:[],error:unavailable}
    return {rows:data,error:null}
  }catch{return {rows:[],error:unavailable}}
}
export async function reviewProof(id:string,digest:string,decision:'approve'|'return',basis:string):Promise<string|null>{
  if(!artworkId.test(id)||!artworkDigest.test(digest)||!['approve','return'].includes(decision)||typeof basis!=='string'||!basis.trim()||basis.trim().length>500)return '校正版・回答と確認した点を入力してください。'
  try{
    const db=await createClient()
    const {data,error}=await db.rpc('phase1_review_proof',{p_file_id:id,p_digest:digest,p_decision:decision,p_basis:basis.trim()})
    if(error?.code==='P0001')return error.message
    if(!error&&data?.success===true)return null
  }catch{/* Describe the unknown result instead of reporting success. */}
  return '回答結果を確認できません。校正履歴を開き直してください。'
}

export async function confirmRelease(dealId:string,revision:string,requestId:string):Promise<string|null>{
  if(![dealId,revision,requestId].every(v=>artworkId.test(v)))return '現在の契約を再確認してください。'
  const db=await createClient()
  const {data,error}=await db.rpc('phase1_release_artwork',{p_deal_id:dealId,p_expected:revision,p_request_id:requestId})
  if(error?.code==='P0001')return error.message
  return error||data?.success!==true?'保存結果を確認できません。工程を開き直してください。':null
}
