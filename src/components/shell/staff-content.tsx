'use client'
import { usePathname } from 'next/navigation'
import { useEffect } from 'react'
import { useUi } from '@/components/ui/ui-store'

const hasPendingInput = () => !!document.querySelector('[data-case-unsaved="true"],[data-talk-draft="true"]')

export function canLeaveWork() {
  return !hasPendingInput() || window.confirm('保存していない入力や下書きがあります。破棄して移動しますか？')
}

export function StaffContent({ children }: { children: React.ReactNode }) {
  const { sidebarCollapsed } = useUi()
  const path = usePathname()
  useEffect(() => {
    const main = document.getElementById('main-content')
    if (main) main.scrollTop = 0
    const preventLoss = (e: BeforeUnloadEvent) => {
      if (hasPendingInput()) e.preventDefault()
    }
    const guard = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const a = e.target instanceof Element && e.target.closest('a[href]')
      if (!(a instanceof HTMLAnchorElement) || a.target === '_blank' || a.hasAttribute('download')) return
      if (a.origin !== location.origin || (a.pathname === location.pathname && a.search === location.search)) return
      if (!canLeaveWork()) { e.preventDefault(); e.stopPropagation() }
    }
    document.addEventListener('click', guard, true)
    window.addEventListener('beforeunload', preventLoss)
    return () => {
      document.removeEventListener('click', guard, true)
      window.removeEventListener('beforeunload', preventLoss)
    }
  }, [path])
  return <div className="work-frame" data-collapsed={sidebarCollapsed} data-detail={/^\/deals\/[^/]+/.test(path)}>
    {children}
  </div>
}
