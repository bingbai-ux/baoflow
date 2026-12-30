import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { PortalShell } from '@/components/external/portal-shell'
import { LogisticsPortal } from '@/components/portal/logistics-portal'
import { listInventory, listOutboundHistory } from '@/lib/actions/inventory'
import { listInboundShipments } from '@/lib/actions/inbound'
import { listShipmentRequests } from '@/lib/actions/shipment-requests'
import { readWarehouseDirectory } from '@/lib/warehouse/access'

export default async function LogisticsHome() {
  const db = await createClient()
  const { data:{user} } = await db.auth.getUser()
  if (!user) redirect('/logistics/login')
  const [profile,access] = await Promise.all([
    db.from('profiles').select('display_name, email').eq('id',user.id).single(),
    db.rpc('phase1_warehouse_directory'),
  ])
  const directory = readWarehouseDirectory(access.data)
  if (access.error || profile.error || !directory) throw new Error('担当する物流業務を確認できませんでした')
  if (directory.kind==='shipping') redirect('/logistics/shipments')
  const shell = {title:'物流パートナー',wide:true,loginPath:'/logistics/login',
    userLabel:profile.data?.display_name || profile.data?.email || null}
  if (!directory.clients.length) return <PortalShell {...shell}>
    <section className="space-y-3">
      <h1 className="text-xl font-bold">{directory.kind==='warehouse'?'担当する顧客が未設定です':'物流の担当先を確認してください'}</h1>
      <p>入出庫を行う場合は、BAOの管理者に担当する顧客と有効期限の確認を依頼してください。</p>
      <Link className="inline-block py-3 underline" href="/logistics/shipments">担当便の配送・検査を開く</Link>
    </section>
  </PortalShell>

  // RLS gates each inventory read again. A changed roster during the
  // concurrent reads must not result in an incorrectly labelled customer.
  const [inv,inb,reqs,out] = await Promise.all([
    listInventory(),listInboundShipments(),listShipmentRequests(),listOutboundHistory(),
  ])
  const clients = new Map(directory.clients.map(c=>[c.id,c]))
  if ([inv.error,inb.error,reqs.error,out.error].some(Boolean)||
    [...inv.items,...inb.shipments,...reqs.requests].some(row=>!row.client_id||!clients.has(row.client_id))||
    out.txs.some(tx=>!tx.item?.client_id||!clients.has(tx.item.client_id))) {
    throw new Error('担当範囲と入出庫の情報を確認できませんでした')
  }
  return <PortalShell {...shell}>
    <LogisticsPortal
      shipments={inb.shipments.map(row=>({...row,client:clients.get(row.client_id!)!}))}
      requests={reqs.requests.map(row=>({...row,client:clients.get(row.client_id)!}))}
      items={inv.items.map(row=>({...row,client:clients.get(row.client_id!)!}))}
      clients={directory.clients}
      outbound={out.txs}
    />
  </PortalShell>
}
