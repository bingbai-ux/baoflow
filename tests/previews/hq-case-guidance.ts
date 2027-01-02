// Isolated staff read model. Accept an already scoped case and the summary
// returned for the same case by #9. Never return an approval, URL or write.
import type { StaffScope } from '../../src/lib/contracts/work'
import type { HandoffSummary } from '../../src/lib/handoffs/types'
import { workspaceAgenda } from '../../src/lib/handoffs/workspace'
import { validQuantity } from '../../src/lib/process/offer-format'
import { PARTY, rfqProgress, type RfqEvidence } from '../../src/lib/process/work'

type Line = Readonly<{
  dealId:string; factoryId:string; variantId:string; specRevision:string; quoteId:string
  quantity:number; unitsPerCarton:number; rfqId:string; invitationId:string; edition:number
}>
export type CaseReading = Readonly<{
  actorId:string; dealId:string; asOf:number; summary:HandoffSummary
  financialHold:boolean; request:Line|null; reply:(Line & {fixedPacking:boolean})|null
  // The edition is a property of the isolated evidence, never a DB column.
  invitation:(RfqEvidence['rfq_factory_invitations'][number] & {
    id:string; rfq_id:string; factory_id:string; edition:number
  })|null
}>

const present=(s:string|null|undefined)=>typeof s==='string' && !!s.trim()
const unavailable={kind:'reload',owner:'営業担当',title:'工場の回答を読み込めません',
  help:'最新の入数と納期は未確認です。図面と回答をもう一度読み込んでください。',action:'もう一度読み込む'} as const

function comparable(request:Line,reply:Line) {
  return request.dealId===reply.dealId && request.factoryId===reply.factoryId &&
    request.invitationId===reply.invitationId && request.rfqId===reply.rfqId &&
    request.quoteId===reply.quoteId && request.variantId===reply.variantId && request.specRevision===reply.specRevision &&
    request.quantity===reply.quantity && validQuantity(reply.unitsPerCarton) &&
    request.quantity%reply.unitsPerCarton===0
}

// #9 passes absolute instants. Verify the calendar part independently:
// Date.parse alone also accepts a normalized February 31 or 24:00.
function instant(value:string) {
  if (typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value))
    return NaN
  const day=value.slice(0,10), ms=Date.parse(day)
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0,10)===day ? Date.parse(value) : NaN
}

