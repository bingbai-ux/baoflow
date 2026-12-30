import { Suspense, type ReactElement } from 'react'
import WorkspaceLoading from './workspace-loading'

// Fast lists should be part of the first document. Streaming an immediate
// fallback also delays the reveal of data that's already available. Keep one
// query and a real loading/error boundary for slow responses.
export async function presentWorkspace(content: Promise<ReactElement>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const first = await Promise.race([
      content.then(node => ({ node })),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 180) }),
    ])
    // Keep the boundary at the same position across fast and slow refreshes.
    // Changing the tree here would remount dialogs and erase pending drafts.
    return <Suspense fallback={<WorkspaceLoading />}>{first ? first.node : content}</Suspense>
  } finally {
    clearTimeout(timer)
  }
}
