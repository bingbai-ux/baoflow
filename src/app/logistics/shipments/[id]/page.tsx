import Link from 'next/link'
import {isDeliveryOnly} from '@/lib/warehouse/navigation'
import { shippingDetail } from '@/lib/shipping/detail'
import { FulfillmentPortal } from '@/components/fulfillment/panel'
import {ShipmentPanel} from '@/components/shipping/shipment-panel'
import {PortalShell} from '@/components/external/portal-shell'

export default async function Page({params,searchParams}:{
  params:Promise<{id:string}>
  searchParams:Promise<{plan?:string|string[]}>
}){
  const [{id},{plan}]=await Promise.all([params,searchParams])
  const [detail,deliveryOnly]=await Promise.all([shippingDetail('logistics',id,plan),isDeliveryOnly()])
  return <PortalShell deliveryOnly={deliveryOnly} title="輸送・食品検査" loginPath="/logistics/login" userLabel={null}>
    <div className="transport-title"><Link href="/logistics/shipments" className="min-h-11 inline-flex items-center underline">一覧へ戻る</Link>
    <h1 className="text-[18px] font-extrabold">輸送・食品検査</h1></div>
    {!detail ? <p role="alert">この配送を確認できません。一覧から自社・担当の便を選び直してください。</p>
      : detail.kind==='legacy' ? <ShipmentPanel key={detail.planId || id} context={detail.context} selectedPlan={detail.planId}/>
      : <FulfillmentPortal audience="logistics" orderId={id} planId={detail.planId}/>}
  </PortalShell>
}
