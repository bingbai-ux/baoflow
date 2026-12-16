'use client'

import { Check, CircleDashed, ChevronRight } from 'lucide-react'
import Link from 'next/link'
import { CaseStepLink } from './case-step-link'
import type { ReactNode } from 'react'

type Destination = { dealId: string; step: number } | { href: string } | { target: string } | { run: () => void }
export type TaskCheck = {
  label: string
  done: boolean
  detail?: ReactNode
  fix?: { name: string } & Destination
}

// 開閉ではフォームを取り外さない。履歴・任意の操作・次の工程を同じ見せ方でまとめる。
export function WorkDetails({ title, fold = true, children }: {
  title: string; fold?: boolean; children: ReactNode
}) {
  if (!fold) return <>{children}</>
  return <details className="case-extra">
    <summary>{title}</summary>
    <div>{children}</div>
  </details>
}

// 解消先にフォーカスを移す。スクロールだけでキーボードの現在地を置き去りにしない。
export function focusTask(id: string) {
  const el = document.getElementById(id)
  if (!el) return
  // 折りたたみ内の入力欄でも、解消先は一度で開く。
  for (let parent = el.parentElement; parent; parent = parent.parentElement) {
    if (parent instanceof HTMLDetailsElement) parent.open = true
  }
  el.focus({ preventScroll: true })
  el.scrollIntoView({ block: 'center', behavior: 'instant' })
}

function Resolve({ fix }: { fix: NonNullable<TaskCheck['fix']> }) {
  const label = <>{fix.name}<ChevronRight aria-hidden="true" size={14} /></>
  if ('step' in fix) return <CaseStepLink dealId={fix.dealId} step={fix.step}>{label}</CaseStepLink>
  if ('href' in fix) return <Link href={fix.href}>{label}</Link>
  return <button type="button" onClick={'run' in fix ? fix.run : () => focusTask(fix.target)}>{label}</button>
}

export function TaskChecklist({ title, items, ready, note, compact = false }: {
  title: string; items: TaskCheck[]; ready: ReactNode; note?: ReactNode
  /** その場の入力で進める工程では、手順全体は開いたときだけ表示。 */
  compact?: boolean
}) {
  const missing = items.filter(i => !i.done)
  const done = items.filter(i => i.done)
  const details = <ul>{done.map(i => <li key={i.label}>
    <Check size={16} aria-hidden="true" /><div>{i.label}</div>
  </li>)}</ul>
  const remaining = `残り ${missing.length} 件`
  const blockers = <ul>
    {missing.map(i => <li key={i.label}>
      <CircleDashed size={16} aria-hidden="true" />
      <div><b>{i.label}</b>{i.detail && <div>{i.detail}</div>}</div>
      {i.fix && <Resolve fix={i.fix} />}
    </li>)}
  </ul>
  return <div role="group" className="ux-checks" aria-label={title + 'のチェックリスト'} data-ready={!missing.length}>
    {!missing.length ? <>
      {typeof ready !== 'string' && <div className="ux-checks-ready">{ready}</div>}
      <details>
        <summary>{title}　確認項目 {done.length} / {items.length}</summary>
        {typeof ready === 'string' && <p>{ready}</p>}
        {details}
      </details>
    </> : compact ? <details>
      <summary>{title}の確認項目　<span aria-live="polite">{remaining}</span></summary>
      {blockers}
      {!!done.length && details}
    </details> : <>
      <header><h4>{title}</h4><span aria-live="polite">{remaining}</span></header>
      {blockers}
      {!!done.length && <details>
        <summary>満たしている条件（{done.length}）</summary>
        {details}
      </details>}
    </>}
    {note && <div className="ux-checks-note">{note}</div>}
  </div>
}
