import { PortalLogin } from '@/components/external/portal-login'

export const metadata = { title: 'BAO Connect ｜ 物流パートナーログイン' }

export default async function LogisticsLoginPage({searchParams}: {
  searchParams: Promise<{ task?: string; order?: string }>
}) {
  const {task,order} = await searchParams
  const id = order && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(order) ? order : null
  const delivery = '/logistics/shipments' + (id ? '/' + id : '')
  return (
    <PortalLogin
      title="物流パートナーログイン"
      subtitle="ログイン後に開く作業を選んでください"
      redirectTo={task === 'delivery' ? delivery : '/logistics'}
      deliveryPath={delivery}
    />
  )
}
