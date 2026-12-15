'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'

export default function NotFound() {
  const path = usePathname()
  const isClient = path.startsWith('/clients/') || path === '/master'
  const isDeal = path.startsWith('/deals/')
  const label = isClient ? '取引先' : isDeal ? '案件' : 'ページ'
  return <section className="hub-section">
    <h1 className="text-lg font-bold">{label}が見つかりません</h1>
    <p className="ux-page-hint">URLとログイン中のアカウントを確認し、一覧から開き直してください。</p>
    <Link className="ux-primary" href={isClient ? '/clients' : '/deals'}>
      {isClient ? '取引先一覧へ戻る' : '案件一覧へ戻る'}
    </Link>
  </section>
}
