import { getShipmentWorkflow } from '@/lib/actions/shipment-workflow'
import { ShipmentPanel } from '@/components/shipping/shipment-panel'
import { FactoryText, RetryFactoryRead } from '@/components/external/factory-language'

export default async function Page({ params }: {params: Promise<{id: string}>}) {
  const { id } = await params
  const context = await getShipmentWorkflow(id)
  if (context?.actor !== 'factory') {
    return <p role="alert"><FactoryText
      ja="この配送を確認できません。自社・担当のアカウントと発送計画を営業へ確認してください。"
      zh="无法查看发货信息。请联系 BAO 确认本厂账号和发货计划。"
    /> <RetryFactoryRead/></p>
  }
  return <ShipmentPanel key={id} context={context}/>
}
