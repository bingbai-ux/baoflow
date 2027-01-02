'use server'

import {staffForLeads} from '@/lib/leads/repository'
import {uuid} from '@/lib/leads/lead'
import {checkScope, decisions, validateInput, type EvidenceInput, type EvidenceScope, type EvidenceState} from '@/lib/leads/evidence'

async function authorized(scope:EvidenceScope) {
  checkScope(scope)
  const staff=await staffForLeads()
  if(!staff || staff.actor!==scope.actorId)throw Error('ログイン中の担当者を確認してください')
  return staff.db
}

export async function readLeadEvidence(scope:EvidenceScope,before:number|null=null,requestId:string|null=null) {
  const db=await authorized(scope)
  if((before!==null&&(!Number.isSafeInteger(before)||before<1)) || (requestId!==null&&!uuid.test(requestId)))
    throw Error('履歴の指定を確認してください')
  const {data,error}=await db.rpc('phase1_lead_evidence',{
    p_lead_id:scope.leadId,p_client_id:scope.clientId,p_before:before,p_request_id:requestId,
  })
  const state=data as EvidenceState
  if(error||!state||!Object.hasOwn(decisions,state.decision)||!Number.isInteger(state.revision)||
    !Number.isInteger(state.leadVersion)||![state.history,state.contacts,state.brands,state.addresses].every(Array.isArray)||
    (!before && (state.history[0]?.revision??0)!==state.revision))throw Error('取得履歴を読み直してください')
  return state
}

type Result={saved:true;revision:number}|{saved:false;error:string;uncertain:boolean}
export async function saveLeadEvidence(id:string,input:EvidenceInput):Promise<Result> {
  try {
    validateInput(input)
    if(!uuid.test(id))throw Error('保存要求を確認してください')
  } catch {return {saved:false,error:'取得情報と利用範囲を確認してください',uncertain:false}}
  try {
    const db=await authorized(input)
    const {data,error}=await db.rpc('phase1_save_lead_evidence',{
      p_lead_id:input.leadId,p_client_id:input.clientId,p_actor_id:input.actorId,p_request_id:id,
      p_revision:input.revision,p_lead_version:input.leadVersion,p_data:input.data,
    })
    if(!error && data===input.revision+1)return {saved:true,revision:data}
    if(error?.code==='P0001')return {saved:false,error:error.message,uncertain:false}
    if(error && /^(22|23|42501|PGRST202)/.test(error.code))
      return {saved:false,error:'権限・取引先・記録内容を確認してください',uncertain:false}
  } catch { /* The client reconciles this exact request with its saved receipt. */ }
  return {saved:false,error:'保存結果が未確認です。履歴と照合してください。',uncertain:true}
}
