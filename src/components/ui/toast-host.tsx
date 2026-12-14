'use client'

import { useUi } from './ui-store'

export function ToastHost() {
  const { toasts } = useUi()
  return (
    <div className="work-toasts" aria-live="polite" aria-relevant="additions">
      {toasts.map((t) => (
        <div key={t.id} data-tone={t.tone} role={t.tone === 'warn' ? 'alert' : undefined}>{t.msg}</div>
      ))}
    </div>
  )
}
