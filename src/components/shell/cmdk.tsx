'use client'
import { canLeaveWork } from './staff-content'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Factory, Layers, Plus, Search, Settings, Users } from 'lucide-react'
import { useUi } from '@/components/ui/ui-store'
import { WorkDialog } from '@/components/ui/work-dialog'
import { searchAll } from '@/lib/actions/search'
import type { SearchHit } from '@/lib/actions/search-types'

const shortcuts = [
  { title: '新規案件を作成', href: '/deals/new', icon: Plus, sub: '取引先を選ぶ' },
  { title: '商品マスター', href: '/settings/product-master', icon: Settings, sub: '選択肢・カタログ取込' },
]
const icons = { deal: Layers, client: Users, factory: Factory }

export function CmdK() {
  const { cmdkOpen, closeCmdk } = useUi()
  if (!cmdkOpen) return null
  return <WorkDialog title="検索" close={closeCmdk}><SearchPanel/></WorkDialog>
}

function SearchPanel() {
  const router = useRouter()
  const {closeCmdk} = useUi()
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [state, setState] = useState<'pending'|'ready'|'error'>('pending')
  const [idx, setIdx] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const id = requestAnimationFrame(() => input.current?.focus())
    return () => cancelAnimationFrame(id)
  }, [])
  useEffect(() => {
    let alive = true
    const timer = setTimeout(async () => {
      try {
        const rows = await searchAll(query)
        if (alive) { setHits(rows); setState('ready') }
      } catch { if (alive) setState('error') }
    }, 180)
    return () => { clearTimeout(timer); alive=false }
  }, [query])
  useEffect(() => {
    list.current?.children[idx]?.scrollIntoView({block:'nearest'})
  }, [idx])
  const results = [
    ...(!query.trim() ? shortcuts : []),
    ...hits.map(hit => ({...hit, icon:icons[hit.kind], sub: [hit.badge,hit.sub].filter(Boolean).join('　')})),
  ]
  function open(index:number) {
    if (!results[index] || !canLeaveWork()) return
    closeCmdk()
    router.push(results[index].href)
  }
  return <div className="work-search">
    <label><Search size={16}/><input type="search" ref={input} value={query} maxLength={100}
      aria-label="案件・取引先・工場から探す" placeholder="案件名・番号・取引先・工場名"
      onChange={e => {setQuery(e.target.value);setHits([]);setIdx(0);setState('pending')}}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || !results.length) return
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault()
          setIdx(i => (i + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length)
        }
        if (e.key === 'Enter') {e.preventDefault();open(idx)}
      }}/></label>
    <div ref={list}>
      {results.map(({title,sub,href,icon:Icon},i) => <button key={href} type="button" data-focus={i === idx}
        onClick={() => open(i)} onMouseMove={() => setIdx(i)}>
        <Icon size={17}/><span>{title}<small>{sub}</small></span>
      </button>)}
    </div>
    {state === 'pending' && <p role="status">検索中…</p>}
    {state === 'error' && <p role="alert">検索できませんでした。条件を確認して再度お試しください。</p>}
    {state === 'ready' && !results.length && <p role="status">一致する項目がありません</p>}
  </div>
}
