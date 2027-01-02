import { isDeepStrictEqual as same } from 'node:util'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { QcContext, QcReview, QcSubmission } from '../factory-workflow/qc-types'
import { factoryTask } from '../factory-workflow/work'
import { isStaffOrder, type Queue, type StaffOrder } from '../fulfillment/model'
import { artworkId } from '../process/artwork'
import { reviewForOrder, type FactoryMarks } from '../process/factory-review'
import { isQuantityUnit, SPEC_TEMPLATES, type QuantityUnit, type SpecKind } from '../process/package-spec'
import type { ProductionSelection } from './packing-check'
import { supplyToday } from '../process/supply-terms'
import { compareQualityOriginals, qualityDay, type ReadQualityOriginals } from './quality-originals'
import { orderReview, type CupQualitySource } from './quality-quote'
import { qualityShipments } from './quality-shipment'

export type { ReadQualityOriginals } from './quality-originals'
export type { CupQualitySource } from './quality-quote'

type QualityScope = Pick<Parameters<ReadQualityOriginals>[0], 'actorId' | 'companyId' | 'purchase' | 'lots'>
type QualityReaders = Readonly<{
  originals: ReadQualityOriginals
  source: CupQualitySource
  invalidated?: AbortSignal
}>
export type ResolvePurchaseQuality = (scope: QualityScope) => QualityReaders | null | Promise<QualityReaders | null>

// A missing issuer leaves the existing inspection and lot history readable.
export const purchaseQualitySource: ResolvePurchaseQuality | null = null

const restrictions = { purchase: false, manufacture: false, ship: false } as const
const held = Object.freeze({ state: 'held', ...restrictions, next: '担当案件と選択中の発注の最新記録を再確認' } as const)
const uuid = (x: unknown): x is string => typeof x === 'string' && artworkId.test(x)
const count = (n: number) => Number.isSafeInteger(n) && n >= 0
const exact = { count: 'exact' } as const

function requireRecord(ok: unknown): asserts ok {
  if (!ok) throw Error('Purchase quality records unavailable or inconsistent')
}

async function rows<T>(query: PromiseLike<{ data: T[] | null; count: number | null; error: unknown }>) {
  const result = await query
  requireRecord(!result.error && Array.isArray(result.data) && result.data.length === result.count)
  return result.data
}

async function one<T>(query: Parameters<typeof rows<T>>[0]) {
  const records = await rows(query)
  requireRecord(records.length === 1)
  return records[0]
}

// Same assigned salesperson and explicit selection as readProductionCheck.
// Neither the factory nor the specification may be supplied by a browser.
async function assigned(db: SupabaseClient, key: ProductionSelection) {
  const auth = await db.auth.getUser()
  const user = auth.data?.user?.id
  requireRecord(!auth.error && uuid(user))
  const profile = await one(db.from('profiles').select('id,role', exact).eq('id', user))
  requireRecord(profile.id === user && profile.role === 'sales')
  const deal = await one(db.from('deals').select('id,sales_user_id,client_id,archived_at', exact).eq('id', key.id))
  requireRecord(deal.id === key.id && deal.sales_user_id === user && uuid(deal.client_id) && deal.archived_at === null)
  return { user, company: deal.client_id }
}

async function purchase(db: SupabaseClient, key: ProductionSelection) {
  const po = await one(db.from('factory_purchase_orders').select(`
    id,deal_id,status,factory_id,source_quote_id,quantity,units:snapshot->quantity,unit:snapshot->>quantity_unit,
    variant:snapshot->>variant_id,revision:snapshot->>spec_revision,kind:snapshot->specification->>template,
    agreement:snapshot->>agreement_revision,sample:snapshot->sample_required,inspection:snapshot->food_inspection_required`, exact)
    .eq('deal_id', key.id).eq('id', key.order))
  requireRecord(po.id === key.order && po.deal_id === key.id && po.status === 'ordered' && uuid(po.factory_id) &&
    uuid(po.source_quote_id) && uuid(po.variant) && uuid(po.revision) && isQuantityUnit(po.unit) &&
    count(po.quantity) && po.quantity > 0 && po.quantity === po.units && Object.hasOwn(SPEC_TEMPLATES, po.kind) &&
    (po.sample === null || typeof po.sample === 'boolean') && (po.inspection === null || typeof po.inspection === 'boolean'))
  return { ...po, unit: po.unit as QuantityUnit, kind: po.kind as SpecKind }
}
type Purchase = Awaited<ReturnType<typeof purchase>>

