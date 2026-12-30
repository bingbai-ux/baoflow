import type { createClient } from '@/lib/supabase/server'
import { bases, type HandoffDetails, type HandoffSummary } from './types'
import { shippingLabels, type ShippingSignal } from './signals'
import { readHandoffPage, HandoffReadBusy } from './read-limit'

type Database = Awaited<ReturnType<typeof createClient>>
export const handoffId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const summaryError = '一部の納期・引き継ぎを取得できません。再読み込みしてください。'
const day = /^\d{4}-\d{2}-\d{2}$/
const instant = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
const isCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function validSignal(item: unknown): item is ShippingSignal {
  if (!item || typeof item !== 'object') return false
  const s = item as ShippingSignal
  return Object.hasOwn(shippingLabels,s.code) && handoffId.test(s.orderId) &&
    (s.planId===null || handoffId.test(s.planId)) && typeof s.orderNo==='string' &&
    (s.reference===null || typeof s.reference==='string') && [0,1,2,4,5].includes(s.priority) &&
    ['us','client','factory','carrier'].includes(s.party) && (s.owner===null || typeof s.owner==='string') &&
    (s.segment===null || ['factory','export','international','import','domestic'].includes(s.segment)) &&
    (s.dueOn===null || day.test(s.dueOn)) && typeof s.overdue==='boolean' &&
    (s.lastReportAt===null || instant(s.lastReportAt)) &&
    [s.version,s.quantity,s.accepted,s.held].every(n=>n===null || isCount(n)) &&
    (s.unit===null || ['個','巻','m','kg'].includes(s.unit))
}

function hasStaffFields(s: HandoffSummary) {
  return 'awaitingPlan' in s || 'dependentCount' in s || 'criteria' in s || 'criteriaClient' in s || s.next || s.openCount || 'signals' in s || 'signalCount' in s || 'shippingUpdatedAt' in s || 'dateIssue' in s
}

function isSummary(value: unknown): value is HandoffSummary {
  if (typeof value !== 'object' || !value) return false
  const s = value as HandoffSummary
  if (s.dependentCount !== undefined && !isCount(s.dependentCount)) return false
  if ('criteriaClient' in s && s.criteriaClient !== null && !handoffId.test(s.criteriaClient!)) return false
  if ('criteria' in s) {
    const c = s.criteria
    if (!c || !handoffId.test(c.id) || !instant(c.at) ||
        (c.evidence !== undefined && (typeof c.evidence !== 'string' || !c.evidence.trim() || c.evidence.length>500)) ||
        (c.contracted !== null && typeof c.contracted !== 'boolean') ||
        (c.reserveDays !== null && (!isCount(c.reserveDays) || c.reserveDays>9999)) ||
        (c.exposureYen !== null && (!isCount(c.exposureYen) || c.exposureYen>999999999999999))) return false
  }
  if (s.awaitingPlan !== undefined && (s.awaitingPlan!==true || s.actualOn)) return false
  if (s.dateIssue!==undefined && !['stale','expired','declined'].includes(s.dateIssue)) return false
  if (s.shippingUpdatedAt!=null && !instant(s.shippingUpdatedAt)) return false
  if ('signals' in s || 'signalCount' in s) {
    if (!isCount(s.signalCount) || !Array.isArray(s.signals) || !s.signals.every(validSignal) ||
        (s.signals.length !== s.signalCount && !(s.signalCount!>1 && s.signals.length===1))) return false
  }
  const dates = [s.desiredOn, s.firstForecastOn, s.originalOn, s.agreedOn, s.etaOn, s.etaFrom, s.actualOn, s.proposedOn]
  return dates.every(d => d === null || (typeof d === 'string' && day.test(d))) &&
    [s.updatedAt, s.nextUpdateAt].every(v => v === null || instant(v)) &&
    typeof s.risk === 'boolean' && typeof s.partial === 'boolean' &&
    isCount(s.planCount) && isCount(s.receivedCount) && s.receivedCount <= s.planCount &&
    isCount(s.openCount) && (s.openCount === 0 ? s.next === null : !!s.next &&
      handoffId.test(s.next.id) && typeof s.next.action === 'string' && instant(s.next.dueAt) &&
      ['us', 'client', 'factory', 'carrier', 'warehouse'].includes(s.next.party) &&
      (s.next.ownerId == null || handoffId.test(s.next.ownerId)) &&
      (s.next.noticeStatus == null || ['draft','accepted','rejected','unknown'].includes(s.next.noticeStatus)) &&
      (s.next.owner === null || typeof s.next.owner === 'string') && isCount(s.next.priority))
}

function publicDates(s: HandoffSummary): HandoffSummary {
  const { desiredOn, firstForecastOn, originalOn, agreedOn, etaOn, etaFrom, actualOn, proposedOn,
    updatedAt, nextUpdateAt, risk, planCount, receivedCount, partial } = s
  return { desiredOn, firstForecastOn, originalOn, agreedOn, etaOn, etaFrom, actualOn, proposedOn,
    updatedAt, nextUpdateAt, risk, planCount, receivedCount, partial, openCount: 0, next: null }
}

export function loadHandoffSummaries(db: Pick<Database, 'rpc'>, ids: readonly string[]) {
  return summaries(db,ids,false)
}

