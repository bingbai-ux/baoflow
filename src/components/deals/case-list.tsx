'use client'

import Link from 'next/link'
import { WorkspacePending } from '@/components/shell/workspace-loading'
import { useSearchParams, useRouter } from 'next/navigation'
import { Fragment, useEffect, useMemo, useState, useTransition, type CSSProperties, type ReactNode } from 'react'
import { Truck, Warehouse, ArrowUpRight, CheckCheck, CircleAlert, Clock3, Inbox, Layers, PanelRight, Plus, Search, SlidersHorizontal, UserRoundCheck } from 'lucide-react'
import { formatJPY, formatDate } from '@/lib/utils/format'
import { dateText } from '@/lib/process/delivery'
import type { HandoffSummary } from '@/lib/handoffs/types'
import { japanTime } from '@/lib/handoffs/domain'
import { shippingPath, signalEvidence } from '@/lib/handoffs/signals'
import { caseView, columnLabels, compactTime, homeColumns, compareCases, readColumns, type CaseView, type Column } from '@/lib/handoffs/workspace'
import { CaseColumns } from '@/components/handoffs/case-columns'
import { PARTY } from '@/lib/process/work'
import { PROCESS_STAGES, stageLabel } from '@/lib/process/stages'
import type { CaseListRow } from '@/lib/process/cases'
import { WorkDialog } from '@/components/ui/work-dialog'
import { ArchiveDealModal } from './archive-deal-modal'

const scopes = [
  ['active','進行中',Inbox], ['todo','自分の要対応',UserRoundCheck], ['all','すべて',Layers], ['done','完了',CheckCheck],
  ['late','納期超過',CircleAlert], ['soon','7日以内の納期',Clock3], ['client','顧客待ち',Clock3], ['factory','工場待ち',Clock3],
  ['approval','承認・金額',CheckCheck], ['waiting','相手待ち',Clock3], ['unassigned','担当未定',UserRoundCheck],
  ['unknown','見込み未確定',Clock3],
  ['carrier','配送確認',Truck], ['warehouse','倉庫入庫',Warehouse], ['risk','日程要確認',CircleAlert],
] as const
type Scope = typeof scopes[number][0]
const shortNames = { approval:'承認・金額',unknown:'見込み未定',waiting:'相手待ち',unassigned:'担当未定',active:'進行中',todo:'自分',late:'超過',soon:'7日以内',done:'完了',all:'すべて',client:'顧客待ち',factory:'工場待ち',carrier:'配送',warehouse:'倉庫',risk:'日程要確認' }
const sorts = [['priority','優先順位','重要な懸念や期限を優先。同じ緊急度では納期の余裕、追加費用、後続の作業数、契約の順'], ['target','納期順','合意した納期を優先し、合意前は希望日で並べます'], ['due','希望納期順','希望日が近い順'],
  ['reply','回答期限順','回答期限が近い順'],['eta','到着順','到着日または見込みが近い順'],
  ['stage','工程順','工程番号順'], ['updated','更新順','更新が新しい順']]
const sortKeys: Partial<Record<Column,string>> = { stage:'stage', reply:'reply', desired:'due', eta:'eta', updated:'updated' }
const widths: Record<Column,number> = {stage:104, next:198, reply:98, desired:87, agreement:96, eta:120, updated:98, owner:106, products:63, client:138, change:82}
function money(r: CaseListRow) {
  if (r.invoice) return r.invoice.total == null ? '請求額不明' : formatJPY(r.invoice.total)
  return r.amount.label || formatJPY(r.amount.total)
}

