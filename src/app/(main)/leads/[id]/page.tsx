import { notFound, redirect } from 'next/navigation'
import { LeadDetail } from '@/components/leads/lead-detail'
import { dateInJapan, uuid } from '@/lib/leads/lead'
import { readLeadDetail, staffForLeads } from '@/lib/leads/repository'

export default async function LeadPage({ params }: { params: Promise<{ id: string }> }) {
  const staff = await staffForLeads()
  if (!staff) redirect('/')
  const { id } = await params
  if (!uuid.test(id)) notFound()
  const detail = await readLeadDetail(staff.db, id)
  if (!detail) notFound()
  return <LeadDetail key={detail.lead.id+'-'+detail.lead.version} {...detail} actor={staff.actor} today={dateInJapan()} />
}
