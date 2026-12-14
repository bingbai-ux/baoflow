import type { ToastTone } from '@/components/ui/ui-store'

export async function copyLink(url:string, toast:(text:string, tone?:ToastTone) => void) {
  try {
    await navigator.clipboard.writeText(url)
    toast('リンクをコピーしました')
  } catch {
    toast('コピーできません。リンクを長押しするか、右クリックしてコピーしてください。','warn')
  }
}
