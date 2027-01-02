import { segmentNames } from '../fulfillment/model'
import { PARTY } from '../process/work'
import type { Assignment, HandoffSummary, Party } from './types'

// Action and evidence names are fixed here. References, names and IDs are
// data only. No path or suggestion is accepted from pasted evidence.
export const shippingLabels = {
  qc_return:['検品を修正して再提出','検品差し戻し'],
  qc_extra:['追加分を修正して再提出','追加分のみ差し戻し'],
  food_missing:['食品適合・届出要否を確認','食品確認の記録なし'],
  food_hold:['食品の確認結果を照合','食品確認が保留中'],
  release_hold:['検品と着金条件を確認','出荷条件を再確認'],
  release_changed:['食品・検品の最新版で出荷条件を確認','出荷時の根拠に変更'],
  reassign:['担当者を再設定','有効な割り当てなし'],
  factory_dispatched:['工場出荷を報告','出荷実績の記録なし'],
  china_received:['中国拠点の受領を報告','工場からの出荷済み'],
  export_cleared:['輸出許可を確認','中国拠点で受領済み'],
  international_departed:['国際輸送の出発を報告','輸出許可を確認済み'],
  japan_arrived:['日本到着を報告','国際輸送中'],
  food_filed:['食品届出の提出を確認','届出が必要'],
  food_cleared:['食品届出の審査結果を確認','届出の提出済み'],
  import_permit:['輸入許可を確認','日本到着済み'],
  out_for_delivery:['国内配送の開始を報告','輸入許可を確認済み'],
  carrier_delivered:['配達実績を報告','国内配送中'],
  inspect:['受領数量と不良の有無を確認','配達報告あり・検収待ち'],
  defect:['不良対応と再検収を調整','不良の未解決分あり'],
  document:['この便の納品書を発行','全数検収済み'],
  mail_draft:['納品書の送付先を確認','発行済み・未送信'],
  mail_reserved:['納品書の送付記録を確認','受付結果を確認中'],
  mail_unknown:['再送せず送付記録を照合','納品書の送信結果不明'],
  mail_rejected:['納品書の送付先と失敗理由を確認','納品書の送信失敗'],
  reflect_dispatch:['全便の出荷を案件に反映','全便の出荷報告あり'],
  reflect_receipt:['全便の検収を案件に反映','全数検収・送付受付済み'],
} as const

export interface ShippingSignal {
  code: keyof typeof shippingLabels
  priority: number
  party: Party
  owner: string | null
  segment: keyof typeof segmentNames | null
  orderId: string
  orderNo: string
  planId: string | null
  reference: string | null
  dueOn: string | null
  overdue: boolean
  lastReportAt: string | null
  version: number | null
  quantity: number | null
  accepted: number | null
  held: number | null
  unit: string | null
}

export interface Focus {
  action: string
  reason: string
  priority: number
  party: Party
  origin: 'notice' | 'shipping' | 'date'
  shipping?: ShippingSignal
}

export function shippingFocus(signal: ShippingSignal): Focus {
  const [action,evidence] = shippingLabels[signal.code]
  const name = signal.code==='reassign' && signal.segment ? segmentNames[signal.segment]+'の' : ''
  return { origin:'shipping',action:name+action,reason:signal.overdue ?
    (signal.segment==='factory'?'集荷予定日超過':'回答期限超過') : evidence,
    priority:signal.priority,party:signal.party,shipping:signal }
}

export function shippingPath(dealId: string, s: ShippingSignal) {
  const page = ['qc_return','qc_extra','release_hold'].includes(s.code) ? 'production' : 'shipping'
  const plan = page==='shipping' && s.planId ? '&plan='+encodeURIComponent(s.planId) : ''
  return '/deals/'+encodeURIComponent(dealId)+'/'+page+'?order='+encodeURIComponent(s.orderId)+plan
}

export function signalEvidence(s: ShippingSignal) {
  const context = [s.orderNo,s.reference,s.segment && segmentNames[s.segment]]
  if (s.code.startsWith('qc_') && s.version) context.push('検品 v'+s.version)
  if (s.accepted!==null && s.quantity!==null && ['inspect','defect','document'].includes(s.code)) {
    context.push(`良品 ${s.accepted} / ${s.quantity}${s.unit||''}`)
    if (s.held) context.push(`不良保留 ${s.held}${s.unit||''}`)
  }
  context.push(shippingLabels[s.code][1])
  if (s.dueOn) context.push((s.segment==='factory'?'集荷予定（中国）':'回答期限（日本）')+s.dueOn.replaceAll('-','/'))
  return context.filter(Boolean).join(' ・ ')
}

// Preparation only. An accepted send is still not a reply. A draft cannot
// be a reminder. Time windows, recipients and actual delivery belong to the
// separate dispatch service, not this queue.
export function contactReview(t: Assignment): Focus | null {
  if (t.party==='us' || !t.noticeStatus) return null
  const late = t.priority === 1
  const recipient = PARTY[t.party]
  const review = t.noticeStatus==='unknown' ? ['再送せず送信記録を照合','送信結果不明'] :
    t.noticeStatus==='rejected' ? ['送信先と失敗理由を確認','送信失敗'] :
      !late ? null : t.noticeStatus==='draft' ? ['初回連絡の有無を確認','期限超過・未送信'] :
        ['回答と送付先を照合','期限超過・回答未確認']
  if (!review) return null
  return {origin:'notice',party:'us',action:recipient+' ・ '+review[0],reason:review[1],priority:Math.min(t.priority,late?1:4)}
}

export function dateReview(s: HandoffSummary): Focus | null {
  if (s.actualOn || !s.dateIssue) return null
  const [action,reason] = {
    expired:['提案日を見直して再調整','提案の回答期限超過'],
    declined:['顧客の希望を確認して再調整','再調整の依頼あり'],
    stale:['最新の到着見込みを確認','到着見込みが未更新'],
  }[s.dateIssue]
  return {origin:'date',party:'us',action,reason,priority:s.dateIssue==='declined'?2:1}
}

export function workCount(s: HandoffSummary) {
  return s.openCount + (s.signalCount||0) + (dateReview(s)?1:0)
}

// Manual obligations retain their identity and their own completion rules.
// A task receipt that needs attention replaces its caption, never its record.
export function staffFocus(s: HandoffSummary): Focus | null {
  const t=s.next
  const shipping=s.signals?.[0]
  const items = [shipping && shippingFocus(shipping),dateReview(s),t && contactReview(t)]
    .filter((item):item is Focus=>!!item)
    .sort((a,b)=>a.priority-b.priority)
  const first = items[0]
  if (!first || (t && (t.priority<first.priority || (t.priority===first.priority && t.priority===0)))) return null
  return first
}
