'use client'

import Link, { useLinkStatus } from 'next/link'
import type { ReactNode } from 'react'

// 一覧の各社を先読みせず、選んだ一社の詳細だけを開く。工場管理からも同じ URL を使う。
export function ClientProfileLink({ id, name, children }: { id: string; name: string; children?: ReactNode }) {
  return <Link href={`/clients/${id}`} prefetch={false}
    className={children ? 'client-index-row' : 'flex min-h-[44px] items-center text-[13px] font-bold underline-offset-4 hover:underline'}>
    <CompanyName name={name} compact={!!children} />
    {children}
  </Link>
}

function CompanyName({ name, compact }: { name: string; compact: boolean }) {
  const { pending } = useLinkStatus()
  return <span className="block min-w-0">
    <span className={compact ? 'block truncate text-[13px] font-semibold' : undefined}>{name}</span>
    {pending && <span className="block text-xs font-normal text-[var(--accent)]" role="status">開いています…</span>}
  </span>
}
