import assert from 'node:assert/strict'
import {test} from 'node:test'
import {orderClients, searchClients, type Sort, type DirectoryClient} from '../src/components/process/directory-order'

test('directory search preserves ties, Japanese ordering, nulls and entries after the first page', () => {
  const rows: DirectoryClient[] = Array.from({length: 1201}, (_, i) => ({
    id: String(i), name: ['あ', 'ア', 'ｱ', 'A', 'a', '食品', '食品', '髙橋'][i % 8],
    shortName: i === 1190 ? 'Alias' : null, industry: i % 3 ? null : '雑貨',
    contacts: i === 1199 ? ['担当', '二人目'] : [], brands: i === 1200 ? ['Ocean'] : [],
    dealCount: i % 5, activeCount: 0, lastDealAt: i % 4 ? null : '2026-12-01',
  }))
  const original = structuredClone(rows)
  for (const sort of ['name','count','recent'] as Sort[]) {
    const ordered = orderClients(rows,sort)
    for (const query of ['', '  ','AliAS',' 食品 ','二人目','oCEAN','雑貨','髙','なし']) {
      const q = query.trim().toLocaleLowerCase()
      const expected = original.filter(c => !q || [c.name,c.shortName,c.industry,...c.brands,...c.contacts].some(v => v?.toLocaleLowerCase().includes(q)))
        .sort((a,b) => sort === 'name' ? a.name.localeCompare(b.name,'ja')
          : sort === 'count' ? b.dealCount-a.dealCount || a.name.localeCompare(b.name,'ja')
          : (b.lastDealAt || '').localeCompare(a.lastDealAt || '') || a.name.localeCompare(b.name,'ja'))
      assert.deepEqual(searchClients(ordered,query),expected)
    }
  }
  assert.deepEqual(rows, original)
})
