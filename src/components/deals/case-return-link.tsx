'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useRef } from 'react'
import { safeCaseReturn } from '@/lib/deals/case-workspace'

export function CaseReturnLink() {
  const params = useSearchParams()
  // 工程内リンクに from が無くても、同じ案件であれば元の一覧を保持する。
  const from = useRef(safeCaseReturn(params.get('from')))
  const href = params.has('from') ? safeCaseReturn(params.get('from')) : from.current
  return <Link href={href} className="inline-flex min-h-[44px] items-center text-[12px] text-[#84787D] underline-offset-4 hover:underline">
    {href.startsWith('/deals') ? '← 案件一覧へ戻る' : '← 今日の仕事に戻る'}
  </Link>
}
