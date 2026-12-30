import { eventNames, type EventName, type Unit } from '../fulfillment/model'
import { isShipmentUnit } from './types'
import type { Partner, partnerRows } from './partner-work'

const proofLabel = {
  upload: '校正版を登録', returned: '差し戻し内容を確認', review: '校正版を確認',
  factory: '工場の校正確認待ち', approved: '校正済み・製造開始待ち',
}
export type ShippingAudience = Partner | 'factory'
interface QueuePlan {
  id: string; shipping_ref: string; quantity: number; updated: string; delivered: boolean
  history: string[]; next: EventName | null; accepted: number | null; held: number | null; document: boolean | null
}
export interface ShippingOrder {
  id: string; case_id?: string; actor: ShippingAudience; item_name: string; unit: Unit; quantity: number | null
  proof: keyof typeof proofLabel | null; plans: QueuePlan[]
}
type LegacyRow = NonNullable<ReturnType<typeof partnerRows>>[number]
export type ShippingRow = LegacyRow & { unit: Unit; planId: string | null }

const hasText = (v:unknown): v is string => typeof v==='string' && v.trim().length>0
const count = (v:unknown): v is number => Number.isSafeInteger(v) && Number(v)>=0
const validPlan = (p:QueuePlan,actor:ShippingAudience) => !!p && hasText(p.id) && hasText(p.shipping_ref)
  && count(p.quantity) && p.quantity>0 && hasText(p.updated) && typeof p.delivered==='boolean'
  && Array.isArray(p.history) && p.history.every(hasText)
  && (p.next===null || (actor==='logistics' && Object.hasOwn(eventNames,p.next)))
  && (actor!=='client' || (count(p.accepted) && count(p.held) && p.accepted+p.held<=p.quantity && typeof p.document==='boolean'))

// Empty means no typed rows. Invalid or incomplete data is never treated as legacy.
export function shippingOrders(actor:ShippingAudience, data:unknown): ShippingOrder[] | null {
  if (!Array.isArray(data)) return null
  const seen = new Set<string>()
  const unique = (id:string) => hasText(id) && !seen.has(id) && !!seen.add(id)
  for (const row of data as ShippingOrder[]) {
    if (!row || row.actor!==actor || !unique(row.id) || !hasText(row.item_name) || !isShipmentUnit(row.unit)
      || (actor==='client' && (!count(row.quantity) || row.quantity===0))
      || (row.proof!==null && (actor!=='client' || !Object.hasOwn(proofLabel,row.proof)))
      || !Array.isArray(row.plans) || (actor==='logistics' && row.plans.length===0)
      || row.plans.some(p=>!validPlan(p,actor) || !unique(p.id))) return null
  }
  return data
}

export function validPlanLink(plan:unknown, plans:{id:string}[]) {
  return plan===undefined || (hasText(plan) && plans.some(p=>p.id===plan))
}

function nextTask(actor:Partner,p:QueuePlan,unit:Unit) {
  if (actor==='logistics') {
    if (p.next) return {priority:0,label:eventNames[p.next]+'を記録'}
    return p.delivered ? {priority:2,label:'配達済み'} : {priority:1,label:'他区間の確認待ち'}
  }
  if (!p.delivered) return {priority:1,label:p.history.length ? '配送中' : '配達待ち'}
  if (p.held) return {priority:0,label:'不良品の対応を確認'}
  const remaining=p.quantity-p.accepted!
  if (remaining>0) return {priority:0,label:`検収する　残り ${remaining.toLocaleString('ja-JP')}${unit}`}
  return {priority:2,label:p.document ? '納品書を確認' : '全数検収済み'}
}

export function shippingRows(actor:Partner, orders:ShippingOrder[]):ShippingRow[] {
  const rows:ShippingRow[]=[]
  for (const o of orders) {
    if (o.actor!==actor) throw new Error('配送一覧の担当を確認してください。')
    const base={orderId:o.id,name:o.item_name,unit:o.unit,batch:''}
    if (actor==='client' && !o.plans.length) {
      const pending=o.proof==='upload' || o.proof==='returned' || o.proof==='review'
      rows.push({...base,id:'proof-'+o.id,planId:null,number:'発注分',quantity:o.quantity!,updated:'',
        tracking:undefined,history:[],priority:pending ? 0 : 1,label:o.proof ? proofLabel[o.proof] : '製造中・発送計画待ち'})
    }
    for (const p of o.plans) {
      rows.push({...base,...nextTask(actor,p,o.unit),id:p.id,planId:p.id,quantity:p.quantity,
        updated:p.updated,number:p.shipping_ref,tracking:p.history.at(-1),history:p.history})
    }
  }
  return rows
}
