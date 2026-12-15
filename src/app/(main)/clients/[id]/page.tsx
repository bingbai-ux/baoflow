import { ClientProfile } from '@/components/process/client-profile'

export default async function ClientPage({ params }: { params: Promise<{ id: string }> }) {
  return <ClientProfile id={(await params).id} />
}
