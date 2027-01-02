import { createClient } from '@/lib/supabase/server'
import { getShipmentWorkflow } from '@/lib/actions/shipment-workflow'
import { shippingOrders, validPlanLink, type ShippingAudience, type ShippingOrder } from './queue'
import type { ShipmentContext } from './types'

type Detail = { kind:'typed'; order:ShippingOrder; planId?:string }
  | { kind:'legacy'; context:ShipmentContext; planId?:string }

export async function shippingDetail(actor:ShippingAudience, orderId:string, planId?:string|string[]):Promise<Detail|null> {
  if (!orderId || (planId!==undefined && (typeof planId!=='string' || !planId))) return null
  const db=await createClient()
  const {data,error}=await db.rpc('phase1_shipping_queue',{p_actor:actor,p_order_id:orderId})
  const scoped=error ? null : shippingOrders(actor,data)
  if (!scoped) return null
  if (scoped.length) {
    const order=scoped[0]
    if (scoped.length!==1 || order.id!==orderId || !validPlanLink(planId,order.plans)) return null
    return {kind:'typed',order,planId}
  }
  const context=await getShipmentWorkflow(orderId)
  if (context?.actor!==actor || context.order.id!==orderId || !Array.isArray(context.plans)
    || context.plans.some(p=>p.snapshot?.phase1===true) || !validPlanLink(planId,context.plans)) return null
  return {kind:'legacy',context,planId}
}
