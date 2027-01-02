import { isDeliveryOnly } from '@/lib/warehouse/navigation'
import { PartnerShipments } from '@/components/shipping/partner-shipments'

export default async function Page() {
  return <PartnerShipments actor="logistics" deliveryOnly={await isDeliveryOnly()} />
}
