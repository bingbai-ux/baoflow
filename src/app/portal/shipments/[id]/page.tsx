import Link from 'next/link'
import { shippingDetail } from '@/lib/shipping/detail'
import { ShipmentPanel } from '@/components/shipping/shipment-panel'
import { FulfillmentPortal } from '@/components/fulfillment/panel'
import { ProofPanel } from '@/components/process/artwork-panel'
import { PortalShell } from '@/components/external/portal-shell'

export default async function Page({params,searchParams}:{
  params:Promise<{id:string}>
  searchParams:Promise<{plan?:string|string[]}>
}){
  const [{id},{plan}]=await Promise.all([params,searchParams])
  const detail=await shippingDetail('client',id,plan)
  const prepared=detail?.kind==='typed' && detail.order.plans.length>0
  return <PortalShell title="配送・受領確認" loginPath="/portal/login" userLabel={null}>
    <div className="transport-title"><Link href="/portal/shipments" className="min-h-11 inline-flex items-center underline">一覧へ戻る</Link>
      <h1 className="text-[18px] font-extrabold">{detail?.kind==='typed' && !prepared ? '入稿・校正' : '配送・受領確認'}</h1>
    </div>
    {!detail ? <p role="alert">この配送を確認できません。一覧から自社・担当の便を選び直してください。</p>
      : detail.kind==='legacy' ? <ShipmentPanel key={detail.planId || id} context={detail.context} selectedPlan={detail.planId}/>
      : prepared ? <>
        <FulfillmentPortal audience="client" orderId={id} planId={detail.planId}/>
        <details><summary className="min-h-11 cursor-pointer py-3 font-bold">校正版と回答履歴</summary>
          <ProofPanel orderId={id} audience="client"/>
        </details>
      </> : <>
        {!detail.order.proof && <p className="hub-note">現在製造中です。発送計画が確定すると、ここで配送状況を確認できます。</p>}
        <ProofPanel orderId={id} audience="client"/>
      </>}
  </PortalShell>
}