// The existing factory_qc_context returns full table rows in descending version
// order. Keep only the scoped decisions, never asset paths, notes or reviewers.
type History = Omit<QcContext, 'submissions' | 'reviews'> & {
  submissions: (QcSubmission & { order_id: string })[]
  reviews: (QcReview & { order_id: string })[]
}

function inspection(po: Purchase, qc: History, order: StaffOrder) {
  requireRecord(Array.isArray(qc.submissions) && Array.isArray(qc.reviews) && count(order.approved) &&
    order.approved <= po.quantity && qc.approved_quantity === order.approved && typeof order.qc_current === 'boolean')
  const reviews = new Map(qc.reviews.map(r => [r.submission_id, r]))
  const versions = new Map<string, number>()
  requireRecord(reviews.size === qc.reviews.length)
  let approved = 0, lastApproval: QcSubmission | undefined, lastReset = 0
  const rounds = [...qc.submissions].reverse().map((s, index) => {
    requireRecord(s.order_id === po.id && uuid(s.id) && !versions.has(s.id) && s.version === index + 1 &&
      count(s.quantity) && s.quantity > approved && s.quantity <= po.quantity)
    const r = reviews.get(s.id)
    requireRecord(r ? r.order_id === po.id && (r.decision === 'approved' || r.decision === 'rejected') &&
      (r.rejection_scope === 'all' || r.rejection_scope === 'new_quantity') : index === qc.submissions.length - 1)
    reviews.delete(s.id)
    versions.set(s.id, s.version)
    // Quantities are cumulative. Rejection of only the increment leaves the
    // previous approval intact; an all-quantity rejection also affects old lots.
    if (r?.decision === 'approved') {
      approved = s.quantity
      lastApproval = s
    } else if (r?.rejection_scope === 'all') {
      approved = 0
      lastReset = s.version
    }
    return { version: s.version, quantity: s.quantity, decision: r?.decision ?? 'pending',
      scope: r?.decision === 'rejected' ? r.rejection_scope : null } as const
  })
  requireRecord(!reviews.size && approved === order.approved && (lastApproval?.id ?? null) === order.submission_id &&
    (lastApproval?.version ?? null) === order.qc_version && (!order.qc_current || approved > 0))
  return { rounds, versions, lastReset, approved, current: order.qc_current }
}

