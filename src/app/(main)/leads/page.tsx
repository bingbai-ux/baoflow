import { redirect } from 'next/navigation'
import { LeadQueue } from '@/components/leads/lead-queue'
import { dateInJapan, initialFilters } from '@/lib/leads/lead'
import { readLeadList, readOwners, staffForLeads } from '@/lib/leads/repository'

export default async function LeadsPage() {
  const staff = await staffForLeads()
  if (!staff) redirect('/')
  const [initial, owners] = await Promise.all([readLeadList(staff.db, staff.actor, initialFilters), readOwners(staff.db)])
  if (owners.error) throw Error('担当者を読み込めませんでした')
  return <LeadQueue actor={staff.actor} initial={initial} owners={owners.rows} today={dateInJapan()} />
}
