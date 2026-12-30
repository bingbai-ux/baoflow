import { shippingDetail } from '@/lib/shipping/detail'
import { ShipmentPanel } from '@/components/shipping/shipment-panel'
import { FulfillmentPortal } from '@/components/fulfillment/panel'
import { FactoryText, RetryFactoryRead } from '@/components/external/factory-language'

export default async function Page({params,searchParams}:{
  params:Promise<{id:string}>
  searchParams:Promise<{plan?:string|string[]}>
}){
  const [{id},{plan}]=await Promise.all([params,searchParams])
  const detail=await shippingDetail('factory',id,plan)
  if (!detail) {
    return <p role="alert"><FactoryText
      ja="この配送を確認できません。自社・担当のアカウントと発送計画を営業へ確認してください。"
      zh="无法查看发货信息。请联系 BAO 确认本厂账号和发货计划。"
    /> <RetryFactoryRead/></p>
  }
  return detail.kind==='typed' ? <FulfillmentPortal audience="factory" orderId={id} planId={detail.planId}/>
    : <ShipmentPanel key={detail.planId || id} context={detail.context} selectedPlan={detail.planId}/>
}
