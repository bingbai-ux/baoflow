import { milestoneNames } from '@/lib/shipping/types'

export const segments = ['export', 'international', 'import', 'domestic'] as const
export type Segment = (typeof segments)[number]
export const segmentNames = {
  factory: '工場', export: '中国側の物流', international: '国際輸送', import: '輸入・通関', domestic: '国内配送',
}
export const eventNames = {
  ...milestoneNames,
  export_cleared: '輸出許可', food_filed: '食品届出の提出', food_cleared: '食品届出の審査通過', import_permit: '輸入許可',
}
export const eventNamesZh: Partial<Record<EventName, string>> = {
  factory_dispatched: '工厂发货', china_received: '中国仓库收货', export_cleared: '出口放行',
  international_departed: '国际运输启程', japan_arrived: '抵达日本', food_filed: '食品进口申报',
  food_cleared: '食品申报审核通过', import_permit: '进口许可', out_for_delivery: '日本国内配送', carrier_delivered: '承运商已送达',
}
export type EventName = keyof typeof eventNames
export type Audience = 'staff' | 'factory' | 'client' | 'logistics'
export type Unit = '個' | '巻' | 'm' | 'kg'
export type Operation = 'food' | 'lot' | 'release' | 'reconfirm' | 'assign' | 'revoke' | 'report' | 'inspect' | 'document' | 'advance_shipped' | 'advance_delivered'
export type Payload = Record<string, unknown>
export type ShipmentCommand = { id: string; orderId: string; op: Operation; input: Payload }
export interface Actor { id: string; name: string; partner_id: string }
export interface Leg {
  id: string; segment: Segment; actor: string; due_on: string; expires_at: string; live: boolean; revoked: boolean
}
export interface Report {
  kind: EventName; occurred_at: string; source?: string; reference?: string; evidence?: string
}
export interface Task { kind: EventName; segment: 'factory' | Segment; mine: boolean }
export interface FoodScope {
  manufacturer: string; material_scope: string; certificate: string; inspection_required: boolean; filing_required: boolean
}
export interface Food extends FoodScope {
  id: string; revision: number; approved: boolean; evidence: string; examiner: string; created_at: string
}
export interface Inspection { defective: number; received_on: string; evidence: string }
export interface Lot { id: string; code: string; quantity: number; remaining: number; physical_check: string }
export interface Address { destination_address?: string; recipient?: string; phone?: string }
export interface DeliveryPlan extends Address {
  id: string; shipping_ref: string; quantity: number; cartons: number; method: 'air' | 'sea'
  legs: Leg[]; reports: Report[]; actions: Task[]
  food?: FoodScope; china_address?: string; pickup_on?: string; instruction_ref?: string
  clearance_id?: string; revision?: number; dispatch_ready?: boolean; lot_id?: string; lot_code?: string
  accepted?: number; open?: (Inspection & { id: string })[]
  inspections?: (Inspection & { accepted: number; recheck: boolean })[]
  document?: { id: string; number: string; status: 'reserved' | 'accepted' | 'unknown' | 'rejected' | null } | null
  label_id?: string; evidence?: string
}
export interface OrderSummary { id: string; item_name: string; number?: string }
export interface Order extends OrderSummary {
  unit: Unit; quantity?: number; plans: DeliveryPlan[]
  labels?: { id: string; created_at: string }[]; production?: boolean
}
export interface StaffOrder extends Order {
  deal_id: string; deal_status: string; spec_revision: string; inspection_required?: boolean | null
  quantity: number; food: Food | null; lots: Lot[]; approved: number; reserved: number
  submission_id?: string; qc_version?: number; qc_current: boolean; ship_ready: boolean
  actors: Actor[]; destination?: Address; valid_labels: string[]
}
export interface Queue {
  actor: Audience; orders: OrderSummary[]; order: Order | null; next: string | null
}

export function isStaffOrder(order: Order): order is StaffOrder {
  return 'deal_id' in order && 'spec_revision' in order && 'lots' in order
}

export function inspectionTotals(plan: DeliveryPlan) {
  if (plan.accepted == null || !plan.open) return null
  const held = plan.open.reduce((sum, i) => sum + i.defective, 0)
  const remaining = plan.quantity - plan.accepted - held
  return { held, remaining, complete: remaining === 0 && held === 0 }
}

