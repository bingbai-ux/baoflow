'use client'

import { useState, type ReactNode } from 'react'
import { SearchField, matchesSearch } from './search-field'

export function SearchableCollection({ label, rows, empty, categories = [], pageSize, locale, hideSingle = false }: {
  label: string
  hideSingle?: boolean
  locale?: 'ja' | 'zh-CN'
  pageSize?: number
  rows: { id: string; text: string; category?: string; content: ReactNode }[]
  empty: ReactNode
  categories?: { value: string; label: string }[]
}) {
  const [query, setQuery] = useState(''), [category, setCategory] = useState('')
  const [limit,setLimit] = useState(pageSize)
  const visible = rows.filter(row => (!category || row.category === category) && matchesSearch(query, [row.text]))
  const zh = locale === 'zh-CN'
  return <section aria-label={label} lang={locale}>
    {(rows.length>1||rows.length===1&&(!hideSingle||!!query||!!category)) && <>
      <SearchField locale={locale} label={label} value={query} onChange={q=>{setQuery(q);setLimit(pageSize)}} count={visible.length} />
      {categories.length > 0 && <label className="inline-flex items-center gap-2 mb-3 text-[12px]">{zh ? '状态' : '種別'}
        <select value={category} onChange={e => {setCategory(e.target.value);setLimit(pageSize)}} className="min-h-[44px] rounded-input border border-[#E2E1DA] bg-[#EFEFEA] px-3">
          <option value="">{zh ? '全部' : 'すべて'}</option>{categories.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </label>}
    </>}
    {rows.length === 0 ? empty : visible.length === 0 ? <div className="rounded-card border border-[#E2E1DA] bg-white p-5 text-[13px]">
      {zh ? '没有匹配的结果。' : '一致する項目がありません。'}<button type="button" className="underline min-h-[44px] ml-2" onClick={() => { setQuery(''); setCategory(''); setLimit(pageSize) }}>{zh ? '清除筛选' : '絞り込みを解除'}</button>
    </div> : <div className="space-y-2">{visible.slice(0,limit).map(row => <div key={row.id}>{row.content}</div>)}</div>}
    {pageSize != null && limit != null && limit < visible.length &&
      <button type="button" className="min-h-11 w-full text-[13px] underline" onClick={() => setLimit(limit+pageSize)}>
        {zh ? `查看更多（剩余 ${visible.length-limit} 条）` : `次の${Math.min(pageSize,visible.length-limit)}件を表示（残り${visible.length-limit}件）`}
      </button>}
  </section>
}
