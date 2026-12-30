import { milestoneNames, nextMilestone, type ShipmentContext, type ShipmentPlan } from './types'

export type Partner = 'client' | 'logistics'

// 配送業者の配達記録だけでは顧客の受領にならない。分納時は便ごとの残数を使う。
export function partnerWork(actor:Partner, plan:ShipmentPlan, ready:boolean) {
  const next = nextMilestone(plan)
  const remaining = plan.quantity - plan.received_quantity
  if (actor === 'client') {
    if (next) return { priority:1, label:plan.events.length ? '配送中' : '発送待ち' }
    if (remaining > 0) return { priority:0, label:`受領を確認　残り ${remaining.toLocaleString('ja-JP')}個` }
    return { priority:2, label:plan.document ? '納品書を確認' : '受領済み' }
  }
  if (!next) return { priority:2, label:'配達済み' }
  if (next === 'factory_dispatched') return { priority:1, label:'工場の発送待ち' }
  if (!ready) return { priority:1, label:'運営の確認待ち' }
  return { priority:0, label:milestoneNames[next] + 'を記録' }
}

// 配送先・電話番号・伝票本文は一覧へ渡さない。追跡番号が変わった場合も前の番号で検索可能。
export function partnerRows(actor:Partner, orderId:string, context:ShipmentContext | null) {
  if (context?.actor !== actor || context.order.id !== orderId || !context.plans?.length) return null
  // Never let a typed plan fall back to legacy quantities, stages or links.
  if (context.plans.some(p => p.snapshot?.phase1 === true)) return context.plans.every(p => p.snapshot?.phase1 === true) ? [] : null
  return context.plans.map((p,i) => {
    const { order } = context
    const last = p.events.at(-1)
    return {
      ...partnerWork(actor,p,context.ship_ready), id:p.id, orderId,
      name:order.item_name, number:order.number, quantity:p.quantity,
      batch:context.plans.length > 1 ? `第${i+1}便` : '',
      tracking:last?.tracking_number, history:p.events.map(e => e.tracking_number),
      updated:last?.occurred_at || p.created_at,
    }
  })
}
