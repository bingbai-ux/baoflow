import { dateText, diffDays } from '../process/delivery'
import { PARTY } from '../process/work'
import type { HandoffDetails, HandoffSummary, Notice, Task } from './types'
import { staffFocus, workCount } from './signals'

const stamp = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
})

export function japanTime(value: string | null) {
  return value && Number.isFinite(Date.parse(value)) ? stamp.format(new Date(value)) : '未記録'
}

export function showRange(from: string | null, through: string | null) {
  if (!through) return '未確認'
  return from && from !== through ? `${dateText(from)} 〜 ${dateText(through)}` : dateText(through)
}

export function compareDay(day: string | null, anchor: string | null, name: string) {
  if (!day || !anchor) return ''
  const diff = diffDays(anchor, day)
  return diff === 0 ? `${name}どおり` : `${name}より${Math.abs(diff)}日${diff > 0 ? '遅い' : '早い'}`
}

export function arrivalMessage(s: HandoffSummary, now: number) {
  // Legacy receipts record arrived_on. Planned legs record the customer's received_on.
  if (s.actualOn) return { title: s.planCount ? '全数の受領日' : '到着日', value: dateText(s.actualOn), stale: false }
  const stale = (!!s.etaOn && Date.parse(s.etaOn + 'T23:59:59.999+09:00') < now)
    || (!!s.nextUpdateAt && Date.parse(s.nextUpdateAt) <= now)
  const title = stale ? '前回の見込み・再確認が必要' : s.partial ? '残りの到着見込み' : '到着見込み'
  return { title, value: showRange(s.etaFrom, s.etaOn), stale }
}

export function canAnswer(d: HandoffDetails, now: number) {
  const event = d.dates[0]
  return d.audience === 'customer' && !d.readonly && !d.summary.actualOn && !!d.summary.proposedOn &&
    event?.kind === 'propose' && event.id === d.dateId && event.day === d.summary.proposedOn &&
    !!event.nextAt && Date.parse(event.nextAt) > now
}

export function forecastDeadline(s:HandoffSummary|null|undefined){
  if(!s||s.actualOn)return null
  const deadline=Math.min(s.etaOn?Date.parse(s.etaOn+'T23:59:59.999+09:00')+1:Infinity,
    s.nextUpdateAt?Date.parse(s.nextUpdateAt):Infinity)
  return Number.isFinite(deadline)?deadline:null
}

export function foldedSummary(s: HandoffSummary | null | undefined, staff: boolean, asOf=0) {
  const base = staff ? '納期と引き継ぎ' : '納品日と到着見込み'
  if (!s) return { base, badge:'', detail:'' }
  if (!staff) {
    if (s.actualOn) return { base:'納品日程の履歴', badge:'', detail:(s.planCount?'受領日 ':'到着日 ')+dateText(s.actualOn) }
    const arrival=arrivalMessage(s,asOf)
    const detail=s.etaOn?arrival.title+' '+arrival.value:
      '到着見込み 未確認'+(s.nextUpdateAt&&!arrival.stale?' ・ 次回更新予定 '+japanTime(s.nextUpdateAt)+'（日本時間）':'')
    if (s.proposedOn) return { base:'納品日の提案に回答する', badge:'要回答', detail:dateText(s.proposedOn)+' ・ '+detail }
    return { base, badge:s.risk||arrival.stale ? '日程を確認' : s.partial ? '一部受領済み' : '',detail }
  }
  const task = s.next
  const derived = staffFocus(s)
  if (derived) return {
    base, badge:derived.priority===0?'重要':derived.priority===1?'期限超過':derived.party==='us'?'要対応':'回答待ち',
    detail:`${derived.shipping?.owner || PARTY[derived.party]} ・ ${derived.action} ・ ${derived.reason}`,
  }
  const badge = task?.priority === 0 ? '重要' : task?.priority === 1 ? '期限超過' :
    task?.party === 'us' && !task.owner ? '担当未定' : s.risk ? '日程を確認' :
      task?.party === 'us' ? '要対応' : task?.noticeStatus === 'draft' ? '通知未送信' : task ? '回答待ち' : ''
  return { base, badge, detail:task ? `${task.owner || PARTY[task.party]} ・ ${task.action} ・ 未完了${workCount(s)}件` : '' }
}

export function noticeLabel(n: Notice) {
  const delivery = {
    draft: '未送信', accepted: '送信受付', rejected: '送信失敗', unknown: '送信結果不明・再送保留',
  }[n.status]
  const answer = n.confirmedAt ? '回答記録あり' : n.supersededAt ? '以前の内容・送信対象外'
    : n.status === 'accepted' ? '相手の確認は未記録' : null
  return [delivery, answer].filter(Boolean).join('・')
}

export function assignmentReason(t: Task) {
  if (t.blocked) return '前提作業待ち'
  if (t.priority === 0) return '重要な懸念'
  if (t.priority === 1) return '期限超過'
  if (t.priority === 2) return '次の工程に必要'
  if (t.priority === 3) return '社内担当なし'
  if (t.priority === 4) return '確認・連絡'
  return '通常'
}

/** Wall time and actual labor are different. First response is not completion. */
export function elapsed(t: Pick<Task, 'openedAt' | 'respondedAt' | 'closedAt'>, now: number) {
  const start = Date.parse(t.openedAt)
  const minutes = (end: number) => !Number.isFinite(end - start) || end < start ? null : Math.floor((end - start) / 60000)
  return {
    first: t.respondedAt ? minutes(Date.parse(t.respondedAt)) : null,
    held: minutes(t.closedAt ? Date.parse(t.closedAt) : now),
  }
}

export function deliveryMetrics(rows: readonly HandoffSummary[]) {
  const measured = rows.filter(r => !!r.actualOn)
  const onTime = (key: 'originalOn' | 'agreedOn') => {
    const eligible = measured.filter(r => r[key] !== null)
    const hit = eligible.filter(r => r.actualOn! <= r[key]!).length
    return { count: eligible.length, hit, fraction: eligible.length ? hit / eligible.length : null }
  }
  const forecasts = measured.filter(r => !!r.etaOn)
  const total = forecasts.reduce((sum, r) => sum + Math.abs(diffDays(r.etaOn!, r.actualOn!)), 0)
  return {
    original: onTime('originalOn'), latest: onTime('agreedOn'),
    meanAbsoluteErrorDays: forecasts.length ? total / forecasts.length : null, forecastCount: forecasts.length,
  }
}
