'use client'

import Link from 'next/link'
import type { ReactNode } from 'react'

// 旧URLと同じ1始まりの番号。今の案件の表示だけを切り替え、一覧の戻り先や絞り込みは保持する。
export function showCaseStep(step: number) {
  const url = new URL(window.location.href)
  url.hash = ''
  url.searchParams.set('step', String(step))
  window.history.pushState(null, '', url)
}

// 通常の移動は工程バーと同じ処理にそろえる。別タブで開く操作とリンクのコピーは従来のURLを使う。
// 入力破棄の確認は他のリンクと同じく StaffContent で行う。
export function CaseStepLink({ dealId, step, className, children }: {
  dealId: string; step: number; className?: string; children: ReactNode
}) {
  const path = `/deals/${dealId}`
  return <Link href={`${path}?step=${step}`} prefetch={false} className={className}
    onNavigate={event => {
      if (window.location.pathname !== path) return
      event.preventDefault()
      showCaseStep(step)
    }}>
    {children}
  </Link>
}
