'use client'

import { useLayoutEffect, useRef, type ReactNode } from 'react'

export function WorkDialog({ title, close, children, side = false }: {
  title: string; close: () => void; children: ReactNode; side?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} aria-label={title} className="work-dialog" data-side={side}
    onCancel={e => { e.preventDefault(); close() }}
    onClick={e => { if (e.target === ref.current) close() }}>
    <div>
      <header><h2>{title}</h2><button type="button" aria-label={title + 'を閉じる'} onClick={close}>×</button></header>
      {children}
    </div>
  </dialog>
}
