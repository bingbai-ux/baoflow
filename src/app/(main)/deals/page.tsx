import { presentWorkspace } from '@/components/shell/present-workspace'
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { CaseList } from '@/components/deals/case-list'
import { loadCaseWorkspace } from '@/lib/process/cases'
import { todayInJapan } from '@/lib/process/stages'
import GridView from './grid-view'

type Props = { searchParams: Promise<{ view?: string; status?: string; q?: string; selected?: string; client?: string }> }

export default function DealsPage(props: Props) {
  return presentWorkspace(deals(props))
}

async function deals({ searchParams }: Props) {
  const params = await searchParams
  if (params.view === 'grid') return <GridView searchParams={Promise.resolve(params)} />
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  return <CaseList {...await loadCaseWorkspace(supabase)} selfId={user.id} today={todayInJapan()} />
}
