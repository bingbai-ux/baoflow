import Link from 'next/link'
import {getShipmentWorkflow} from '@/lib/actions/shipment-workflow'
import {ShipmentPanel} from '@/components/shipping/shipment-panel'
import {PortalShell} from '@/components/external/portal-shell'
export default async function Page({params}:{params:Promise<{id:string}>}){const {id}=await params,c=await getShipmentWorkflow(id);return <PortalShell title="工場発送" loginPath="/factory/login" userLabel={null}><Link href="/factory?view=orders" className="min-h-11 inline-flex items-center underline">返回订单列表</Link><h1 className="text-[21px] font-extrabold my-3">工場発送</h1>{c?.actor==='factory'?<ShipmentPanel context={c}/>:<p role="alert">この配送を確認できません。自社・担当のアカウントと発送計画を営業へ確認してください。</p>}</PortalShell>}