// The initial portal joins the same customer projection into the first
// page. Keep the allowlist and missing-data behavior of the paged API.
export function customerCalendar(ids:readonly string[],raw:unknown) {
  const rows:Record<string,HandoffSummary>={}
  if(raw && typeof raw==='object'&&!Array.isArray(raw)){
    for(const id of ids){
      if(!handoffId.test(id))continue
      const value=(raw as Record<string,unknown>)[id.toLowerCase()]
      if(isSummary(value)&&!hasStaffFields(value))rows[id]=publicDates(value)
    }
  }
  return {rows,error:Object.keys(rows).length===ids.length?null:summaryError}
}

export function loadCustomerDateSummaries(db: Pick<Database, 'rpc'>, ids: readonly string[]) {
  return summaries(db,ids,true)
}

// Missing/invalid rows are deliberately absent, distinct from a known deal
// with no dates. A failed request must never erase earlier successful pages.
async function summaries(db: Pick<Database, 'rpc'>, ids: readonly string[], customer: boolean) {
  const rows: Record<string, HandoffSummary> = {}
  const unique = [...new Set(ids)]
  const valid = unique.filter(id => handoffId.test(id))
  for (let pos = 0; pos < valid.length; pos += 200) {
    const page = valid.slice(pos, pos + 200)
    try {
      const { data, error } = await readHandoffPage(() => {
        const read = db.rpc(customer ? 'phase1_customer_dates' : 'phase1_handoff_summaries', { p_deal_ids: page })
        return typeof read.abortSignal==='function' ? read.abortSignal(AbortSignal.timeout(8000)) : read
      })
      if (error || !data) break
      if(customer) Object.assign(rows,customerCalendar(page,data).rows)
      else for (const id of page) {
        const row: unknown = data[id.toLowerCase()]
        if (isSummary(row)) rows[id]=row
      }
    } catch (error) {
      if (error instanceof HandoffReadBusy) return { rows, error:error.message }
      break
    }
  }
  return { rows, error: Object.keys(rows).length === unique.length ? null : summaryError }
}

// An unexpected audience or private fields in a customer response must
// stop the read. Never serialize the actor, internal notes or raw errors.
export function readHandoffDetails(raw: unknown, audience: HandoffDetails['audience']): HandoffDetails | null {
  const d = raw as HandoffDetails | null
  if (d?.audience !== audience || !isSummary(d.summary) || typeof d.moreDates !== 'boolean'
    || typeof d.readonly !== 'boolean' || (d.dateId !== null && !handoffId.test(d.dateId))
    || ![d.tasks, d.recent, d.staff, d.dates, d.scopes, d.notices].every(Array.isArray)) return null
  if (d.dates.some(e => !e || !handoffId.test(e.id) || !instant(e.at)
    || !['forecast', 'propose', 'accept', 'decline', 'request'].includes(e.kind)
    || typeof e.reason !== 'string' || (e.day !== null && !day.test(e.day)))) return null
  const pub=d.publication
  if (pub !== undefined && (!pub || !handoffId.test(pub.id) || !day.test(pub.day) ||
    pub.day!==d.summary.etaOn || pub.from!==d.summary.etaFrom || pub.nextAt!==d.summary.nextUpdateAt ||
    !instant(pub.at) || !instant(pub.nextAt) || !Object.hasOwn(bases,pub.basis) || typeof pub.reason!=='string' ||
    (pub.beforeOn!==null && !day.test(pub.beforeOn)) || (pub.beforeFrom!==null &&
      (!pub.beforeOn || !day.test(pub.beforeFrom) || pub.beforeFrom>pub.beforeOn)) ||
    Object.keys(pub).some(k=>!['id','day','from','at','nextAt','basis','reason','beforeOn','beforeFrom'].includes(k)))) return null
  if (d.lastChat!==undefined && (!d.lastChat || typeof d.lastChat!=='object'||Array.isArray(d.lastChat)||
    Object.entries(d.lastChat).some(([key,time])=>!['client','factory','logistics','unknown'].includes(key)||!instant(time))))return null
  if (d.unresolvedParties!==undefined && (!Array.isArray(d.unresolvedParties) ||
    d.unresolvedParties.some(p=>!['us','client','factory','carrier','warehouse'].includes(p)))) return null
  if (d.proposalNotice!=null && !['accepted','draft','rejected','unknown'].includes(d.proposalNotice)) return null
  if (audience === 'customer') {
    if ('lastChat' in d || 'unresolvedParties' in d || 'proposalNotice' in d || hasStaffFields(d.summary) || d.dates.some(e => 'evidence' in e)
      || d.tasks.length || d.recent.length || d.staff.length || d.scopes.length || d.notices.length) return null
    return {
      audience, moreDates: d.moreDates, dateId: d.dateId, readonly: d.readonly, ...(pub ? {publication:pub} : {}),
      dates: d.dates.map(({id, kind, day, from, at, reason, nextAt, basis}) => ({id, kind, day, from, at, reason, nextAt, basis})),
      summary: publicDates(d.summary),
      tasks: [], recent: [], staff: [], scopes: [], notices: [],
    }
  }
  return d
}
