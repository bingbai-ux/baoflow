'use client'

import Link from 'next/link'
import { useSearchParams, useRouter } from 'next/navigation'
import { Fragment, useEffect, useState, useTransition, type ReactNode } from 'react'
import { Truck, Warehouse, ArrowUpRight, CheckCheck, ChevronRight, CircleAlert, Clock3, Inbox, Layers, PanelRight, Plus, Search, UserRoundCheck } from 'lucide-react'
import { formatJPY, formatDate } from '@/lib/utils/format'
import { dateText, deliveryOutlook, needsScheduleReview, type DeliveryOutlook } from '@/lib/process/delivery'
import { PARTY } from '@/lib/process/work'
import { daysLeft, PROCESS_STAGES, stageLabel } from '@/lib/process/stages'
import type { CaseListRow } from '@/lib/process/cases'
import { WorkDialog } from '@/components/ui/work-dialog'
import { ArchiveDealModal } from './archive-deal-modal'

const scopes = [
  ['active','進行中',Inbox], ['todo','自分の要対応',UserRoundCheck], ['all','すべて',Layers], ['done','完了',CheckCheck],
  ['late','納期超過',CircleAlert], ['soon','7日以内の納期',Clock3], ['client','顧客待ち',Clock3], ['factory','工場待ち',Clock3],
  ['carrier','配送確認',Truck], ['warehouse','倉庫入庫',Warehouse], ['risk','日程要確認',CircleAlert],
] as const
type Scope = typeof scopes[number][0]
const shortNames = { active:'進行中',todo:'自分',late:'超過',soon:'7日以内',done:'完了',all:'すべて',client:'顧客待ち',factory:'工場待ち',carrier:'配送',warehouse:'倉庫',risk:'日程要確認' }
const sorts = [['priority','優先順位','納期リスク、自社対応、納期順'], ['due','納期順','納期が近い順'], ['stage','工程順','工程番号順'], ['updated','更新順','更新が新しい順']]
function money(r: CaseListRow) {
  if (r.invoice) return r.invoice.total == null ? '請求額不明' : formatJPY(r.invoice.total)
  return r.amount.label || formatJPY(r.amount.total)
}

