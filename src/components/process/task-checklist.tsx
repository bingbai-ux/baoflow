'use client'

import { Check, CircleDashed, ChevronRight } from 'lucide-react'
import Link from 'next/link'
import type { ReactNode } from 'react'

type Destination = { href: string } | { target: string } | { run: () => void }
export type TaskCheck = {
  label: string
  done: boolean
  detail?: ReactNode
  fix?: { name: string } & Destination
}

// 解消先にフォーカスを移す。スクロールだけでキーボードの現在地を置き去りにしない。
export function focusTask(id: string) {
  const el = document.getElementById(id)
  if (!el) return
  el.focus({ preventScroll: true })
  el.scrollIntoView({ block: 'center', behavior: 'instant' })
}

function Resolve({ fix }: { fix: NonNullable<TaskCheck['fix']> }) {
  const label = <>{fix.name}<ChevronRight aria-hidden="true" size={14} /></>
  if ('href' in fix) return <Link href={fix.href}>{label}</Link>
  return <button type="button" onClick={'run' in fix ? fix.run : () => focusTask(fix.target)}>{label}</button>
}

export function TaskChecklist({ title, items, ready, note }: {
  title: string; items: TaskCheck[]; ready: ReactNode; note?: ReactNode
}) {
  const missing = items.filter(i => !i.done)
  const done = items.filter(i => i.done)
  return <div role="group" className="ux-checks" aria-label={title + 'のチェックリスト'} data-ready={!missing.length}>
    <header>
      <h4>{title}</h4>
      <span aria-live="polite">{missing.length ? `残り ${missing.length} 件` : '準備できました'}</span>
    </header>
    {!!missing.length ? <ul>
      {missing.map(i => <li key={i.label}>
        <CircleDashed size={16} aria-hidden="true" />
        <div><b>{i.label}</b>{i.detail && <div>{i.detail}</div>}</div>
        {i.fix && <Resolve fix={i.fix} />}
      </li>)}
    </ul> : <div className="ux-checks-ready">{ready}</div>}
    {note && <div className="ux-checks-note">{note}</div>}
    {!!done.length && <details>
      <summary>満たしている条件（{done.length}）</summary>
      <ul>{done.map(i => <li key={i.label}><Check size={16} aria-hidden="true" /><div>{i.label}</div></li>)}</ul>
    </details>}
  </div>
}
