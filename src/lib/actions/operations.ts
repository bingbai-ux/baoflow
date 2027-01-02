'use server'

import { aiReady, askAi, loadAiModels } from '@/lib/ai/ai'
import { canInterpret, reviewExcerpt, reviewInstructions, runInterpretation,
  type ReviewResult, type ReviewSource } from '@/lib/handoffs/message-review'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from './deal-access'
import { readPages } from '@/lib/supabase/read-pages'
import { validAccuracy, type Ledger, type Message, type Operation, type OpsReport } from '@/lib/operations/records'

type Result<T> = { value:T; error?:never } | { value?:never; error:string }
const unavailable = '業務記録を取得できません。通信と閲覧権限を確認して再試行してください。'
const replyError = '応答の記録を取得できません。もう一度お試しください。'
const unknownSave = '保存結果を確認できませんでした。内容を変えずに再試行すると同じ記録を照合します。'

function isLedger(data:Partial<Ledger>|null|undefined): data is Ledger {
  return !!data&&Number.isInteger(data.revision)&&Array.isArray(data.history)&&typeof data.readOnly==='boolean'&&
    typeof data.complete==='boolean'&&!!data.day&&!!data.firstDay
}

export async function operationCase(deal:string, before:number|null = null):Promise<Result<Ledger>> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if (denied) return { error:denied }
  const { data,error }=await db.rpc('phase1_operation_case',{p_deal:deal,p_before:before})
  if(error||!isLedger(data))return { error:unavailable }
  return {value:data}
}

const translationEnabled=()=>process.env.BAO_REVIEW_AI_APPROVED==='1' && aiReady()
const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export async function operationMessages(deal:string):Promise<Result<Message[]>> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if (denied) return {error:denied}
  const result=await readPages<Message>((from,to)=>db.rpc('phase1_operation_messages',{p_deal:deal},{count:'exact'})
    .order('happened',{ascending:false}).order('id').range(from,to))
  if(result.error || result.rows.some(m=>!m.stamp || !m.happened || !['staff','client','factory'].includes(m.party)))
    return {error:replyError}
  // The screen only needs a recognisable excerpt. Strip embedded control
  // characters, links and long identifiers from this secondary display.
  return { value:result.rows.map(m=>({...m,excerpt:reviewExcerpt(m.excerpt),
    canTranslate:translationEnabled() && m.party!=='staff' && canInterpret(m.excerpt)})) }
}

// No client-supplied prompt, recipient, model or target language. Read the
// exact stored row under the actor's session both before and after the call.
export async function interpretReceived(deal:string,id:string,expected:ReviewSource,consent:boolean):Promise<ReviewResult>{
  if(!translationEnabled())return {error:'外部AIの利用許可または設定がありません。'}
  if(typeof deal!=='string'||!uuid.test(deal)||typeof id!=='string'||!uuid.test(id)||
    !expected||typeof expected.excerpt!=='string'||expected.excerpt.length>180||
    typeof expected.stamp!=='string'||!/^[a-f0-9]{64}$/.test(expected.stamp))return {error:replyError}
  const db=await createClient()
  const read=async ():Promise<ReviewSource|null>=>{
    if(!translationEnabled()||await requireSalesAccess(db))return null
    const [active,msg]=await Promise.all([
      db.from('deals').select('id,archived_at').eq('id',deal).maybeSingle(),
      db.rpc('phase1_operation_messages',{p_deal:deal}).eq('id',id).maybeSingle(),
    ])
    if(active.error||active.data?.id!==deal||active.data.archived_at!==null||msg.error)return null
    const m=msg.data as Message|null
    if(!m||m.id!==id||m.medium==='memo'||(m.party!=='client'&&m.party!=='factory')||!canInterpret(m.excerpt))return null
    return {party:m.party,stamp:m.stamp,excerpt:m.excerpt}
  }
  return runInterpretation(expected,consent,read,async content=>{
    const {draft}=await loadAiModels(db)
    return askAi({system:reviewInstructions,content,maxTokens:1300,model:draft,timeoutMs:15000})
  })
}

export async function recordOperation(deal:string,id:string,revision:number,entry:Operation):Promise<Result<{saved:number;ledger:Ledger}>> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if (denied) return {error:denied}
  const {data,error}=await db.rpc('phase1_save_operation',{p_deal:deal,p_request:id,p_revision:revision,p_entry:entry})
  if(error||data?.saved!==revision+1||!isLedger(data.ledger)||data.ledger.revision<data.saved)
    return {error:error?.code==='P0001'&&error.message.length<120?error.message:unknownSave}
  revalidatePath('/analytics/operations')
  return {value:data}
}

export async function operationsReport(from:string,through:string):Promise<Result<OpsReport>> {
  const db=await createClient()
  const denied=await requireSalesAccess(db)
  if(denied)return {error:denied}
  const {data,error}=await db.rpc('phase1_operations_report',{p_from:from,p_through:through})
  if(error||data?.from!==from||data?.through!==through||!data?.periodEnd||!data?.asOf||
     !Array.isArray(data?.incoming)||!Array.isArray(data.work)||!Array.isArray(data.capacity)||!Array.isArray(data.transfers)
     ||!data.delivery?.original||!data.delivery?.latest||!data.costs||!data.sales||!data.freight
     ||!validAccuracy(data.forecast,data.delivery.arrived,data.delivery.withoutPromise))
    return {error:error?.code==='P0001'&&error.message.length<120?error.message:'運用実績を取得できません。期間と通信を確認して再試行してください。'}
  return {value:data}
}