// A single check to put in front of a staff member. The action only reads
// the source or shows an example. Authority is never inferred from a label.
export function caseGuidance(viewer:StaffScope,dealId:string,reading:CaseReading|null) {
  if (!viewer || !['sales','admin'].includes(viewer.role) || !present(viewer.actorId) ||
      !present(dealId) || reading && (reading.actorId!==viewer.actorId || reading.dealId!==dealId))
    return {kind:'restricted',owner:'管理者',title:'担当を確認できません',
      help:'管理者にこの案件の担当を確認してください。',action:'担当を再確認'} as const
  if (!reading) return unavailable
  const {asOf,summary,financialHold,request,reply,invitation}=reading
  if (!Number.isSafeInteger(asOf) || !summary || typeof financialHold!=='boolean' ||
      !Number.isSafeInteger(summary.openCount) || summary.openCount<0 ||
      !!summary.openCount!==!!summary.next || !!summary.signalCount!==!!summary.signals?.length ||
      (summary.next && !Number.isFinite(instant(summary.next.dueAt))) ||
      (summary.updatedAt!==null && !(instant(summary.updatedAt)<=asOf))) return unavailable

  // Keep #9's order of urgent cases, overdue work and mandatory finance
  // checks. Surface the reason even when a separate carton issue also exists.
  const {focus,primary,overdue,critical}=workspaceAgenda(summary,asOf,financialHold,false)
  if (focus) return {kind:'handoff',owner:focus.shipping?.owner || PARTY[focus.party],
    title:focus.reason,help:focus.action,action:'引き継ぎを確認'} as const
  if (primary) {
    if (!present(primary.action)) return unavailable
    if (primary.party!=='us' && (primary.noticeStatus==='unknown'||primary.noticeStatus==='rejected'))
      return {kind:'verify',owner:'営業担当',title:'相手への連絡を確認できません',
        help:'再送せず、送信記録と連絡先を確認してください。',action:'送信記録を確認'} as const
    if (primary.party==='us' && (!present(primary.ownerId)||!present(primary.owner)))
      return {kind:'handoff',owner:'担当未定',title:'担当者が決まっていません',
        help:'管理者に担当者の割り当てを確認してください。',action:'担当を確認'} as const
    return {kind:'handoff',owner:primary.owner || PARTY[primary.party],
      title:critical?'重要な確認が残っています':overdue?'回答期限を過ぎています':'引き継ぎがあります',
      help:primary.action,action:'引き継ぎを確認'} as const
  }
  if (financialHold) return {kind:'finance',owner:'経理',title:'入金の確認が必要です',
    help:'同じ注文の入金記録と保留理由を照合してください。',action:'入金記録を確認'} as const

  if (!request || !invitation || request.dealId!==dealId ||
      ![request.factoryId,request.variantId,request.specRevision,request.quoteId,
        request.rfqId,request.invitationId].every(present) ||
      !validQuantity(request.quantity) || !validQuantity(request.unitsPerCarton) ||
      request.quantity%request.unitsPerCarton!==0 || !validQuantity(request.edition) ||
      invitation.id!==request.invitationId || invitation.rfq_id!==request.rfqId ||
      invitation.factory_id!==request.factoryId || invitation.edition!==request.edition ||
      reply && (!comparable(request,reply) || !validQuantity(reply.edition) ||
        typeof reply.fixedPacking!=='boolean')) return unavailable
  const {invitation_sent_at:sent,responded_at:answered}=invitation
  if ((sent!==null && !(instant(sent)<=asOf)) ||
      (answered!==null && (!(instant(answered)<=asOf) || sent!==null && instant(answered)<instant(sent))))
    return unavailable
  // Limit #9's existing progress calculation to the selected invitation.
  // A response for another factory or a previous edition is not evidence.
  const progress=rfqProgress([{id:request.rfqId,status:'open',rfq_factory_invitations:[invitation]}])
  if (progress==='verify') return {kind:'verify',owner:'営業担当',title:'工場への連絡を確認できません',
    help:'再送せず、送信記録と共有先を確認してください。',action:'送信記録を確認'} as const
  if (progress==='waiting' && (reply ? reply.edition!==request.edition-1 : request.edition!==1))
    return unavailable
  if (progress==='waiting') return reply
    ? {kind:'waiting',owner:'工場',title:'工場の再回答待ちです',
      help:'工場が1箱に入る個数と到着日を確認中です。前回の回答を表示しています。',action:'再回答の例を見る'} as const
    : {kind:'empty',owner:'工場',title:'工場の回答はまだありません',
      help:'工場が入数と納期を回答すると、顧客の希望と比較できます。',action:'最初の回答例を見る'} as const
  if (progress!=='review' || !reply || !answered || reply.edition!==request.edition) return unavailable
  const {edition,fixedPacking}=reply
  if (request.unitsPerCarton===reply.unitsPerCarton) return {kind:'terms',owner:'営業担当',
    title:'入数が一致しました',help:'規格、価格の期限、納期を最新の見積で確認してください。',action:'見積条件を確認'} as const
  const requested=request.quantity/request.unitsPerCarton, offered=request.quantity/reply.unitsPerCarton
  const help=fixedPacking
    ? `工場は${reply.unitsPerCarton}個入のみ対応可能です。${offered}箱で受け取れるか、顧客への確認が必要です。`
    : `工場に${requested}箱で納品できるか確認します。`
  return edition>1
    ? {kind:'revised',owner:'営業担当',title:`第${edition}版でも入数が違います`,help,action:'回答の変更点を見る'} as const
    : {kind:'mismatch',owner:'営業担当',title:'箱の入数が違います',help,
      action:fixedPacking?'顧客への確認内容を見る':'再確認の内容を見る'} as const
}
