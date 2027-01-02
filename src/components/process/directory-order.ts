export interface DirectoryClient {
  id: string; name: string; shortName: string | null; industry: string | null
  contacts: string[]; brands: string[]; dealCount: number; activeCount: number; lastDealAt: string | null
}
export type Sort = 'recent' | 'name' | 'count'

// 比較規則だけを共有し、取引先データは画面ごとのままにする。
const compareName = new Intl.Collator('ja').compare

export function orderClients(clients: readonly DirectoryClient[], sort: Sort) {
  return clients.slice().sort((a, b) => {
    if (sort === 'count') return b.dealCount - a.dealCount || compareName(a.name, b.name)
    if (sort === 'recent') {
      const date = (b.lastDealAt || '').localeCompare(a.lastDealAt || '')
      if (date) return date
    }
    return compareName(a.name, b.name)
  })
}

export function searchClients(ordered: DirectoryClient[], query: string) {
  const q = query.trim().toLocaleLowerCase()
  if (!q) return ordered
  const matches = (v: string | null) => v?.toLocaleLowerCase().includes(q)
  return ordered.filter(c => matches(c.name) || matches(c.shortName) || matches(c.industry)
    || c.brands.some(matches) || c.contacts.some(matches))
}
