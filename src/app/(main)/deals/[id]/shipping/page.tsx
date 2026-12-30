import Link from 'next/link'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireSalesAccess } from '@/lib/actions/deal-access'
import { listFactoryOrders } from '@/lib/actions/factory-orders'
import { getShipmentWorkflow } from '@/lib/actions/shipment-workflow'
import { validPlanLink } from '@/lib/shipping/queue'
import { FulfillmentPanel } from '@/components/fulfillment/panel'
import { ShipmentPanel } from '@/components/shipping/shipment-panel'

export default async function Page({params,searchParams}:{
  params:Promise<{id:string}>
  searchParams:Promise<{order?:string|string[];plan?:string|string[]}>
}){
  const [{id},{order,plan},db]=await Promise.all([params,searchParams,createClient()])
  if (await requireSalesAccess(db)) notFound()
  const {orders,error}=await listFactoryOrders(id)
  const selected=order===undefined ? orders.find(o=>o.status==='ordered') ?? orders[0] : orders.find(o=>o.id===order)
  const invalidPlan=plan!==undefined && (typeof plan!=='string' || !plan || !order)
  const typed=!!selected?.snapshot && 'spec_revision' in selected.snapshot
  const legacy=!error && selected && !invalidPlan && !typed ? await getShipmentWorkflow(selected.id) : null

  return <>
    <Link className="inline-flex min-h-11 items-center underline" href={`/deals/${id}`}>案件へ戻る</Link>
    <h1 className="text-[21px] font-extrabold my-3">発送・物流・顧客受領</h1>
    <nav className="flex flex-wrap gap-2 mb-4" aria-label="発注を選択">
      {orders.map(o=><Link key={o.id} className="min-h-11 inline-flex items-center rounded-full border border-[#E2E1DA] px-3 aria-[current=page]:bg-[#351E28] aria-[current=page]:text-white"
        aria-current={o.id===selected?.id?'page':undefined} href={`/deals/${id}/shipping?order=${o.id}`}>
        {o.order_no}{o.snapshot?.item_name && '・'+o.snapshot.item_name}{o.status==='cancelled' && '（取消済み）'}
      </Link>)}
    </nav>
    {error ? <p role="alert">発注を取得できません。再読込してください。</p>
      : order!==undefined && !selected ? <p role="alert">指定の発注はこの案件に属していません。</p>
      : invalidPlan ? <p role="alert">発注と便を一つずつ指定してください。</p>
      : !selected ? <p>正式発注がありません。採用見積から発注し、製造・QCを確認してください。</p>
      : typed ? selected.status==='ordered'
        ? <FulfillmentPanel dealId={id} orderId={selected.id} planId={plan}/>
        : <p role="alert">取消済みの発注です。出荷対象の発注を選んでください。</p>
      : legacy?.actor==='staff' && legacy.order.id===selected.id && legacy.order.deal_id===id
        && !legacy.plans.some(p=>p.snapshot?.phase1===true) && validPlanLink(plan,legacy.plans)
        ? <ShipmentPanel key={plan || selected.id} context={legacy} selectedPlan={plan}/>
        : <p role="alert">配送履歴を確認できません。発注と便を選び直してください。</p>}
  </>
}