async function records(db: SupabaseClient, po: Purchase, owner: Awaited<ReturnType<typeof assigned>>,
  retain: (valid: () => boolean) => void, readOriginals?: ReadQualityOriginals | null, source?: CupQualitySource | null,
  resolve?: ResolvePurchaseQuality | null) {
  const [choices, qc, queue, lots, samples] = await Promise.all([
    db.rpc('phase1_factory_choices', {}, exact).select('id,marks').eq('id', po.factory_id),
    db.rpc('factory_qc_context', { p_order_id: po.id }),
    db.rpc('fulfillment_context_v1', { p_deal_id: po.deal_id, p_order_id: po.id }),
    rows(db.from('fulfillment_lots').select('id,deal_id,order_id,submission_id,quantity,unit', exact)
      .eq('order_id', po.id).order('id')),
    po.sample === true ? rows(db.from('production_sample_rounds').select('deal_id,round,result', exact)
      .eq('deal_id', po.deal_id).order('round', { ascending: false })) : [],
  ])
  requireRecord(!choices.error && choices.count === 1 && Array.isArray(choices.data) && choices.data.length === 1)
  const [factory] = choices.data
  const marks = factory.marks as FactoryMarks
  const mark = marks?.[po.kind]
  requireRecord(factory.id === po.factory_id && marks && typeof marks === 'object' && !Array.isArray(marks) &&
    (!marks.all || (count(marks.all.revision) && marks.all.revision > 0 && ['hold', 'cleared'].includes(marks.all.decision))) &&
    (!mark || (count(mark.revision) && mark.revision > 0 && ['approved', 'hold', 'checking', 'expired'].includes(mark.decision))))
  // The QC context's database day is for production countdowns, not the
  // validity of a factory rating. Never turn an old positive response into
  // a current endorsement or erase a hold, approved lot or delivery history.
  const rating = reviewForOrder(marks, po.kind, po.unit)
  const assessment = rating?.blocked === false && (!qualityDay(mark?.through) || mark.through < supplyToday())
    ? { blocked: true, text: '工場評価の有効期限を再確認' } : rating
  const { actor, order } = queue.data as Queue
  requireRecord(assessment && !queue.error && !qc.error && actor === 'staff' && order && isStaffOrder(order) &&
    order.id === po.id && order.deal_id === po.deal_id && order.spec_revision === po.revision &&
    order.unit === po.unit && order.quantity === po.quantity && order.inspection_required === po.inspection &&
    typeof order.production === 'boolean' && Array.isArray(order.lots) && Array.isArray(order.plans))
  const { rounds, versions, lastReset, approved, current } = inspection(po, qc.data, order)
  const lotById = new Map(order.lots.map(lot => [lot.id, lot]))
  requireRecord(lotById.size === order.lots.length && lots.length === order.lots.length)
  let allocated = 0, recheck = 0
  const links = lots.map(lot => {
    const saved = lotById.get(lot.id)
    const version = versions.get(lot.submission_id)
    requireRecord(uuid(lot.id) && saved && saved.physical_check?.trim() && saved.quantity === lot.quantity &&
      count(lot.quantity) && lot.quantity > 0 && lot.order_id === po.id && lot.deal_id === po.deal_id &&
      lot.unit === po.unit && version && rounds[version - 1].decision === 'approved')
    lotById.delete(lot.id)
    allocated += lot.quantity
    if (version < lastReset) recheck += lot.quantity
    return { id: lot.id, version, quantity: lot.quantity, submissionId: lot.submission_id }
  })
  requireRecord(allocated <= po.quantity && allocated - recheck <= approved)
  // production_sample_rounds is deal-scoped. Even an approved round does
  // not identify a physical sample for this PO or this specification.
  const sample = samples[0]
  requireRecord(!sample || (sample.deal_id === po.deal_id && sample.round === samples.length &&
    (sample.result === null || sample.result === 'approved' || sample.result === 'revise')))
  const food = order.food as (StaffOrder['food'] & { order_id: string; spec_revision: string }) | null
  requireRecord(!food?.id || (food.order_id === po.id && food.spec_revision === po.revision &&
    typeof food.approved === 'boolean' && (!food.approved || food.inspection_required === true ||
      (food.inspection_required === false && po.inspection === false))))
  const latest = rounds.at(-1)
  const rejection = rounds.findLast(row => row.decision === 'rejected')
  const required = food?.approved ? food.inspection_required : po.inspection
  const scope = { actorId: owner.user, companyId: owner.company, lots: links,
    purchase: { dealId: po.deal_id, orderId: po.id, factoryId: po.factory_id, quoteId: po.source_quote_id,
      agreementRevision: po.agreement, variantId: po.variant, specRevision: po.revision, unit: po.unit, quantity: po.quantity } }
  // Resolve only after the authenticated PO, inspection versions and actual
  // lots agree. Never fill gaps in one issuer's answer from a different one.
  if (resolve != null) {
    requireRecord(!readOriginals && !source && po.kind === 'cup' && po.unit === '個' && uuid(po.agreement))
    const request = structuredClone(scope)
    const readers = await resolve(request)
    requireRecord(readers && typeof readers.originals === 'function' &&
      typeof readers.source?.allocated === 'function' && typeof readers.source.current === 'function')
    const { originals, source: review, invalidated } = readers
    const { allocated, current, reapproval, authority } = review
    const valid = () => same(request, scope) && readers.originals === originals && readers.source === review &&
      review.allocated === allocated && review.current === current &&
      review.reapproval === reapproval && review.authority === authority && readers.invalidated === invalidated &&
      (invalidated === undefined || (invalidated instanceof AbortSignal && !invalidated.aborted))
    requireRecord(valid())
    retain(valid)
    readOriginals = originals.bind(readers)
    source = review
  }
  // The current factory rating applies to new orders only. Physical records
  // are instead tied to the frozen agreement, inspection version and lot.
  async function audit(read: ReadQualityOriginals) {
    const byVersion = new Map([...versions].map(([submissionId, version]) => [version, submissionId]))
    const submitted = (version: number) => {
      const value = byVersion.get(version)
      requireRecord(value)
      return value
    }
    let prior = 0
    const findings = rounds.flatMap(row => {
      if (row.decision === 'approved') prior = row.quantity
      if (!row.scope) return []
      const affected = row.scope === 'all' ? row.quantity : row.quantity - prior
      if (row.scope === 'all') prior = 0
      return [{ submissionId: submitted(row.version), version: row.version,
        quantity: row.quantity, scope: row.scope, affected }]
    })
    return compareQualityOriginals(read, {
      ...scope,
      food: food?.id ? { id: food.id, revision: food.revision } : null, findings,
      approvals: rounds.filter(row => row.decision === 'approved' && row.version > lastReset)
        .map(row => ({ submissionId: submitted(row.version), version: row.version, quantity: row.quantity })),
    })
  }
  const evidence = readOriginals ? await audit(readOriginals) : null
  const originals = evidence?.result
  const corrections = evidence?.corrections ?? []
  const { trace, shipments, releases, received } = await qualityShipments(db, order, owner.company, po.factory_id,
    versions, links, rounds, corrections, evidence?.deliveries ?? [])
  const incident = !!rejection || received.hadDefects || received.open > 0
  const linked = (!rejection || originals?.correction === 'matched') &&
    shipments.every(p => !p.hadDefects || p.correction === 'linked')
  // A delivery follow-up does not settle a separate rejection in factory QC.
  const prevention = !incident ? 'no_recorded_issue' : !rejection &&
    shipments.every(p => !p.hadDefects || p.prevention === 'linked') ? 'linked' : 'unverified'
  const review = source && po.kind === 'cup' ? await orderReview(db, source, marks, { ...scope, shipments: releases }, retain) : null
  // A matching factory is insufficient. Each actual lot must refer to
  // the same audit, equipment and certificate edition. Keep the physical
  // acceptance and corrective history readable even when reapproval is due.
  const lotEvidence = new Map((evidence?.records ?? []).flatMap(r => r.kind === 'equipment' ? [[r.target.lot.id, r] as const] : []))
  const reviewedLots = links.map(({id}) => {
    if (review?.state !== 'linked') return {lotId:id, state:review?.state ?? 'unknown'} as const
    const r = lotEvidence.get(id)
    if (!r) return {lotId:id, state:'unknown'} as const
    const {audit, equipment} = review.saved.selected
    const matches = r.auditId === audit.id && r.equipmentId === equipment.equipmentId && r.id === equipment.id &&
      r.revision === equipment.revision && r.sha256 === equipment.sha256 && r.issuedOn === equipment.issuedOn &&
      r.validThrough === equipment.validThrough && r.status === equipment.status
    return {lotId:id, state:matches ? 'linked' : 'reapproval_required'} as const
  })
  const reviewedPlans = shipments.map(p => {
    const lot = reviewedLots.find(row => row.lotId === p.lotId)
    const complete = current && !rejection && p.accepted === p.quantity && p.correction !== 'unverified' &&
      p.factoryReinspection !== 'unverified' && p.prevention !== 'unverified'
    const state = lot?.state === 'linked' && !complete ? 'unknown' : lot?.state ?? 'unknown'
    return {planId:p.planId, lotId:p.lotId, state}
  })
  const reapprove = review?.state === 'reapproval_required' || reviewedLots.some(l => l.state === 'reapproval_required')
  const covered = review?.state === 'linked' && originals?.equipment.state === 'matched' &&
    shipments.reduce((n, p) => n + p.quantity, 0) === po.quantity && reviewedPlans.every(p => p.state === 'linked')
  const factoryTrace = review ? {state:reapprove ? 'reapproval_required' : covered ? 'linked' : 'unknown',
    selection:review.state, lots:reviewedLots, shipments:reviewedPlans} as const : null
  function next() {
    if (reapprove) return '見積時の工場・審査版と発注後の設備記録を照合し再承認を依頼'
    if (received.open) return '顧客検収で保留中の品と対象ロットの是正状況を確認'
    if (latest?.decision === 'rejected') return latest.scope === 'new_quantity'
      ? '追加分の指摘箇所の是正と再提出を工場に確認' : '全数の是正と再提出を工場に確認'
    if (latest?.decision === 'pending') return '最新の完工報告と検品写真・動画を照合'
    if (recheck && links.some(l => l.version < lastReset && !corrections.some(c =>
      c.lotId === l.id && c.quantity === l.quantity && c.rejectedVersion === lastReset &&
      c.reinspection === 'matched'))) return '全数差し戻し前のロットと再検品記録を照合'
    if (shipments.some(p => corrections.some(c => c.lotId === p.lotId && c.reinspection === 'matched' &&
        !p.linkedRejections.includes(c.rejectedVersion)))) return '再検査の対象数量と出荷時の検品版を便ごとに照合'
    if (approved && !current) return '承認時の検品資料が現在も揃っているか確認'
    if (assessment?.blocked) return '工場の現行評価とこの発注への影響を確認'
    if (review?.state === 'unknown') return '見積時の技術審査と発注時の工場評価の原本を確認'
    if (shipments.some(p => p.correction === 'unverified')) return '不良があった便とロットの是正記録を確認'
    if (shipments.some(p => p.factoryReinspection === 'unverified')) return '不良原因と是正記録に対応する工場の再検査資料を確認'
    if (shipments.some(p => p.prevention === 'unverified')) return '同じ不良原因と再検査に対応する再発防止策の記録を確認'
    if (po.sample !== false) return '対象発注のサンプル要否と現物確認の原本を照合'
    if (!order?.production) return 'この発注の製造開始記録を確認'
    if (!latest) return '工場の次の作業を確認（' + factoryTask('submit').ja + '）'
    if (rejection) {
      if (originals?.correction === 'matched' && originals.reinspection !== 'matched')
        return '是正記録に対応する再検査の原本と検品版を確認'
      if (originals?.reinspection === 'matched')
        return '是正・再検査後の再発防止策を確認'
      return '是正結果と再発防止策の確認記録を照合'
    }
    if (allocated < approved) return '検品済み数量と製造ロットの対応を確認'
    if (approved < po.quantity) return '工場の次の作業を確認（' + factoryTask('remaining').ja + '）'
    if (!food?.approved) return '食品適合と試験要否の確認記録を照合'
    if (originals?.food.state === 'expired') return '期限切れの食品試験証明書と更新記録を確認'
    if (originals?.equipment.state === 'expired') return '期限切れの設備証明書と更新記録を確認'
    if (required && originals?.food.state !== 'matched') return '対象規格の試験報告書原本と試験機関を確認'
    if (originals?.equipment.state === 'matched') return '対象ロットの品質記録を担当者が確認'
    return '対象規格に使用した設備の原本を確認'
  }
  return {
    trace: { evidence, review, links, versions, rounds, site: marks.all, mark, sample, foodId: food?.id, plans: trace },
    result: {
      state: 'read' as const, ...restrictions, next: next(), quantity: po.quantity, unit: po.unit,
      factory: { newOrderReview: assessment.text, revision: mark?.revision ?? null, equipmentOriginal: originals?.equipment.state ?? 'unknown' },
      inspection: { latest: latest ?? null, approved, current, productionRecorded: order.production },
      lots: { count: links.length, allocated, recheck }, received, shipments, corrections,
      followUp: { rejection: rejection ?? null, correction: !incident ? 'no_recorded_issue' : linked ? 'linked' : 'unverified',
        prevention },
      sample: { required: po.sample, dealRound: sample?.round ?? null, dealDecision: sample?.result ?? null, original: 'unknown' },
      test: { required, foodRecord: food?.id ? food.approved : null, original: originals?.food.state ?? 'unknown',
        laboratory: originals?.food.state === 'matched' ? 'linked' : 'unknown' },
      ...(originals ? { originals } : {}),
      ...(factoryTrace ? { factoryTrace } : {}),
    } as const,
  }
}

/** Read only. An approval in one ledger is never a shipping or manufacturing decision. */
export async function readPurchaseQuality(db: SupabaseClient, selection: ProductionSelection,
  readOriginals?: ReadQualityOriginals | null, source?: CupQualitySource | null,
  resolve?: ResolvePurchaseQuality | null) {
  if (typeof window !== 'undefined' || !uuid(selection?.id) || !uuid(selection.order)) return held
  const key = { id: selection.id, order: selection.order }
  if (!same(key, selection)) return held
  try {
    const asOf = supplyToday()
    const owner = await assigned(db, key)
    const po = await purchase(db, key)
    // Keep both private allocations live through the last assignment read.
    const checks: (() => boolean)[] = []
    const read = () => records(db, po, owner, valid => checks.push(valid), readOriginals, source, resolve)
    const before = structuredClone(await read())
    if (!same(before, await read()) || !same(po, await purchase(db, key)) ||
      !same(owner, await assigned(db, key)) || !same(selection, key) || !checks.every(valid => valid())) return held
    // The final login read can itself straddle midnight in Japan.
    return asOf === supplyToday() ? before.result : held
  } catch {
    return held
  }
}