export function CaseList({ rows, selfId, today, home = false, children }: {
  rows: CaseListRow[]; selfId: string; today: string; home?: boolean; children?: ReactNode
}) {
  const params = useSearchParams(), router = useRouter()
  const q = params.get('q') || '', client = params.get('client') || '', status = params.get('status') || ''
  const stage = Number(params.get('stage')) || 0
  const scope = scopes.find(s => s[0] === params.get('scope'))?.[0] ?? (status === 'delivered' ? 'done' : status ? 'all' : 'active')
  const sort = sorts.find(s => s[0] === params.get('sort'))?.[0] ?? (home ? 'priority' : 'due')
  const grouped = params.get('group') === 'client' || (!home && !params.has('group'))
  const path = home ? '/' : '/deals'
  const from = path + (params.size ? '?' + params.toString() : '')
  const [archiveTarget,setArchiveTarget] = useState<CaseListRow|null>(null)
  const [ready, setReady] = useState(false)
  const [changing, startChange] = useTransition()
  useEffect(() => { setReady(true) }, [])
  // 一覧のHTMLが先に見えたとき、検索や絞り込みが空振りしないようにする。
  const controlsBusy = !ready || changing
  const update = (values: Record<string, string>, mode: 'push' | 'replace' | 'afterArchive' = 'push') => {
    const p = new URLSearchParams(window.location.search)
    p.delete('selected')
    for (const [key, value] of Object.entries(values)) { if (value) p.set(key, value); else p.delete(key) }
    const link = path + (p.size ? '?' + p.toString() : '')
    // 保存後だけは、サーバー側で更新された行と件数を一緒に読み直す。
    // 概要を閉じる履歴変更と refresh が競合すると、移動済みの行が残る。
    if (mode === 'afterArchive') {
      startChange(() => router.replace(link, {scroll:false}))
      return
    }
    // 一覧の全行は取得済み。表示条件だけを同期し、初期表示と再取得の競合を避ける。
    if (link === window.location.pathname + window.location.search) return
    startChange(() => {
      if (mode === 'replace') window.history.replaceState(null, '', link)
      else window.history.pushState(null, '', link)
    })
  }
  function matches(r: CaseListRow & { arrival: DeliveryOutlook }, key: Scope) {
    if (key === 'all') return true
    if (key === 'done') return r.complete
    // 顧客への一部納品後も別便の倉庫入庫が残ることがある。
    if (key === 'warehouse') return r.inbound.pending > 0
    if (r.complete) return false
    switch(key) {
      case 'active': return true
      case 'risk': return needsScheduleReview(r.arrival)
      case 'todo': return r.sales_user_id === selfId && r.action.party === 'us'
      case 'late': return daysLeft(r.desired_delivery_date,today).tone === 'over'
      case 'soon': return daysLeft(r.desired_delivery_date,today).tone === 'soon'
      default: return r.action.party === key
    }
  }
  const clients = [...new Set(rows.map(r => r.client_name_text).filter((v): v is string => !!v))].sort((a, b) => a.localeCompare(b, 'ja'))
  const base = rows.filter(r => {
    if (status && r.simple_status !== status || stage && r.stage !== stage) return false
    if (client === '__none__' ? !!r.client_name_text : client && r.client_name_text !== client) return false
    return !q || [r.deal_name,r.deal_code,r.client_name_text,r.brand_text,r.owner].some(v => v?.toLocaleLowerCase().includes(q.toLocaleLowerCase()))
  }).map(r => ({ ...r, arrival:deliveryOutlook(r.delivery, r.desired_delivery_date, today) }))
  const filtered = base.filter(r => matches(r, scope)).sort((a,b) => {
    const due = (a.desired_delivery_date || '9999').localeCompare(b.desired_delivery_date || '9999')
    const updated = (b.last_activity_at || '').localeCompare(a.last_activity_at || '')
    if (sort === 'priority') {
      const priority = (r: typeof a) => r.complete ? 4 : needsScheduleReview(r.arrival) || daysLeft(r.desired_delivery_date,today).tone === 'over' ? 0 : r.action.party === 'us' && r.sales_user_id === selfId ? 1 : r.action.party === 'us' ? 2 : 3
      return priority(a) - priority(b) || due || updated
    }
    if (sort === 'stage') return a.stage - b.stage || due || updated
    if (sort === 'updated') return updated
    return due || updated
  })
  // Group by immutable customer ID, never by a possibly identical display name.
  // Preserve priority/due ordering within each group, and the first occurrence across groups.
  const groups = new Map<string, typeof filtered>()
  if (grouped) for (const row of filtered) {
    const key = row.client_id || '__unassigned__'
    const group = groups.get(key) || []
    group.push(row)
    groups.set(key, group)
  }
  const ordered = grouped ? [...groups.values()].flat() : filtered
  const preview = filtered.find(r => r.id === params.get('selected'))
  const remember = (id: string) => {
    try { sessionStorage.setItem('bao-case-return-v1', JSON.stringify({ path: from, top: document.getElementById('main-content')?.scrollTop || 0, id })) }
    catch { /* 一覧条件はURLにも保持 */ }
  }
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem('bao-case-return-v1') || 'null')
      if (saved?.path === from && Number.isFinite(saved.top)) {
        requestAnimationFrame(() => { const main = document.getElementById('main-content'); if (main) main.scrollTop = saved.top; document.getElementById('case-' + saved.id)?.focus({ preventScroll: true }) })
        sessionStorage.removeItem('bao-case-return-v1')
      }
    } catch { /* 古いスクロール位置のみ破棄 */ }
  }, [from])
  const href = (r: CaseListRow) => '/deals/' + r.id + '?step=' + r.action.step + '&from=' + encodeURIComponent(from)
  const arrival = preview?.arrival
  const reset = () => { update({ q:'',client:'',stage:'',status:'',scope:'' }) }
  const tabs = home ? ['active','todo','late','soon'] : ['active','todo','all','done']
  const views = scopes
    .filter(([key]) => tabs.includes(key) || key === scope || key === 'risk')
    .map(([key,label,Icon]) => ({ key, label, Icon, count:base.filter(r => matches(r,key)).length }))
    .filter(view => view.key !== 'risk' || scope === 'risk' || view.count > 0)
  const narrowed = !!(q || client || stage || status)
  const title = home ? '今日の仕事' : stage ? stageLabel(stage) : '案件'
  const total = filtered.reduce((sum,r) => sum + r.amount.total,0)
  const missing = filtered.filter(r => r.amount.missing).length
  const summary = filtered.filter(r => !!r.amount.count).length
  return <div className="cases" data-home={home}>
    <div className="case-title">
      <h1>{title}</h1>
      {home && <time dateTime={today}>{new Date(today + 'T00:00:00+09:00').toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo',month:'long',day:'numeric',weekday:'short'})}</time>}
      <Link className="work-primary" href="/deals/new"><Plus size={16}/><span>新規プロジェクトをつくる</span><span className="compact-new">新規案件</span></Link>
    </div>
    <p className="case-start">{scope === 'risk' ? '希望納期に間に合わない見込みか、以前の予定を過ぎた案件です。概要で日程の根拠を確認してください。'
      : home ? '担当と納期を確認し、「次の対応」から作業を始めます。' : '案件名で詳細を開けます。概要では、次の担当と到着日の根拠を確認できます。'}</p>
    <nav className="case-views"  aria-label="案件の絞り込み">
      {views.map(({key,label,Icon,count}) =>
        <button key={key} data-scope={key} type="button" disabled={controlsBusy} aria-label={label + ' ' + count + '件'} aria-pressed={scope === key} onClick={() => update({scope:key,status:''})}>
          <Icon size={home ? 19 : 15}/><span data-short={shortNames[key]}>{label}</span><small>{count}</small>
        </button>)}
    </nav>
    <form method="get" action={path} aria-busy={controlsBusy} className="case-tools" onSubmit={e => {
      e.preventDefault()
      update({q:String(new FormData(e.currentTarget).get('q') || '').trim()})
    }}>
      {params.has('scope') && <input type="hidden" name="scope" value={scope}/>}
      {status && <input type="hidden" name="status" value={status}/>}
      <div><Search size={15}/><input type="search" disabled={!ready} aria-label="案件名・番号・取引先で検索" placeholder="案件名・番号・取引先" name="q" key={q} defaultValue={q}/>
        <button type="submit" disabled={controlsBusy}>検索</button>
        {narrowed && <button type="button" className="case-reset" aria-label="絞り込みを解除" disabled={controlsBusy} onClick={reset}>条件解除</button>}
      </div>
      <select name="client" disabled={controlsBusy} aria-label="取引先で絞り込む" title={client === '__none__' ? '取引先未設定' : client || '全取引先'} value={client} onChange={e => update({client:e.target.value})}>
        <option value="">全取引先</option>{clients.map(c => <option key={c}>{c}</option>)}
        {client && client !== '__none__' && !clients.includes(client) && <option value={client}>{client}</option>}
        <option value="__none__">取引先未設定</option>
      </select>
      <select name="stage" disabled={controlsBusy} aria-label="工程で絞り込む" value={stage || ''} onChange={e => update({stage:e.target.value})}>
        <option value="">全工程</option>{PROCESS_STAGES.map(s => <option key={s.n} value={s.n}>{s.n} {s.n === 1 ? '案件作成' : s.label}</option>)}
      </select>
      <select name="sort" disabled={controlsBusy} aria-label="並び順" value={sort} onChange={e => update({sort:e.target.value})}>
        {sorts.map(([key,label,description]) => <option key={key} value={key} title={description}>{label}</option>)}
      </select>
      <select name="group" disabled={controlsBusy} aria-label="案件のグループ化" value={grouped ? 'client' : 'none'} onChange={e => update({group:e.target.value})}><option value="none">グループなし</option><option value="client">取引先別</option></select>
    </form>
    <div className="case-table phase1-case-table" aria-busy={changing} role="table" aria-label="案件一覧">
      <div role="row" className="case-line case-columns">
        {['案件名・番号','取引先','工程','ボール / 次の対応','希望納期 / 到着','運営担当','概要'].map(t => <span key={t} role="columnheader">{t}</span>)}
      </div>
      {ordered.map((r, index) => {
        const left = daysLeft(r.desired_delivery_date,today,r.complete)
        const eta = r.arrival
        const groupKey = r.client_id || '__unassigned__'
        const startsGroup = grouped && (index === 0 || (ordered[index-1].client_id || '__unassigned__') !== groupKey)
        return <Fragment key={r.id}>{startsGroup && <div className="case-customer-group" role="row">
          <div role="cell" aria-colspan={7}><strong>{r.client_id ? r.client_name_text || '取引先名未登録' : '取引先未設定'}</strong><small>{groups.get(groupKey)?.length || 0}件</small>
            {r.client_id && <Link href={'/deals/new?client=' + encodeURIComponent(r.client_id)} aria-label={(r.client_name_text || '取引先') + 'の新規案件を追加'}><Plus size={14}/> 案件追加</Link>}
          </div>
        </div>}<div role="row" className="case-line" data-active={preview?.id === r.id}>
          <div role="cell"><Link id={'case-' + r.id} href={href(r)} onClick={() => remember(r.id)} title={r.deal_name || r.deal_code}>
            <span>{r.deal_name || '案件名未設定'}</span><small>{r.deal_code}</small></Link></div>
          <div role="cell" title={r.client_name_text || ''}>{r.client_name_text || '取引先未設定'}{r.brand_text && <small>{r.brand_text}</small>}</div>
          <div role="cell"><span className="case-stage" data-stage={r.complete ? 'done' : r.stage}>{r.stage}/9 {r.complete ? '完了' : PROCESS_STAGES[r.stage-1].short}</span></div>
          <div role="cell">{scope === 'warehouse'
            ? <Link href={'/inventory?tab=inbound&forDeal=' + r.id} onClick={() => remember(r.id)}>
                <b data-party="warehouse">倉庫</b>入庫予定 {r.inbound.pending}件を確認<ChevronRight size={14}/></Link>
            : <Link title={r.action.reason} href={href(r)} onClick={() => remember(r.id)}>
                {!r.complete && <b data-party={r.action.party}>{PARTY[r.action.party]}</b>}{r.action.label}<ChevronRight size={14}/></Link>}</div>
          <div role="cell" data-tone={left.tone} title={eta.basis}>
            <span>{left.text}</span>{r.desired_delivery_date && <small>{formatDate(r.desired_delivery_date)}</small>}
            {!eta.date && !r.complete && <small className="case-eta" title={eta.basis}>到着見込み未確定</small>}
            {eta.date && <small className="case-eta" data-risk={eta.kind === 'stale' || (eta.difference ?? 0) < 0}>{eta.kind==='actual'?'到着':eta.kind==='stale'?'要確認':eta.excludesInspection?'検査前':'着見込'} <time dateTime={eta.date}>{dateText(eta.date).slice(5)}</time>
              {eta.kind === 'estimate' && eta.difference != null && eta.difference < 0 && <span>{-eta.difference}日遅れの見込</span>}
            </small>}
          </div>
          <div role="cell" title={r.owner || '未設定'}>{r.owner || '—'}</div>
          <div role="cell"><button type="button" disabled={!ready} aria-label={(r.deal_name || r.deal_code) + 'の概要'} title="概要" onClick={() => update({selected:r.id})}><PanelRight size={16}/></button></div>
        </div></Fragment>
      })}
    </div>
    {!filtered.length && <div className="case-empty"><Inbox size={30}/>
      <p>{!rows.length ? 'まだ案件がありません' : narrowed ? '条件に一致する案件がありません' : 'この分類の案件はありません'}</p>
      {rows.length ? <button onClick={reset}>進行中の案件に戻る</button> : <Link href="/deals/new">最初の案件をつくる</Link>}
    </div>}
    <p role="status" className="case-totals">{filtered.length}件{summary > 0 && '　採用額（税込・登録済み分）' + formatJPY(total)}{missing > 0 && '　金額未登録 ' + missing + '案件'}</p>
    {children}
    {archiveTarget && <ArchiveDealModal dealId={archiveTarget.id} dealName={archiveTarget.deal_name || archiveTarget.deal_code} initialReason="other" onClose={() => setArchiveTarget(null)} onArchived={() => update({},'afterArchive')}/>}
    {preview && !archiveTarget && <WorkDialog side title="案件の概要" close={() => update({},'replace')}>
      <section className="case-preview" aria-label="案件の概要">
        <small>{preview.deal_code}</small><h2>{preview.deal_name || preview.deal_code}</h2>
        <p>{preview.client_name_text} {preview.brand_text}</p>
        <dl>{[
          ['現在の工程',preview.stage + ' / 9 ' + stageLabel(preview.stage)],['担当',preview.owner || '未設定'],
          ['次の担当',PARTY[preview.action.party]],['希望納期',preview.desired_delivery_date ? formatDate(preview.desired_delivery_date) : '未設定'],
          [preview.invoice ? '請求額（税込）' : '採用額（税込）',money(preview)],
        ].map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {arrival && <div className="preview-arrival">
          <strong>{arrival.title}　{arrival.date ? dateText(arrival.date) : '未登録'} {arrival.excludesInspection && '（検査日数を除く）'}{arrival.comparison}</strong>
          <p>{arrival.basis}</p>
        </div>}
        {preview.partner && <p><b>{PARTY[preview.action.party]}</b>　{preview.partner}</p>}
        <strong>{preview.partner && '運営の確認　'}{preview.action.label}</strong><p>{preview.action.reason}</p>
        <Link href={href(preview)} onClick={() => remember(preview.id)} className="work-primary">作業画面を開く<ArrowUpRight size={16}/></Link>
        {preview.inbound.pending > 0 && <Link href={'/inventory?tab=inbound&forDeal=' + preview.id}>入庫予定 {preview.inbound.pending}件を確認</Link>}
        <button onClick={() => setArchiveTarget(preview)}>アーカイブ・復元可能</button>
      </section>
    </WorkDialog>}
  </div>
}
