import Link from 'next/link'
import {getShipmentWorkflow} from '@/lib/actions/shipment-workflow'
import {ShipmentPanel} from '@/components/shipping/shipment-panel'
import {PortalShell} from '@/components/external/portal-shell'

export default async function Page({params,searchParams}:{
  params:Promise<{id:string}>
  searchParams:Promise<{plan?:string|string[]}>
}){
  const [{id},{plan}]=await Promise.all([params,searchParams])
  const c=await getShipmentWorkflow(id)
  return <PortalShell title="輸送・食品検査" loginPath="/logistics/login" userLabel={null}>
    <div className="transport-title"><Link href="/logistics/shipments" className="min-h-11 inline-flex items-center underline">一覧へ戻る</Link>
    <h1 className="text-[18px] font-extrabold">輸送・食品検査</h1></div>
    {c?.actor==='logistics' && c.order.id===id && (plan===undefined || (typeof plan==='string' && !!plan && c.plans.some(p=>p.id===plan)))
      ? <ShipmentPanel key={plan || id} context={c} selectedPlan={plan}/>
      : <p role="alert">この配送を確認できません。一覧から自社・担当の便を選び直してください。</p>}
  </PortalShell>
}
