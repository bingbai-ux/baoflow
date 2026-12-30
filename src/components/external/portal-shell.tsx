'use client'

// Sprint 11: 外部ポータル の共通シェル + ログアウト。

import { useState } from 'react'
import Link from 'next/link'
import { useRouter, usePathname } from 'next/navigation'
import { createClient } from '@/lib/supabase/client'
import { UiProvider } from '@/components/ui/ui-store'
import { ToastHost } from '@/components/ui/toast-host'

const links: Record<string,[string,string][]> = {
  '/logistics/login': [['/logistics','倉庫・入出庫'],['/logistics/shipments','配送・検査'],['/logistics/messages','運営に連絡']],
  '/portal/login': [['/portal','在庫・出荷'],['/portal/documents','見積・請求'],['/portal/shipments','配送・受領'],['/portal/messages','運営に連絡']],
  '/factory/login': [['/factory?view=rfqs','询价'],['/factory?view=orders','订单'],['/factory/messages','联系 BAO']],
}

export function PortalShell({
  title,
  loginPath,
  userLabel,
  wide = false,
  deliveryOnly = false,
  factoryTasks,
  factoryLanguage,
  children,
}: {
  title: string
  loginPath: string
  userLabel: string | null
  wide?: boolean
  deliveryOnly?: boolean
  factoryLanguage?: 'ja' | 'zh-CN'
  factoryTasks?: { view: 'rfqs' | 'orders'; rfqs: number; orders: number | null }
  children: React.ReactNode
}) {
  const maxW = wide ? 'max-w-5xl' : 'max-w-3xl'
  const router = useRouter()
  const path = usePathname()
  const nav = deliveryOnly && loginPath==='/logistics/login' ? links[loginPath].slice(1) : links[loginPath]
  const factory = loginPath === '/factory/login'
  const chinese = factory && factoryLanguage !== 'ja'
  const labels = ['見積依頼', '発注', 'BAOに連絡']
  const factoryPage = path === '/factory/messages' ? 2
    : path.startsWith('/factory/orders/') || factoryTasks?.view === 'orders' ? 1 : 0
  const counts = [factoryTasks?.rfqs, factoryTasks?.orders]
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const logout = async () => {
    setPending(true)
    setError(null)
    try {
      const { error } = await createClient().auth.signOut()
      if (error) throw error
      router.push(path.startsWith('/logistics/shipments') ? '/logistics/login?task=delivery' : loginPath)
      router.refresh()
    } catch { setError(chinese ? '退出失败，请重试。' : 'ログアウトできませんでした。もう一度お試しください。'); setPending(false) }
  }

  return (
    <UiProvider>
    <div className="partner-work min-h-screen font-body">
      <a href="#portal-content" className="sr-only focus:not-sr-only">{chinese ? '跳至正文' : '本文へ移動'}</a>
      <header lang={chinese ? 'zh-CN' : 'ja'} className="border-b border-[#E2E1DA]">
        <div className={`${maxW} mx-auto px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-2`}>
          <div className="flex min-w-0 items-center gap-2">
            <Link href={factory ? '/factory' : path.startsWith('/logistics/shipments') ? '/logistics/shipments' : nav[0][0]} className="partner-brand"><span className="login-mark">B</span>BAO Connect</Link>
            <span className="text-[12px] text-[#84787D]">{title}</span>
          </div>
          <div className="flex min-w-0 items-center gap-2">
            {userLabel && <span className="max-w-[160px] truncate text-[11px] text-[#84787D]">{userLabel}</span>}
            <button
              type="button"
              onClick={logout}
              disabled={pending}
              className="rounded-full bg-white border border-[#E2E1DA] text-[#351E28] text-[11px] font-bold px-3 min-h-[44px] whitespace-nowrap disabled:opacity-40 hover:bg-[#EFEFEA]"
            >
              {chinese ? (pending ? '正在退出…' : '退出登录') : (pending ? 'ログアウト中…' : 'ログアウト')}
            </button>
          </div>
        </div>
        <nav className={`${maxW} mx-auto px-4 sm:px-6`} aria-label={chinese ? '工厂工作台' : '作業メニュー'}>
          {nav.map(([href,label],i) => {
            const active = factory ? i === factoryPage : (path === href || (i > 0 || deliveryOnly) && path.startsWith(href + '/'))
            return <Link key={href} href={href} prefetch={false} aria-current={active ? 'page' : undefined}>
              {factory && !chinese ? labels[i] : label}{counts[i] != null && ` (${counts[i]})`}
            </Link>
          })}
        </nav>
      </header>
      <main id="portal-content" className={`${maxW} mx-auto px-4 sm:px-6 py-5`}>{error && <p role="alert" className="text-[12px] text-[#B03616] mb-3">{error}</p>}{children}</main>
      <ToastHost />
    </div>
    </UiProvider>
  )
}
