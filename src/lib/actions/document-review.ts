'use server'

import {createClient} from '@/lib/supabase/server'
import {requireSalesAccess} from './deal-access'
import {agreementInput} from '@/lib/process/contract-terms'
import {matchesDisplayedDocument,type DocumentDraft,type ReviewResult} from '@/lib/process/document-review'

export async function reviewDocument(dealId:string,draft:DocumentDraft):Promise<ReviewResult> {
  try {
    const supabase=await createClient()
    const denied=await requireSalesAccess(supabase)
    if(denied)return {error:denied}
    const input=draft.kind==='agreement'?agreementInput(draft.issueDate,draft.dueDate,draft.issuerId,draft.terms)
      :draft.kind==='receipt'?{p_arrived_on:draft.arrivedOn}:{}
    if(!input)return {error:'支払条件・送料・納期を確認してください'}
    const {data,error}=await supabase.rpc('phase1_document_review',{p_deal_id:dealId,p_kind:draft.kind,p_input:{...input,p_mail_ready:!!(process.env.RESEND_API_KEY&&process.env.RFQ_MAIL_FROM)}})
    if(error||!data||typeof data.reviewKey!=='string'||!/^[0-9a-f]{64}$/.test(data.reviewKey))
      return {error:'宛先や発行状況を確認できません。再読み込みして履歴を確認してください。'}
    if(!matchesDisplayedDocument(draft,data))
      return {error:'明細・金額・発行履歴が変わりました。再読み込みして確認してください。'}
    if(!data.contactEmail || !process.env.RESEND_API_KEY || !process.env.RFQ_MAIL_FROM)
      return {key:data.reviewKey,linkOnly:true,note:!data.contactEmail?'宛先が未登録です。リンクだけ発行します。':'送信設定がないため、リンクだけ発行します。'}
    return {key:data.reviewKey,linkOnly:false,note:'送付先　'+[data.contactName,data.contactEmail].filter(Boolean).join('　')}
  } catch {
    return {error:'発行前の確認ができませんでした。いったん閉じて、もう一度確認してください。'}
  }
}
