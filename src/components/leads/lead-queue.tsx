'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { fetchLeadList } from '@/lib/actions/leads'
import { initialFilters, nextLeadTask, pageSize, phases, sources, type LeadFilters, type Staff, type Summary } from '@/lib/leads/lead'
import { box, hint, primary, secondary } from './lead-fields'
import { LeadDialog } from './lead-dialog'

type Page = { rows: Summary[]; more: boolean }

export function LeadQueue({ actor, initial, owners, today }: {
  actor:string; initial: Page; owners: Staff[]; today:string
}) {
  const [creating, setCreating] = useState(false)
  const [filters,setFilters] = useState(initialFilters)
  const [loaded,setLoaded] = useState<{ filters:LeadFilters; data: Page|null }>()
  const dismiss = useCallback(()=>setCreating(false),[])
  const data = filters===initialFilters ? initial : loaded?.filters===filters ? loaded.data : undefined
  function update(patch: Partial<LeadFilters>) { setFilters(prev=>({...prev,offset:0,...patch})) }

  useEffect(()=>{
    if (filters===initialFilters) return
    let cancelled=false
    const timer=setTimeout(()=>{
      fetchLeadList(filters).then(data=>{if (!cancelled) setLoaded({filters,data})})
        .catch(()=>{if (!cancelled) setLoaded({filters,data:null})})
    },filters.search ? 180 : 0)
    return ()=>{cancelled=true;clearTimeout(timer)}
  },[filters])

  return <div className="mx-auto min-w-0 max-w-[1480px] space-y-4 p-4 sm:p-6">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div><h1 className="text-[21px] font-bold">リード</h1><p className={hint}>次の対応期限が近い順。相談名を開くと商談を進められます。</p></div>
      <button type="button" className={primary} onClick={()=>setCreating(true)}>リードを登録</button>
    </header>
    <div className="flex flex-wrap gap-2">
      <label className="min-w-0 basis-full sm:min-w-[240px] sm:max-w-md sm:flex-1">
        <span className="sr-only">リードを検索</span>
        <input type="search" className={box} value={filters.search} maxLength={120} placeholder="会社・ブランド・相談名・紹介元で検索"
          onChange={e=>update({search:e.target.value})} />
      </label>
      <label><span className="sr-only">進み具合</span>
        <select className={box} value={filters.phase} onChange={e=>update({phase:e.target.value as LeadFilters['phase']})}>
          <option value="active">失注を除く</option><option value="all">すべて</option>
          {Object.entries(phases).map(([key,name])=><option value={key} key={key}>{name}</option>)}
        </select>
      </label>
      <button type="button" className={secondary+(filters.mine?' bg-[#351E28]':'')} aria-pressed={filters.mine}
        onClick={()=>update({mine:!filters.mine})}>自分の担当</button>
    </div>
    {data===undefined ? <p role="status" className={hint}>リードを検索中…</p>
      : !data ? <p role="alert">検索に失敗しました。<button type="button" className={secondary} onClick={()=>update({offset:filters.offset})}>もう一度検索</button></p>
      : !data.rows.length ? <div className="rounded-card border border-[#E2E1DA] p-6 text-center">
        {filters.search || filters.mine || filters.phase!=='active' || filters.offset>0 ?
          <p>一致するリードがありません。<button type="button" className={secondary} onClick={()=>update(initialFilters)}>条件をリセット</button></p> :
          <p>対応中のリードはありません。新しい相談は「リードを登録」から始めてください。</p>}
      </div> : <>
        <div className="overflow-auto rounded-card border border-[#E2E1DA]" tabIndex={0} role="region" aria-label="リードの一覧表">
          <table className="w-full min-w-[830px] table-fixed text-left text-[13px]">
            <thead className="bg-[var(--row)] text-[12px] text-[var(--muted)]"><tr>
              <th scope="col" className="sticky left-0 w-40 bg-[var(--row)] p-3 md:w-56">会社・相談名</th>
              <th scope="col" className="w-52 p-3">次の対応・担当</th>
              <th scope="col" className="w-32 p-3">対応期限</th>
              <th scope="col" className="w-28 p-3">進み具合</th>
              <th scope="col" className="w-24 p-3">成約 / 案件</th>
              <th scope="col" className="w-40 p-3">流入元・紹介元</th>
            </tr></thead>
            <tbody>{data.rows.map(row=>{
              const urgent = row.due_on && row.due_on<today
              return <tr key={row.id} className="group border-t border-[#E2E1DA] bg-white hover:bg-[var(--row)]">
                <th className="sticky left-0 bg-white px-3 text-left group-hover:bg-[var(--row)]" scope="row">
                  <Link prefetch={false} href={`/leads/${row.id}`} className="block min-h-11 py-2 hover:underline">
                    <span className="block truncate text-[var(--accent)]">{row.title}</span>
                    <span className="block truncate text-xs font-normal text-[var(--muted)]">{row.company_name}{row.brand && ' / '+row.brand}</span>
                  </Link>
                </th>
                <td className="px-3 py-2"><span className="line-clamp-2 break-words">{nextLeadTask(row)}</span>
                  <span className={hint}>{row.owner_name||'担当名未登録'}</span></td>
                <td className="p-3">{row.due_on || (row.phase==='lost' ? '—' : '案件で確認')}
                  {urgent && <span className="block text-xs font-semibold text-[var(--red)]">期限超過</span>}
                  {row.due_on===today && <span className="block text-xs font-semibold text-[var(--accent)]">今日</span>}</td>
                <td className="p-3"><span className={'inline-block rounded-full px-2 py-1 text-xs '+(row.phase==='review'?'bg-[var(--alert)] text-[var(--amber)]':'bg-[var(--work-bg)]')}>{phases[row.phase]}</span></td>
                <td className="p-3">{row.won} / {row.case_count}件</td>
                <td className="truncate p-3">{sources[row.source]}{row.partner && <span className={'block truncate '+hint}>{row.partner}</span>}</td>
              </tr>
            })}</tbody>
          </table>
        </div>
        <div className="flex items-center justify-end gap-2">
          <span role="status" className={hint}>{filters.offset+1}〜{filters.offset+data.rows.length}件を表示</span>
          {(filters.offset>0 || data.more) && <>
            <button type="button" className={secondary} disabled={!filters.offset} onClick={()=>update({offset:filters.offset-pageSize})}>前へ</button>
            <button type="button" className={secondary} disabled={!data.more} onClick={()=>update({offset:filters.offset+pageSize})}>次へ</button>
          </>}
        </div>
      </>}
    {creating && <LeadDialog action="open" owners={owners} actor={actor} today={today} dismiss={dismiss} />}
  </div>
}
