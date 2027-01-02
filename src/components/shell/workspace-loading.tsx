'use client'

import { useLinkStatus } from 'next/link'
import { usePathname } from 'next/navigation'

export function WorkspacePending() {
  const { pending } = useLinkStatus()
  return pending ? <span role="status" className="fixed inset-x-0 top-0 z-50 h-1 animate-pulse bg-current motion-reduce:animate-none">
    <span className="sr-only">画面を読み込んでいます…</span>
  </span> : null
}

export default function Loading() {
  const path = usePathname()
  const target = path.startsWith('/clients') ? '取引先の情報'
    : path === '/' || path === '/deals' ? '案件と次の対応'
    : path === '/deals/new' ? '取引先と登録項目'
    : path.startsWith('/deals/') ? '案件の進み具合と記録'
    : path.startsWith('/master') ? '登録情報'
    : path.startsWith('/inventory') ? '在庫と入出庫の記録'
    : path.startsWith('/docs') ? '帳票の履歴' : '画面'
  return <div role="status" className="ux-busy" aria-live="polite">
    <p>{target}を読み込んでいます…</p>
    <div aria-hidden="true"><span/><span/><span/></div>
  </div>
}
