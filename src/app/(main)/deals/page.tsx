import {pageActor} from '@/lib/supabase/page-actor'
import { presentWorkspace } from '@/components/shell/present-workspace'
import { createClient } from '@/lib/supabase/server'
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
  const user=await pageActor(supabase,'staff')
  return <CaseList {...await loadCaseWorkspace(supabase)} selfId={user.id} today={todayInJapan()} />
}