export function planAction(actor: Audience, plan: DeliveryPlan) {
  const factory = actor === 'factory'
  const mine = plan.actions.find(item => item.mine)
  const next = mine ?? plan.actions[0]
  if (next) {
    if (next.kind === 'factory_dispatched' && plan.dispatch_ready === false) {
      return factory ? '请等待 BAO 重新确认发货条件' : 'BAOが出荷条件を再確認'
    }
    if (factory) return mine ? '请记录实际发货' : `等待 ${eventNamesZh[next.kind]}`
    return mine ? `${eventNames[next.kind]}を記録` : `${segmentNames[next.segment]}が${eventNames[next.kind]}を確認`
  }
  if (!plan.reports.some(e => e.kind === 'carrier_delivered')) return factory ? '等待交接确认' : '引継ぎの確認待ち'
  const totals = inspectionTotals(plan)
  if (!totals) return factory ? '承运商已送达' : '配達済み'
  if (totals.held) return actor === 'client' ? '不良品の対応を確認' : '不良対応・顧客の再検収待ち'
  if (!totals.complete) return actor === 'client' ? '受け取った数量を確認' : '顧客が検収'
  if (plan.document) return actor === 'client' ? '納品書を確認' : '納品書の送付状況を確認'
  return actor === 'staff' ? '納品書を発行' : '全数検収済み'
}

export function priorityPlan(actor: Audience, plans: DeliveryPlan[]) {
  if(actor==='factory'){
    const ready=plans.find(p=>p.dispatch_ready&&p.actions.some(a=>a.mine&&a.kind==='factory_dispatched'))
    if(ready)return ready
  }
  return plans.find(p => p.actions.some(a => a.mine))
    ?? plans.find(p => (p.open?.length ?? 0) > 0 || (actor === 'staff' && p.legs.some(l => !l.live)))
    ?? plans.find(p => p.reports.some(e => e.kind === 'carrier_delivered') && (
      (actor === 'client' && !inspectionTotals(p)?.complete) || (actor === 'staff' && inspectionTotals(p)?.complete && !p.document)))
    ?? plans.find(p => p.actions.length > 0)
    ?? plans[0]
}

export type Tab = 'food' | 'lot' | 'release' | 'plans'
export function readiness(o: StaffOrder) {
  const allocated = o.lots.reduce((sum, l) => sum + l.quantity, 0)
  // An inbound warehouse reservation also consumes the approved balance.
  const available = Math.max(0, Math.min(o.quantity, o.approved) - o.reserved)
  const unallocated = Math.max(0, Math.min(o.quantity, o.approved) - allocated)
  const needs: string[] = []
  if (!o.food?.approved) needs.push('食品適合と届出要否の確認')
  if (!o.production || o.deal_status !== 'in_production') needs.push('製造開始の案件への反映')
  if (!o.qc_current) needs.push('最新の検品承認と写真・動画の照合')
  if (!o.ship_ready && o.qc_current) needs.push('工場の着金条件の確認')
  if (!o.lots.some(l => l.remaining > 0) || !available) needs.push('出荷できるロットの確保')
  if (!o.valid_labels.length) needs.push('梱包とは別のラベル貼付写真')
  if (!o.actors.length) needs.push('会社と紐づく配送担当者')
  let next: Tab = 'plans'
  if (o.plans.some(p => (p.open?.length || p.legs.some(l => !l.live)) && !inspectionTotals(p)?.complete)) next = 'plans'
  else if (!o.food?.approved && o.reserved < o.quantity) next = 'food'
  else if (unallocated && available) next = 'lot'
  else if (!needs.length) next = 'release'
  else if (!o.plans.length) next = o.qc_current ? 'release' : 'lot'
  return { allocated, available, unallocated, needs, next }
}

export function displayUnit(unit: Unit, chinese: boolean) {
  return chinese ? ({ 個:'件', 巻:'卷', m:'m', kg:'kg' })[unit] : unit
}

export function parseCount(raw: string, allowZero = false) {
  const value = Number(raw)
  if (!/^(0|[1-9][0-9]{0,9})$/.test(raw) || value > 2147483647 || (!allowZero && value === 0)) {
    throw new Error('数量は単位を変えず、整数で入力してください。')
  }
  return value
}

export function legAssignment(data: FormData, actors: Actor[], key = '') {
  const actor = actors.find(a => a.id === data.get(key + 'actor'))
  const due = String(data.get(key + 'due') ?? '')
  const expiry = String(data.get(key + 'expires') ?? '')
  if (!actor || !/^\d{4}-\d{2}-\d{2}$/.test(due) || !/^\d{4}-\d{2}-\d{2}$/.test(expiry) || due > expiry) {
    throw new Error('区間ごとの担当者・期限・閲覧期限を確認してください。')
  }
  return { actor_id: actor.id, partner_id: actor.partner_id, due_on: due, expires_at: expiry + 'T23:59:59+09:00' }
}
