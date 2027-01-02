import { draftInput, withinRights } from '../../src/lib/growth/editorial'
import { requireAssignment, requireConsent, type LeadEvent } from '../../src/lib/growth/lead'
import { reviewer, type exercise } from '../fixtures/growth'
import { sales } from '../fixtures/standard-cup'

export class PreviewDenied extends Error {}

// Derive the display from the same synthetic reader and rules as SalesFlow.
// The CRM decision alone does not grant the right to use a campaign brief.
export async function previewPermission(session:ReturnType<typeof exercise>,event:LeadEvent,marketing:boolean,review=false) {
  const {source,engine}=session
  const stamp=source.authorizationStamp()
  const {record,product}=await source.current()
  const actor=review?reviewer:sales
  try{
    requireAssignment(event,record,sales,false)
    if(review)requireAssignment(event,record,reviewer,true)
  }
  catch{throw new PreviewDenied('担当または受付の版が一致しません。営業責任者が担当者と審査担当の割り当てを確認してください。')}
  try{await requireConsent(event,record,actor,source,source.now(),review)}
  catch{throw new PreviewDenied('利用を保留しています。顧客台帳で営業案内への同意と連絡停止の有無を確認してください。')}
  try{draftInput(product,record,marketing?'marketing':'sales',engine.policy.knowledge,source.now())}
  catch{throw new PreviewDenied('この用途では原稿を使えません。商品の版、素材の利用範囲と期限を確認してください。')}
  function current(){
    return !!stamp?.trim() && withinRights(record.guide.validUntil,source.now()) &&
      stamp===source.authorizationStamp() && !engine.stopped
  }
  if(!current())throw new PreviewDenied('確認中に利用条件が変わりました。最新の受付と利用許可を確認してください。')
  return marketing
    ? {label:'集客原稿は社内利用のみ許可',basis:record.guide.basis,current}
    : {label:'営業案内の同意あり',basis:record.evidence.provider!,current}
}