export function CaseList({ rows, handoffs, handoffError, asOf, selfId, today, home = false, children }: {
  rows: CaseListRow[]; selfId: string; today: string; home?: boolean; children?: ReactNode
  handoffs: Record<string,HandoffSummary>; handoffError: string | null; asOf: number
}) {
  const params = useSearchParams(), router = useRouter()
  const q = params.get('q') || '', client = params.get('client') || '', status = params.get('status') || ''
  const stage = Number(params.get('stage')) || 0
  const scope = scopes.find(s => s[0] === params.get('scope'))?.[0] ?? (status === 'delivered' ? 'done' : status ? 'all' : 'active')
  const sort = sorts.find(s => s[0] === params.get('sort'))?.[0] ?? (home ? 'priority' : 'target')
  const grouped = params.get('group') === 'client' || (!home && !params.has('group'))
  const columns = home && !params.has('cols') ? homeColumns : readColumns(params.get('cols'))
  const [toolsOpen,setToolsOpen] = useState(false)
  const pinned = params.get('pin') !== 'off', wide = params.get('wide') === '1'
  const pinSecond = params.get('pin') === 'two'
  const reverse = sort !== 'priority' && params.get('dir') === 'reverse'
  const [adjusting,setAdjusting] = useState(false)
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
  function matches(r: CaseView, key: Scope) {
    if (key === 'all') return true
    if (key === 'done') return r.complete
    // 顧客への一部納品後も別便の倉庫入庫が残ることがある。
    if (key === 'warehouse') return r.inbound.pending > 0
    if (r.complete) return false
    switch(key) {
      case 'active': return true
      case 'risk': return r.scheduleRisk
      case 'todo': return r.mine
      case 'approval': return r.financialHold || r.handoff?.next?.priority === 2 || r.focus?.priority===2
      case 'unknown': return r.uncertain
      case 'unassigned': return r.missingOwner
      case 'waiting': return r.party !== 'us' && r.party !== 'none'
      case 'late': return r.deadline.tone === 'over'
      case 'soon': return r.deadline.tone === 'soon'
      default: return r.party === key
    }
  }
  const clients = useMemo(()=>[...new Set(rows.map(r => r.client_name_text).filter((v): v is string => !!v))]
    .sort((a,b)=>a.localeCompare(b,'ja')),[rows])
  // Bind only this render's access-checked data to its projection. Never
  // retain it across actors, refreshed records or different clocks.
  const cases = useMemo(()=>rows.map(r => caseView(r,handoffs[r.id],selfId,today,asOf)),
    [rows,handoffs,selfId,today,asOf])
  const needle = q.toLocaleLowerCase()
  const base = cases.filter(r => {
    if (status && r.simple_status !== status || stage && r.stage !== stage) return false
    if (client === '__none__' ? !!r.client_name_text : client && r.client_name_text !== client) return false
    return !q || [r.deal_name,r.deal_code,r.client_name_text,r.brand_text,r.owner,handoffs[r.id]?.next?.owner,
      handoffs[r.id]?.next?.action,handoffs[r.id]?.signals?.[0]?.reference,handoffs[r.id]?.signals?.[0]?.owner,
      handoffs[r.id]?.signals?.[0]?.orderNo].some(v => v?.toLocaleLowerCase().includes(needle))
  })
  const filtered = base.filter(r => matches(r, scope)).sort((a,b) => reverse ? compareCases(b,a,sort) : compareCases(a,b,sort))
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
    try { sessionStorage.setItem('bao-case-return-v1', JSON.stringify({ path: from, left: document.getElementById('case-matrix')?.scrollLeft || 0, top: document.getElementById('main-content')?.scrollTop || 0, id })) }
    catch { /* 一覧条件はURLにも保持 */ }
  }
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem('bao-case-return-v1') || 'null')
      if (saved?.path === from && Number.isFinite(saved.top)) {
        requestAnimationFrame(() => { const main = document.getElementById('main-content'); if (main) main.scrollTop = saved.top; const table = document.getElementById('case-matrix'); if (table && Number.isFinite(saved.left)) table.scrollLeft = saved.left; document.getElementById('case-' + saved.id)?.focus({ preventScroll: true }) })
        sessionStorage.removeItem('bao-case-return-v1')
      }
    } catch { /* 古いスクロール位置のみ破棄 */ }
  }, [from])
  const href = (r: CaseListRow) => '/deals/' + r.id + '?step=' + r.action.step + '&from=' + encodeURIComponent(from)
  const workHref = (r: CaseView) => r.signal ? shippingPath(r.id,r.signal)
    : href(r) + (r.focus || r.assignedTask || r.reviewReceipts ? '#handoff-'+r.id : '')
  const arrival = preview?.arrival
  const reset = () => { update({ q:'',client:'',stage:'',status:'',scope:'' }) }
  const tabs = home ? ['active','todo','waiting','risk'] : ['active','todo','all','done']
  const views = scopes
    .filter(([key]) => tabs.includes(key) || key === scope || ['approval','risk','waiting','unassigned'].includes(key) || key==='unknown' || (home && ['late','soon'].includes(key)))
    .map(([key,label,Icon]) => ({ key, label, Icon, count:base.filter(r => matches(r,key)).length }))
    .filter(view => tabs.includes(view.key) || scope === view.key || view.count > 0)
  const secondary = home && !tabs.includes(scope)
  const filters = [client,stage,status,secondary,sort!==(home?'priority':'target'),grouped!==!home].filter(Boolean).length
  function filtersFor(extra:boolean) {
    return views.filter(({key})=>extra ? !tabs.includes(key) : !home || tabs.includes(key))
      .map(({key,label,Icon,count}) => <button key={key} data-scope={key} type="button" disabled={controlsBusy}
        aria-label={label + ' ' + count + '件'} aria-pressed={scope === key} onClick={() => update({scope:key,status:''})}>
        <Icon size={home ? 18 : 15}/><span data-short={shortNames[key]}>{label}</span><small>{count}</small>
      </button>)
  }
  const narrowed = !!(q || client || stage || status || secondary)
  const title = home ? '今日の仕事' : stage ? stageLabel(stage) : '案件'
  const total = filtered.reduce((sum,r) => sum + r.amount.total,0)
  const missing = filtered.filter(r => r.amount.missing).length
  const summary = filtered.filter(r => !!r.amount.count).length
  const matrixStyle = {
    '--case-second': widths[columns[0]]+'px',
    '--case-grid': ['minmax(152px,1.2fr)', ...columns.map(key=>key==='next'?'minmax(198px,1.6fr)':widths[key]+'px'), '44px'].join(' '),
    '--case-width': (196 + columns.reduce((sum,key)=>sum+widths[key],0))+'px',
  } as CSSProperties
  function content(key: Column, r: CaseView) {
    const eta = r.arrival, facts = r.handoff
    const task = r.assignedTask
    switch (key) {
      case 'stage': return <span className="case-stage" data-stage={r.complete ? 'done' : r.stage}>{r.stage}/9 {r.complete ? '完了' : PROCESS_STAGES[r.stage-1].short}</span>
      case 'client': return <span title={r.client_name_text || ''}>{r.client_name_text || '取引先未設定'}{r.brand_text && <small>{r.brand_text}</small>}</span>
      case 'owner': return <span title={r.owner || '未設定'}>{r.owner || '未設定'}</span>
      case 'products': return <span>{r.productCount}点</span>
      case 'next': {
        const warehouse = scope === 'warehouse' && r.inbound.pending > 0
        const party = warehouse ? 'warehouse' : r.party
        const target = warehouse ? '/inventory?tab=inbound&forDeal='+r.id : workHref(r)
        const caption = warehouse ? `入庫予定 ${r.inbound.pending}件を確認` : r.nextLabel
        return <Link href={target} prefetch={false}
          title={r.signal && !warehouse ? signalEvidence(r.signal) : task || r.focus || r.reviewReceipts || warehouse ? caption : r.action.reason}
          onClick={()=>remember(r.id)}>
          <span>
            {(!r.complete || warehouse) && <b data-party={party}>{PARTY[party]}</b>}
            {(party==='us' || (!warehouse && r.signal?.owner)) && !r.complete && <span>{r.nextOwner}</span>}
            {r.reason && r.reason!==r.nextOwner && !r.complete && <em>{r.reason}</em>}
            {r.open>1 && <small>ほか{r.open-1}件</small>}
          </span>
          <strong>{caption}</strong><WorkspacePending />
        </Link>
      }
      case 'reply': {
        if (r.signal?.dueOn) return <Link href={workHref(r)} prefetch={false} onClick={()=>remember(r.id)}
          title={signalEvidence(r.signal)} data-tone={r.overdue?'over':undefined}>
          <time dateTime={r.signal.dueOn}>{dateText(r.signal.dueOn).slice(5)}</time>
          {r.signal.segment==='factory' ? <small>集荷・中国</small> : <span className="case-small-label"> 回答</span>}
        </Link>
        if (!r.replyAt) return <span className="case-unknown">{facts?'未設定':'未取得'}</span>
        const deadline=compactTime(r.replyAt,today)
        return <Link href={href(r)+'#handoff-'+r.id} title={'回答期限　'+japanTime(r.replyAt)+'（日本時間）'}
          prefetch={false} data-tone={r.overdue ? 'over' : undefined} onClick={()=>remember(r.id)}>
          <span className="case-small-label">回答 </span><time dateTime={r.replyAt}><span className="case-day">{deadline.split(' ')[0]}</span> <small>{deadline.split(' ')[1]}</small></time>
          {!task && <small>別の作業</small>}
        </Link>
      }
      case 'desired': {
        if (facts?.agreedOn) return home && !columns.includes('agreement')
          ? <div data-tone={r.deadline.tone} title={'合意納期 '+dateText(facts.agreedOn)}>
              <span>合意 {dateText(facts.agreedOn).slice(5)}</span>
              {r.deadline.tone!=='done' && <small>{r.deadline.text}</small>}
            </div>
          : <span title={r.desired_delivery_date ? dateText(r.desired_delivery_date) : undefined}>
              <span className="case-small-label">希望 </span>{r.desired_delivery_date ? dateText(r.desired_delivery_date).slice(5) : '未設定'}</span>
        return <div data-tone={r.deadline.tone}><span>{r.deadline.tone==='done' && !r.complete ? '到着記録あり' : r.deadline.text}</span>
          {r.desired_delivery_date && <small>希望 {dateText(r.desired_delivery_date).slice(5)}</small>}</div>
      }
      case 'agreement': return <span data-tone={facts?.agreedOn ? r.deadline.tone : undefined} title={facts?.agreedOn ? '最新の合意納期 '+dateText(facts.agreedOn) : undefined}>
        {facts?.agreedOn ? <><span className="case-small-label">合意 </span>{dateText(facts.agreedOn).slice(5)}</> : facts ? '未合意' : '未取得'}
        {facts?.originalOn && <small title={dateText(facts.originalOn)}>当初 {dateText(facts.originalOn).slice(5)}</small>}
        {facts?.proposedOn && <small>再調整中</small>}
      </span>
      case 'change': return r.originalDiff === null ? <span className="case-unknown">比較不可</span> :
        <span>{r.originalDiff>0?'+':''}{r.originalDiff}日</span>
      case 'eta': return !eta.date
        ? <span className="case-unknown" title={eta.basis}>{r.complete ? '未記録' : facts ? '到着見込み未確定' : '見込み未取得'}</span>
        : <div className="case-eta" title={[r.arrivalText,eta.comparison,r.indicator.note,eta.basis].filter(Boolean).join(' ・ ')} data-arrival={r.indicator.tone}>
          <span>{eta.kind==='actual'?'到着':eta.kind==='stale'?'要確認':eta.excludesInspection?'検査前':'着見込'} <span className="case-day">{r.etaFrom && r.etaFrom!==eta.date && dateText(r.etaFrom).slice(5)+'〜'}<time dateTime={eta.date}>{dateText(eta.date).slice(5)}</time></span></span>
          {r.indicator.tone==='late' && eta.difference != null && <small>{-eta.difference}日遅れ{eta.kind==='estimate' && 'の見込'}</small>}
          {r.indicator.note && r.reason!==r.indicator.note && <small>{r.indicator.note}</small>}
          {r.originalDiff !== null && r.originalDiff !== 0 && !columns.includes('change') && <small>当初比 {r.originalDiff>0?'+':''}{r.originalDiff}日</small>}
          {facts?.partial && <small>一部受領済み</small>}
        </div>
      case 'updated': return <time title={japanTime(r.updatedAt)+'（日本時間）'} dateTime={r.updatedAt || undefined}>{compactTime(r.updatedAt,today)}</time>
    }
  }
  return <div className="cases" data-home={home}>
    <div className="case-title">
      <h1>{title}</h1>
      {home && <time dateTime={today}>{new Date(today + 'T00:00:00+09:00').toLocaleDateString('ja-JP',{timeZone:'Asia/Tokyo',month:'long',day:'numeric',weekday:'short'})}</time>}
      <Link className="work-primary" href="/deals/new"><Plus size={16}/><span>新規プロジェクトをつくる</span><span className="compact-new">新規案件</span><WorkspacePending /></Link>
    </div>
    <p className="case-start">{scope === 'risk' ? '到着見込み、回答期限、次の更新予定を確認する案件です。概要で根拠を確認できます。'
      : scope === 'unknown' ? '全数の到着見込みが未登録、更新待ち、または検査日数が未確定です。案件を開き、最新の予定を確認してください。'
      : home ? '担当と納期を確認し、「次の対応」から作業を始めます。' : '案件名で詳細を開けます。概要では、次の担当と到着日の根拠を確認できます。'}</p>
    <nav className="case-views"  aria-label="案件の絞り込み">
      {filtersFor(false)}
    </nav>
    <form method="get" action={path} aria-busy={controlsBusy} className="case-tools" onSubmit={e => {
      e.preventDefault()
      update({q:String(new FormData(e.currentTarget).get('q') || '').trim()})
    }}>
      {params.has('scope') && <input type="hidden" name="scope" value={scope}/>}
      {status && <input type="hidden" name="status" value={status}/>}
      <div><Search size={15}/><input type="search" disabled={!ready} aria-label="案件名・番号・取引先で検索" placeholder={home?'案件・取引先':'案件名・番号・取引先'} name="q" key={q} defaultValue={q}/>
        <button type="submit" disabled={controlsBusy}>検索</button>
        {narrowed && <button type="button" className="case-reset" aria-label="絞り込みを解除" disabled={controlsBusy} onClick={reset}>{home?'解除':'条件解除'}</button>}
      </div>
      {home && <button type="button" aria-label="絞り込みと表示" className="case-group-toggle queue-filter"
        aria-controls="queue-options" aria-expanded={toolsOpen} disabled={controlsBusy} onClick={()=>setToolsOpen(!toolsOpen)}>
        <SlidersHorizontal aria-hidden size={15}/><span>{secondary ? shortNames[scope] : '絞り込み・表示'}</span>
        {!!filters && !secondary && <b>{filters}</b>}
      </button>}
      <fieldset className="case-options" id={home?'queue-options':undefined} hidden={home && !toolsOpen}>
      {home && <nav className="queue-scopes" aria-label="その他の絞り込み">
        {filtersFor(true)}
      </nav>}
      <select name="client" disabled={controlsBusy} aria-label="取引先で絞り込む" title={client === '__none__' ? '取引先未設定' : client || '全取引先'} value={client} onChange={e => update({client:e.target.value})}>
        <option value="">全取引先</option>{clients.map(c => <option key={c}>{c}</option>)}
        {client && client !== '__none__' && !clients.includes(client) && <option value={client}>{client}</option>}
        <option value="__none__">取引先未設定</option>
      </select>
      <select name="stage" disabled={controlsBusy} aria-label="工程で絞り込む" value={stage || ''} onChange={e => update({stage:e.target.value})}>
        <option value="">全工程</option>{PROCESS_STAGES.map(s => <option key={s.n} value={s.n}>{s.n} {s.n === 1 ? '案件作成' : s.label}</option>)}
      </select>
      <select name="sort" disabled={controlsBusy} aria-label="並び順" value={sort} onChange={e => update({sort:e.target.value,dir:''})}>
        {sorts.map(([key,label,description]) => <option key={key} value={key} title={description}>{label}</option>)}
      </select>
      <button type="button" className="case-group-toggle" disabled={controlsBusy} aria-pressed={grouped} onClick={() => update({group:grouped ? 'none' : 'client'})}>取引先別にまとめる</button>
      <button type="button" className="case-group-toggle" disabled={controlsBusy} onClick={()=>setAdjusting(true)}>表示する列</button>
      </fieldset>
    </form>
    {adjusting && <CaseColumns columns={columns} defaults={home?homeColumns:undefined} pinned={pinned} pinSecond={pinSecond} wide={wide} close={()=>setAdjusting(false)}
      apply={values=>{setAdjusting(false);update(values)}} />}
    {handoffError && <div role="alert" className="case-load-failed">{handoffError}
      <button type="button" disabled={controlsBusy} onClick={()=>startChange(()=>router.refresh())}>{changing?'取得中…':'再試行'}</button>
    </div>}
    <div className="case-table phase1-case-table case-matrix" id="case-matrix" style={matrixStyle}
      data-pinned={pinned} data-pin-second={pinSecond} data-wide={wide} aria-busy={changing} role="table" aria-label="案件一覧" tabIndex={0}>
      <div role="row" className="case-matrix-row case-matrix-head">
        <span role="columnheader" data-col="case">案件・取引先</span>
        {columns.map(key=>{
          const combined=home && key==='desired' && !columns.includes('agreement')
          const sortKey=combined?'target':sortKeys[key], selected=sort===sortKey
          const heading=combined?'納期':columnLabels[key]
          const descending = (sort==='updated') !== reverse
          return <span key={key} data-col={key} role="columnheader" aria-sort={selected ? (descending?'descending':'ascending') : undefined}>
            {sortKey ? <button disabled={controlsBusy} type="button" onClick={()=>update({sort:sortKey,dir:selected&&!reverse?'reverse':''})}
              title={heading+'で並べ替え'}>{heading}{selected && <span aria-hidden>{descending?' ↓':' ↑'}</span>}</button>
              : columnLabels[key]}
          </span>
        })}
        <span role="columnheader" data-col="preview">概要</span>
      </div>
      {ordered.map((r,index) => {
        const groupKey = r.client_id || '__unassigned__'
        const startsGroup = grouped && (index === 0 || (ordered[index-1].client_id || '__unassigned__') !== groupKey)
        const name = r.deal_name || r.deal_code
        // Compact rows have room for one deadline alongside the arrival window.
        const compactDate = columns.includes('agreement') && (r.handoff?.agreedOn || !columns.includes('desired')) ? 'agreement' : 'desired'
        return <Fragment key={r.id}>
          {startsGroup && <div className="case-customer-group" role="row">
            <div role="rowheader" aria-colspan={columns.length+2}><strong>{r.client_id ? r.client_name_text || '取引先名未登録' : '取引先未設定'}</strong>
              <small>{groups.get(groupKey)?.length || 0}件</small>
              {r.client_id && <Link prefetch={false} href={'/deals/new?client=' + encodeURIComponent(r.client_id)}
                aria-label={(r.client_name_text || '取引先') + 'の新規案件を追加'}><Plus size={14}/> 案件追加</Link>}
            </div>
          </div>}
          <div role="row" className="case-matrix-row" data-active={preview?.id===r.id}>
            <div role="cell" data-col="case">
              <Link prefetch={false} id={'case-' + r.id} href={href(r)} onClick={()=>remember(r.id)}
                title={name+' ・ '+(r.client_name_text || '取引先未設定')+' ・ '+r.deal_code} aria-label={name}>
                <span>{r.deal_name || '案件名未設定'}</span><WorkspacePending />
                <small>{!columns.includes('products') && <b>{r.productCount}点</b>}
                  {!grouped && !columns.includes('client') && <>{r.client_name_text || '取引先未設定'} ・ </>}
                  {r.brand_text && !columns.includes('client') && <>{r.brand_text} ・ </>}{r.deal_code}
                </small>
              </Link>
            </div>
            {columns.map(key=><div key={key} role="cell" data-col={key} data-compact-date={key===compactDate || undefined}>{content(key,r)}</div>)}
            <div role="cell" data-col="preview"><button type="button" disabled={!ready} aria-label={name+'の概要'} title="概要"
              onClick={()=>update({selected:r.id})}><PanelRight size={16}/></button></div>
          </div>
        </Fragment>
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
          ['次の担当',preview.party==='us' || preview.signal?.owner ? PARTY[preview.party]+' ・ '+preview.nextOwner : PARTY[preview.party]],
          [preview.signal?.segment==='factory' ? '集荷予定（中国）' : '回答期限',
            preview.signal?.dueOn ? dateText(preview.signal.dueOn) : preview.replyAt ? japanTime(preview.replyAt) : preview.handoff ? '未設定' : '未取得'],
          ['商品数',preview.productCount+'点'],
          ['希望納期',preview.desired_delivery_date ? formatDate(preview.desired_delivery_date) : '未設定'],
          ['初回の見込み',preview.handoff?.firstForecastOn ? dateText(preview.handoff.firstForecastOn) : preview.handoff ? '未記録' : '未取得'],
          ['当初の約束',preview.handoff?.originalOn ? dateText(preview.handoff.originalOn) : preview.handoff ? '未合意' : '未取得'],
          ['最新の合意納期',preview.handoff?.agreedOn ? dateText(preview.handoff.agreedOn) : preview.handoff ? '未合意' : '未取得'],
          ...(preview.handoff?.proposedOn ? [['回答待ちの提案',dateText(preview.handoff.proposedOn)]] : []),
          ['最終更新',preview.updatedAt ? japanTime(preview.updatedAt) : '未記録'],
          [preview.invoice ? '請求額（税込）' : '採用額（税込）',money(preview)],
        ].map(([label,value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {arrival && <div className="preview-arrival">
          <strong>{arrival.title}　{preview.arrivalText} {arrival.excludesInspection && '（検査日数を除く）'}{arrival.comparison}</strong>
          <p>{arrival.basis}</p>
        </div>}
        {!preview.focus && !preview.assignedTask && preview.partner && <p><b>{PARTY[preview.action.party]}</b>　{preview.partner}</p>}
        <strong>{!preview.focus && !preview.assignedTask && preview.partner && '運営の確認　'}{preview.nextLabel}</strong>
        <p>{preview.signal ? signalEvidence(preview.signal) : preview.reviewReceipts ? 'すべての便の受領記録がそろっていません。' :
          preview.assignedTask || preview.focus ? preview.reason : preview.action.reason}</p>
        {preview.priorityBasis && <p>対応順の根拠　{preview.priorityBasis}</p>}
        {preview.signal?.lastReportAt && <p>最終の配送実績　{japanTime(preview.signal.lastReportAt)}（日本時間）</p>}
        <Link href={workHref(preview)} onClick={() => remember(preview.id)} className="work-primary">作業画面を開く<ArrowUpRight size={16}/></Link>
        {preview.assignedTask && <Link href={href(preview)} onClick={()=>remember(preview.id)}>工程の確認　{preview.action.label}</Link>}
        {preview.signal && <Link href={href(preview)+'#handoff-'+preview.id} onClick={()=>remember(preview.id)}>納期と並行作業を確認</Link>}
        {preview.inbound.pending > 0 && <Link href={'/inventory?tab=inbound&forDeal=' + preview.id}>入庫予定 {preview.inbound.pending}件を確認</Link>}
        <button onClick={() => setArchiveTarget(preview)}>アーカイブ・復元可能</button>
      </section>
    </WorkDialog>}
  </div>
}
