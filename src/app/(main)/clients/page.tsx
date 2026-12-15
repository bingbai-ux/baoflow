import { readPages } from '@/lib/supabase/read-pages'
import { loadClientActivity } from '@/lib/process/cases'
import { createClient } from '@/lib/supabase/server'
import { redirect } from 'next/navigation'
import { ClientDirectory, type DirectoryClient } from '@/components/process/client-directory'

// 再設計 工程1: 取引先マスター（一覧）。

export default async function ClientsPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')
  const [clients, contacts, brands, activity] = await Promise.all([
    readPages((from, to) => supabase.from('clients')
      .select('id,company_name,short_name,industry,address', {count:'exact'}).order('company_name').order('id').range(from,to)),
    readPages((from, to) => supabase.from('client_contacts')
      .select('id,client_id,name', {count:'exact'}).order('is_primary',{ascending:false}).order('created_at').order('id').range(from,to)),
    readPages((from, to) => supabase.from('brands')
      .select('id,client_id,name', {count:'exact'}).order('name').order('id').range(from,to)),
    loadClientActivity(supabase),
  ])
  if (clients.error || contacts.error || brands.error) throw new Error('取引先・担当者・ブランドを取得できませんでした')
  function byClient(rows: {client_id: string; name: string}[]) {
    const groups = new Map<string,string[]>()
    for (const row of rows) {
      const list = groups.get(row.client_id) || []
      list.push(row.name)
      groups.set(row.client_id,list)
    }
    return groups
  }
  const contactsById = byClient(contacts.rows)
  const brandsById = byClient(brands.rows)
  const rows: DirectoryClient[] = clients.rows.map(c => ({
    id: c.id, name: c.company_name, shortName: c.short_name, industry: c.industry, address: c.address,
    contacts: contactsById.get(c.id) || [],
    brands: brandsById.get(c.id) || [],
    ...(activity.get(c.id) ?? {dealCount:0,activeCount:0,lastDealAt:null}),
  }))
  return <ClientDirectory clients={rows} />
}
